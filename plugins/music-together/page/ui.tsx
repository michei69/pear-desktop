import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { Translate } from "@pear/sdk/i18n";
import { runDiagnostics } from "../diagnostics.ts";
import type { CheckId, DiagnosticCheck, DiagnosticResult, NatType } from "../diagnostics-analysis.ts";
import { parseIceServers } from "../ice.ts";
import type { Participant, Together } from "../together.ts";
import { type Account, PERMISSIONS } from "../types.ts";

function useTogether(together: Together) {
  const [, setTick] = useState(0);
  useEffect(() => together.subscribe(() => setTick((t) => t + 1)), [together]);
}

export function LauncherButton({ together, t, open, onClick }: { together: Together; t: Translate; open: boolean; onClick(): void }) {
  useTogether(together);
  const count = together.participants.length;
  const active = together.mode !== "disconnected";
  const label = t("plugins.music-together.name", "Music Together");
  return (
    <button type="button" class="launcher" data-active={active} aria-expanded={open} aria-label={label} title={label} onClick={onClick}>
      {together.connecting ? <span class="spinner" aria-hidden="true" /> : <PeopleIcon />}
      {active && count > 1 && <span class="count">{count}</span>}
    </button>
  );
}

export interface PanelProps {
  together: Together;
  t: Translate;
  /** The signed-in account (its name and photo are the user's profile), or `null`. */
  account: Account | null;
  name: string;
  setName(name: string): void;
  copy(text: string, message?: string): void;
  copyDiagnostics(text: string): void;
  /** A YTM toast, for session and diagnostics feedback. */
  toast(message: string): void;
  iceServerEntries: readonly string[];
  /** Set while the exit animation plays; the overlay unmounts afterwards. */
  closing?: boolean;
  onClose(): void;
}

/** The Music Together menus: host or join; then the host id, permission, users, and stop. */
export function Panel(props: PanelProps) {
  const { together, t, closing, onClose } = props;
  useTogether(together);
  const mode = together.mode;
  return (
    <div class={closing ? "panel panel--closing" : "panel"} role="dialog" aria-label={t("plugins.music-together.name", "Music Together")}>
      {together.pendingApproval ? (
        <div class="busy" role="status">
          <span class="spinner" aria-hidden="true" />
          {/* No timeout: the room keeps the request until the host decides. */}
          <span>
            {t("plugins.music-together.ui.pending-approval", "Waiting for the host of {{code}} to approve you…", {
              code: together.pendingCode,
            })}
          </span>
          <button type="button" class="button small" onClick={() => together.stop()}>
            {t("plugins.music-together.ui.cancel", "Cancel")}
          </button>
        </div>
      ) : together.connecting ? (
        <div class="busy" role="status">
          <span class="spinner" aria-hidden="true" />
          {/* PeerJS may take a while (or never answer); stopping drops the attempt. */}
          <button type="button" class="button small" onClick={() => together.stop()}>
            {t("plugins.music-together.ui.cancel", "Cancel")}
          </button>
        </div>
      ) : mode === "disconnected" ? (
        <Start {...props} />
      ) : (
        <Connected {...props} />
      )}
      <Diagnostics {...props} />
      <button type="button" class="close" aria-label={t("plugins.music-together.ui.close", "Close")} onClick={onClose}>
        <CloseIcon />
      </button>
    </div>
  );
}

function Start({ together, t, account, name, setName, copy, toast }: PanelProps) {
  const [hostId, setHostId] = useState("");
  return (
    <>
      <header class="intro">
        <span class="badge-icon" aria-hidden="true">
          <PeopleIcon />
        </span>
        <div>
          <h2>{t("plugins.music-together.name", "Music Together")}</h2>
          <p>
            {t(
              "plugins.music-together.description",
              "Share a playlist with others. When the host plays a song, everyone else will hear the same song.",
            )}
          </p>
        </div>
      </header>
      {account ? (
        <div class="me">
          {account.thumbnail && <img class="avatar" src={account.thumbnail} alt="" />}
          <span class="name">{account.name}</span>
        </div>
      ) : (
        <label class="field">
          <span>{t("plugins.music-together.settings.displayName.label", "Your name")}</span>
          <input value={name} maxLength={32} onChange={(e) => setName(e.currentTarget.value.trim())} />
        </label>
      )}
      <button
        type="button"
        class="button primary wide"
        onClick={async () => {
          // Hosting copies the id to share.
          if (await together.host()) copy(together.id);
        }}
      >
        {t("plugins.music-together.menu.host", "Music Together Host")}
      </button>
      <div class="divider">
        <span>{t("plugins.music-together.menu.join", "Join Music Together")}</span>
      </div>
      <form
        class="row"
        onSubmit={async (e) => {
          e.preventDefault();
          if (await together.join(hostId)) toast(t("plugins.music-together.toast.joined", "Joined Music Together"));
        }}
      >
        <input
          class="code-input"
          placeholder={t("plugins.music-together.dialog.enter-host-or-code", "Enter Host ID or room code")}
          aria-label={t("plugins.music-together.dialog.enter-host-or-code", "Enter Host ID or room code")}
          value={hostId}
          onInput={(e) => setHostId(e.currentTarget.value)}
        />
        <button type="submit" class="button" disabled={!hostId.trim()}>
          {t("plugins.music-together.ui.join", "Join")}
        </button>
      </form>
    </>
  );
}

