import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createIgnoreGate } from "../ignore-gate.ts";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

test("holds outgoing state until the frame after the event", async () => {
  const gate = createIgnoreGate(5);

  gate.hold();
  expect(gate.active).toBe(true);

  gate.release();
  // Still held while the echo of the edit may still arrive.
  expect(gate.active).toBe(true);

  await vi.advanceTimersByTimeAsync(5);
  expect(gate.active).toBe(false);
});

test("a second event restarts the hold instead of releasing early", async () => {
  const gate = createIgnoreGate(20);

  gate.hold();
  gate.release();
  await vi.advanceTimersByTimeAsync(5);

  // A new event while the release is pending must keep the gate closed.
  gate.hold();
  await vi.advanceTimersByTimeAsync(30);
  expect(gate.active).toBe(true);

  gate.release();
  await vi.advanceTimersByTimeAsync(20);
  expect(gate.active).toBe(false);
});

test("two overlapping holds stay closed until both release", async () => {
  const gate = createIgnoreGate(10);

  // Two async handlers hold concurrently; the first finisher must not arm the
  // release while the second is still applying its edit.
  gate.hold();
  gate.hold();

  gate.release();
  await vi.advanceTimersByTimeAsync(30);
  expect(gate.active).toBe(true);

  gate.release();
  // Still held for one frame after the last release.
  expect(gate.active).toBe(true);
  await vi.advanceTimersByTimeAsync(10);
  expect(gate.active).toBe(false);
});

test("an extra release cannot open a gate that is still held", async () => {
  const gate = createIgnoreGate(5);

  gate.hold();
  gate.release();
  gate.release();

  expect(gate.active).toBe(true);
  await vi.advanceTimersByTimeAsync(5);
  expect(gate.active).toBe(false);
});

test("reset drops the hold and its pending release", async () => {
  const gate = createIgnoreGate(5);

  gate.hold();
  gate.release();
  gate.reset();

  expect(gate.active).toBe(false);
  await vi.advanceTimersByTimeAsync(20);
  expect(gate.active).toBe(false);
});
