# Using plugins

This page is for people who use Pear Desktop: turning plugins on and off, changing their settings and understanding restart prompts. Writing plugins is covered in [Creating a plugin](./creating.md) and [Modifying plugins](./modifying.md).

## Plugins are part of the app

Every plugin is compiled in at build time. There is no plugin store, no plugin folder to drop files into and no supported way to install a third-party plugin. The list is fixed by `plugins/` and changes when the app is rebuilt. If a plugin you want is missing, it has to be added to the source.

Themes are different: a theme is a folder under the user themes directory and can be installed without rebuilding. See [Themes](../themes/index.md).

## Opening settings

- Select **Settings** at the end of YTM's sidebar.
- Press `Ctrl+,` (`Cmd+,` on macOS).
- Use the native menu: **Options ▸ Settings…**, or the app menu on macOS.
- Start the app with `--settings` to open the standalone settings window.

The page overlay is used when YTM's page runtime is up. When it is not, the app opens the standalone `pear://settings` window, which has the same sections and works without YTM. The window can also be opened from a second instance started with `--settings`.

The sidebar has General, Appearance, Window & Tray, Performance, Plugins, Advanced, Flags and About. The search box filters sections, plugin names and setting labels across all of them.

**General** holds the startup, language and shared-link settings. **Startup** has **Resume the last song** and the starting page. **Language** offers **From YouTube** (copy YTM's `hl` language into the app, applied after a restart) and **To YouTube** (point YTM at the app language and reload the page). **Shared links** has the **Strip 'music.'** and **Strip 'si'** switches. The update settings live under **About**: the update channel selects stable or beta, and a beta build starts on beta until you choose; switching a beta build to stable asks first because a downgrade runs no migrations back. When the app can install an update itself (a Windows installer build or a Linux AppImage), the update dialog offers **Download and Install** and asks to restart when the download is ready; elsewhere it opens the release page.

**Window & Tray** groups the window options, the **Tray** plugin's card, the **Title bar** (in-app menu) plugin's card, a **Settings menu** card for the settings dialog itself, and the system options. The settings menu card can hide the sidebar entry, always open Settings in the standalone window, and remove the backdrop blur behind the in-app panel.

## The Plugins section

The plugins are grouped by category — **Playback**, **Audio**, **Interface**, **Lyrics**, **Integrations** and **System** — in the nature of pear-desktop's settings. Each plugin is a card with a toggle, its description and, when it has any, expandable settings:

- The toggle enables or disables it immediately. The page and main-process parts start or stop without an app restart.
- A plugin with a **restart** pill cannot fully change state live. The host part starts or stops at once, but the page part changes on the next page load or app start.
- The card shows the plugin's error in red when its start failed, and a status line when it reports one (for example a download or connection progress).
- Settings buttons, when present, run the plugin's commands and show their errors under the buttons.
- A plugin that cannot be configured has no expander and a disabled name row.

Only plugins for the current platform are listed. A plugin enabled by default is on in a fresh profile; you can still turn it off. The native menu also has a top-level **Plugins** menu with an enable/disable checkbox per plugin.

## Music Together

Start a session from the Music Together button in YTM. The host can share two kinds of invitation:

- **Host ID** connects another Pear user over PeerJS. The host chooses whether these guests can listen only, edit the queue or control playback.
- **Listen Together room code or invite link** connects Pear and Metrolist users through the configured server. The host controls playback. Open a song's menu and choose **Suggest to host** to request a queue addition. The host reviews requests in the Music Together panel. Approved songs also reach guests connected by host ID.

If the room server is unavailable, the host ID still works. Room hosts can enable automatic approval separately for joins and suggestions. Both options start off. The blocklist matches display names without regard to case; a name can be changed or shared by multiple people.

**Remember Listen Together room** is optional. It lets Pear try to resume a room on the same server after restart, while the server session is still valid. This requires secure storage on the device. Disconnecting explicitly clears the saved session. PeerJS host IDs are temporary.

## Settings fields

Fields come from the plugin's schema and can be:

- switches,
- sliders or number steppers, sometimes with a unit,
- text inputs, including password inputs for secrets,
- select chips or dropdowns,
- shortcut recorders,
- lists of paths, URLs or ids that you add and remove,
- fixed lists that you can only reorder (up/down arrows; entries cannot be added, removed or edited),
- multi-select option chips.

A sub-setting appears indented under its parent switch and is disabled while that switch is off.

Changes are written as you make them. A **restart** pill next to a field means the value is only read at startup. Pending restarts collect in a banner at the top of the dialog: **Restart now** restarts the app, **Later** dismisses the banner until another change is flagged. Reopening the dialog in the same window keeps the pending list. The app also keeps one list across the in-page dialog and the standalone settings window: closing the last of them asks once, with the names of the pending changes, whether to restart now or later.

The Flags section writes YTM feature flags in the same `name=value` form stored in the config file. A boolean gets a switch, a number a stepper, text a text input, and an object, array or `null` a JSON input. Feature flags the page says need a restart are reported like a restart-pending setting.

Some plugins apply a config change without restarting; others restart their own host or page part in the background. You do not need to do anything for that.

## Where settings are stored

Settings live in `<userData>/config.json`. Plugin state is under `plugins.<id>`, for example `plugins.ambient-mode`. `<userData>` is Electron's per-user data directory; the app keeps pear-desktop's identity, so an existing install uses the same folder.

- The **Show config.json** button in the About section opens the file in the system file manager. **Options ▸ Edit config.json** opens it directly.
- `plugins.<id>.enabled` is the on/off state. You can disable a plugin by editing the file while the app is closed.
- Missing keys use the plugin's defaults. Removing a key restores its default; removing a whole plugin entry resets the plugin to its defaults.
- Values are validated on load. An invalid value falls back to its default instead of crashing the app.
- Credentials such as scrobbler tokens, API keys and the API server's secret and authorized clients are stored as plain text in this file. Treat it as sensitive and keep it out of bug reports. The About section's debug copy lists versions, platform and enabled plugin names, not tokens.
- The optional **Remember Listen Together room** session in Music Together is stored separately under `<userData>/music-together/`, encrypted with Electron's `safeStorage` and bound to the configured server URL. It is never written to `config.json` or page storage, is cleared when you disconnect or are removed from the room, and is not saved where secure storage is unavailable.
- Back up the file before editing it by hand. A broken file is kept as `config.json.damaged-<timestamp>` and the app starts from defaults, but recovering the old values by hand is easier with a backup.

## Restarting and reloading

- **Navigation ▸ Restart App** restarts the app. The restart banner uses the same path.
- **Advanced ▸ Configuration ▸ Restart when settings change** relaunches the app after every core settings change, and after enabling or disabling a plugin from its card or the native **Plugins** menu, so restart-only options apply at once. Plugin option changes alone do not restart the app.
- **View ▸ Reload** reloads the page. It restarts the page parts and reapplies page settings, but not the main-process host parts. A plugin whose host part changed state needs a full restart.

## Plugin errors

When a plugin fails to start, the app keeps running and the plugin stays enabled, with the error on its card:

- The main process logs at `[pear:<id>]` and the page logs at `[pear:<id>]`. Open DevTools with **Options ▸ Toggle DevTools** or `Ctrl+Shift+I`.
- A failed page part says `failed to start`; a failed host part says `failed to start` and appears in the plugin's card through the host error event.
- Disable the plugin from its card. If the settings overlay itself is affected, quit the app and set `"enabled": false` under `plugins.<id>` in `config.json`, then start it again.
- A plugin that reports a missing page handler means its page part is not running, usually because the plugin is disabled, not supported on the platform, or `restartRequired` and not enabled when the page loaded.

Plugins write their logs with a `[pear:<id>]` prefix; the core writes `[pear]` and `[pear:api]`.

## Performance settings and plugins

**Performance** holds independent switches that trade some visual fidelity or responsiveness for cheaper work. The restart-only ones carry a restart pill; **Throttle when hidden** and **Release memory when minimized** apply at once.

Rendering:

- **Lighter YouTube Music interface** turns off YTM's heavier artwork, motion and list-rendering features through feature-flag overrides. Your own flag overrides still win.
- **Disable animations and backdrop blur** injects a stylesheet that collapses animations and transitions and removes backdrop blur across the interface.
- **Reduce main-thread animation work** ends the layout animations YTM runs on the main thread as soon as they start.
- **Skip heavy visual plugins** does not start the page halves of **Ambient mode**, **Blur navigation bar** and **Visualizer**. Their settings and main-process parts stay intact, and turning the switch off restores them.
- **Limit visual effects** caps the ambient glow at 15 fps with a smaller sample and the visualizer at 30 fps.
- **Light ad blocking** keeps Do Not Track's network blocking but skips its cosmetic element hiding, which watches the page DOM.
- **Skip background DOM watchers** turns off the always-on watchers behind share-link cleaning, the inactivity prompt keep-alive, hidden context-menu entries, toast auto-close and the multi-device popup dismissal; those features stop working while it is on, but background playback keeps its protection.

Background:

- **Throttle when hidden** lets Chromium slow the page's timers and animation frames while the window is hidden or minimized, so background integrations update less often.
- **Relaxed polling** checks silence, crossfade drift, playback health, page and queue scans, ad ticks and the clock less often.
- **Only load themes at startup** stops watching the theme folders; edits apply on the next launch or after selecting a theme.

Memory:

- **Release memory when minimized** drops the page's decoded image and font caches when the window is minimized, not only after a long hide to the tray.
- **Low-memory crossfade** does not buffer the next track; the crossfade streams its tail instead, which can stutter at the handover.

The rest of the performance options live where they always did:

- **Advanced ▸ Performance** has **Disable hardware acceleration** and **Clear the cache at startup**.
- **Window & Tray ▸ System** has **Use Windows media controls**, which replaces Chromium's media session with the native System Media Transport Controls. If the optional native module cannot load, the app logs a warning and keeps running without native transport controls.
- **Performance improvement** replaces page timers and element creation with CY Fung's batching scripts at page start. It cannot be undone live, so it is marked `restartRequired`: enable it and restart.
- Visual plugins (ambient mode, visualizer, lyrics) stop drawing when the window is hidden or minimized, because the page keeps rendering off screen.

## The API server

**Advanced ▸ API server** controls a local HTTP and WebSocket server for other apps. It is off by default and binds `127.0.0.1:26538`. When enabled, the card shows the address, the authorization strategy and the authorized clients. A new client triggers an allow/deny dialog unless you choose **None** as the strategy. v1 serves the original client surface and plugin methods at `/api/v1/plugins`; v2 serves the richer video, queue, playback, lyrics, config and debug surface under `/api/v2`; WebSockets are at `/api/v1/ws` and `/api/v2/ws`. **Enable MCP** adds a stateless Model Context Protocol endpoint at `/mcp` with the v2 operations as tools, using the same bearer token.

## See also

- [Plugins overview](./index.md): the system reference.
- [Creating a plugin](./creating.md): write one from scratch.
- [Themes](../themes/index.md): user-installable themes.
- [Conventions](../conventions.md): how changes to the app are made.
