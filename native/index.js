let binding = null;

function load() {
  if (binding) return binding;
  if (process.platform === "win32" || process.platform === "darwin") {
    binding = require("./build/Release/loopback_capture.node"); // only reached inside the utility process
  } else {
    throw new Error("Unsupported platform");
  }
  return binding;
}

module.exports = {
  // pids: array of every relevant Electron process ID to exclude.
  // Windows only needs the ROOT pid (tree-exclusion handles descendants automatically);
  // macOS has no tree semantics, so it needs the FULL list.
  start: (pids, onChunk) =>
    load().start(process.platform === "win32" ? pids[0] : pids, onChunk), // returns { sampleRate, channels, warning? }
  stop: () => (binding ? binding.stop() : false),
};
