const {
  app,
  BrowserWindow,
  ipcMain,
  desktopCapturer,
  session,
  utilityProcess,
} = require("electron");
const path = require("path");
const os = require("os");
const WebSocket = require("ws");
const { v4: uuidv4 } = require("uuid");
const {
  isNativeLoopbackCaptureSupported,
} = require("./utils/platform-support");

let captureWorker = null;
let nativeCaptureActive = false;

function spawnCaptureWorker() {
  const workerPath = path.join(__dirname, "workers", "capture-worker.js");
  const child = utilityProcess.fork(workerPath, [], {
    serviceName: "os-audio-capture",
    stdio: "pipe", // surfaces worker's console output through main for debugging
  });

  child.stdout?.on("data", (d) =>
    console.log("[capture-worker]", d.toString()),
  );
  child.stderr?.on("data", (d) =>
    console.error("[capture-worker]", d.toString()),
  );

  child.on("exit", (code) => {
    console.warn(`[capture-worker] exited unexpectedly, code=${code}`);
    captureWorker = null;
    nativeCaptureActive = false;
  });

  child.on("message", (msg) => {
    if (msg.type === "chunk" && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(
        "native-os-audio-chunk",
        Buffer.from(msg.buffer),
      );
    } else {
      console.log("Received unexpected message from capture worker:", msg);
    }
  });

  return child;
}

ipcMain.handle("start-native-os-audio-capture", () => {
  console.log("Starting native OS audio capture...");
  if (!isNativeLoopbackCaptureSupported()) {
    return { ok: false, reason: "unsupported-platform-or-build" };
  }
  // Always start clean. Silently reusing a stale "already active" capture
  // is exactly what let a second share's session run alongside an
  // un-stopped first session's chunk delivery.
  if (nativeCaptureActive && captureWorker) {
    captureWorker.postMessage({ type: "stop" });
    nativeCaptureActive = false;
  }
  if (!captureWorker) {
    captureWorker = spawnCaptureWorker();
  }
  // On macOS this list MUST include every helper process (renderer, GPU,
  // utility) — CATapDescription excludes only the literal PIDs given, with
  // no tree semantics like Windows. app.getAppMetrics() gives exactly that.
  const allPids = [process.pid, ...app.getAppMetrics().map((m) => m.pid)];
  const uniquePids = [...new Set(allPids)];

  return new Promise((resolve) => {
    const onMessage = (msg) => {
      if (msg.type === "started") {
        captureWorker.off("message", onMessage);
        nativeCaptureActive = true;
        const r = msg.result || {};
        resolve({
          ok: true,
          sampleRate: r.sampleRate || 48000,
          channels: r.channels || 2,
          bitsPerSample: 32,
          warning: r.warning,
        });
      } else if (msg.type === "error") {
        captureWorker.off("message", onMessage);
        resolve({ ok: false, reason: msg.message });
      }
    };
    captureWorker.on("message", onMessage);
    captureWorker.postMessage({ type: "start", pids: uniquePids });
  });
});

ipcMain.handle("stop-native-os-audio-capture", () => {
  console.log("Stopping native OS audio capture...");
  if (captureWorker && nativeCaptureActive) {
    captureWorker.postMessage({ type: "stop" });
    nativeCaptureActive = false;
  }
  return true;
});

// Safety: make sure native capture doesn't outlive the window/app
app.on("before-quit", () => {
  if (captureWorker) {
    try {
      captureWorker.postMessage({ type: "stop" });
    } catch {}
    try {
      captureWorker.kill();
    } catch {}
    captureWorker = null;
    nativeCaptureActive = false;
  }
});

// ─── Local IP helper ─────────────────────────────────────────────────────────
function getLocalIPs() {
  const ifaces = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name]) {
      if (iface.family === "IPv4" && !iface.internal) {
        ips.push({ name, address: iface.address });
      }
    }
  }
  return ips;
}

let mainWindow;
let signalingServer = null;
const signalingPort = 8765;

