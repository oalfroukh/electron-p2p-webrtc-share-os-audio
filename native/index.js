const platform = process.platform;
const supported = platform === "win32" || platform === "darwin";

let binding = null;
if (supported) {
  try {
    binding = require("./build/Release/loopback_capture.node");
  } catch (e) {
    console.error("[loopback-capture] failed to load native addon:", e.message);
  }
}

module.exports = {
  isSupported: () => supported && binding !== null,
  platform,
  // pids: array of every relevant Electron process ID to exclude.
  // Windows only needs the ROOT pid (tree-exclusion handles descendants
  // automatically); macOS has no tree semantics, so it needs the FULL list.
  start: (pids, onChunk) => {
    if (!binding)
      throw new Error(
        "Native loopback capture not available on this platform/build",
      );
    if (platform === "win32") {
      return binding.start(pids[0], onChunk);
    }
    return binding.start(pids, onChunk); // returns { sampleRate, channels, warning? }
  },
  stop: () => (binding ? binding.stop() : false),
};
