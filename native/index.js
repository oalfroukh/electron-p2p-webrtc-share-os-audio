const os = require("os");

let binding = null;

function loadBinding() {
  if (binding) return binding;
  if (process.platform === "win32" || process.platform === "darwin") {
    binding = require("bindings")("loopback_capture");
  } else {
    throw new Error("Unsupported platform");
  }
  return binding;
}

// Pure metadata check — safe to call from main at any time, never touches
// the compiled addon.
function isNativeLoopbackCaptureSupported() {
  if (process.platform === "win32") {
    // Process-loopback capture requires Windows 10 2004+ (build 19041+).
    const build = parseInt(os.release().split(".")[2] || "0", 10);
    return build >= 19041;
  }
  if (process.platform === "darwin") {
    // Core Audio Process Taps require macOS 14.4+. Darwin kernel 23.4 maps
    // to macOS 14.4 — approximate, but good enough as a pre-flight check;
    const [major, minor] = os.release().split(".").map(Number);
    return major > 23 || (major === 23 && minor >= 4);
  }
  return false;
}

module.exports = {
  isNativeLoopbackCaptureSupported,
  // pids: array of every relevant Electron process ID to exclude.
  // Windows only needs the ROOT pid (tree-exclusion handles descendants automatically);
  // macOS has no tree semantics, so it needs the FULL list.
  start: (pids, onChunk) =>
    loadBinding().start(process.platform === "win32" ? pids[0] : pids, onChunk), // returns { sampleRate, channels, warning? }
  stop: () => (binding ? binding.stop() : false),
};
