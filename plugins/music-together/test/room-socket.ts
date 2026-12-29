import { decodeMessage, encodeMessage, type MessageType } from "../listen-together/protocol.ts";
import type { WebSocketLike } from "../listen-together/room.ts";

export class FakeSocket implements WebSocketLike {
  readyState = 0;
  binaryType = "blob";
  readonly sent: Uint8Array[] = [];
  #listeners = new Map<string, ((event: never) => void)[]>();

  send(data: Uint8Array) {
    this.sent.push(data);
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.#emit("close", {});
  }

  addEventListener(type: string, listener: (event: never) => void) {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]);
  }

  open() {
    this.readyState = 1;
    this.#emit("open", {});
  }

  deliver(type: MessageType, payload: unknown, requestId = 0) {
    this.deliverBytes(encodeMessage(type, payload as never, requestId));
  }

  deliverBytes(bytes: Uint8Array) {
    this.#emit("message", { data: bytes.slice().buffer });
  }

  last() {
    return decodeMessage(this.sent.at(-1)!);
  }

  lastOfType(type: MessageType) {
    for (let index = this.sent.length - 1; index >= 0; index--) {
      const message = decodeMessage(this.sent[index]!);
      if (message.type === type) return message;
    }
    return undefined;
  }

  #emit(type: string, event: unknown) {
    for (const listener of this.#listeners.get(type) ?? []) listener(event as never);
  }
}
