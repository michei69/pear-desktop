{
  "targets": [
    {
      "target_name": "smtc_player",
      "sources": [ "src/smtc_addon.cc" ],
      "include_dirs": [
        "<!@(node -p \"require('node-addon-api').include\")",
        "<!@(node -e \"const fs=require('fs'),p=require('path');const d=process.env.WindowsSdkDir,v=process.env.WindowsSDKVersion;if(d&&v){const c=p.join(d,'Include',v.replace(/[\\\\/]+$/,''),'cppwinrt');if(fs.existsSync(c)){console.log(c);process.exit(0);}}const base='C:/Program Files (x86)/Windows Kits/10/Include';if(fs.existsSync(base)){const vers=fs.readdirSync(base).filter(n=>fs.existsSync(p.join(base,n,'cppwinrt'))).sort((a,b)=>b.localeCompare(a,undefined,{numeric:true}));if(vers[0]){console.log(p.join(base,vers[0],'cppwinrt'));process.exit(0);}}throw new Error('Could not locate Windows SDK cppwinrt include directory');\")"
      ],
      "defines": [
        "NODE_ADDON_API_CPP_EXCEPTIONS",
        "_SILENCE_EXPERIMENTAL_COROUTINE_DEPRECATION_WARNINGS"
      ],
      "libraries": [ "windowsapp.lib" ],
      "configurations": {
        "Release": {
          "msvs_settings": {
            "VCCLCompilerTool": {
              "AdditionalOptions": [ "/EHsc" ]
            }
          }
        },
        "Debug": {
          "msvs_settings": {
            "VCCLCompilerTool": {
              "AdditionalOptions": [ "/EHsc" ]
            }
          }
        }
      }
    }
  ]
}
