import { config } from "@pear/sdk";
import { DEFAULT_ICE_ENTRIES } from "./ice.ts";
import { DEFAULT_SERVER_URL } from "./listen-together/room.ts";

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
    { label: "What guests can do", description: "Default for new sessions; change it any time while hosting." },
  ),
  syncHostVolume: config.bool(true, {
    label: "Sync host volume",
    description: "Guests follow the host's volume level. Local mute still wins.",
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
