/** Format seconds as mm:ss, or hh:mm:ss when the duration reaches an hour. */
export function formatTime(seconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const remainder = safe % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(remainder).padStart(2, "0");

  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Accepts seconds, mm:ss, or hh:mm:ss. */
export function parseTime(value: string): number | null {
  const input = value.trim();
  if (!input) return null;

  if (/^\d+(?:\.\d+)?$/.test(input)) {
    const seconds = Number(input);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
  }

  const parts = input.split(":");

  if (parts.length !== 2 && parts.length !== 3) {
    return null;
  }

  if (parts.some((part) => !/^\d+$/.test(part))) {
    return null;
  }

  if (parts.length === 2) {
    const [minutesText, secondsText] = parts;

    if (minutesText === undefined || secondsText === undefined) {
      return null;
    }

    const minutes = Number(minutesText);
    const seconds = Number(secondsText);

    if (seconds > 59 || !Number.isFinite(minutes)) {
      return null;
    }

    return minutes * 60 + seconds;
  }

  const [hoursText, minutesText, secondsText] = parts;

  if (hoursText === undefined || minutesText === undefined || secondsText === undefined) {
    return null;
  }

  const hours = Number(hoursText);
  const minutes = Number(minutesText);
  const seconds = Number(secondsText);

  if (seconds > 59 || minutes > 59 || !Number.isFinite(hours)) {
    return null;
  }

  return hours * 3600 + minutes * 60 + seconds;
}
