import { config, type HostContextOf } from "@pear/sdk";
import { DEFAULT_FILTERS } from "./filters.ts";

const whenEnabled = (field: string) => ({ visibleWhen: { [field]: true } });

export const schema = {
  lastfmEnabled: config.bool(false, {
    label: "Last.fm",
    description: "Enabling opens a Last.fm window to authorize Pear Desktop.",
    group: "Last.fm",
  }),
  lastfmSessionKey: config.string("", {
    label: "Last.fm session",
    secret: true,
    description: "Filled in after authorizing. Clear it to authorize again (e.g. another account).",
    group: "Last.fm",
    ...whenEnabled("lastfmEnabled"),
  }),
  lastfmApiKey: config.string("04d76faaac8726e60988e14c105d421a", {
    label: "Last.fm API key",
    group: "Last.fm",
    ...whenEnabled("lastfmEnabled"),
  }),
  lastfmSecret: config.string("a5d2a36fdf64819290f6982481eaffa2", {
    label: "Last.fm API secret",
    secret: true,
    group: "Last.fm",
    ...whenEnabled("lastfmEnabled"),
  }),
  lastfmApiRoot: config.string("https://ws.audioscrobbler.com/2.0/", {
    label: "Last.fm API root",
    group: "Last.fm",
    ...whenEnabled("lastfmEnabled"),
  }),
  listenbrainzEnabled: config.bool(false, { label: "ListenBrainz", group: "ListenBrainz" }),
  listenbrainzToken: config.string("", {
    label: "ListenBrainz user token",
    secret: true,
    description: "From listenbrainz.org/settings.",
    group: "ListenBrainz",
    ...whenEnabled("listenbrainzEnabled"),
  }),
  listenbrainzApiRoot: config.string("https://api.listenbrainz.org/1/", {
    label: "ListenBrainz API root",
    description: "Change it for a compatible self-hosted server.",
    group: "ListenBrainz",
    ...whenEnabled("listenbrainzEnabled"),
  }),
  scrobbleOtherMedia: config.bool(true, {
    label: "Scrobble other videos",
    description: "Also scrobble podcasts and user uploads, not only songs and official music videos.",
    group: "Scrobbling",
  }),
  scrobbleThresholdPercent: config.number(50, {
    label: "Scrobble after",
    description: "The share of the track that must play before it scrobbles. Last.fm's own rule is half.",
    min: 1,
    max: 100,
    step: 1,
    unit: "%",
    group: "Scrobbling",
  }),
  scrobbleThresholdSeconds: config.number(240, {
    label: "Scrobble after at most",
    description: "A cap on the share, so long tracks do not wait for half their length. Whichever comes first scrobbles the track.",
    min: 5,
    max: 1800,
    step: 5,
    unit: "s",
    group: "Scrobbling",
  }),
  internalClock: config.bool(false, {
    label: "Count listening time",
    description:
      "Ignore the progress bar: the track scrobbles once it has actually played that long, so seeking does not count. The clock pauses with playback and starts over when the track is skipped, repeated or ends.",
    group: "Scrobbling",
  }),
  alternativeTitles: config.bool(true, {
    label: "Use alternative titles",
    description:
      "Prefer \u0059\u006f\u0075\u0054\u0075\u0062\u0065 Music's alternative title when it has one (e.g. original-script titles).",
    group: "Scrobbling",
  }),
  alternativeArtist: config.bool(true, {
    label: "Use the canonical artist",
    description: "Prefer the track's first tag as the artist (e.g. “DECO*27” instead of “DECO*27 & marasy”).",
    group: "Scrobbling",
  }),
  useMusicBrainz: config.bool(false, {
    label: "Verify with MusicBrainz",
    description:
      "Look the song up in MusicBrainz and scrobble its title and artist. Results are cached; a slow server never holds a scrobble for long.",
    group: "MusicBrainz",
  }),
  musicBrainzEmail: config.string("", {
    label: "MusicBrainz contact email",
    placeholder: "you@example.com",
    description: "MusicBrainz asks API users to identify themselves with a contact address.",
    group: "MusicBrainz",
    ...whenEnabled("useMusicBrainz"),
  }),
  customRegexFilters: config.list([...DEFAULT_FILTERS], {
    label: "Title and artist filters",
    description:
      "Regular expressions removed from both the title and the artist before scrobbling. An expression that doesn't compile is skipped.",
    group: "Filters",
  }),
};

export type Ctx = HostContextOf<typeof schema>;
