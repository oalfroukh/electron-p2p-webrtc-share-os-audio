// macOS process-loopback capture using Core Audio Taps (macOS 14.4+).
// Captures system audio while excluding a set of this app's own PIDs —
// the macOS analog of Windows' PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE,
// EXCEPT this API has no tree semantics: every relevant PID (main + all
// renderer/GPU/utility helpers) must be listed explicitly by the caller.
//
// REQUIREMENTS / KNOWN GOTCHAS — read before debugging:
// 1. macOS 14.4+ only. Feature-detected via @available; fails gracefully
//    on older systems.
// 2. Info.plist MUST contain NSAudioCaptureUsageDescription, or
//    AudioHardwareCreateProcessTap fails and no TCC prompt ever appears.
// 3. The app must be code-signed (ad-hoc signing is normally enough for
//    local dev/testing).
// 4. The aggregate device MUST have a real physical device as its main
//    sub-device. A tap-only aggregate with an empty sub-device list
//    silently captures zero samples — this is the single most commonly
//    reported gotcha with this API.
// 5. The tap's actual sample rate / channel count are whatever the
//    hardware's mix format is — NOT guaranteed to be 48kHz/stereo like
//    the Windows side. See the integration notes after this file for
//    why that matters and what still needs handling on the JS side.

#import <Foundation/Foundation.h>
#import <CoreAudio/CoreAudio.h>
#import <CoreAudio/AudioHardwareBase.h>
#import <CoreAudio/AudioHardwareTapping.h>
#import <CoreAudio/CATapDescription.h>
#import <AudioToolbox/AudioToolbox.h>
#include <napi.h>
#include <atomic>
#include <vector>
#include <string>

static AudioObjectID g_tapID = kAudioObjectUnknown;
static AudioObjectID g_aggregateDeviceID = kAudioObjectUnknown;
static AudioDeviceIOProcID g_ioProcID = nullptr;
static Napi::ThreadSafeFunction g_tsfn;
static std::atomic<bool> g_running{false};

static AudioObjectID TranslatePidToAudioObject(pid_t pid) {
  AudioObjectID processObjectID = kAudioObjectUnknown;
  AudioObjectPropertyAddress address = {
      kAudioHardwarePropertyTranslatePIDToProcessObject,
      kAudioObjectPropertyScopeGlobal,
      kAudioObjectPropertyElementMain
  };
  UInt32 dataSize = sizeof(AudioObjectID);
  pid_t pidCopy = pid;
  OSStatus status = AudioObjectGetPropertyData(
      kAudioObjectSystemObject, &address, sizeof(pidCopy), &pidCopy,
      &dataSize, &processObjectID);
  return (status == noErr) ? processObjectID : kAudioObjectUnknown;
}

static CFStringRef CopyDefaultOutputDeviceUID() {
  AudioObjectID defaultDevice = kAudioObjectUnknown;
  AudioObjectPropertyAddress address = {
      kAudioHardwarePropertyDefaultOutputDevice,
      kAudioObjectPropertyScopeGlobal,
      kAudioObjectPropertyElementMain
  };
  UInt32 size = sizeof(defaultDevice);
  OSStatus status = AudioObjectGetPropertyData(
      kAudioObjectSystemObject, &address, 0, nullptr, &size, &defaultDevice);
  if (status != noErr || defaultDevice == kAudioObjectUnknown) return nullptr;

  CFStringRef uid = nullptr;
  AudioObjectPropertyAddress uidAddress = {
      kAudioDevicePropertyDeviceUID,
      kAudioObjectPropertyScopeGlobal,
      kAudioObjectPropertyElementMain
  };
  size = sizeof(uid);
  status = AudioObjectGetPropertyData(defaultDevice, &uidAddress, 0, nullptr, &size, &uid);
  return (status == noErr) ? uid : nullptr;
}

