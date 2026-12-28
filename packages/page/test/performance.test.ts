// The performance switches' page-side invariants.

import { expect, test } from "vitest";
import { installAnimationThrottle, isSkippedInPerformanceMode } from "../src/performance.ts";

test("the performance plugins switch skips only the expensive visual plugins", () => {
  expect(isSkippedInPerformanceMode("visualizer", true)).toBe(true);
  expect(isSkippedInPerformanceMode("ambient-mode", true)).toBe(true);
  expect(isSkippedInPerformanceMode("blur-nav-bar", true)).toBe(true);

  expect(isSkippedInPerformanceMode("visualizer", false)).toBe(false);
  expect(isSkippedInPerformanceMode("synced-lyrics", true)).toBe(false);
});

interface AnimateCall {
  keyframes: unknown;
  options?: unknown;
}

interface AnimatableElement {
  animate(keyframes: unknown, options?: unknown): unknown;
}

/** Runs `run` with a bare Element stand-in, whose prototype `installAnimationThrottle` patches. */
function withElement(run: (element: AnimatableElement, calls: AnimateCall[]) => void) {
  const calls: AnimateCall[] = [];
  class FakeElement {
    animate(keyframes: unknown, options?: unknown) {
      calls.push({ keyframes, options });
      return {};
    }
  }
  const globals = globalThis as unknown as { Element: typeof globalThis.Element | undefined };
  const previous = globals.Element;
  globals.Element = FakeElement as unknown as typeof globalThis.Element;
  try {
    run(new FakeElement(), calls);
  } finally {
    globals.Element = previous;
  }
}

test("collapses animations that touch non-composited properties", () => {
  withElement((element, calls) => {
    installAnimationThrottle();

    element.animate([{ visibility: "hidden" }], { duration: 200, iterations: 1 });
    element.animate([{ backgroundColor: "red", maxHeight: "100px" }], { duration: 300 });

    expect(calls).toHaveLength(2);
    expect(calls[0]?.options).toMatchObject({ duration: 0, fill: "forwards", iterations: 1 });
    expect(calls[1]?.options).toMatchObject({ duration: 0, fill: "forwards" });
  });
});

test("leaves composited animations alone", () => {
  withElement((element, calls) => {
    installAnimationThrottle();

    element.animate([{ opacity: 0, transform: "scale(0.9)" }], 200);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.options).toBe(200);
  });
});

test("installing twice does not wrap the native method again", () => {
  withElement((element, calls) => {
    installAnimationThrottle();
    installAnimationThrottle();

    element.animate([{ height: "10px" }], 300);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.options).toMatchObject({ duration: 0 });
  });
});
