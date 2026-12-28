// Runs in an isolated world before the page's scripts on YTM. Exposes the
// bridge, `window.pearPerf`, and injects the page runtime (with all plugin
// page parts). Other origins (e.g. Google sign-in) are left alone.

import { contextBridge, ipcRenderer, webFrame } from "electron";
import { type Bootstrap, type Bridge, CHANNEL, type HostEvent } from "@pear/sdk/protocol";
import { YTM_ORIGIN } from "../shared/user-agent.ts";

if (location.origin === YTM_ORIGIN) {
  const bootstrap = ipcRenderer.sendSync(CHANNEL.bootstrap) as Bootstrap | null;
  if (bootstrap) {
    const listeners = new Set<(event: HostEvent) => void>();
    ipcRenderer.on(CHANNEL.event, (_, event: HostEvent) => {
      for (const listener of listeners) listener(event);
    });

    const bridge: Bridge = {
      bootstrap,
      invoke: (name, ...args) => ipcRenderer.invoke(CHANNEL.invoke, name, args),
      onEvent: (listener) => void listeners.add(listener),
    };
    contextBridge.exposeInMainWorld("__pear", bridge);
  }
  // The page has no Electron APIs; this is the webFrame call the main window
  // uses to release the renderer's caches while hidden.
  contextBridge.exposeInMainWorld("pearPerf", {
    clearCache: () => webFrame.clearCache(),
  });
  if (bootstrap) {
    // The page runtime is delivered over IPC instead of embedded in the preload
    // bundle, so the isolated world never retains a second UTF-16 copy of it.
    const code = ipcRenderer.sendSync(CHANNEL.pageRuntime) as string | null;
    if (code) {
      contextBridge.executeInMainWorld({
        func: (src: string) => {
          (0, eval)(src);
        },
        args: [code],
      });
    }
  }
}