static bool StartCapture(const std::vector<pid_t>& excludePids, double& outSampleRate,
                          UInt32& outChannels, std::string& errorOut) {
  @autoreleasepool {
    if (@available(macOS 14.4, *)) {
      NSMutableArray<NSNumber*> *excludeList = [NSMutableArray array];
      for (pid_t pid : excludePids) {
        AudioObjectID obj = TranslatePidToAudioObject(pid);
        if (obj != kAudioObjectUnknown) [excludeList addObject:@(obj)];
      }
      if (excludeList.count == 0) {
        errorOut = "could not translate any own PIDs to audio process objects — "
                   "capturing WITHOUT exclusion, echo will NOT be fixed this run";
        // proceed anyway rather than hard-fail, but caller should surface this warning
      }

      CATapDescription *tapDesc =
          [[CATapDescription alloc] initStereoGlobalTapButExcludeProcesses:excludeList];
      tapDesc.name = @"electron-p2p-webrtc-os-audio-tap";
      tapDesc.UUID = [NSUUID UUID];
      tapDesc.privateTap = YES;
      tapDesc.muteBehavior = CATapUnmuted;
      // Do NOT set tapDesc.exclusive — the exclude-processes initializer
      // already sets the correct direction. Overriding it inverts the
      // semantic to "only capture these processes."

      OSStatus status = AudioHardwareCreateProcessTap(tapDesc, &g_tapID);
      if (status != noErr) {
        errorOut = "AudioHardwareCreateProcessTap failed, OSStatus=" + std::to_string(status) +
                   " (check Info.plist NSAudioCaptureUsageDescription, code signing, "
                   "System Settings > Privacy > System Audio Recording)";
        return false;
      }

      NSString *tapUID = [tapDesc.UUID UUIDString];

      CFStringRef defaultOutputUID = CopyDefaultOutputDeviceUID();
      if (!defaultOutputUID) {
        errorOut = "could not resolve default output device UID for aggregate device";
        AudioHardwareDestroyProcessTap(g_tapID);
        g_tapID = kAudioObjectUnknown;
        return false;
      }

      NSString *aggUID = [[NSUUID UUID] UUIDString];
      NSDictionary *subDeviceDict = @{ @kAudioSubDeviceUIDKey: (__bridge NSString*)defaultOutputUID };
      NSDictionary *tapDict = @{ @kAudioSubTapUIDKey: tapUID };

      NSDictionary *aggregateDict = @{
        @kAudioAggregateDeviceNameKey: @"electron-p2p-webrtc-os-audio-agg",
        @kAudioAggregateDeviceUIDKey: aggUID,
        @kAudioAggregateDeviceIsPrivateKey: @YES,
        @kAudioAggregateDeviceMainSubDeviceKey: (__bridge NSString*)defaultOutputUID,
        @kAudioAggregateDeviceSubDeviceListKey: @[ subDeviceDict ],
        @kAudioAggregateDeviceTapListKey: @[ tapDict ],
        @kAudioAggregateDeviceTapAutoStartKey: @YES,
      };
      CFRelease(defaultOutputUID);

      status = AudioHardwareCreateAggregateDevice((__bridge CFDictionaryRef)aggregateDict, &g_aggregateDeviceID);
      if (status != noErr) {
        errorOut = "AudioHardwareCreateAggregateDevice failed, OSStatus=" + std::to_string(status);
        AudioHardwareDestroyProcessTap(g_tapID);
        g_tapID = kAudioObjectUnknown;
        return false;
      }

      AudioStreamBasicDescription tapFormat;
      UInt32 formatSize = sizeof(tapFormat);
      AudioObjectPropertyAddress formatAddress = {
          kAudioTapPropertyFormat, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain
      };
      status = AudioObjectGetPropertyData(g_tapID, &formatAddress, 0, nullptr, &formatSize, &tapFormat);
      if (status != noErr) {
        errorOut = "could not read kAudioTapPropertyFormat, OSStatus=" + std::to_string(status);
        AudioHardwareDestroyAggregateDevice(g_aggregateDeviceID);
        AudioHardwareDestroyProcessTap(g_tapID);
        g_aggregateDeviceID = kAudioObjectUnknown;
        g_tapID = kAudioObjectUnknown;
        return false;
      }
      outSampleRate = tapFormat.mSampleRate;
      outChannels   = tapFormat.mChannelsPerFrame;
      bool isFloat  = (tapFormat.mFormatFlags & kAudioFormatFlagIsFloat) != 0;
      if (!isFloat) {
        errorOut = "tap format is not float32 PCM — JS-side chunk parsing assumes float32; "
                   "conversion needed (see integration notes)";
        // Not fatal here — surfaced as a warning so you can decide whether to proceed.
      }

      status = AudioDeviceCreateIOProcIDWithBlock(
          &g_ioProcID, g_aggregateDeviceID, nullptr,
          ^(const AudioTimeStamp *inNow,
            const AudioBufferList *inInputData,
            const AudioTimeStamp *inInputTime,
            AudioBufferList *outOutputData,
            const AudioTimeStamp *inOutputTime) {
            if (!g_running.load()) return;
            for (UInt32 i = 0; i < inInputData->mNumberBuffers; i++) {
              const AudioBuffer &buf = inInputData->mBuffers[i];
              if (buf.mData == nullptr || buf.mDataByteSize == 0) continue;
              auto *copy = new std::vector<uint8_t>(buf.mDataByteSize);
              memcpy(copy->data(), buf.mData, buf.mDataByteSize);
              g_tsfn.BlockingCall(copy, [](Napi::Env env, Napi::Function jsCallback, std::vector<uint8_t>* b) {
                Napi::Buffer<uint8_t> nodeBuf = Napi::Buffer<uint8_t>::Copy(env, b->data(), b->size());
                jsCallback.Call({ nodeBuf });
                delete b;
              });
            }
          });
      if (status != noErr) {
        errorOut = "AudioDeviceCreateIOProcIDWithBlock failed, OSStatus=" + std::to_string(status);
        AudioHardwareDestroyAggregateDevice(g_aggregateDeviceID);
        AudioHardwareDestroyProcessTap(g_tapID);
        g_aggregateDeviceID = kAudioObjectUnknown;
        g_tapID = kAudioObjectUnknown;
        return false;
      }

      status = AudioDeviceStart(g_aggregateDeviceID, g_ioProcID);
      if (status != noErr) {
        errorOut = "AudioDeviceStart failed, OSStatus=" + std::to_string(status);
        AudioDeviceDestroyIOProcID(g_aggregateDeviceID, g_ioProcID);
        AudioHardwareDestroyAggregateDevice(g_aggregateDeviceID);
        AudioHardwareDestroyProcessTap(g_tapID);
        g_ioProcID = nullptr;
        g_aggregateDeviceID = kAudioObjectUnknown;
        g_tapID = kAudioObjectUnknown;
        return false;
      }

      g_running = true;
      return true;
    } else {
      errorOut = "requires macOS 14.4 or later";
      return false;
    }
  }
}

