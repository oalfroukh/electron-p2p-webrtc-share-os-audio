// ═══════════════════════════════════════════════════════════════════════════
//  WebRTC P2P Call — Renderer Process
//
//  Design goals:
//  • NO fixed roles — either peer can call, mute, share screen
//  • Primary media = microphone audio. Camera is fully independent of the
//    mic and of screen share — it's added/removed live via the call-control
//    button only, never via a pre-call setting.
//  • Screen share replaces camera video in the video sender + optionally
//    adds OS audio loopback
//  • Echo bug demo: screen share with OS audio → loopback heard on remote
// ═══════════════════════════════════════════════════════════════════════════

"use strict";

const $ = (id) => document.getElementById(id);

// ─── State ───────────────────────────────────────────────────────────────────
let ws = null;
let pc = null;
let micStream = null; // getUserMedia: mic audio only
let camStream = null; // getUserMedia: camera video only — independent of mic & screen share
let screenStream = null; // getDisplayMedia / legacy capture: screen (+ optional OS audio)
let remoteStream = null; // persistent aggregate of ALL incoming remote tracks (mic + optional desktop audio),
// so simultaneous remote audio tracks are all mixed/audible rather than the
// video element's srcObject silently dropping all but the last-received stream
let statsTimer = null;

// Explicit sender references — used instead of re-deriving "the video sender"
// or "the audio sender" from pc.getSenders() by kind, because once OS audio is
// sent there are TWO audio senders (mic + screen-audio) and kind-based lookup
// can't tell them apart reliably.
let micSender = null;
let videoSender = null; // the single shared video slot (camera OR screen video)
let screenAudioSender = null; // OS/desktop audio slot — only exists once sent at least once this call

// Role announcements queued at addTrack time, flushed (with the now-assigned
// mid) right after setLocalDescription of the offer/answer that negotiates
// them. mid isn't available until then.
let pendingRoleAnnouncements = [];

// Remote track identification uses `mid` (the RTCRtpTransceiver's media id),
// NOT track.id. track.id is a per-endpoint identifier and is NOT guaranteed by
// spec to survive from sender to receiver — relying on it was the root cause
// of tracks showing up mislabeled as "audio track N". `mid` IS guaranteed to
// match between the two peers for the same m-line (that's its entire purpose).
let remoteTrackMeta = new Map(); // mid -> { role }
let remoteTrackMids = new Map(); // receiver-side track.id -> mid (so the UI can look up a track's role)
let remoteAudioMode = "mixed"; // 'mixed' or a specific remote track id — which remote audio to actually play locally

// Web Audio mixer for remote audio — deliberately NOT relying on the <video>
// element's native handling of multiple simultaneous audio tracks with
// per-track `.enabled` toggling, which is known to be inconsistent in
// Chromium once tracks have been added via mid-call renegotiation. Instead
// each remote audio track gets its own GainNode we control directly, which is
// deterministic. The <video> element itself is kept muted permanently.
let audioCtx = null;
let audioMixNodes = new Map(); // receiver-side track.id -> { source, gain }

// SEND-side audio mode — what actually goes out while sharing OS audio.
// Separate AudioContext from the receive-side mixer above (different
// direction, different lifetime — this one only exists while a share with a
// non-default mode is active).
let audioSendMode = "separate"; // 'separate' | 'mixed' | 'os-only' | 'mic-only'
let sendAudioCtx = null;
let sendMixNodes = null; // { micSource, osSource, dest } while a 'mixed' share is active
let sendMixedTrack = null; // the single combined MediaStreamTrack sent in 'mixed' mode

// Control flags
let isMicMuted = false;
let isCamOff = true; // no camera stream exists until the user explicitly turns it on
let isScreenSharing = false;

// Call phase
// idle → in-room → peer-present → calling/ringing → in-call → peer-present (after hangup)
let phase = "idle";
let pendingOffer = null; // SDP held while user decides Accept/Decline

// ─── Helpers ─────────────────────────────────────────────────────────────────
function log(msg, type = "") {
  console.log(msg);
  const box = $("log");
  const t = new Date().toLocaleTimeString("en", { hour12: false });
  const row = document.createElement("div");
  row.className = "log-row";
  row.innerHTML = `<span class="log-t">${t}</span><span class="log-m ${type}">${msg}</span>`;
  box.appendChild(row);
  box.scrollTop = box.scrollHeight;
}

function setStatus(text, cls = "") {
  $("status-text").textContent = text;
  $("status-dot").className = "dot " + cls;
}

function setStat(id, val, cls = "") {
  const el = $(id);
  if (!el) return;
  el.textContent = val;
  el.className = "sv " + cls;
}

// ─── Phase machine ───────────────────────────────────────────────────────────
// Drives which UI panels and buttons are visible
function setPhase(p) {
  phase = p;

  // Controls bar visibility
  $("controls").classList.toggle("show", p !== "idle");

  // Which call-action button is shown
  $("btn-call").style.display = p === "peer-present" ? "flex" : "none";
  $("btn-hangup").style.display =
    p === "calling" || p === "ringing" || p === "in-call" ? "flex" : "none";

  // Incoming overlay
  $("incoming").classList.toggle("show", p === "ringing");

  switch (p) {
    case "idle":
      setStatus("Disconnected", "");
      break;
    case "in-room":
      setStatus("In room · waiting…", "in-room");
      break;
    case "peer-present":
      setStatus("Peer ready", "peer-on");
      break;
    case "calling":
      setStatus("Calling…", "ringing");
      break;
    case "ringing":
      setStatus("Incoming call…", "ringing");
      break;
    case "in-call":
      setStatus("Call active", "active");
      break;
  }
}

// ─── Signaling ────────────────────────────────────────────────────────────────
function connectWS(url, room) {
  ws = new WebSocket(url);

  ws.onopen = () => {
    log("Signaling connected", "ok");
    ws.send(JSON.stringify({ type: "join", room }));
  };
  ws.onerror = () => log("WebSocket error — check server URL", "err");
  ws.onclose = () => {
    log("Signaling disconnected", "warn");
    setStatus("Disconnected", "");
  };
  ws.onmessage = (evt) => handleSignal(JSON.parse(evt.data));
}

function signal(type, payload) {
  if (ws?.readyState === WebSocket.OPEN)
    ws.send(JSON.stringify({ type, payload }));
}

