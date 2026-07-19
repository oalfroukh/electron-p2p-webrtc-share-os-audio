const os = require("os");

// Pure metadata — no native module loaded here, safe to call from main
// at any time without touching the compiled addon.
function isNativeLoopbackCaptureSupported() {
  if (process.platform === "win32") {
    // Process-loopback capture requires Windows 10 2004+ (build 19041+).
    const build = parseInt(os.release().split(".")[2] || "0", 10);
    return build >= 19041;
  }
  if (process.platform === "darwin") {
    // Core Audio Process Taps require macOS 14.4+. Darwin kernel 23.4 maps
    // to macOS 14.4 — approximate, but good enough as a pre-flight check;
    // the real authority is the @available() check inside the native addon.
    const [major, minor] = os.release().split(".").map(Number);
    return major > 23 || (major === 23 && minor >= 4);
  }
  return false;
}

module.exports = { isNativeLoopbackCaptureSupported };
