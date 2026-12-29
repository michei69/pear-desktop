import { config } from "@pear/sdk";
import { DEFAULT_ICE_ENTRIES } from "./ice.ts";
import { DEFAULT_SERVER_URL } from "./listen-together/server.ts";

export const schema = {
  displayName: config.string("", {
    label: "Your name",
    placeholder: "Guest 1234",
    description: "Shown to others in a session when you're not signed in; signed in, it's your account's name.",
  }),
  // Sessions start at "playlist" so guests can change the queue by default.
  defaultPermission: config.select(
    "playlist",
    [
      { value: "host-only", label: "Listen only" },
      { value: "playlist", label: "Change the queue" },
      { value: "all", label: "Full control" },
    ],
    {
      label: "What guests joining by host ID can do",
      description: "Listen Together room guests can suggest songs. The host controls playback.",
    },
  ),
  syncHostVolume: config.bool(true, {
    label: "Sync host volume",
    description: "Guests follow the host's volume level. Local mute still wins.",
  }),
  rememberListenTogetherSession: config.bool(false, {
    label: "Remember Listen Together room",
    description:
      "Reconnect to your Listen Together room after restarting the app. The session is stored encrypted on this device and cleared when you disconnect or are removed.",
  }),
  autoApproveJoins: config.bool(false, {
    label: "Auto-approve join requests",
    description: "Approve guests who ask to join your Listen Together room without prompting you. Blocked users are still rejected.",
  }),
  autoApproveSuggestions: config.bool(false, {
    label: "Auto-approve song suggestions",
    description: "Automatically approve and queue song suggestions from guests.",
  }),
  blockedUsers: config.list([], {
    label: "Blocked users",
    description: "Usernames that cannot join your Listen Together rooms (case-insensitive). Blocking a connected user removes them.",
    placeholder: "Username",
  }),
  listenTogetherServer: config.string(DEFAULT_SERVER_URL, {
    label: "Listen Together server",
    description: "The metroserver that hosts Listen Together rooms for Metrolist and other Music Together clients.",
  }),
  iceServers: config.list([...DEFAULT_ICE_ENTRIES], {
    label: "STUN and TURN servers",
    description:
      "One per line: `stun:host:port`, or `turn:host:port|username|credential` for a relay. Used for new sessions and the connection test.",
  }),
};
