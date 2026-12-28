// The nav-bar button and the popover panel, each in its own shadow root: the
// button lives in YTM's nav bar, the panel floats over the page.

import type { PageContextOf, YTPlayerApi } from "@pear/sdk";
import { isolateKeys, shadowHost } from "@pear/sdk/dom";
import { render } from "preact";
import { type AppElement, fetchAccount } from "../account.ts";
import { Connection } from "../connection.ts";
import { parseIceServers } from "../ice.ts";
import { CLIENT_VERSION, DEFAULT_SERVER_URL, isAllowedListenTogetherServerUrl, ListenTogetherRoom } from "../listen-together/room.ts";
import type { QueueElement } from "../queue.ts";
import type { schema } from "../schema.ts";
import { Together } from "../together.ts";
import type { Account } from "../types.ts";
import { launcherStyles, panelStyles } from "./styles.ts";
import { LauncherButton, Panel } from "./ui.tsx";

export interface TogetherCommands {
  copy(text: string): void;
}

export type Ctx = PageContextOf<typeof schema, TogetherCommands>;

/** The panel's offset from the button and from the window's edge, in px. */
const PANEL_GAP = 8;
/** The exit animation's duration, mirroring the panel's in styles.ts. */
const CLOSE_ANIMATION_MS = 220;