async function handleSignal(msg) {
  switch (msg.type) {
    case "joined":
      log(`Joined room (slot ${msg.peerIndex + 1}/2)`, "ok");
      setPhase(msg.peerCount === 2 ? "peer-present" : "in-room");
      if (msg.peerCount === 2)
        log("Peer already here — press 📞 to call", "info");
      break;

    case "peer-joined":
      log("Remote peer joined", "info");
      setPhase("peer-present");
      log("Press 📞 to start the call", "info");
      break;

    case "peer-left":
      log("Remote peer left", "warn");
      teardown(false);
      setPhase("in-room");
      break;

    case "offer":
      log("Incoming call…", "warn");
      pendingOffer = msg.payload;
      setPhase("ringing");
      break;

    case "answer":
      log("Call answered", "ok");
      await pc?.setRemoteDescription(new RTCSessionDescription(msg.payload));
      break;

    // Mid-call SDP renegotiation (e.g. remote peer just turned their camera on
    // and their video m-line didn't exist yet). Auto-answered — no ringing UI.
    case "renegotiate-offer":
      if (pc) {
        await pc.setRemoteDescription(new RTCSessionDescription(msg.payload));
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        signal("renegotiate-answer", answer);
        log("Remote camera added — renegotiated", "info");
      }
      break;

    case "renegotiate-answer":
      if (pc) {
        await pc.setRemoteDescription(new RTCSessionDescription(msg.payload));
        log("Camera renegotiation complete", "ok");
      }
      break;

    // Peer tells us what a track it just added/changed actually IS (mic /
    // camera / screen-video / screen-audio). Keyed by `mid` — the ONLY
    // identifier guaranteed by spec to be identical on both sides for the
    // same m-line. track.id is NOT guaranteed to survive sender→receiver and
    // was the root cause of tracks showing up mislabeled as "audio track N".
    case "track-meta":
      remoteTrackMeta.set(msg.payload.mid, { role: msg.payload.role });
      renderTrackPanel();
      break;

    case "ice":
      if (pc && msg.payload) {
        try {
          await pc.addIceCandidate(new RTCIceCandidate(msg.payload));
        } catch {}
      }
      break;

    case "call-declined":
      log("Call declined by remote", "warn");
      teardown(false);
      setPhase("peer-present");
      break;

    case "call-end":
      log("Call ended by remote", "warn");
      teardown(false);
      setPhase("peer-present");
      break;

    case "error":
      log(`Server: ${msg.message}`, "err");
      break;
  }
}

// ─── Media helpers ────────────────────────────────────────────────────────────
async function getMicStream() {
  try {
    const selectedMicId = $("sel-mic").value;
    const audioConstraints = {
      // chromeMediaSource: 'desktop',
      echoCancellation: $("chk-aec").checked,
      noiseSuppression: $("chk-ns").checked,
      autoGainControl: $("chk-aec").checked,
    };

    // Explicitly target selected device if available
    if (selectedMicId) {
      audioConstraints.deviceId = { exact: selectedMicId };
    }

    // Audio only — camera is a fully separate stream, acquired on demand via
    // the call-control camera button (see getCamStream / toggleCamera below).
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: audioConstraints,
      video: false,
    });

    $("local-ind").classList.add("live");
    log(`Mic ready (AEC:${$("chk-aec").checked ? "on" : "off"})`, "ok");

    // Refresh to update blank labels now that hardware access is approved
    await updateDeviceLists();
    return true;
  } catch (e) {
    log(`Mic failed: ${e.message}`, "err");
    console.error("Mic failed:", e);
    return false;
  }
}

// Acquires the camera as its own independent stream — never bundled with mic
// audio and never touched by screen share. Called lazily the first time the
// camera call-control button is pressed (pre-call or mid-call).
async function getCamStream() {
  try {
    camStream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { width: 1280, height: 720 },
    });
    log("Camera ready", "ok");
    return true;
  } catch (e) {
    log(`Camera failed: ${e.message}`, "err");
    console.error("Camera failed:", e);
    return false;
  }
}

async function updateDeviceLists() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const micSelect = $("sel-mic");
    const speakerSelect = $("sel-speaker");

    const currentMic = micSelect.value;
    const currentSpeaker = speakerSelect.value;

    micSelect.innerHTML = "";
    speakerSelect.innerHTML = "";

    devices.forEach((device) => {
      const option = document.createElement("option");
      option.value = device.deviceId;

      if (device.kind === "audioinput") {
        option.text =
          device.label || `Microphone (${device.deviceId.slice(0, 5)})`;
        micSelect.appendChild(option);
      } else if (device.kind === "audiooutput") {
        option.text =
          device.label || `Speaker (${device.deviceId.slice(0, 5)})`;
        speakerSelect.appendChild(option);
      }
    });

    // Preserve old selection index context if still alive
    if ([...micSelect.options].some((o) => o.value === currentMic))
      micSelect.value = currentMic;
    if ([...speakerSelect.options].some((o) => o.value === currentSpeaker))
      speakerSelect.value = currentSpeaker;
  } catch (e) {
    log(`Failed to list devices: ${e.message}`, "err");
  }
}
// Dropdown event handling
$("sel-speaker").onchange = () => applySpeakerDevice();

$("sel-mic").onchange = async () => {
  if (micStream) {
    log("Hot-swapping input audio device...", "info");
    micStream.getAudioTracks().forEach((t) => t.stop());
    const ok = await getMicStream();
    if (!ok) return;

    const liveAudioTrack = micStream.getAudioTracks()[0];

    // If a screen share is active in 'mixed' mode, the mic sender is
    // currently carrying sendMixedTrack, not the raw mic track — rebuild
    // the mix graph with the new device instead of overwriting it.
    if (
      isScreenSharing &&
      audioSendMode === "mixed" &&
      screenStream?.getAudioTracks()[0]
    ) {
      teardownSendMixer();
      sendMixedTrack = buildSendMixTrack(
        liveAudioTrack,
        screenStream.getAudioTracks()[0],
      );
      if (micSender) await micSender.replaceTrack(sendMixedTrack);
      log("Rebuilt mixed audio with new input device", "info");
    } else if (isScreenSharing && audioSendMode === "os-only") {
      // Mic is intentionally muted on the wire in this mode — just keep the
      // new local track ready for when sharing stops; don't push it live.
      log("New mic ready (not sent — OS-only mode active)", "info");
    } else if (micSender) {
      await micSender.replaceTrack(liveAudioTrack);
    }
  }
};

