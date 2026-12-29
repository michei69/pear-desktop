// Host-side storage for an opted-in Listen Together room session. The token is
// encrypted with Electron safeStorage by the caller; no plaintext fallback.

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isAllowedListenTogetherServerUrl } from "./server.ts";

export interface PersistedRoomSession {
  /** The exact wss URL the session token belongs to. */
  serverUrl: string;
  roomCode: string;
  sessionToken: string;
}

/** Page-side storage callbacks; the host enforces the server URL binding. */
export interface RoomSessionStore {
  load(serverUrl: string): Promise<PersistedRoomSession | null>;
  save(session: PersistedRoomSession): void | Promise<void>;
  clear(): void | Promise<void>;
}

/** Host-side encrypted store, bound to one server URL per record. */
export interface HostRoomSessionStore {
  save(session: PersistedRoomSession): Promise<boolean>;
  load(serverUrl: string): Promise<PersistedRoomSession | null>;
  clear(): Promise<void>;
}

/** The host's encryption backend, supplied by Electron's safeStorage. */
export interface SessionCipher {
  /** False when no secure backend is available (never fall back to plaintext). */
  isAvailable(): Promise<boolean>;
  encrypt(plaintext: string): Promise<Buffer>;
  decrypt(encrypted: Buffer): Promise<string>;
}

const FILE_VERSION = 1;
const MAX_TOKEN_LENGTH = 4096;
const MAX_ROOM_CODE_LENGTH = 64;

function validSession(value: unknown): value is PersistedRoomSession {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    record.version === FILE_VERSION &&
    typeof record.serverUrl === "string" &&
    isAllowedListenTogetherServerUrl(record.serverUrl) &&
    typeof record.roomCode === "string" &&
    record.roomCode.length > 0 &&
    record.roomCode.length <= MAX_ROOM_CODE_LENGTH &&
    typeof record.sessionToken === "string" &&
    record.sessionToken.length > 0 &&
    record.sessionToken.length <= MAX_TOKEN_LENGTH
  );
}

export class EncryptedRoomSessionStore implements HostRoomSessionStore {
  #file: string;
  #cipher: SessionCipher;

  constructor(userDataDir: string, cipher: SessionCipher) {
    this.#file = join(userDataDir, "music-together", "listen-session.bin");
    this.#cipher = cipher;
  }

  /** Encrypts and atomically replaces the stored session; false when unavailable. */
  async save(session: PersistedRoomSession): Promise<boolean> {
    const record = { version: FILE_VERSION, ...session };
    if (!validSession(record)) return false;
    if (!(await this.#cipher.isAvailable())) return false;
    let encrypted: Buffer;
    try {
      encrypted = await this.#cipher.encrypt(JSON.stringify(record));
    } catch {
      return false;
    }
    if (!Buffer.isBuffer(encrypted) || encrypted.length === 0) return false;
    const dir = dirname(this.#file);
    const temporary = `${this.#file}.tmp`;
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(temporary, encrypted, { mode: 0o600 });
      await rename(temporary, this.#file);
      return true;
    } catch {
      await rm(temporary, { force: true }).catch(() => {});
      return false;
    }
  }

  /** Returns the session only for the server URL it was bound to; corrupt records are cleared. */
  async load(serverUrl: string): Promise<PersistedRoomSession | null> {
    let encrypted: Buffer;
    try {
      encrypted = await readFile(this.#file);
    } catch {
      return null;
    }
    if (encrypted.length === 0) {
      await this.clear();
      return null;
    }
    if (!(await this.#cipher.isAvailable())) return null;
    let record: unknown;
    try {
      record = JSON.parse(await this.#cipher.decrypt(encrypted));
    } catch {
      await this.clear();
      return null;
    }
    if (!validSession(record)) {
      await this.clear();
      return null;
    }
    if (record.serverUrl !== serverUrl) {
      await this.clear();
      return null;
    }
    return { serverUrl: record.serverUrl, roomCode: record.roomCode, sessionToken: record.sessionToken };
  }

  async clear(): Promise<void> {
    await rm(this.#file, { force: true });
    await rm(`${this.#file}.tmp`, { force: true });
  }
}
