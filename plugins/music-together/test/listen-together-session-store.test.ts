import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { EncryptedRoomSessionStore, type SessionCipher } from "../listen-together/session-store.ts";

class FakeCipher implements SessionCipher {
  available = true;
  failDecrypt = false;

  async isAvailable() {
    return this.available;
  }

  async encrypt(plaintext: string) {
    // Not real encryption, but visibly not the plaintext for the storage assertions.
    return Buffer.from(`enc:${Buffer.from(plaintext).toString("base64")}`);
  }

  async decrypt(encrypted: Buffer) {
    if (this.failDecrypt) throw new Error("cannot decrypt");
    const text = encrypted.toString();
    if (!text.startsWith("enc:")) throw new Error("bad ciphertext");
    return Buffer.from(text.slice(4), "base64").toString();
  }
}

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pear-music-together-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const sessionFile = () => join(dir, "music-together", "listen-session.bin");

describe("EncryptedRoomSessionStore", () => {
  test("stores the session encrypted and clears it when loaded for another server", async () => {
    const cipher = new FakeCipher();
    const store = new EncryptedRoomSessionStore(dir, cipher);
    const session = { serverUrl: "wss://a.example/ws", roomCode: "ABCDEFGH", sessionToken: "secret-token" };
    await expect(store.save(session)).resolves.toBe(true);

    const raw = await readFile(sessionFile(), "utf8");
    expect(raw).not.toContain("secret-token");
    expect(raw).not.toContain("ABCDEFGH");
    expect(raw).not.toContain("a.example");

    await expect(store.load("wss://a.example/ws")).resolves.toEqual({
      serverUrl: "wss://a.example/ws",
      roomCode: "ABCDEFGH",
      sessionToken: "secret-token",
    });
    await expect(store.load("wss://b.example/ws")).resolves.toBeNull();
    await expect(readFile(sessionFile())).rejects.toThrow();
    await expect(store.load("wss://a.example/ws")).resolves.toBeNull();

    await store.save(session);
    await store.clear();
    await expect(store.load("wss://a.example/ws")).resolves.toBeNull();
  });

  test("never falls back to plaintext when encryption is unavailable", async () => {
    const cipher = new FakeCipher();
    cipher.available = false;
    const store = new EncryptedRoomSessionStore(dir, cipher);
    await expect(store.save({ serverUrl: "wss://a.example/ws", roomCode: "ABCDEFGH", sessionToken: "secret" })).resolves.toBe(false);
    await expect(readFile(sessionFile())).rejects.toThrow();

    cipher.available = true;
    await store.save({ serverUrl: "wss://a.example/ws", roomCode: "ABCDEFGH", sessionToken: "secret" });
    cipher.available = false;
    await expect(store.load("wss://a.example/ws")).resolves.toBeNull();
  });

  test("clears corrupt, undecryptable and invalid records", async () => {
    const cipher = new FakeCipher();
    const store = new EncryptedRoomSessionStore(dir, cipher);

    await store.save({ serverUrl: "wss://a.example/ws", roomCode: "ABCDEFGH", sessionToken: "secret" });
    await writeFile(sessionFile(), "garbage");
    await expect(store.load("wss://a.example/ws")).resolves.toBeNull();
    await expect(readFile(sessionFile())).rejects.toThrow();

    await store.save({ serverUrl: "wss://a.example/ws", roomCode: "ABCDEFGH", sessionToken: "secret" });
    cipher.failDecrypt = true;
    await expect(store.load("wss://a.example/ws")).resolves.toBeNull();
    await expect(readFile(sessionFile())).rejects.toThrow();
    cipher.failDecrypt = false;

    await writeFile(
      sessionFile(),
      await cipher.encrypt(JSON.stringify({ version: 1, serverUrl: "ws://insecure/ws", roomCode: "ABCDEFGH", sessionToken: "secret" })),
    );
    await expect(store.load("wss://a.example/ws")).resolves.toBeNull();
    await expect(readFile(sessionFile())).rejects.toThrow();
  });

  test("rejects invalid sessions and URLs", async () => {
    const store = new EncryptedRoomSessionStore(dir, new FakeCipher());
    await expect(store.save({ serverUrl: "ws://a.example/ws", roomCode: "ABCDEFGH", sessionToken: "secret" })).resolves.toBe(false);
    await expect(store.save({ serverUrl: "wss://a.example/ws", roomCode: "", sessionToken: "secret" })).resolves.toBe(false);
    await expect(store.save({ serverUrl: "wss://a.example/ws", roomCode: "ABCDEFGH", sessionToken: "" })).resolves.toBe(false);
  });
});