// Monitor hardware additions/removals (e.g., USB headsets plugged in)
navigator.mediaDevices.ondevicechange = () => {
  log("Hardware peripherals changed. Updating device menus.", "info");
  updateDeviceLists();
};

async function applySpeakerDevice() {
  const speakerId = $("sel-speaker").value;
  if (sinkAudioEl && typeof sinkAudioEl.setSinkId === "function") {
    try {
      await sinkAudioEl.setSinkId(speakerId);
      log(`Audio output routed to selected speaker`, "ok");
    } catch (e) {
      log(`Failed to set audio output: ${e.message}`, "err");
    }
  }
}

// Opens screen picker modal → returns MediaStream or throws 'cancelled'
//
// Three capture paths, selected by the "OS audio" and "Legacy capture" toggles:
//
//  Legacy ON (regardless of OS audio toggle's exact wording — see below)
//               → getUserMedia({ video: { mandatory: { chromeMediaSource:'desktop', chromeMediaSourceId, ... } },
//                                 audio: { mandatory: { chromeMediaSource:'desktop' } } (only if OS audio checked) })
//               → mirrors production's getConstraintsForMedia() exactly
//               → NEVER touches Electron's setDisplayMediaRequestHandler (main.js handler not invoked)
//               → lets you test with/without mic echoCancellation against this exact capture technique
//
//  Legacy OFF, OS audio ON → prepareDisplayMedia(sourceId) IPC registers chosen source in main
//               → getDisplayMedia({ video:true, audio:true })
//               → Electron resolves with chosen source + loopback audio (main.js's handler)
//               → echo bug demonstrated: call audio captured → sent back → heard on remote
//
//  Legacy OFF, OS audio OFF → getUserMedia({ video: { chromeMediaSource:'desktop', chromeMediaSourceId } })
//               → pure screen video, mic audio stays as the only audio track
//               → no loopback, no echo risk
//
function pickScreen() {
  return new Promise(async (resolve, reject) => {
    const sources = await window.electronAPI.getDesktopSources();
    const grid = $("picker-grid");
    grid.innerHTML = "";
    let chosen = null;

    sources.forEach((src) => {
      const card = document.createElement("div");
      card.className = "src-card";
      card.innerHTML = `<img src="${src.thumbnail}"/><span>${src.name}</span>`;
      card.onclick = () => {
        grid
          .querySelectorAll(".src-card")
          .forEach((c) => c.classList.remove("sel"));
        card.classList.add("sel");
        chosen = src;
        $("picker-ok").disabled = false;
      };
      grid.appendChild(card);
    });

    $("picker-ok").disabled = true;
    $("screen-picker").classList.add("show");

    $("picker-ok").onclick = async () => {
      if (!chosen) return;
      $("screen-picker").classList.remove("show");

      const wantOsAudio = $("chk-os-audio").checked;
      const useLegacyPath = $("chk-legacy-capture").checked;

      try {
        let stream;

        const useNativeFix =
          $("picker-native-fix-row").style.display !== "none" &&
          $("chk-native-audio-fix").checked;

        if (useLegacyPath) {
          // ── Path C: legacy getUserMedia + mandatory:{chromeMediaSource:'desktop'} ──
          const videoOnlyConstraints = {
            video: {
              mandatory: {
                chromeMediaSource: "desktop",
                chromeMediaSourceId: chosen.id,
                maxWidth: 1920,
                maxHeight: 1080,
                maxFrameRate: 30,
              },
            },
            audio:
              wantOsAudio && !useNativeFix
                ? { mandatory: { chromeMediaSource: "desktop" } }
                : false,
          };

          stream =
            await navigator.mediaDevices.getUserMedia(videoOnlyConstraints);

          if (wantOsAudio && useNativeFix) {
            const nativeTrack = await buildNativeOsAudioTrack();
            if (nativeTrack) {
              stream.addTrack(nativeTrack);
              $("echo-banner").classList.remove("show");
              log(
                "🟢 Legacy path video + NATIVE audio (process-exclude) — echo should be eliminated",
                "ok",
              );
            } else {
              // native fix failed to start — surface it clearly rather than silently going quiet
              log(
                "Native capture failed to start; no OS audio sent this share",
                "warn",
              );
            }
          } else {
            const hasAudio = stream.getAudioTracks().length > 0;
            if (hasAudio) {
              $("echo-banner").classList.add("show");
              log(
                `🔴 Legacy desktop audio capture ON (mandatory constraint, mic AEC:${$("chk-aec").checked ? "on" : "off"}) — watch for echo`,
                "warn",
              );
            } else {
              log("Legacy capture — no OS audio requested", "info");
            }
          }
        } else if (wantOsAudio) {
          if (useNativeFix) {
            // Video via getDisplayMedia, audio false — audio comes from the native track instead.
            await window.electronAPI.prepareDisplayMedia(chosen.id);
            stream = await navigator.mediaDevices.getDisplayMedia({
              video: true,
              audio: false,
            });

            const nativeTrack = await buildNativeOsAudioTrack();
            if (nativeTrack) {
              stream.addTrack(nativeTrack);
              $("echo-banner").classList.remove("show");
              log(
                "🟢 Modern path video + NATIVE audio (process-exclude) — echo should be eliminated",
                "ok",
              );
            } else {
              log(
                "Native capture failed to start; no OS audio sent this share",
                "warn",
              );
            }
          } else {
            // ── Path A original: getDisplayMedia + loopback audio ──────────
            await window.electronAPI.prepareDisplayMedia(chosen.id);
            stream = await navigator.mediaDevices.getDisplayMedia({
              video: true,
              audio: true,
            });

            const hasAudio = stream.getAudioTracks().length > 0;
            if (hasAudio) {
              $("echo-banner").classList.add("show");
              log("🔴 OS audio loopback ON — remote will hear echo", "warn");
            } else {
              log(
                "getDisplayMedia returned no audio track (check OS permissions)",
                "warn",
              );
            }
          }
        } else {
          // ── Path B: video only, unchanged — no native code involved at all ──
          stream = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: {
              mandatory: {
                chromeMediaSourceId: chosen.id,
                maxWidth: 1920,
                maxHeight: 1080,
                maxFrameRate: 30,
              },
            },
          });

          $("echo-banner").classList.remove("show");
          log("Screen share — no OS audio (getUserMedia path)", "info");
        }

        resolve(stream);
      } catch (e) {
        log(`Screen capture failed: ${e.message}`, "err");
        reject(e);
      }
    };

    $("picker-cancel").onclick = () => {
      $("screen-picker").classList.remove("show");
      reject(new Error("cancelled"));
    };
  });
}

