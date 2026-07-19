const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("electronAPI", {
  getDesktopSources: () => ipcRenderer.invoke("get-desktop-sources"),
  getSignalingPort: () => ipcRenderer.invoke("get-signaling-port"),
  getLocalIPs: () => ipcRenderer.invoke("get-local-ips"),
  prepareDisplayMedia: (sourceId) =>
    ipcRenderer.invoke("prepare-display-media", sourceId),
  openWebrtcInternals: () => ipcRenderer.invoke("open-webrtc-internals"),

  getPlatform: () => process.platform,

  startNativeOsAudioCapture: () =>
    ipcRenderer.invoke("start-native-os-audio-capture"),
  stopNativeOsAudioCapture: () =>
    ipcRenderer.invoke("stop-native-os-audio-capture"),
  onNativeOsAudioChunk: (cb) => {
    const listener = (_evt, chunk) => cb(chunk);
    ipcRenderer.on("native-os-audio-chunk", listener);
    return () => ipcRenderer.removeListener("native-os-audio-chunk", listener);
  },
});
