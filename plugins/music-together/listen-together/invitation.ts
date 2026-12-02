// Listen Together room codes and invitation links: Metrolist shares
// https://metrolist.cc/listen?code=<code> (or /party?r=), and its app scheme
// accepts metrolist://listen-together/<code>. An 8-character code is what the
// metroserver uses.

const CODE_LENGTH = 8;
const CODE = new RegExp(`^[A-Z0-9]{${CODE_LENGTH}}$`);

/** The canonical room code, or null when the input is not one. */
export function roomCode(value: string | null | undefined): string | null {
  const code = value?.trim().toUpperCase() ?? "";
  return CODE.test(code) ? code : null;
}

/** A code or any invitation link as the room code, or null. */
export function roomCodeFromInput(input: string): string | null {
  const direct = roomCode(input);
  if (direct) return direct;
  try {
    const url = new URL(input.trim());
    const fromQuery = url.searchParams.get("code") ?? url.searchParams.get("r");
    if (fromQuery) return roomCode(fromQuery);
    if (url.protocol === "metrolist:" && url.hostname === "listen-together") return roomCode(url.pathname.replace(/^\//, ""));
  } catch {
    // Not a URL: only a bare code could have matched above.
  }
  return null;
}

/** The share link for a room code. */
export function roomInviteLink(code: string) {
  const normalized = roomCode(code);
  return normalized ? `https://metrolist.cc/listen?code=${normalized}` : null;
}