// ─── RTCPeerConnection ────────────────────────────────────────────────────────
function buildPC() {
  if (pc) {
    try {
      pc.close();
    } catch {}
  }

  pc = new RTCPeerConnection({
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" },
    ],
  });

  // Fresh pc → fresh senders. Stale RTCRtpSender refs from a previous call
  // would throw if reused after their old pc.close().
  micSender = null;
  videoSender = null;
  screenAudioSender = null;
  pendingRoleAnnouncements = [];
  remoteTrackMeta = new Map();
  remoteTrackMids = new Map();
  remoteAudioMode = "mixed";
  teardownAudioMixer();

  // A single persistent stream bound to the <video> element ONCE — for VIDEO
  // rendering only. Its native audio output is kept muted; all remote audio
  // is routed through the Web Audio mixer instead (see wireRemoteAudioTrack),
  // which gives deterministic per-track control instead of relying on
  // Chromium's native handling of multiple simultaneous audio tracks on one
  // element with per-track `.enabled` toggling, which was inconsistent once
  // tracks had been added via mid-call renegotiation.
  remoteStream = new MediaStream();
  $("remote-video").srcObject = remoteStream;
  $("remote-video").muted = true;

  // Add all tracks from the active streams
  addLocalTracks();

  pc.ontrack = (evt) => {
    const mid = evt.transceiver?.mid ?? null;
    if (mid != null) remoteTrackMids.set(evt.track.id, mid);
    const meta = mid != null ? remoteTrackMeta.get(mid) : null;
    const label = meta ? meta.role : evt.track.kind;
    log(`Remote ${evt.track.kind} track (${label})`, "ok");

    if (!remoteStream.getTracks().includes(evt.track)) {
      remoteStream.addTrack(evt.track);
    }
    $("remote-ind").classList.add("live");

    if (evt.track.kind === "audio") {
      wireRemoteAudioTrack(evt.track);
    }

    if (evt.track.kind === "video") {
      // The far side pausing this track (e.g. stopping screen share with no
      // camera to fall back to) doesn't end it — it mutes it (no data
      // flowing). The <video> element itself just freezes on the last frame
      // unless we react to this explicitly, hence the overlay.
      evt.track.onmute = () => {
        log("Remote video paused by peer", "warn");
        $("remote-video-overlay").classList.add("show");
      };
      evt.track.onunmute = () => {
        log("Remote video resumed", "ok");
        $("remote-video-overlay").classList.remove("show");
      };
    }

    evt.track.onended = () => {
      try {
        remoteStream.removeTrack(evt.track);
      } catch {}
      if (evt.track.kind === "audio") unwireRemoteAudioTrack(evt.track.id);
      renderTrackPanel();
    };

    renderTrackPanel();
  };

  pc.onicecandidate = (evt) => {
    if (evt.candidate) signal("ice", evt.candidate);
  };

  pc.oniceconnectionstatechange = () => {
    const s = pc.iceConnectionState;
    setStat(
      "st-ice",
      s,
      s === "connected" ? "hi" : s === "failed" ? "bad" : "",
    );
    if (s === "connected") log("ICE connected ✓", "ok");
  };

  pc.onconnectionstatechange = () => {
    const s = pc.connectionState;
    setStat(
      "st-conn",
      s,
      s === "connected" ? "hi" : s === "failed" ? "bad" : "",
    );
    if (s === "connected") {
      setPhase("in-call");
      startStats();
      // Apply current mute/cam state to whatever tracks are live
      applyMuteState();
      applyCamState();
      applySpeakerDevice();
    }
    if (s === "failed") {
      log("Connection failed", "err");
      teardown(false);
      setPhase("peer-present");
    }
  };

  return pc;
}

function addLocalTracks() {
  // Priority: screen stream video, else camera video (if the user turned it on);
  // mic audio is always the call audio, fully independent of both
  const videoSrc = isScreenSharing ? screenStream : camStream;
  const audioSrc = micStream;

  // mid isn't assigned to a transceiver until after setLocalDescription of the
  // offer/answer that negotiates it, so we can't announce roles yet — queue
  // them and flush once mid is known (see flushRoleAnnouncements, called from
  // startCall/acceptCall right after setLocalDescription).
  if (audioSrc) {
    const t = audioSrc.getAudioTracks()[0];
    if (t) {
      micSender = pc.addTrack(t, audioSrc);
      pendingRoleAnnouncements.push({ sender: micSender, role: "mic" });
    }
  }

  if (videoSrc) {
    const t = videoSrc.getVideoTracks()[0];
    if (t) {
      videoSender = pc.addTrack(t, videoSrc);
      pendingRoleAnnouncements.push({
        sender: videoSender,
        role: isScreenSharing ? "screen-video" : "camera",
      });
    }
  }

  // If screen sharing also has OS audio, add that as a second, independent audio track
  if (isScreenSharing && screenStream) {
    const t = screenStream.getAudioTracks()[0];
    if (t) {
      screenAudioSender = pc.addTrack(t, screenStream);
      pendingRoleAnnouncements.push({
        sender: screenAudioSender,
        role: "screen-audio",
      });
    }
  }
}

// Looks up the mid the connection assigned to a given sender's transceiver.
// Only meaningful after at least one createOffer/createAnswer + setLocalDescription
// round for the transceiver in question.
function midForSender(sender) {
  return pc?.getTransceivers().find((tr) => tr.sender === sender)?.mid ?? null;
}

function announceRole(mid, role) {
  if (mid == null) return;
  signal("track-meta", { mid, role });
}

// Flushes role announcements queued by addLocalTracks() once mid is available
// (called right after setLocalDescription of the initial offer/answer).
function flushRoleAnnouncements() {
  pendingRoleAnnouncements.forEach(({ sender, role }) => {
    announceRole(midForSender(sender), role);
  });
  pendingRoleAnnouncements = [];
}

// Sends `track` as the call's single shared VIDEO slot (camera and screen
// share both use this one slot — never simultaneously). Reuses the existing
// sender via replaceTrack when one exists (mid is already known — the role
// may have changed, e.g. camera→screen-video, so re-announce it immediately);
// otherwise this is the first video ever sent this call, so it adds a
// brand-new sender and renegotiates, announcing once mid is assigned.
async function sendVideo(track, role) {
  if (!pc || !track) return;
  if (videoSender) {
    await videoSender.replaceTrack(track);
    announceRole(midForSender(videoSender), role);
  } else {
    videoSender = pc.addTrack(track, new MediaStream([track]));
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    announceRole(midForSender(videoSender), role);
    signal("renegotiate-offer", offer);
    log(
      `${role === "camera" ? "Camera" : "Screen video"} added mid-call — renegotiating…`,
      "info",
    );
  }
}

