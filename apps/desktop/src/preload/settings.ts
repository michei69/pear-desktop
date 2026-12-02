// The standalone settings window's preload: only the bridge. The page runtime is
// not needed there, and parsing it in every settings window was pure startup
// cost (the YTM preload embeds it as one large string).
//
// The channel names are repeated here instead of imported: a sandboxed preload
// cannot require a relative chunk, so both preloads must stay single-file. The
// types are erased at build time.

import { contextBridge, ipcRenderer } from "electron";
import type { Bootstrap, Bridge, HostEvent } from "@pear/sdk/protocol";

const SETTINGS_ORIGIN = "pear://settings";
const CHANNEL = {
  invoke: "pear:invoke",
  bootstrap: "pear:bootstrap",
  event: "pear:event",
} as const;

if (location.origin === SETTINGS_ORIGIN) {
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
}
