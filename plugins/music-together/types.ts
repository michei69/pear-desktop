// Music Together wire types, kept unchanged so old and new clients can share a session.

export type Profile = {
  id: string;
  handleId: string;
  name: string;
  thumbnail: string;
};

/** The user's own profile, before the session gives it an id. */
export type Account = Omit<Profile, "id">;

export type VideoData = {
  videoId: string;
  ownerId: string;
};

/** host-only: listen only; playlist: change the queue; all: also play, pause and seek. */
export type Permission = "host-only" | "playlist" | "all";

export const PERMISSIONS: readonly Permission[] = ["host-only", "playlist", "all"];

/** The letters a generated avatar shows: one for a single word, first and last otherwise. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "?";
  const first = words[0]!.charAt(0);
  const last = words.length > 1 ? words[words.length - 1]!.charAt(0) : "";
  return (first + last).toUpperCase();
}

/** A generated avatar from the name's initials (mike -> M, Mike Doe -> MD). */
export function avatarUrl(name: string): string {
  const value = initials(name);
  return `https://ui-avatars.com/api/?name=${encodeURIComponent(value)}&length=${value.length}&background=random`;
}

export const getDefaultProfile = (connectionID: string, id: string = Date.now().toString(), name = `Guest ${id.slice(0, 4)}`): Profile => ({
  id: connectionID,
  handleId: `#music-together:${id}`,
  name,
  thumbnail: avatarUrl(name),
});

export type ConnectionEventMap = {
  CLEAR_QUEUE: null;
  ADD_SONGS: { videoList: VideoData[]; index?: number };
  REMOVE_SONG: { index: number };
  MOVE_SONG: { fromIndex: number; toIndex: number };
  SET_INDEX: { index: number };
  IDENTIFY: { profile: Profile } | undefined;
  SYNC_PROFILE: { profiles: Record<string, Profile> } | undefined;
  SYNC_QUEUE: { videoList: VideoData[] } | undefined;
  SYNC_PROGRESS: { progress?: number; state?: number; index?: number } | undefined;
  PERMISSION: Permission | undefined;
  CONNECTION_CLOSED: null;
};

export type ConnectionEventUnion = {
  [Event in keyof ConnectionEventMap]: {
    type: Event;
    payload: ConnectionEventMap[Event];
    after?: ConnectionEventUnion[];
  };
}[keyof ConnectionEventMap];