// Sends `track` as the OS/desktop audio slot — always a second, independent
// audio sender alongside the mic. First time this call it needs a brand-new
// sender + renegotiation; a later share session in the same call reuses it.
async function sendScreenAudio(track) {
  if (!pc || !track) return;
  if (screenAudioSender) {
    await screenAudioSender.replaceTrack(track);
    announceRole(midForSender(screenAudioSender), "screen-audio");
  } else {
    screenAudioSender = pc.addTrack(track, new MediaStream([track]));
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    announceRole(midForSender(screenAudioSender), "screen-audio");
    signal("renegotiate-offer", offer);
    log("OS audio added mid-call — renegotiating…", "info");
  }
}

// ─── Call initiation ─────────────────────────────────────────────────────────
async function startCall() {
  if (!micStream) {
    const ok = await getMicStream();
    if (!ok) return;
  }
  setPhase("calling");
  buildPC();

  const offer = await pc.createOffer({
    offerToReceiveAudio: true,
    offerToReceiveVideo: true,
  });
  await pc.setLocalDescription(offer);
  flushRoleAnnouncements(); // mid is assigned now — send queued role labels
  signal("offer", offer);
  log("Offer sent — waiting for answer…", "info");
}

async function acceptCall() {
  setPhase("calling"); // intermediate — show hangup
  $("incoming").classList.remove("show");

  if (!micStream) {
    const ok = await getMicStream();
    if (!ok) {
      signal("call-declined", {});
      setPhase("peer-present");
      return;
    }
  }

  buildPC();
  await pc.setRemoteDescription(new RTCSessionDescription(pendingOffer));
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  flushRoleAnnouncements(); // mid is assigned now — send queued role labels
  signal("answer", answer);
  pendingOffer = null;
  log("Answer sent", "info");
}

// ─── Mute / Camera helpers ────────────────────────────────────────────────────
function applyMuteState() {
  micStream?.getAudioTracks().forEach((t) => (t.enabled = !isMicMuted));
  // Update stat
  setStat(
    "st-atx",
    isMicMuted ? "muted" : (micStream?.getAudioTracks().length ?? 0),
  );
}

function applyCamState() {
  camStream?.getVideoTracks().forEach((t) => (t.enabled = !isCamOff));
  $("cam-overlay").classList.toggle("show", isCamOff || !camStream);
}

// ─── Screen share start/stop ─────────────────────────────────────────────────
// Builds a single combined MediaStreamTrack from mic + OS audio via Web Audio
// (mirrors the standard createMediaStreamDestination() mixing pattern). Used
// only in 'mixed' send mode — a materially different signal path than the
// default of sending both as separate tracks, useful as an extra test variant.
function buildSendMixTrack(micTrack, osTrack) {
  sendAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
  const dest = sendAudioCtx.createMediaStreamDestination();

  const micSource = sendAudioCtx.createMediaStreamSource(
    new MediaStream([micTrack]),
  );
  const osSource = sendAudioCtx.createMediaStreamSource(
    new MediaStream([osTrack]),
  );
  micSource.connect(dest);
  osSource.connect(dest);

  sendMixNodes = { micSource, osSource, dest };
  return dest.stream.getAudioTracks()[0];
}

function teardownSendMixer() {
  if (sendMixNodes) {
    try {
      sendMixNodes.micSource.disconnect();
      sendMixNodes.osSource.disconnect();
    } catch {}
    sendMixNodes = null;
  }
  sendMixedTrack?.stop();
  sendMixedTrack = null;
  if (sendAudioCtx) {
    try {
      sendAudioCtx.close();
    } catch {}
    sendAudioCtx = null;
  }
}

async function startShare() {
  try {
    screenStream = await pickScreen();
    isScreenSharing = true;
    refreshShareBtn();
    $("local-video").srcObject = screenStream;
    $("local-ind").classList.add("live");

    const vt = screenStream.getVideoTracks()[0];
    const at = screenStream.getAudioTracks()[0];

    // Video: uses sendVideo(), which correctly handles BOTH cases — reusing an
    // existing video sender (e.g. camera was already active) via replaceTrack,
    // or adding + renegotiating a brand-new one if the call started with no
    // video at all. Previously this only ever called replaceTrack directly,
    // which silently did nothing if no video sender existed yet (e.g. a call
    // that started camera-off) — screen video would never actually reach the peer.
    if (vt) {
      await sendVideo(vt, "screen-video");
      vt.onended = () => {
        if (isScreenSharing) stopShare();
      };
    }

    if (!at) {
      log("Screen share — no OS audio in this stream", "info");
      return;
    }

    // Audio send mode determines what actually goes out on the wire. This is
    // an EXTRA test axis on top of the mic/legacy toggles — the default
    // ('separate') preserves the existing dual-track behavior; the others
    // exercise genuinely different signal paths worth A/B testing against it.
    const micTrack = micStream?.getAudioTracks()[0] ?? null;

    switch (audioSendMode) {
      case "mixed": {
        if (!micTrack) {
          log(
            "Mixed mode needs a mic track — falling back to OS audio only",
            "warn",
          );
          await sendScreenAudio(at);
          break;
        }
        sendMixedTrack = buildSendMixTrack(micTrack, at);
        // The mixed track replaces the mic sender's outgoing content (one
        // combined track, not two) — the screen-audio slot stays unused.
        if (micSender) await micSender.replaceTrack(sendMixedTrack);
        announceRole(midForSender(micSender), "mic+os-mixed");
        if (screenAudioSender) {
          try {
            await screenAudioSender.replaceTrack(null);
          } catch {}
        }
        log("Sending MIXED mic+OS audio as a single track", "warn");
        break;
      }
      case "os-only": {
        if (micSender) {
          try {
            await micSender.replaceTrack(null);
          } catch {}
        }
        await sendScreenAudio(at);
        log("Mic muted — sending OS audio only", "warn");
        break;
      }
      case "mic-only": {
        if (screenAudioSender) {
          try {
            await screenAudioSender.replaceTrack(null);
          } catch {}
        }
        log("OS audio captured but not sent (mic-only mode)", "info");
        break;
      }
      default: {
        // 'separate'
        await sendScreenAudio(at);
      }
    }
  } catch (e) {
    if (e.message !== "cancelled")
      log(`Screen share error: ${e.message}`, "err");
  }
}

