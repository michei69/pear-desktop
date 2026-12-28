import { describe, expect, test } from "vitest";
import { flatten, groupKey, translator } from "../src/i18n.ts";
import { YTM_NAME } from "../src/util.ts";

describe("translator", () => {
  test("fills {{applicationName}} without the caller passing it, as pear-desktop's strings expect", () => {
    const t = translator({ "plugins.amuse.description": "Adds {{applicationName}} support" });
    expect(t("plugins.amuse.description")).toBe(`Adds ${YTM_NAME} support`);
  });

  test("lets the caller's variables win, and leaves unknown placeholders alone", () => {
    const t = translator({ greeting: "{{applicationName}}: {{title}} {{missing}}" });
    expect(t("greeting", undefined, { applicationName: "X", title: "Song" })).toBe("X: Song {{missing}}");
  });
});

test("group keys are slugs of the heading", () => {
  expect(groupKey("Window & Tray")).toBe("settings-ui.groups.window-tray");
  expect(groupKey(" HTTPS ")).toBe("settings-ui.groups.https");
});

test("flatten joins nested keys with dots", () => {
  expect(flatten({ a: { b: "x", c: { d: "y" } }, e: "z" })).toEqual({ "a.b": "x", "a.c.d": "y", e: "z" });
});
