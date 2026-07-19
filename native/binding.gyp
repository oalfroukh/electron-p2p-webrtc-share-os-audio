{
  "targets": [
    {
      "target_name": "loopback_capture",
      "sources": [],
      "include_dirs": [ "<!@(node -p \"require('node-addon-api').include\")" ],
      "dependencies": [ "<!(node -p \"require('node-addon-api').gyp\")" ],
      "defines": [ "NAPI_DISABLE_CPP_EXCEPTIONS" ],
      "conditions": [
        ['OS=="win"', {
          "sources": [ "src/loopback_capture_win.cc" ],
          "defines": [ "_WIN32_WINNT=0x0A00" ],
          "libraries": [ "ole32.lib", "mmdevapi.lib" ],
          "msvs_settings": {
            "VCCLCompilerTool": { "ExceptionHandling": 1, "AdditionalOptions": ["/std:c++17"] }
          }
        }],
        ['OS=="mac"', {
          "sources": [ "src/loopback_capture_mac.mm" ],
          "xcode_settings": {
            "CLANG_CXX_LANGUAGE_STANDARD": "c++17",
            "OTHER_CFLAGS": [ "-fobjc-arc" ],
            "MACOSX_DEPLOYMENT_TARGET": "14.4"
          },
          "link_settings": {
            "libraries": [
              "-framework CoreAudio",
              "-framework AudioToolbox",
              "-framework Foundation"
            ]
          }
        }]
      ]
    }
  ]
}