export function mountTogether(ctx: Ctx) {
  const t = ctx.t;
  // The signed-in account is the user's profile; the name setting applies when signed out.
  let account: Account | null = null;
  const together = new Together({
    // Read at host/join time, so a changed server list applies to the next session.
    createConnection: () => new Connection(ctx.log, parseIceServers(ctx.config.iceServers)),
    createRoom: (events, guestPlayback) => {
      const configured = ctx.config.listenTogetherServer.trim();
      return new ListenTogetherRoom({
        serverUrl: isAllowedListenTogetherServerUrl(configured) ? configured : DEFAULT_SERVER_URL,
        clientVersion: CLIENT_VERSION,
        events,
        ...(guestPlayback ? { guestPlayback } : {}),
      });
    },
    queueElement: () => ctx.$<QueueElement>("queue"),
    player: () => ctx.player.api as YTPlayerApi | null,
    toast: (message) => ctx.toast(message),
    t,
    account: () => account,
    syncHostVolume: () => ctx.config.syncHostVolume,
    setVolume: (volume) => ctx.player.control({ type: "volume", value: volume }),
    name: () => ctx.config.displayName,
    defaultPermission: () => ctx.config.defaultPermission,
    log: ctx.log,
  });
  const launcher = shadowHost("pear-together-button", launcherStyles);
  const overlay = shadowHost("pear-together", panelStyles);
  document.body.append(overlay.host);

  let open = false;
  let closing = false;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const copy = (text: string, message?: string) => {
    void ctx.host.invoke("copy", text).then(
      () => ctx.toast(message ?? t("plugins.music-together.toast.id-copied", "Host ID copied to clipboard")),
      () => ctx.toast(t("plugins.music-together.toast.id-copy-failed", "Failed to copy to clipboard")),
    );
  };
  const copyDiagnostics = (text: string) => {
    void ctx.host.invoke("copy", text).then(
      () => ctx.toast(t("plugins.music-together.toast.diagnostics-copied", "Diagnostics summary copied to clipboard")),
      () => ctx.toast(t("plugins.music-together.toast.diagnostics-copy-failed", "Failed to copy diagnostics summary")),
    );
  };

  // Other plugins that fade/skip read this and stand down during a session.
  const syncRoomMode = () => {
    const mode = together.mode;
    if (mode === "disconnected") delete document.documentElement.dataset.pearMusicTogether;
    else document.documentElement.dataset.pearMusicTogether = mode;
  };

  const draw = () => {
    if (stopped) return;
    syncRoomMode();
    render(<LauncherButton together={together} t={t} open={open && !closing} onClick={togglePanel} />, launcher.root);
    const anchor = launcher.host.getBoundingClientRect();
    render(
      open ? (
        <div
          class="anchor"
          style={{ top: `${anchor.bottom + PANEL_GAP}px`, right: `${Math.max(PANEL_GAP, innerWidth - anchor.right - PANEL_GAP)}px` }}
        >
          <Panel
            together={together}
            t={t}
            account={account}
            name={ctx.config.displayName}
            setName={(name) => ctx.setConfig({ displayName: name })}
            copy={copy}
            copyDiagnostics={copyDiagnostics}
            toast={(message) => ctx.toast(message)}
            iceServerEntries={ctx.config.iceServers}
            closing={closing}
            onClose={closePanel}
          />
        </div>
      ) : null,
      overlay.root,
    );
  };

  /** Opens; a click while closing cancels the exit and plays the entry again. */
  const openPanel = () => {
    if (closeTimer !== undefined) {
      ctx.clearTimeout(closeTimer);
      closeTimer = undefined;
      closing = false;
      open = true;
      draw();
      return;
    }
    if (open) return;
    open = true;
    draw();
  };

  /** Plays the exit animation, then unmounts the panel. */
  const closePanel = () => {
    if (!open || closing) return;
    closing = true;
    draw();
    closeTimer = ctx.setTimeout(() => {
      closeTimer = undefined;
      closing = false;
      open = false;
      draw();
    }, CLOSE_ANIMATION_MS);
  };

  const togglePanel = () => (open && !closing ? closePanel() : openPanel());
  ctx.onCleanup(together.subscribe(draw));
  // Name, permission and servers may have changed in the settings.
  ctx.onConfigChange(() => draw());

  // Keep YTM's shortcuts (space, j/k, …) away from our inputs; Escape closes.
  isolateKeys(overlay.host, ctx.signal);
  ctx.listen(overlay.host, "keydown", (event: KeyboardEvent) => {
    if (event.key === "Escape") closePanel();
  });
  ctx.listen(document, "pointerdown", (event: PointerEvent) => {
    const path = event.composedPath();
    if (open && !path.includes(overlay.host) && !path.includes(launcher.host)) closePanel();
  });
  ctx.listen(window, "resize", () => open && draw());

  // YTM re-renders its nav bar on some navigations; put the button back between
  // the navigation arrows and the account avatar. When the navigation plugin
  // has not mounted yet, sit before the avatar and let it prepend itself.
  const placeLauncher = () => {
    const right = ctx.$("nav_bar.right");
    if (!right) return;
    // The navigation plugin mounts asynchronously; once it is there, sit right
    // after it. Waiting only for the first placement left the button after the
    // avatar when the arrows arrived later.
    const navigation = right.querySelector(".pear-navigation");
    if (navigation) {
      if (navigation.nextElementSibling !== launcher.host) navigation.after(launcher.host);
      return;
    }
    // No navigation: sit before the last visible control (the avatar or the
    // sign-in link). trailing dom-if placeholders are hidden, so lastElementChild
    // would put the button after the avatar.
    const last = Array.from(right.children)
      .filter((child) => child !== launcher.host && (child as HTMLElement).getClientRects().length > 0)
      .at(-1);
    if (last) {
      if (last.previousElementSibling !== launcher.host) last.before(launcher.host);
    } else {
      right.append(launcher.host);
    }
  };
  ctx.mount(launcher.host, placeLauncher);
  // Re-place when YTM or the navigation plugin adds or replaces right-content's children.
  ctx.observe("nav_bar.right", { childList: true, subtree: true }, placeLauncher);
  draw();

  void ctx.player
    .ready()
    .then(() => fetchAccount(ctx.$<AppElement>("app")))
    .then(
      (found) => {
        account = found;
        draw();
      },
      (error: unknown) => ctx.log.warn("couldn't read the signed-in account", error),
    );

  ctx.onCleanup(() => {
    stopped = true;
    if (closeTimer !== undefined) ctx.clearTimeout(closeTimer);
    delete document.documentElement.dataset.pearMusicTogether;
    together.stop();
    render(null, launcher.root);
    render(null, overlay.root);
    launcher.host.remove();
    overlay.host.remove();
  });
  return together;
}