static void StopCapture() {
  @autoreleasepool {
    g_running = false;
    if (g_aggregateDeviceID != kAudioObjectUnknown && g_ioProcID) {
      AudioDeviceStop(g_aggregateDeviceID, g_ioProcID);
      AudioDeviceDestroyIOProcID(g_aggregateDeviceID, g_ioProcID);
      g_ioProcID = nullptr;
    }
    if (g_aggregateDeviceID != kAudioObjectUnknown) {
      AudioHardwareDestroyAggregateDevice(g_aggregateDeviceID);
      g_aggregateDeviceID = kAudioObjectUnknown;
    }
    if (g_tapID != kAudioObjectUnknown) {
      AudioHardwareDestroyProcessTap(g_tapID);
      g_tapID = kAudioObjectUnknown;
    }
  }
}

Napi::Value Start(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (g_running) {
    Napi::Error::New(env, "Capture already running").ThrowAsJavaScriptException();
    return env.Null();
  }
  if (info.Length() < 2 || !info[0].IsArray() || !info[1].IsFunction()) {
    Napi::TypeError::New(env, "Expected (pids: number[], onChunk: function)").ThrowAsJavaScriptException();
    return env.Null();
  }

  Napi::Array pidArray = info[0].As<Napi::Array>();
  std::vector<pid_t> pids;
  for (uint32_t i = 0; i < pidArray.Length(); i++) {
    pids.push_back((pid_t)pidArray.Get(i).As<Napi::Number>().Int32Value());
  }
  Napi::Function callback = info[1].As<Napi::Function>();
  g_tsfn = Napi::ThreadSafeFunction::New(env, callback, "MacLoopbackAudioChunk", 0, 1);

  double sampleRate = 0;
  UInt32 channels = 0;
  std::string error;
  if (!StartCapture(pids, sampleRate, channels, error)) {
    g_tsfn.Release();
    Napi::Error::New(env, error).ThrowAsJavaScriptException();
    return env.Null();
  }

  Napi::Object result = Napi::Object::New(env);
  result.Set("sampleRate", Napi::Number::New(env, sampleRate));
  result.Set("channels", Napi::Number::New(env, channels));
  if (!error.empty()) result.Set("warning", Napi::String::New(env, error));
  return result;
}

Napi::Value Stop(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  StopCapture();
  g_tsfn.Release();
  return Napi::Boolean::New(env, true);
}

Napi::Object InitMac(Napi::Env env, Napi::Object exports) {
  exports.Set("start", Napi::Function::New(env, Start));
  exports.Set("stop",  Napi::Function::New(env, Stop));
  return exports;
}

NODE_API_MODULE(loopback_capture, InitMac)