import { POPOVER_CSS } from "./style.ts";

export { POPOVER_CSS };

export interface TimeFieldElements {
  field: HTMLDivElement;
  input: HTMLInputElement;
  now: HTMLButtonElement;
}

export interface TimestampLoopPanel {
  root: HTMLDivElement;
  status: HTMLDivElement;
  start: TimeFieldElements;
  end: TimeFieldElements;
  save: HTMLButtonElement;
  loop: HTMLButtonElement;
  pause: HTMLButtonElement;
  disable: HTMLButtonElement;
  clear: HTMLButtonElement;
  close: HTMLButtonElement;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function createTimeField(labelText: string, accessibleName: string): TimeFieldElements {
  const field = element("div", "tl-field");
  const label = element("label", "tl-label", labelText);
  const inputRow = element("div", "tl-input-row");
  const input = element("input", "tl-input");
  input.id = `timestamp-loop-${accessibleName.replaceAll(" ", "-")}`;
  input.type = "text";
  input.inputMode = "numeric";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.placeholder = "mm:ss";
  input.maxLength = 8;
  input.setAttribute("aria-label", accessibleName);
  label.htmlFor = input.id;

  const now = element("button", "tl-now", "Now");
  now.type = "button";
  now.setAttribute("aria-label", `Set ${accessibleName} to current playback position`);
  inputRow.append(input, now);
  field.append(label, inputRow);
  return { field, input, now };
}

/** Build the popover body; behavior and state remain in index.ts. */
export function createPanel(popover: HTMLElement): TimestampLoopPanel {
  const root = element("div", "tl-root");
  const header = element("div", "tl-header");
  const title = element("h2", "tl-title", "A–B Timestamp Loop");
  const close = element("button", "tl-close", "×");
  close.type = "button";
  close.setAttribute("aria-label", "Close Timestamp Loop settings");
  header.append(title, close);

  const status = element("div", "tl-status", "Inactive — saved timestamps will not affect playback.");
  status.setAttribute("role", "status");

  const fields = element("div", "tl-fields");
  const start = createTimeField("START · A", "start time");
  const end = createTimeField("END · B", "end time");
  fields.append(start.field, end.field);

  const hint = element("p", "tl-hint", "Enter mm:ss, hh:mm:ss, or seconds (e.g. 110).");
  const saveRow = element("div", "tl-actions");
  const save = element("button", "tl-button tl-button-primary", "Save range");
  save.type = "button";
  saveRow.append(save);

  const divider = element("div", "tl-divider");
  const modes = element("div", "tl-actions");
  const loop = element("button", "tl-button", "Loop A → B");
  const pause = element("button", "tl-button", "Pause at B");
  const disable = element("button", "tl-button tl-button-muted", "Disable");
  loop.type = pause.type = disable.type = "button";
  modes.append(loop, pause, disable);

  const clearRow = element("div", "tl-row");
  const clear = element("button", "tl-button tl-button-muted", "Clear this track's timestamps");
  clear.type = "button";
  clearRow.append(clear);
  const footnote = element("p", "tl-footnote", "Saved per song · Looping stops on track change or app restart.");

  root.append(header, status, fields, hint, saveRow, divider, modes, clearRow, footnote);
  popover.replaceChildren(root);
  return { root, status, start, end, save, loop, pause, disable, clear, close };
}
