/** CSS injected by the Pear plugin host. Kept as a TS string because the
 * current Windows plugin bundler treats the `?inline` CSS suffix as a path.
 */
export const POPOVER_CSS = String.raw`.pear-picker-popover.pear-timestamp-loop-popover {
  box-sizing: border-box;
  width: 324px;
  max-width: min(324px, calc(100vw - 24px));
  max-height: min(440px, calc(100vh - 24px));
  overflow: auto;
  position-try-fallbacks: flip-block;
  padding: 12px;
}

.pear-timestamp-loop-popover .tl-root {
  display: grid;
  gap: 8px;
  min-width: 0;
  box-sizing: border-box;
  color: var(--ytmusic-text-primary, #f1f1f1);
  font: 400 13px Roboto, Arial, sans-serif;
}

.pear-timestamp-loop-popover .tl-header,
.pear-timestamp-loop-popover .tl-row,
.pear-timestamp-loop-popover .tl-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.pear-timestamp-loop-popover .tl-header { justify-content: space-between; }
.pear-timestamp-loop-popover .tl-title { margin: 0; font-size: 14px; font-weight: 600; }

.pear-timestamp-loop-popover .tl-close {
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  color: inherit;
  background: transparent;
  cursor: pointer;
  font-size: 19px;
}

.pear-timestamp-loop-popover .tl-status {
  padding: 6px 9px;
  border: 1px solid var(--ytmusic-divider, rgb(255 255 255 / 10%));
  border-radius: 7px;
  color: var(--ytmusic-text-secondary, #c4c7c5);
  background: rgb(255 255 255 / 4%);
  line-height: 1.35;
}

.pear-timestamp-loop-popover .tl-status[data-active="true"] {
  border-color: rgb(129 199 132 / 45%);
  color: #a5d6a7;
  background: rgb(129 199 132 / 9%);
}

.pear-timestamp-loop-popover .tl-fields { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.pear-timestamp-loop-popover .tl-field { display: grid; min-width: 0; gap: 4px; }
.pear-timestamp-loop-popover .tl-label { color: var(--ytmusic-text-secondary, #bdbdbd); font-size: 10px; font-weight: 700; letter-spacing: .07em; }
.pear-timestamp-loop-popover .tl-input-row { display: flex; min-width: 0; gap: 4px; }

.pear-timestamp-loop-popover .tl-input {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  height: 34px;
  padding: 0 9px;
  border: 1px solid #55575b;
  border-radius: 6px;
  outline: none;
  color: #fff;
  background: #303134;
  font: 600 14px Roboto, Arial, sans-serif;
  font-variant-numeric: tabular-nums;
}

.pear-timestamp-loop-popover .tl-input:focus { border-color: #8ab4f8; }
.pear-timestamp-loop-popover .tl-now {
  flex: 0 0 auto;
  padding: 0 9px;
  border: 1px solid #55575b;
  border-radius: 6px;
  color: #d7e3f8;
  background: #303134;
  cursor: pointer;
  font: 500 11px Roboto, Arial, sans-serif;
}

.pear-timestamp-loop-popover .tl-hint,
.pear-timestamp-loop-popover .tl-footnote { margin: 0; color: var(--ytmusic-text-secondary, #9aa0a6); font-size: 11px; line-height: 1.3; }
.pear-timestamp-loop-popover .tl-footnote { padding: 0 4px; user-select: none; }
.pear-timestamp-loop-popover .tl-divider { height: 1px; background: rgb(255 255 255 / 10%); }
.pear-timestamp-loop-popover .tl-actions { flex-wrap: wrap; }

.pear-timestamp-loop-popover .tl-button {
  min-height: 32px;
  padding: 0 10px;
  border: 1px solid #55575b;
  border-radius: 6px;
  color: inherit;
  background: #303134;
  cursor: pointer;
  font: 500 12px Roboto, Arial, sans-serif;
}

.pear-timestamp-loop-popover .tl-close:hover,
.pear-timestamp-loop-popover .tl-button:hover,
.pear-timestamp-loop-popover .tl-now:hover { background: rgb(255 255 255 / 12%); }
.pear-timestamp-loop-popover .tl-button[aria-pressed="true"] { border-color: #8ab4f8; color: #d7e3f8; background: rgb(138 180 248 / 16%); }
.pear-timestamp-loop-popover .tl-button-primary { border-color: #8ab4f8; color: #172334; background: #a8c7fa; font-weight: 700; }
.pear-timestamp-loop-popover .tl-button-primary:hover { background: #c2d7fb; }
.pear-timestamp-loop-popover .tl-button-muted { border-color: transparent; color: var(--ytmusic-text-secondary, #bdbdbd); background: transparent; }

.pear-timestamp-loop-button {
  width: 44px;
  min-width: 44px;
  padding: 0 !important;
  font: 700 11px Roboto, Arial, sans-serif !important;
  letter-spacing: -0.06em;
  user-select: none;
}

.pear-timestamp-loop-button[aria-pressed="true"] { color: #a8c7fa !important; background: rgb(138 180 248 / 16%) !important; }
.pear-timestamp-loop-button[aria-pressed="true"]:hover { background: rgb(138 180 248 / 25%) !important; }
`;