async function stopShare() {
  screenStream?.getTracks().forEach((t) => t.stop());
  screenStream = null;
  isScreenSharing = false;
  refreshShareBtn();
  $("echo-banner").classList.remove("show");

  // Revert local preview + outgoing video back to the camera, if the user has
  // one turned on — camera and screen share are fully independent now, so
  // this only restores whatever camera state was active before sharing started.
  const camTrack =
    !isCamOff && camStream ? camStream.getVideoTracks()[0] : null;

  $("local-video").srcObject = camTrack ? camStream : null;
  $("local-ind").classList.toggle("live", !!camTrack || !!micStream);
  $("cam-overlay").classList.toggle("show", !camTrack);

  if (camTrack) {
    await sendVideo(camTrack, "camera");
  } else if (videoSender) {
    // No camera to fall back to — mute the slot rather than leaving the
    // now-ended screen track attached to it.
    try {
      await videoSender.replaceTrack(null);
    } catch {}
  }

  // The screen-audio track already stopped above (ended), so it naturally
  // stops transmitting — explicitly clear it too for a clean stats picture.
  if (screenAudioSender) {
    try {
      await screenAudioSender.replaceTrack(null);
    } catch {}
  }

  // Undo whatever the audio send mode did to the mic sender (muted for
  // os-only, or swapped for a mixed track), and tear down the mix graph.
  const liveMicTrack = micStream?.getAudioTracks()[0] ?? null;
  if (micSender && liveMicTrack && audioSendMode !== "separate") {
    try {
      await micSender.replaceTrack(liveMicTrack);
      announceRole(midForSender(micSender), "mic");
    } catch {}
  }
  teardownSendMixer();

  if (nativeAudioTrack) {
    await teardownNativeOsAudioTrack();
  }

  log("Screen share stopped", "info");
}

function refreshShareBtn() {
  $("btn-share").classList.toggle("active", isScreenSharing);
  $("lbl-share").textContent = isScreenSharing ? "Stop Share" : "Share Screen";
}

// ─── Remote audio mixer (Web Audio) ───────────────────────────────────────────
// Each remote audio track gets routed through its own GainNode instead of
// relying on the <video> element's native handling of multiple simultaneous
// audio tracks with per-track `.enabled` toggling — that native path was
// inconsistent in testing once tracks had been added via mid-call
// renegotiation (worked, then silently stopped working after switching
// selection back and forth). GainNodes are deterministic: gain 1 = audible,
// gain 0 = silent, no reliance on element-level multi-track playback at all.
let sinkDest = null; // MediaStreamAudioDestinationNode — all remote audio routes here
let sinkAudioEl = null; // hidden <audio> element bound to sinkDest.stream — the ONLY element
// whose setSinkId() actually matters, since ctx.destination always
// plays through the OS default and ignores device selection.

function ensureAudioContext() {
  if (!audioCtx) {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    sinkDest = audioCtx.createMediaStreamDestination();
    sinkAudioEl = document.createElement("audio");
    sinkAudioEl.autoplay = true;
    sinkAudioEl.srcObject = sinkDest.stream;
    document.body.appendChild(sinkAudioEl);
    applySpeakerDevice(); // apply whatever was already selected in the dropdown
  }
  return audioCtx;
}

let nativeAudioNode = null;
let nativeAudioDest = null;
let nativeAudioTrack = null;
let stopNativeChunkListener = null;
const audioWorkletLoadedContexts = new WeakSet();

async function buildNativeOsAudioTrack() {
  await teardownNativeOsAudioTrack();

  const ctx = ensureAudioContext();

  if (!audioWorkletLoadedContexts.has(ctx)) {
    await ctx.audioWorklet.addModule("native-audio-worklet-processor.js");
    audioWorkletLoadedContexts.add(ctx);
  }

  const startResult = await window.electronAPI.startNativeOsAudioCapture();
  if (!startResult.ok) {
    log(
      `Native OS-audio capture unavailable (${startResult.reason}) — falling back to loopback`,
      "warn",
    );
    return null;
  }
  if (startResult.warning) {
    log(`Native capture warning: ${startResult.warning}`, "warn");
  }

  const nativeSampleRate = startResult.sampleRate || 48000;
  const nativeChannels = startResult.channels || 2;
  log(
    `Native capture format: ${nativeSampleRate}Hz / ${nativeChannels}ch — AudioContext runs at ${ctx.sampleRate}Hz`,
    "info",
  );

  const sessionNode = new AudioWorkletNode(ctx, "native-audio-ring-processor", {
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [2],
    processorOptions: { nativeSampleRate, nativeChannels },
  });
  const sessionDest = ctx.createMediaStreamDestination();
  sessionNode.connect(sessionDest);

  const sessionStopListener = window.electronAPI.onNativeOsAudioChunk(
    (chunk) => {
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      const floatView = new Float32Array(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength / 4,
      );
      sessionNode.port.postMessage(floatView.slice());
    },
  );

  nativeAudioNode = sessionNode;
  nativeAudioDest = sessionDest;
  stopNativeChunkListener = sessionStopListener;
  nativeAudioTrack = sessionDest.stream.getAudioTracks()[0];

  log(
    "🟢 Native process-exclude loopback capture ACTIVE — own audio excluded at OS level",
    "ok",
  );
  return nativeAudioTrack;
}

async function teardownNativeOsAudioTrack() {
  if (stopNativeChunkListener) {
    stopNativeChunkListener();
    stopNativeChunkListener = null;
  }
  await window.electronAPI.stopNativeOsAudioCapture();
  if (nativeAudioNode) {
    try {
      nativeAudioNode.disconnect();
    } catch {}
    nativeAudioNode = null;
  }
  nativeAudioDest = null;
  nativeAudioTrack = null;
}

function wireRemoteAudioTrack(track) {
  const ctx = ensureAudioContext();
  const source = ctx.createMediaStreamSource(new MediaStream([track]));
  const gain = ctx.createGain();
  source.connect(gain).connect(sinkDest);
  audioMixNodes.set(track.id, { source, gain });
  applyRemoteAudioMode();
}

function unwireRemoteAudioTrack(trackId) {
  const entry = audioMixNodes.get(trackId);
  if (!entry) return;
  try {
    entry.source.disconnect();
    entry.gain.disconnect();
  } catch {}
  audioMixNodes.delete(trackId);
}

