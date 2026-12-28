# @michei69/node-smtc

Node.js native addon exposing Windows System Media Transport Controls (SMTC) via WinRT.

Only built on Windows (`node-gyp rebuild` via `install.cjs`). Uses a hidden message-only window and a silent looping WAV on a background STA thread so Windows registers and maintains the SMTC session.
