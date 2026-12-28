// Wraps the native SMTC addon with an EventEmitter interface.

import EventEmitter from "node:events";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const native = require("./build/Release/smtc_player.node");

class SMTCPlayer extends EventEmitter {
  #started = false;

  /**
   * Start the SMTC session (idempotent). Creates a hidden window and message pump
   * on a background thread.
   */
  start() {
    if (this.#started) return;
    native.setEventCallback((name, value) => {
      if (value !== undefined) {
        this.emit(name, value);
      } else {
        this.emit(name);
      }
    });
    native.start();
    this.#started = true;
  }

  /** Stop the SMTC session and tear down the background thread. Safe to call again or restart with `start()`. */
  stop() {
    if (!this.#started) return;
    native.stop();
    this.#started = false;
  }

  setArtist(value) {
    native.setArtist(value);
  }

  setAlbumArtist(value) {
    native.setAlbumArtist(value);
  }

  setTitle(value) {
    native.setTitle(value);
  }

  setAlbumTitle(value) {
    native.setAlbumTitle(value);
  }

  setThumbnail(path) {
    native.setThumbnail(path);
  }

  setAppMediaId(id) {
    native.setAppMediaId(id);
  }

  setShuffle(enabled) {
    native.setShuffle(enabled);
  }

  setPlaybackStatus(status) {
    native.setPlaybackStatus(status);
  }

  setAutoRepeat(mode) {
    native.setAutoRepeat(mode);
  }

  setStartTime(ms) {
    native.setStartTime(ms);
  }

  setMinSeekTime(ms) {
    native.setMinSeekTime(ms);
  }

  setPosition(ms) {
    native.setPosition(ms);
  }

  setMaxSeekTime(ms) {
    native.setMaxSeekTime(ms);
  }

  setEndTime(ms) {
    native.setEndTime(ms);
  }
}

export default SMTCPlayer;