function teardownAudioMixer() {
  audioMixNodes.forEach(({ source, gain }) => {
    try {
      source.disconnect();
      gain.disconnect();
    } catch {}
  });
  audioMixNodes = new Map();
  if (sinkAudioEl) {
    sinkAudioEl.srcObject = null;
    sinkAudioEl.remove();
    sinkAudioEl = null;
  }
  sinkDest = null;
  if (audioCtx) {
    try {
      audioCtx.close();
    } catch {}
    audioCtx = null;
  }
}

// ─── Remote audio track isolation (debug tool) ────────────────────────────────
// Lets you listen to exactly ONE remote audio track at a time (or the normal
// mixed default) — purely local playback filtering via the GainNode mixer
// above, doesn't touch what's actually being sent/received on the wire.
// Useful for confirming which specific track (mic vs. screen/desktop audio)
// is carrying what sound, without guessing from the mixed result.
function applyRemoteAudioMode() {
  audioMixNodes.forEach((entry, trackId) => {
    const audible = remoteAudioMode === "mixed" || trackId === remoteAudioMode;
    entry.gain.gain.value = audible ? 1 : 0;
  });
}

function renderTrackPanel() {
  const panel = $("track-panel");
  const list = $("track-list");
  if (!panel || !list) return;

  const audioTracks = remoteStream?.getAudioTracks() ?? [];
  if (audioTracks.length === 0) {
    panel.classList.remove("show");
    return;
  }

  panel.classList.add("show");
  list.innerHTML = "";
  list.appendChild(
    trackRadioRow("mixed", "🔊 Mixed (all)", remoteAudioMode === "mixed"),
  );

  audioTracks.forEach((t, i) => {
    const mid = remoteTrackMids.get(t.id);
    const meta = mid != null ? remoteTrackMeta.get(mid) : null;
    const label = meta ? meta.role : `audio track ${i + 1}`;
    list.appendChild(
      trackRadioRow(t.id, `🎙 ${label}`, remoteAudioMode === t.id),
    );
  });
}

function trackRadioRow(value, labelText, checked) {
  const row = document.createElement("label");
  row.className = "track-row" + (checked ? " playing" : "");
  row.innerHTML = `<input type="radio" name="remote-audio-mode"${checked ? " checked" : ""}/><span>${labelText}</span>`;
  row.querySelector("input").onchange = () => {
    remoteAudioMode = value;
    applyRemoteAudioMode();
    renderTrackPanel();
    log(`Listening to: ${labelText}`, "info");
  };
  return row;
}

// ─── Teardown ─────────────────────────────────────────────────────────────────
async function teardown(stopMedia = true) {
  if (pc) {
    try {
      pc.close();
    } catch {}
    pc = null;
  }
  if (stopMedia) {
    micStream?.getTracks().forEach((t) => t.stop());
    micStream = null;
    camStream?.getTracks().forEach((t) => t.stop());
    camStream = null;
    screenStream?.getTracks().forEach((t) => t.stop());
    screenStream = null;
    if (nativeAudioTrack) {
      await teardownNativeOsAudioTrack();
    }
  }
  if (statsTimer) {
    clearInterval(statsTimer);
    statsTimer = null;
  }

  remoteStream = null;
  micSender = null;
  videoSender = null;
  screenAudioSender = null;
  pendingRoleAnnouncements = [];
  remoteTrackMeta = new Map();
  remoteTrackMids = new Map();
  remoteAudioMode = "mixed";
  teardownAudioMixer();
  teardownSendMixer(); // in case a call ended mid-share with a non-default audio send mode
  $("track-panel").classList.remove("show");
  $("track-list").innerHTML = "";

  $("local-video").srcObject = null;
  $("remote-video").srcObject = null;
  $("local-ind").classList.remove("live");
  $("remote-ind").classList.remove("live");
  $("echo-banner").classList.remove("show");
  $("remote-video-overlay").classList.remove("show");

  setStat("st-ice", "—");
  setStat("st-conn", "—");
  setStat("st-atx", "0");
  setStat("st-arx", "0");
  setStat("st-echo", "—");

  isMicMuted = false;
  isCamOff = true;
  isScreenSharing = false;
  refreshMicBtn();
  refreshCamBtn();
  refreshShareBtn();
  $("cam-overlay").classList.toggle("show", isCamOff);
}

// ─── Stats polling ────────────────────────────────────────────────────────────
function startStats() {
  if (statsTimer) clearInterval(statsTimer);
  statsTimer = setInterval(() => {
    const tx = micStream?.getAudioTracks().length ?? 0;
    const rx = $("remote-video").srcObject?.getAudioTracks().length ?? 0;
    setStat("st-atx", isMicMuted ? `${tx}(muted)` : tx);
    setStat("st-arx", rx);
    const echo = isScreenSharing && screenStream?.getAudioTracks().length > 0;
    setStat("st-echo", echo ? "LOOPBACK ⚠" : "none", echo ? "bad" : "");
  }, 2000);
}

// ─── Button refresh helpers ───────────────────────────────────────────────────
function refreshMicBtn() {
  $("btn-mic").classList.toggle("off", isMicMuted);
  $("lbl-mic").textContent = isMicMuted ? "Unmute" : "Mute";
}
function refreshCamBtn() {
  $("btn-cam").classList.toggle("off", isCamOff);
  $("lbl-cam").textContent = isCamOff ? "Cam On" : "Cam Off";
}

// ─── Button wiring ───────────────────────────────────────────────────────────

// Join room
$("btn-join").onclick = async () => {
  const port = await window.electronAPI.getSignalingPort();
  const url = $("inp-server").value.trim() || `ws://localhost:${port}`;
  const room = $("inp-room").value.trim() || "room-1";
  if (url.includes("localhost") || url.includes("127.0.0.1"))
    log("⚠ localhost — PC #2 must use your LAN IP", "warn");
  connectWS(url, room);
  $("btn-join").disabled = true;
  $("inp-server").disabled = true;
  $("inp-room").disabled = true;
  $("btn-leave").style.display = "inline-block";
};

// Leave room
$("btn-leave").onclick = () => {
  ws?.close();
  ws = null;
  teardown();
  setPhase("idle");
  $("btn-join").disabled = false;
  $("inp-server").disabled = false;
  $("inp-room").disabled = false;
  $("btn-leave").style.display = "none";
  log("Left room", "warn");
};

