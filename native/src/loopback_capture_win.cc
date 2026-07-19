// Windows process-tree-exclusion loopback capture.
// Captures all system audio EXCEPT audio rendered by this app's own
// process tree (browser process + all renderer/GPU/audio-service children).
// Requires Windows 10 2004+ (build 19041+).

#include <napi.h>
#include <windows.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <audioclientactivationparams.h>
#include <mmreg.h>
#include <ksmedia.h>
#include <wrl/client.h>
#include <atomic>
#include <thread>
#include <vector>
#include <string>
#include <objidl.h>   // IAgileObject
#include "ring_buffer.h"
#include <chrono>
#include <memory>

using Microsoft::WRL::ComPtr;

// ─── Completion handler for ActivateAudioInterfaceAsync ─────────────────────
class ActivationCompletionHandler
    : public IActivateAudioInterfaceCompletionHandler
    , public IAgileObject {
public:
  ActivationCompletionHandler() : refCount(1) {
    completionEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  }
  ~ActivationCompletionHandler() {
    if (completionEvent) CloseHandle(completionEvent);
  }

  STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
    if (riid == __uuidof(IUnknown) || riid == __uuidof(IActivateAudioInterfaceCompletionHandler)) {
      *ppv = static_cast<IActivateAudioInterfaceCompletionHandler*>(this);
      AddRef();
      return S_OK;
    }
    if (riid == __uuidof(IAgileObject)) {
      // No methods to implement — this interface exists purely as a marker
      // telling COM the object is free-threaded/agile, which is required
      // for ActivateAudioInterfaceAsync to invoke the completion handler
      // across threads. Without this, activation fails with
      // E_ILLEGAL_METHOD_CALL before your device/format logic ever runs.
      *ppv = static_cast<IAgileObject*>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  STDMETHODIMP_(ULONG) AddRef() override { return InterlockedIncrement(&refCount); }
  STDMETHODIMP_(ULONG) Release() override {
    ULONG r = InterlockedDecrement(&refCount);
    if (r == 0) delete this;
    return r;
  }

  STDMETHODIMP ActivateCompleted(IActivateAudioInterfaceAsyncOperation* operation) override {
    HRESULT hrActivate = E_UNEXPECTED;
    IUnknown* punkAudioInterface = nullptr;
    operation->GetActivateResult(&hrActivate, &punkAudioInterface);
    result = hrActivate;
    if (SUCCEEDED(hrActivate) && punkAudioInterface) {
      punkAudioInterface->QueryInterface(IID_PPV_ARGS(audioClient.GetAddressOf()));
    }
    if (punkAudioInterface) punkAudioInterface->Release();
    SetEvent(completionEvent);
    return S_OK;
  }

  void WaitForCompletion() { WaitForSingleObject(completionEvent, INFINITE); }

  HRESULT result = E_FAIL;
  ComPtr<IAudioClient> audioClient;
  HANDLE completionEvent;
  volatile LONG refCount;
};
// ─── Capture state ────────────────────────────────────────────────────────────
struct CaptureState {
  std::atomic<bool> running{false};
  std::thread captureThread;
  std::thread pumpThread;
  ComPtr<IAudioClient> audioClient;
  ComPtr<IAudioCaptureClient> captureClient;
  HANDLE audioEvent = nullptr;
  WAVEFORMATEX format{};
  Napi::ThreadSafeFunction tsfn;
  std::unique_ptr<LockFreeRingBuffer> ring;
};

static CaptureState* g_capture = nullptr;

// ─── Init + start ─────────────────────────────────────────────────────────────
static HRESULT InitAndStartCapture(DWORD excludePid, std::string& stage) {
  stage = "blob alloc";
  AUDIOCLIENT_ACTIVATION_PARAMS activationParams = {};
  activationParams.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
  activationParams.ProcessLoopbackParams.ProcessLoopbackMode = PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE;
  activationParams.ProcessLoopbackParams.TargetProcessId = excludePid;

  PROPVARIANT activateParams;
  PropVariantInit(&activateParams);
  activateParams.vt = VT_BLOB;
  activateParams.blob.cbSize = sizeof(activationParams);
  activateParams.blob.pBlobData = (BYTE*)CoTaskMemAlloc(sizeof(activationParams));
  if (!activateParams.blob.pBlobData) return E_OUTOFMEMORY;
  memcpy(activateParams.blob.pBlobData, &activationParams, sizeof(activationParams));

  auto* handler = new ActivationCompletionHandler();
  IActivateAudioInterfaceAsyncOperation* asyncOp = nullptr;

  stage = "ActivateAudioInterfaceAsync (sync call)";
  HRESULT hr = ActivateAudioInterfaceAsync(
      VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
      __uuidof(IAudioClient),
      &activateParams,
      handler,
      &asyncOp);

  PropVariantClear(&activateParams);

  if (FAILED(hr)) {
    handler->Release();
    if (asyncOp) asyncOp->Release();
    return hr;
  }

  stage = "waiting for ActivateCompleted callback";
  handler->WaitForCompletion();
  if (asyncOp) asyncOp->Release();

  stage = "GetActivateResult / QueryInterface(IAudioClient)";
  if (FAILED(handler->result) || !handler->audioClient) {
    HRESULT r = FAILED(handler->result) ? handler->result : E_FAIL;
    handler->Release();
    return r;
  }

  g_capture->audioClient = handler->audioClient;
  handler->Release();

  WAVEFORMATEXTENSIBLE wfext = {};
  wfext.Format.wFormatTag      = WAVE_FORMAT_EXTENSIBLE;
  wfext.Format.nChannels       = 2;
  wfext.Format.nSamplesPerSec  = 48000;
  wfext.Format.wBitsPerSample  = 32;
  wfext.Format.nBlockAlign     = wfext.Format.nChannels * wfext.Format.wBitsPerSample / 8;
  wfext.Format.nAvgBytesPerSec = wfext.Format.nSamplesPerSec * wfext.Format.nBlockAlign;
  wfext.Format.cbSize          = sizeof(WAVEFORMATEXTENSIBLE) - sizeof(WAVEFORMATEX);
  wfext.Samples.wValidBitsPerSample = 32;
  wfext.dwChannelMask          = SPEAKER_FRONT_LEFT | SPEAKER_FRONT_RIGHT;
  wfext.SubFormat              = KSDATAFORMAT_SUBTYPE_IEEE_FLOAT;

  stage = "IAudioClient::Initialize";
  hr = g_capture->audioClient->Initialize(
      AUDCLNT_SHAREMODE_SHARED,
      AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
      200000, 0, (WAVEFORMATEX*)&wfext, nullptr);
  if (FAILED(hr)) return hr;

  g_capture->format = wfext.Format;

  // ~2 seconds of headroom at this format — generous enough that the pump
  // thread would have to be badly stalled before anything drops, but still
  // a hard cap so memory can never grow unbounded.
  size_t ringCapacity = (size_t)wfext.Format.nAvgBytesPerSec * 2;
  g_capture->ring = std::make_unique<LockFreeRingBuffer>(ringCapacity);

  stage = "SetEventHandle";
  g_capture->audioEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
  hr = g_capture->audioClient->SetEventHandle(g_capture->audioEvent);
  if (FAILED(hr)) return hr;

  stage = "GetService(IAudioCaptureClient)";
  hr = g_capture->audioClient->GetService(IID_PPV_ARGS(g_capture->captureClient.GetAddressOf()));
  if (FAILED(hr)) return hr;

  stage = "IAudioClient::Start";
  return g_capture->audioClient->Start();
}

static void CaptureThreadProc() {
  CoInitializeEx(nullptr, COINIT_MULTITHREADED);

  while (g_capture->running) {
    DWORD wait = WaitForSingleObject(g_capture->audioEvent, 2000);
    if (!g_capture->running) break;
    if (wait != WAIT_OBJECT_0) continue;

    UINT32 packetLength = 0;
    HRESULT hr = g_capture->captureClient->GetNextPacketSize(&packetLength);

    while (SUCCEEDED(hr) && packetLength > 0 && g_capture->running) {
      BYTE* data = nullptr;
      UINT32 numFrames = 0;
      DWORD flags = 0;

      hr = g_capture->captureClient->GetBuffer(&data, &numFrames, &flags, nullptr, nullptr);
      if (FAILED(hr)) break;

      size_t byteCount = (size_t)numFrames * g_capture->format.nBlockAlign;

      // Real-time-safe: no allocation, no blocking on Node — just a bounded
      // lock-free write. If the pump thread is behind, this packet is
      // dropped rather than stalling WASAPI's own capture buffer.
      if (flags & AUDCLNT_BUFFERFLAGS_SILENT) {
        static thread_local std::vector<uint8_t> silence; // reused, not reallocated per call
        if (silence.size() < byteCount) silence.resize(byteCount, 0);
        g_capture->ring->Write(silence.data(), byteCount);
      } else if (data) {
        g_capture->ring->Write(data, byteCount);
      }

      g_capture->captureClient->ReleaseBuffer(numFrames);
      hr = g_capture->captureClient->GetNextPacketSize(&packetLength);
    }
  }

  CoUninitialize();
}

static void PumpThreadProc() {
  std::vector<uint8_t> scratch;
  auto lastDropLog = std::chrono::steady_clock::now();

  while (g_capture->running) {
    std::this_thread::sleep_for(std::chrono::milliseconds(10));

    size_t got = g_capture->ring->Read(scratch, 64 * 1024);
    if (got > 0) {
      auto* copy = new std::vector<uint8_t>(scratch.begin(), scratch.begin() + got);
      napi_status status = g_capture->tsfn.NonBlockingCall(copy,
          [](Napi::Env env, Napi::Function jsCallback, std::vector<uint8_t>* buf) {
            Napi::Buffer<uint8_t> nodeBuf = Napi::Buffer<uint8_t>::Copy(env, buf->data(), buf->size());
            jsCallback.Call({ nodeBuf });
            delete buf;
          });
      if (status != napi_ok) delete copy; // JS side behind — drop, don't pile up
    }

    auto now = std::chrono::steady_clock::now();
    if (now - lastDropLog > std::chrono::seconds(5)) {
      size_t dropped = g_capture->ring->DroppedBytesAndReset();
      if (dropped > 0) {
        fprintf(stderr, "[loopback-capture] dropped %zu bytes in last 5s (consumer behind)\n", dropped);
      }
      lastDropLog = now;
    }
  }
}

// ─── N-API exports ─────────────────────────────────────────────────────────────
Napi::Value Start(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (g_capture && g_capture->running) {
    Napi::Error::New(env, "Capture already running").ThrowAsJavaScriptException();
    return env.Null();
  }
  if (info.Length() < 2 || !info[0].IsNumber() || !info[1].IsFunction()) {
    Napi::TypeError::New(env, "Expected (pid: number, onChunk: function)").ThrowAsJavaScriptException();
    return env.Null();
  }

  // Electron's main-process thread may already have COM initialized (often
  // STA, for other Windows UI APIs). RPC_E_CHANGED_MODE just means "already
  // initialized in a different mode" — that's fine, not a real failure.
  HRESULT coInitHr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
  if (FAILED(coInitHr) && coInitHr != RPC_E_CHANGED_MODE) {
    char buf[128];
    snprintf(buf, sizeof(buf), "CoInitializeEx failed, hr=0x%08lX", coInitHr);
    Napi::Error::New(env, buf).ThrowAsJavaScriptException();
    return env.Null();
  }

  DWORD pid = (DWORD)info[0].As<Napi::Number>().Uint32Value();
  Napi::Function callback = info[1].As<Napi::Function>();

  g_capture = new CaptureState();
  g_capture->tsfn = Napi::ThreadSafeFunction::New(env, callback, "LoopbackAudioChunk", /*maxQueueSize=*/ 8, /*initialThreadCount=*/ 1);

  std::string stage = "not started";
  HRESULT hr = InitAndStartCapture(pid, stage);
  if (FAILED(hr)) {
    g_capture->tsfn.Release();
    delete g_capture;
    g_capture = nullptr;
    char buf[256];
    snprintf(buf, sizeof(buf), "Failed at stage [%s], hr=0x%08lX", stage.c_str(), (unsigned long)hr);
    Napi::Error::New(env, buf).ThrowAsJavaScriptException();
    return env.Null();
  }

  g_capture->running = true;
  g_capture->captureThread = std::thread(CaptureThreadProc);
  g_capture->pumpThread = std::thread(PumpThreadProc);
  return Napi::Boolean::New(env, true);
}

Napi::Value Stop(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (!g_capture) return Napi::Boolean::New(env, false);

  g_capture->running = false;
  if (g_capture->audioEvent) SetEvent(g_capture->audioEvent);
  if (g_capture->captureThread.joinable()) g_capture->captureThread.join();
  if (g_capture->pumpThread.joinable()) g_capture->pumpThread.join();
  if (g_capture->audioClient) g_capture->audioClient->Stop();
  g_capture->tsfn.Release();
  if (g_capture->audioEvent) CloseHandle(g_capture->audioEvent);

  delete g_capture;
  g_capture = nullptr;
  return Napi::Boolean::New(env, true);
}

Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("start", Napi::Function::New(env, Start));
  exports.Set("stop",  Napi::Function::New(env, Stop));
  return exports;
}

NODE_API_MODULE(loopback_capture, Init)