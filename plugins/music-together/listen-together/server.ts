// Listen Together server URL rules, shared by the page and the host.

/** Metrolist's public room server. */
export const DEFAULT_SERVER_URL = "wss://metroserverx.meowery.eu/ws";

/** Metrolist only accepts secure server URLs. */
export function isAllowedListenTogetherServerUrl(url: string): boolean {
  const match = /^(wss?):\/\/(\[[^\]]+\]|[^/:?#]+)(?::([0-9]{1,5}))?(?:[/?#].*)?$/i.exec(url.trim());
  if (!match || match[1]?.toLowerCase() !== "wss") return false;
  const port = match[3];
  return port === undefined || (Number(port) >= 1 && Number(port) <= 65535);
}

/** The configured URL when it is an allowed wss URL, otherwise the public server. */
export function listenTogetherServerUrl(configured: string): string {
  const url = configured.trim();
  return isAllowedListenTogetherServerUrl(url) ? url : DEFAULT_SERVER_URL;
}
