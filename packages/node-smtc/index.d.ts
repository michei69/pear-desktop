import EventEmitter from 'node:events';

type SMTCRepeatMode = 'none' | 'track' | 'list';
type SMTCPlaybackStatus = 'playing' | 'paused' | 'stopped' | 'changing' | 'closed';

interface SMTCPlayerEvents {
    play:           [];
    pause:          [];
    next:           [];
    previous:       [];
    shuffle:        [value: boolean];
    repeat:         [value: SMTCRepeatMode];
    positionchange: [positionMs: number];
}

declare class SMTCPlayer extends EventEmitter {
    /** Start SMTC session. Idempotent. */
    start(): void;

    /** Stop SMTC session. Tears down background thread. Safe to call multiple times. */
    stop(): void;

    setArtist(value: string): void;
    setAlbumArtist(value: string): void;
    setTitle(value: string): void;
    setAlbumTitle(value: string): void;

    /** Set thumbnail from filesystem path (empty clears it). */
    setThumbnail(path: string): void;

    /** Set the app identity string shown in the SMTC UI (e.g. "com.michei69.pear-desktop"). */
    setAppMediaId(id: string): void;

    setShuffle(enabled: boolean): void;
    setPlaybackStatus(status: SMTCPlaybackStatus): void;
    setAutoRepeat(mode: SMTCRepeatMode): void;
    setStartTime(ms: number): void;
    setMinSeekTime(ms: number): void;
    setPosition(ms: number): void;
    setMaxSeekTime(ms: number): void;
    setEndTime(ms: number): void;

    on<K extends keyof SMTCPlayerEvents>(event: K, listener: (...args: SMTCPlayerEvents[K]) => void): this;
    off<K extends keyof SMTCPlayerEvents>(event: K, listener: (...args: SMTCPlayerEvents[K]) => void): this;
}

export default SMTCPlayer;