function Connected({ together, t, copy, toast }: PanelProps) {
  const host = together.mode === "host";
  const people = together.participants;
  const room = together.room;
  return (
    <>
      <div class="status">
        <span class={host ? "live" : "live guest"}>
          <i />
          {host
            ? t("plugins.music-together.menu.status.host", "Connected as Host")
            : t("plugins.music-together.menu.status.guest", "Connected as Guest")}
        </span>
      </div>
      {room?.state === "reconnecting" && (
        <p class="hint" role="status">
          {t("plugins.music-together.ui.reconnecting", "Reconnecting to Listen Together…")}
        </p>
      )}
      {room?.state === "error" && (
        <div class="field" role="status">
          <span>{t("plugins.music-together.ui.room-disconnected", "Listen Together connection lost")}</span>
          <button
            type="button"
            class="button small"
            onClick={() =>
              void room.connect().catch(() => {
                toast(t("plugins.music-together.ui.room-disconnected", "Listen Together connection lost"));
              })
            }
          >
            {t("plugins.music-together.ui.retry-room", "Reconnect to room")}
          </button>
        </div>
      )}
      {host && (
        <div class="code-card">
          <div class="code-block">
            <span class="label">{t("plugins.music-together.menu.click-to-copy-id", "Copy Host ID")}</span>
            <div class="code-row">
              <code class="host-id">{together.id}</code>
              <button type="button" class="button small" onClick={() => copy(together.id)}>
                {t("plugins.music-together.menu.click-to-copy-id", "Copy Host ID")}
              </button>
            </div>
          </div>
          {together.roomCode && (
            <div class="code-block">
              <span class="label">{t("plugins.music-together.menu.listen-together-code", "Listen Together room code")}</span>
              <div class="code-row">
                <code class="host-id">{together.roomCode}</code>
                <button
                  type="button"
                  class="button small"
                  onClick={() =>
                    copy(together.roomCode, t("plugins.music-together.toast.room-code-copied", "Room code copied to clipboard"))
                  }
                >
                  {t("plugins.music-together.menu.copy-room-code", "Copy code")}
                </button>
              </div>
              {together.roomInviteLink && (
                <button
                  type="button"
                  class="button small"
                  onClick={() =>
                    copy(
                      together.roomInviteLink as string,
                      t("plugins.music-together.toast.invite-link-copied", "Invite link copied to clipboard"),
                    )
                  }
                >
                  {t("plugins.music-together.menu.copy-invite-link", "Copy invite link")}
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {host && together.joinRequests.length > 0 && (
        <div class="field">
          <span>{t("plugins.music-together.menu.join-requests", "Waiting to join Listen Together")}</span>
          <ul class="people">
            {together.joinRequests.map((request) => (
              <li key={request.userId}>
                <span class="name">{request.username}</span>
                <button type="button" class="button small" onClick={() => together.approveJoin(request.userId)}>
                  {t("plugins.music-together.ui.approve", "Approve")}
                </button>
                <button type="button" class="button small" onClick={() => together.rejectJoin(request.userId)}>
                  {t("plugins.music-together.ui.reject", "Reject")}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {host && together.pendingSuggestions.length > 0 && (
        <div class="field">
          <span>{t("plugins.music-together.menu.pending-suggestions", "Pending song suggestions")}</span>
          <ul class="people">
            {together.pendingSuggestions.map((suggestion) => {
              const decision = together.suggestionDecisions[suggestion.id];
              return (
                <li key={suggestion.id}>
                  <span class="suggestion-meta">
                    <span class="name">{suggestion.trackInfo.title}</span>
                    <small>
                      {t("plugins.music-together.ui.suggested-by", "{{name}} · {{artist}}", {
                        name: suggestion.fromUsername,
                        artist: suggestion.trackInfo.artist,
                      })}
                    </small>
                  </span>
                  {decision ? (
                    <span class="tag">
                      {decision === "approve"
                        ? t("plugins.music-together.ui.approving", "approving…")
                        : t("plugins.music-together.ui.rejecting", "rejecting…")}
                    </span>
                  ) : (
                    <>
                      <button type="button" class="button small" onClick={() => together.approveSuggestion(suggestion.id)}>
                        {t("plugins.music-together.ui.approve", "Approve")}
                      </button>
                      <button type="button" class="button small" onClick={() => together.rejectSuggestion(suggestion.id)}>
                        {t("plugins.music-together.ui.reject", "Reject")}
                      </button>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {!host && together.canSuggest && (
        <p class="hint">{t("plugins.music-together.ui.suggest-hint", "Use a song's menu or the player menu to suggest it to the host.")}</p>
      )}
      {!host && together.submittedSuggestions.length > 0 && (
        <div class="field">
          <span>{t("plugins.music-together.menu.submitted-suggestions", "Waiting for host review")}</span>
          <ul class="people">
            {together.submittedSuggestions.map((suggestion) => (
              <li key={suggestion.id}>
                <span class="suggestion-meta">
                  <span class="name">{suggestion.trackInfo.title}</span>
                  <small>{suggestion.trackInfo.artist}</small>
                </span>
                <span class="tag">{t("plugins.music-together.ui.waiting", "waiting")}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {together.connection && (
        <div class="field">
          <span>{t("plugins.music-together.menu.peerjs-permissions", "PeerJS guest permissions")}</span>
          {host ? (
            <div class="segmented" role="radiogroup">
              {PERMISSIONS.map((permission) => (
                <button
                  type="button"
                  role="radio"
                  aria-checked={together.permission === permission}
                  title={together.permissionLabel(permission)}
                  onClick={() => void together.setPermission(permission)}
                >
                  {t("plugins.music-together.settings.defaultPermission.options." + permission, together.permissionLabel(permission))}
                </button>
              ))}
            </div>
          ) : null}
          {(host || together.connection?.mode === "guest") && <p class="hint">{together.permissionLabel(together.permission)}</p>}
          <p class="hint">
            {t(
              "plugins.music-together.ui.peerjs-permissions-hint",
              "Applies only to guests who joined with a Host ID (PeerJS). Listen Together room guests follow the host and can suggest songs.",
            )}
          </p>
        </div>
      )}
      <div class="field">
        <span>{t("plugins.music-together.menu.connected-users", "Connected Users")}</span>
        {people.length === 0 ? (
          <p class="hint">{t("plugins.music-together.menu.empty-user", "No connected users")}</p>
        ) : (
          <ul class="people">
            {people.map((person) => (
              <User
                key={`${person.id}-${person.roomUserId ?? "peer"}`}
                user={person}
                t={t}
                onKick={host && person.roomUserId && !person.host ? () => together.kickUser(person.roomUserId as string) : undefined}
              />
            ))}
          </ul>
        )}
      </div>
      <button
        type="button"
        class="button danger wide"
        onClick={() => {
          together.stop();
          toast(
            host
              ? t("plugins.music-together.toast.closed", "Music Together closed")
              : t("plugins.music-together.toast.disconnected", "Music Together disconnected"),
          );
        }}
      >
        {host
          ? t("plugins.music-together.menu.close", "Close Music Together")
          : t("plugins.music-together.menu.disconnect", "Disconnect Music Together")}
      </button>
    </>
  );
}
const CHECK_ORDER: readonly CheckId[] = ["signaling", "stun", "turn", "nat"];

const CHECK_LABEL: Record<CheckId, string> = {
  signaling: "Signaling server",
  stun: "Direct connection (STUN)",
  turn: "Relay fallback (TURN)",
  nat: "Network type (NAT)",
};

const NAT_LABEL: Record<NatType, string> = {
  open: "Open / cone (direct works)",
  symmetric: "Symmetric (relay required)",
  blocked: "UDP or STUN blocked",
  unknown: "Undetermined",
};

const isNatType = (value: string | undefined): value is NatType => value !== undefined && Object.hasOwn(NAT_LABEL, value);

const VERDICT_TEXT: Record<DiagnosticResult["verdict"], string> = {
  good: "Direct connections should work on this network.",
  relay: "Direct connections may fail here; a relay will be used (works, but adds latency).",
  blocked: "This network will likely block Music Together. Try another network or a VPN.",
  limited: "Couldn't fully determine this network. Direct connections may still work; if they fail, try another network.",
  "no-signaling": "Can't reach the Music Together server. Check your firewall or internet connection.",
};

/** The diagnostics card: runs on open, fills each row as its check resolves. */
function Diagnostics({ iceServerEntries, copyDiagnostics, t, toast }: PanelProps) {
  const [open, setOpen] = useState(false);
  return (
    <section class="diagnostics">
      <button type="button" class="button wide" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open
          ? t("plugins.music-together.menu.diagnostics.title", "Connection diagnostics")
          : t("plugins.music-together.menu.diagnostics.test", "Test connection")}
      </button>
      {open && <DiagnosticsRun entries={iceServerEntries} t={t} copyDiagnostics={copyDiagnostics} toast={toast} />}
    </section>
  );
}

function DiagnosticsRun({
  entries,
  t,
  copyDiagnostics,
  toast,
}: {
  entries: readonly string[];
  t: Translate;
  copyDiagnostics(text: string): void;
  toast(message: string): void;
}) {
  const [checks, setChecks] = useState<Partial<Record<CheckId, DiagnosticCheck>>>({});
  const [result, setResult] = useState<DiagnosticResult | null>(null);
  const [failed, setFailed] = useState(false);
  const [running, setRunning] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const serversKey = entries.join("\n");

  useEffect(() => {
    const controller = new AbortController();
    setRunning(true);
    setChecks({});
    setResult(null);
    setFailed(false);
    runDiagnostics(
      parseIceServers(serversKey.split("\n")),
      (check) => {
        if (!controller.signal.aborted) setChecks((current) => ({ ...current, [check.id]: check }));
      },
      controller.signal,
    ).then(
      (next) => {
        if (controller.signal.aborted) return;
        setResult(next);
        setRunning(false);
      },
      () => {
        if (controller.signal.aborted) return;
        setFailed(true);
        setRunning(false);
      },
    );
    return () => controller.abort();
  }, [serversKey, attempt]);

  return (
    <div class="diagnostics-body">
      {CHECK_ORDER.map((id) => {
        const check = checks[id];
        return (
          <div class="diagnostics-row" key={id}>
            <span class={`dot${check ? ` ${check.status}` : ""}`} aria-hidden="true" />
            <span class="diagnostics-label">{t(`plugins.music-together.menu.diagnostics.check.${id}`, CHECK_LABEL[id])}</span>
            <span class="diagnostics-detail">
              {check ? diagnosticsDetail(check, t) : t("plugins.music-together.menu.diagnostics.running", "Running checks…")}
            </span>
          </div>
        );
      })}
      {failed ? (
        <p class="message">
          {t("plugins.music-together.menu.diagnostics.verdict.error", "Diagnostics failed to run. Check the console for details.")}
        </p>
      ) : result ? (
        <p class="diagnostics-verdict">
          {t(`plugins.music-together.menu.diagnostics.verdict.${result.verdict}`, VERDICT_TEXT[result.verdict])}
        </p>
      ) : null}
      <div class="row">
        <button
          type="button"
          class="button small"
          onClick={() => {
            // Restarting a check mid-run would abandon the one in flight silently.
            if (running) {
              toast(t("plugins.music-together.toast.diagnostics-running", "Wait for the connection test to finish"));
              return;
            }
            setAttempt(attempt + 1);
          }}
        >
          {t("plugins.music-together.menu.diagnostics.run-again", "Run again")}
        </button>
        <button type="button" class="button small" disabled={!result} onClick={() => result && copyDiagnostics(result.summary)}>
          {t("plugins.music-together.menu.diagnostics.copy", "Copy summary")}
        </button>
      </div>
    </div>
  );
}

function diagnosticsDetail(check: DiagnosticCheck, t: Translate) {
  const failure = check.detail
    ? t("plugins.music-together.menu.diagnostics.detail.check-error", "Check failed: {{reason}}", { reason: check.detail })
    : undefined;
  switch (check.id) {
    case "signaling":
      return check.status === "pass"
        ? t("plugins.music-together.menu.diagnostics.detail.signaling-ok", "Reachable")
        : t("plugins.music-together.menu.diagnostics.detail.signaling-fail", "Unreachable ({{reason}})", {
            reason: check.detail ?? t("plugins.music-together.menu.diagnostics.detail.unknown", "unknown"),
          });
    case "stun":
      if (check.status === "pass") {
        return check.detail ? (
          <PublicIp ip={check.detail} t={t} />
        ) : (
          t("plugins.music-together.menu.diagnostics.detail.stun-ok", "Public address found")
        );
      }
      return failure ?? t("plugins.music-together.menu.diagnostics.detail.stun-fail", "No public address (UDP/STUN blocked)");
    case "turn":
      return check.status === "pass"
        ? t("plugins.music-together.menu.diagnostics.detail.turn-ok", "Relay reachable")
        : (failure ?? t("plugins.music-together.menu.diagnostics.detail.turn-fail", "Relay unreachable"));
    case "nat": {
      const nat = isNatType(check.detail) ? check.detail : "unknown";
      return t(`plugins.music-together.menu.diagnostics.nat.${nat}`, NAT_LABEL[nat]);
    }
  }
}

/**
 * The public IP behind a click-to-reveal, so it stays out of casual screenshots
 * shared for support. A real button, so Enter and Space toggle it natively.
 */
function PublicIp({ ip, t }: { ip: string; t: Translate }) {
  const [revealed, setRevealed] = useState(false);
  return (
    <button type="button" class="reveal" aria-pressed={revealed} onClick={() => setRevealed(!revealed)}>
      {revealed
        ? t("plugins.music-together.menu.diagnostics.detail.public-ip", "Public address: {{ip}}", { ip })
        : t("plugins.music-together.menu.diagnostics.detail.public-ip-hidden", "Public address: click to reveal")}
    </button>
  );
}

function User({ user, t, onKick }: { user: Participant; t: Translate; onKick?: (() => void) | undefined }) {
  return (
    <li>
      <img class="avatar" src={user.thumbnail} alt="" />
      <span class="name">{user.name}</span>
      {user.host && <span class="tag host">{t("plugins.music-together.ui.host", "host")}</span>}
      {!user.connected && <span class="tag">{t("plugins.music-together.ui.offline", "offline")}</span>}
      {onKick && (
        <button type="button" class="button small" onClick={onKick}>
          {t("plugins.music-together.ui.kick", "Remove")}
        </button>
      )}
    </li>
  );
}

const Svg = ({ children }: { children: ComponentChildren }) => (
  <svg viewBox="0 -960 960 960" width="24" height="24" fill="currentColor" aria-hidden="true">
    {children}
  </svg>
);

// Material Symbols "groups".
const PeopleIcon = () => (
  <Svg>
    <path d="M0-240v-63q0-43 44-70t116-27q13 0 25 .5t23 2.5q-14 21-21 44t-7 48v65H0Zm240 0v-65q0-32 17.5-58.5T307-410q32-20 76.5-30t96.5-10q53 0 97.5 10t76.5 30q32 20 49 46.5t17 58.5v65H240Zm540 0v-65q0-26-6.5-49T754-397q11-2 22.5-2.5t23.5-.5q72 0 116 26.5t44 70.5v63H780Zm-455-80h311q-10-20-55.5-35T480-370q-55 0-100.5 15T325-320ZM160-440q-33 0-56.5-23.5T80-520q0-34 23.5-57t56.5-23q34 0 57 23t23 57q0 33-23 56.5T160-440Zm640 0q-33 0-56.5-23.5T720-520q0-34 23.5-57t56.5-23q34 0 57 23t23 57q0 33-23 56.5T800-440Zm-320-40q-50 0-85-35t-35-85q0-51 35-85.5t85-34.5q51 0 85.5 34.5T600-600q0 50-34.5 85T480-480Zm0-80q17 0 28.5-11.5T520-600q0-17-11.5-28.5T480-640q-17 0-28.5 11.5T440-600q0 17 11.5 28.5T480-560Zm1 240Zm-1-280Z" />
  </Svg>
);

const CloseIcon = () => (
  <Svg>
    <path d="m256-200-56-56 224-224-224-224 56-56 224 224 224-224 56 56-224 224 224 224-56 56-224-224-224 224Z" />
  </Svg>
);
