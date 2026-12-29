import { definePlugin } from "@pear/sdk";
import { YTM_ORIGIN } from "@pear/sdk/util";
import { css } from "@pear/sdk/macros" with { type: "macro" };
import { clipboard, safeStorage } from "electron";
import { DEFAULT_SERVER_URL, isAllowedListenTogetherServerUrl, listenTogetherServerUrl } from "./listen-together/server.ts";
import { EncryptedRoomSessionStore, type PersistedRoomSession, type SessionCipher } from "./listen-together/session-store.ts";
import { mountTogether } from "./page/mount.tsx";
import { schema } from "./schema.ts";

const sessionCipher: SessionCipher = {
  async isAvailable() {
    try {
      if (!(await safeStorage.isAsyncEncryptionAvailable())) return false;
      // Linux's basic_text backend is a plaintext fallback, not secure storage.
      if (process.platform === "linux") {
        const backend = safeStorage.getSelectedStorageBackend();
        if (backend === "basic_text" || backend === "unknown") return false;
      }
      return true;
    } catch {
      return false;
    }
  },
  encrypt: (plaintext) => safeStorage.encryptStringAsync(plaintext),
  async decrypt(encrypted) {
    return (await safeStorage.decryptStringAsync(encrypted)).result;
  },
};

function sessionStore(userDataDir: string) {
  return new EncryptedRoomSessionStore(userDataDir, sessionCipher);
}

/** Serializes secure-store operations so a late save cannot overtake a server change or clear. */
let sessionQueue: Promise<void> = Promise.resolve();
let sessionEpoch = 0;
let hostServerUrl: string | undefined;

function enqueueSession<T>(operation: () => Promise<T>): Promise<T> {
  const run = sessionQueue.then(operation, operation);
  sessionQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function boundServerUrl(value: string): string | undefined {
  const url = typeof value === "string" ? value.trim() : "";
  return isAllowedListenTogetherServerUrl(url) ? url : undefined;
}

export default definePlugin({
  id: "music-together",
  name: "Music Together",
  description: "Share a playlist with others. When the host plays a song, everyone else will hear the same song.",
  config: schema,
  style: css`
    /* Who added each queue item, shown on the queue row. */
    .music-together-owner {
      width: 24px;
      height: 24px;
      flex-shrink: 0;
      border-radius: 50%;
      margin-left: 8px;
    }
    .music-together-name {
      display: none;
      color: #fff;
      font-size: 14px;
      margin-left: 8px;
    }
    ytmusic-player-queue-item:hover .music-together-name {
      display: unset;
    }
  `,
  host: {
    start(ctx) {
      hostServerUrl = listenTogetherServerUrl(ctx.config.listenTogetherServer);
      // The public room endpoint accepts native clients but rejects the
      // embedded player's browser origin. Room authentication uses tokens.
      ctx.webRequest.onBeforeSendHeaders({ urls: [DEFAULT_SERVER_URL] }, (details, callback) => {
        const headers = { ...details.requestHeaders };
        if (details.url !== DEFAULT_SERVER_URL || details.webContentsId !== ctx.window.webContents.id || headers.Origin !== YTM_ORIGIN) {
          return callback({});
        }
        delete headers.Origin;
        delete headers.Cookie;
        callback({ requestHeaders: headers });
      });
    },
    // Turning the opt-in off or changing the server forgets any stored room session at once.
    onConfigChange(config, ctx) {
      const nextServer = listenTogetherServerUrl(config.listenTogetherServer);
      const serverChanged = hostServerUrl !== undefined && hostServerUrl !== nextServer;
      hostServerUrl = nextServer;
      if (!serverChanged && config.rememberListenTogetherSession === true) return;
      sessionEpoch += 1;
      void enqueueSession(() => sessionStore(ctx.app.getPath("userData")).clear()).catch((error) =>
        ctx.log.warn("couldn't clear the Listen Together room session", error),
      );
    },
    commands: {
      copy(text: string) {
        clipboard.writeText(text);
      },
      async saveRoomSession(serverUrl: string, roomCode: string, sessionToken: string): Promise<boolean> {
        const bound = boundServerUrl(serverUrl);
        const current = listenTogetherServerUrl(this.config.listenTogetherServer);
        if (this.config.rememberListenTogetherSession !== true || !bound || bound !== current) {
          sessionEpoch += 1;
          await enqueueSession(() => sessionStore(this.app.getPath("userData")).clear()).catch(() => {});
          return false;
        }
        const epoch = sessionEpoch;
        const saved = await enqueueSession(async () => {
          if (epoch !== sessionEpoch) return false;
          if (this.config.rememberListenTogetherSession !== true) return false;
          if (listenTogetherServerUrl(this.config.listenTogetherServer) !== bound) return false;
          return sessionStore(this.app.getPath("userData")).save({
            serverUrl: bound,
            roomCode,
            sessionToken,
          });
        }).catch((error) => {
          this.log.warn("couldn't save the Listen Together room session securely", error);
          return false;
        });
        // The epoch changed because a clear was already queued. A second
        // clear could erase a newer session saved in the meantime.
        if (epoch !== sessionEpoch) return false;
        if (!saved) this.log.warn("couldn't save the Listen Together room session securely");
        return saved;
      },
      async loadRoomSession(serverUrl: string): Promise<PersistedRoomSession | null> {
        const bound = boundServerUrl(serverUrl);
        const current = listenTogetherServerUrl(this.config.listenTogetherServer);
        if (this.config.rememberListenTogetherSession !== true || !bound || bound !== current) return null;
        const epoch = sessionEpoch;
        const loaded = await enqueueSession(async () => {
          if (epoch !== sessionEpoch) return null;
          if (this.config.rememberListenTogetherSession !== true) return null;
          if (listenTogetherServerUrl(this.config.listenTogetherServer) !== bound) return null;
          return sessionStore(this.app.getPath("userData")).load(bound);
        }).catch((error) => {
          this.log.warn("couldn't load the Listen Together room session", error);
          return null;
        });
        if (epoch !== sessionEpoch || !loaded || loaded.serverUrl !== bound) return null;
        return loaded;
      },
      async clearRoomSession(): Promise<void> {
        sessionEpoch += 1;
        await enqueueSession(() => sessionStore(this.app.getPath("userData")).clear());
      },
    },
  },
  page: {
    start(ctx) {
      mountTogether(ctx);
    },
  },
});
