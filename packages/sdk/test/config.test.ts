import { expect, test } from "vitest";
import { config, normalizeConfig, normalizeOrder, numberVariant, onPlatform, selectVariant } from "../src/config.ts";
import { performanceModeFeatureFlags, performanceModeOverrides } from "../src/core-config.ts";

test("onPlatform: no list means every platform", () => {
  expect(onPlatform(undefined, "linux")).toBe(true);
  expect(onPlatform(["win32", "darwin"], "linux")).toBe(false);
  expect(onPlatform(["linux"], "linux")).toBe(true);
});

test("numbers: sliders for bounded ranges of at most 1000 steps", () => {
  expect(numberVariant(config.number(1, { label: "", min: 0, max: 10 }))).toBe("slider");
  expect(numberVariant(config.number(1, { label: "", min: 0, max: 10, step: 0.001 }))).toBe("stepper");
  expect(numberVariant(config.number(1, { label: "", min: 0, max: 10, variant: "stepper" }))).toBe("stepper");
  expect(numberVariant(config.number(1, { label: "", min: 0, max: 1e6, variant: "slider" }))).toBe("slider");
  // A slider needs both ends.
  expect(numberVariant(config.number(1, { label: "", min: 0, variant: "slider" }))).toBe("stepper");
});

test("orderable fields complete the stored order without adding or dropping entries", () => {
  const options = [
    { value: "a", label: "A" },
    { value: "b", label: "B" },
    { value: "c", label: "C" },
  ] as const;
  expect(normalizeOrder(undefined, options)).toEqual(["a", "b", "c"]);
  expect(normalizeOrder(["c", "a"], options)).toEqual(["c", "a", "b"]);
  // Unknown and repeated entries are dropped.
  expect(normalizeOrder(["b", "b", "x"], options)).toEqual(["b", "a", "c"]);
  // The schema normalizes the stored list on read.
  const shape = { order: config.orderable(["a", "b", "c"], options, { label: "Order" }) };
  expect(normalizeConfig(shape, { order: ["b"] }).order).toEqual(["b", "a", "c"]);
});

test("removable orderable fields keep the saved entries, even an empty list", () => {
  const options = [
    { value: "a", label: "A" },
    { value: "b", label: "B" },
  ] as const;
  expect(normalizeOrder(["b"], options, false)).toEqual(["b"]);
  expect(normalizeOrder([], options, false)).toEqual([]);
  const shape = { order: config.orderable(["a", "b"], options, { label: "Order", removable: true }) };
  expect(normalizeConfig(shape, { order: ["b"] }).order).toEqual(["b"]);
  expect(normalizeConfig(shape, { order: [] }).order).toEqual([]);
  expect(normalizeConfig(shape, {}).order).toEqual(["a", "b"]);
});

test("performanceModeOverrides layers performance flags under user overrides", () => {
  const user = { web_animated_actions: true, kevlar_tuner_thumbnail_factor: 2 };
  const merged = performanceModeOverrides(user, true);

  expect(merged.web_animated_actions).toBe(true);
  expect(performanceModeOverrides({ web_animated_actions: false }, true).web_animated_actions).toBe(false);
  expect(merged.kevlar_tuner_thumbnail_factor).toBe(2);
  expect(merged.web_watch_cinematics_disabled_by_default).toBe(true);
  expect(performanceModeFeatureFlags.web_animated_actions).toBe(false);
  expect(performanceModeOverrides(user, false)).toEqual(user);
});

test("selects: chips for up to 8 options", () => {
  const options = (n: number) => Array.from({ length: n }, (_, i) => ({ value: String(i), label: String(i) }));
  expect(selectVariant(config.select("0", options(8), { label: "" }))).toBe("chips");
  expect(selectVariant(config.select("0", options(9), { label: "" }))).toBe("dropdown");
  expect(selectVariant(config.select("0", options(2), { label: "", variant: "dropdown" }))).toBe("dropdown");
});