// ─── Embedded WebSocket Signaling Server ─────────────────────────────────────
// Rooms hold exactly 2 peers. All message types except 'join' are blindly
// relayed to the other peer — offer, answer, ice, call-end, call-declined, etc.
function startSignalingServer() {
  const wss = new WebSocket.Server({ port: signalingPort });
  const rooms = {};

  wss.on("connection", (ws) => {
    ws.id = uuidv4();

    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }

      const { type, room, payload } = msg;

      if (type === "join") {
        if (!rooms[room]) rooms[room] = [];
        const peers = rooms[room];

        if (peers.length >= 2) {
          ws.send(
            JSON.stringify({
              type: "error",
              message: "Room full (max 2 peers)",
            }),
          );
          return;
        }

        peers.push(ws);
        ws.room = room;
        // peerIndex 0 = first to join, 1 = second — used only so we know who
        // to notify with 'peer-joined'. No capability difference.
        ws.peerIndex = peers.length - 1;

        ws.send(
          JSON.stringify({
            type: "joined",
            peerIndex: ws.peerIndex,
            peerCount: peers.length,
          }),
        );

        if (peers.length === 2) {
          // Tell the first joiner that a second peer arrived
          peers[0].send(JSON.stringify({ type: "peer-joined" }));
        }
        return;
      }

      // Relay everything else to the other peer
      if (ws.room && rooms[ws.room]) {
        rooms[ws.room].forEach((p) => {
          if (p !== ws && p.readyState === WebSocket.OPEN) {
            p.send(JSON.stringify({ type, payload }));
          }
        });
      }
    });

    ws.on("close", () => {
      if (ws.room && rooms[ws.room]) {
        rooms[ws.room] = rooms[ws.room].filter((p) => p !== ws);
        rooms[ws.room].forEach((p) => {
          if (p.readyState === WebSocket.OPEN)
            p.send(JSON.stringify({ type: "peer-left" }));
        });
        if (rooms[ws.room].length === 0) delete rooms[ws.room];
      }
    });
  });

  signalingServer = wss;
  console.log(`[Signaling] ws://localhost:${signalingPort}`);
}

// ─── Electron Window ──────────────────────────────────────────────────────────
function createWindow() {
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) =>
    cb(true),
  );
  session.defaultSession.setPermissionCheckHandler(() => true);

  mainWindow = new BrowserWindow({
    width: 1080,
    height: 760,
    minWidth: 860,
    minHeight: 600,
    backgroundColor: "#080810",
    titleBarStyle: "hiddenInset",
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, "preload.js"),
    },
  });

  // Only intercept getDisplayMedia() when OS audio is requested.
  // The renderer calls `prepare-display-media` IPC first with the chosen sourceId,
  // then immediately calls getDisplayMedia(). We resolve with that exact source
  // + loopback audio so the user's selection is honoured.
  let pendingSourceId = null;

  mainWindow.webContents.session.setDisplayMediaRequestHandler(
    async (_req, cb) => {
      const sources = await desktopCapturer.getSources({
        types: ["screen", "window"],
      });
      const chosen = pendingSourceId
        ? (sources.find((s) => s.id === pendingSourceId) ?? sources[0])
        : sources[0];
      pendingSourceId = null;
      cb({ video: chosen, audio: "loopback" });
    },
  );

  // Renderer registers its chosen source ID just before calling getDisplayMedia()
  ipcMain.removeHandler("prepare-display-media");
  ipcMain.handle("prepare-display-media", (_evt, sourceId) => {
    pendingSourceId = sourceId;
  });

  mainWindow.loadFile(path.join(__dirname, "index.html"));
}

// ─── IPC handlers ─────────────────────────────────────────────────────────────
ipcMain.handle("get-desktop-sources", async () => {
  const sources = await desktopCapturer.getSources({
    types: ["screen", "window"],
    thumbnailSize: { width: 320, height: 180 },
  });
  return sources.map((s) => ({
    id: s.id,
    name: s.name,
    thumbnail: s.thumbnail.toDataURL(),
  }));
});

ipcMain.handle("get-signaling-port", () => signalingPort);
ipcMain.handle("get-local-ips", () => getLocalIPs());

// Opens chrome://webrtc-internals in its own window — separate BrowserWindow
// so it keeps running/updating independent of the main app window, useful for
// watching live SDP/stats side-by-side during a test call.
let internalsWindow = null;
ipcMain.handle("open-webrtc-internals", () => {
  if (internalsWindow && !internalsWindow.isDestroyed()) {
    internalsWindow.focus();
    return true;
  }
  internalsWindow = new BrowserWindow({
    width: 1000,
    height: 720,
    title: "chrome://webrtc-internals",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  internalsWindow.loadURL("chrome://webrtc-internals");
  internalsWindow.on("closed", () => {
    internalsWindow = null;
  });
  return true;
});

// ─── App lifecycle ────────────────────────────────────────────────────────────
app.whenReady().then(() => {
  startSignalingServer();
  createWindow();
});

app.on("window-all-closed", () => {
  if (signalingServer) signalingServer.close();
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
