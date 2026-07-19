// Runs inside an Electron UtilityProcess — a separate OS process from main.
// If the native addon crashes here, only THIS process dies; main and the
// rest of the app keep running.
const loopbackCaptureBinding = require("../native/");

process.parentPort.on("message", (e) => {
  const msg = e.data;

  if (msg.type === "start") {
    try {
      const result = loopbackCaptureBinding.start(msg.pids, (chunk) => {
        const ab = chunk.buffer.slice(
          chunk.byteOffset,
          chunk.byteOffset + chunk.byteLength,
        );
        process.parentPort.postMessage({ type: "chunk", buffer: ab }, [ab]);
      });
      process.parentPort.postMessage({ type: "started", result });
    } catch (err) {
      process.parentPort.postMessage({ type: "error", message: err.message });
    }
  } else if (msg.type === "stop") {
    try {
      loopbackCaptureBinding.stop();
      process.parentPort.postMessage({ type: "stopped" });
      process.exit(0);
    } catch (err) {
      process.parentPort.postMessage({ type: "error", message: err.message });
    }
  }
});

process.on("uncaughtException", (err) => {
  try {
    process.parentPort.postMessage({
      type: "error",
      message: `uncaught: ${err.message}`,
    });
  } catch {}
  process.exit(1);
});