// Start call
$("btn-call").onclick = () => startCall();

// Hang up
$("btn-hangup").onclick = () => {
  signal("call-end", {});
  teardown();
  setPhase("peer-present");
  log("You hung up", "warn");
};

// Accept incoming
$("btn-accept").onclick = () => acceptCall();

// Decline incoming
$("btn-decline").onclick = () => {
  pendingOffer = null;
  signal("call-declined", {});
  setPhase("peer-present");
  log("Declined incoming call", "warn");
};

// Mic mute
$("btn-mic").onclick = () => {
  isMicMuted = !isMicMuted;
  applyMuteState();
  refreshMicBtn();
  log(isMicMuted ? "🔇 Mic muted" : "🎙 Mic unmuted", "info");
};

// Camera toggle — lazily acquires the camera on first use, and renegotiates
// the SDP mid-call if a video m-line doesn't exist yet. Camera and screen
// share both want the single video sender slot, so screen share wins while
// active (stop sharing first to use the camera).
$("btn-cam").onclick = () => toggleCamera();

async function toggleCamera() {
  if (isScreenSharing) {
    log("Stop screen share first to use the camera", "warn");
    return;
  }

  if (isCamOff) {
    // ── Turning camera ON ──────────────────────────────────────────────────
    if (!camStream) {
      const ok = await getCamStream();
      if (!ok) return;
    }
    const videoTrack = camStream.getVideoTracks()[0];
    videoTrack.enabled = true;

    await sendVideo(videoTrack, "camera");

    isCamOff = false;
    $("local-video").srcObject = camStream;
    $("local-ind").classList.add("live");
    $("cam-overlay").classList.remove("show");
    refreshCamBtn();
    log("📷 Camera on", "info");
  } else {
    // ── Turning camera OFF ─────────────────────────────────────────────────
    // Mute the track rather than stopping hardware/removing the m-line, so
    // turning it back on later is instant (no new permission prompt or SDP churn).
    isCamOff = true;
    camStream?.getVideoTracks().forEach((t) => (t.enabled = false));
    $("cam-overlay").classList.add("show");
    refreshCamBtn();
    log("📷 Camera off", "info");
  }
}

// Screen share
$("btn-share").onclick = () => {
  if (isScreenSharing) stopShare();
  else startShare();
};

// Sidebar AEC/NS/cam toggles
function wireToggle(chkId, rowId, label) {
  const chk = $(chkId),
    row = $(rowId);
  row.classList.toggle("on", chk.checked);
  row.addEventListener("click", () => {
    chk.checked = !chk.checked;
    row.classList.toggle("on", chk.checked);
    log(`${label}: ${chk.checked ? "on" : "off"}`, "info");
  });
}
wireToggle("chk-aec", "row-aec", "Echo Cancellation");
wireToggle("chk-ns", "row-ns", "Noise Suppression");

// Reflect the no-camera-by-default state immediately (camera is now only
// ever turned on via the call-control button, never pre-call)
$("cam-overlay").classList.add("show");
refreshCamBtn();

// Screen picker OS audio toggle
const audioRow = $("picker-audio-row");
audioRow.addEventListener("click", () => {
  const chk = $("chk-os-audio");
  chk.checked = !chk.checked;
  audioRow.classList.toggle("on", chk.checked);
});

// Screen picker legacy chromeMediaSource capture toggle
const pickerNativeFixRow = $("picker-native-fix-row");
pickerNativeFixRow.addEventListener("click", () => {
  const chk = $("chk-native-audio-fix");
  chk.checked = !chk.checked;
  pickerNativeFixRow.classList.toggle("on", chk.checked);
  log(`picker native fix: ${chk.checked ? "ON" : "OFF"}`, "info");
});

// Screen picker legacy chromeMediaSource capture toggle
const legacyRow = $("picker-legacy-row");
legacyRow.addEventListener("click", () => {
  const chk = $("chk-legacy-capture");
  chk.checked = !chk.checked;
  legacyRow.classList.toggle("on", chk.checked);
  log(
    `Legacy capture path: ${chk.checked ? "ON (mandatory chromeMediaSource)" : "OFF (getDisplayMedia loopback)"}`,
    "info",
  );
});

// Audio send mode radio group — read at share-start time in startShare()
document.querySelectorAll('input[name="audio-send-mode"]').forEach((radio) => {
  radio.addEventListener("change", () => {
    audioSendMode = radio.value;
    log(`Audio send mode: ${audioSendMode}`, "info");
  });
});

// Open chrome://webrtc-internals in its own Electron window — live SDP,
// per-track stats, and bitrate graphs, independent of anything this app logs.
$("btn-webrtc-internals").onclick = () => {
  window.electronAPI.openWebrtcInternals();
  log("Opened chrome://webrtc-internals in a new window", "info");
};

// ─── Init ─────────────────────────────────────────────────────────────────────
(async () => {
  const port = await window.electronAPI.getSignalingPort();
  const ips = await window.electronAPI.getLocalIPs();

  $("inp-server").value = `ws://localhost:${port}`;

  const ipList = $("ip-list");
  ipList.innerHTML = ips.length
    ? ips
        .map(
          (ip) => `
        <div class="ip-row" onclick="copyIP('ws://${ip.address}:${port}', event)">
          <code>ws://${ip.address}:${port}</code>
          <span class="copy-icon">📋</span>
        </div>`,
        )
        .join("")
    : '<span class="muted">No LAN interfaces found</span>';

  log("Ready — join a room on both PCs (same Room ID).", "info");
  log("Either PC can call. Either PC can share screen.", "info");

  // Seed device matrix lists early
  await updateDeviceLists();

  // Trick to prompt permissions immediately on load so labels are populated
  navigator.mediaDevices
    .getUserMedia({ audio: true })
    .then((stream) => {
      stream.getTracks().forEach((t) => t.stop());
      updateDeviceLists();
    })
    .catch(() =>
      log(
        "Please allow microphone permissions to populate input menus.",
        "warn",
      ),
    );

  log("Ready — join a room on both PCs (same Room ID).", "info");

  $("picker-native-fix-row").style.display = "flex";
})();

// Exposed globally for inline onclick
window.copyIP = (url, evt) => {
  navigator.clipboard.writeText(url).catch(() => {});
  const code = evt.currentTarget.querySelector("code");
  const orig = code.style.color;
  code.style.color = "#ffb84f";
  setTimeout(() => (code.style.color = orig), 500);
  log(`Copied: ${url}`, "ok");
};
