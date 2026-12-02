import type { WaitForOptions } from "@pear/sdk";

export interface WaitOptions extends WaitForOptions {
  signal?: AbortSignal;
}

interface Waiter {
  selector: string;
  resolve(element: Element): void;
  reject(error: unknown): void;
}

interface RootWaiters {
  observer: MutationObserver;
  waiters: Set<Waiter>;
}

// One observer per root serves every pending selector: a page that waits for five
// elements used to run five document queries on every mutation batch.
const roots = new WeakMap<ParentNode, RootWaiters>();

function waitersFor(root: ParentNode): RootWaiters {
  let state = roots.get(root);
  if (state) return state;
  const waiters = new Set<Waiter>();
  const observer = new MutationObserver(() => {
    for (const waiter of [...waiters]) {
      const element = root.querySelector(waiter.selector);
      if (element) waiter.resolve(element);
    }
    if (waiters.size === 0) observer.disconnect();
  });
  observer.observe(root as Node, { childList: true, subtree: true });
  state = { observer, waiters };
  roots.set(root, state);
  return state;
}

/**
 * Resolves with the first element matching `selector`, observing the DOM until it appears.
 * Rejects with the signal's reason once it aborts, even if the element is already there.
 */
export function waitForSelector<E extends Element>(selector: string, options: WaitOptions = {}): Promise<E> {
  // An aborted signal never fires "abort" again: the observer would run forever.
  if (options.signal?.aborted) return Promise.reject(options.signal.reason);
  const root = options.root ?? document;
  const found = root.querySelector<E>(selector);
  if (found) return Promise.resolve(found);

  return new Promise((resolve, reject) => {
    const state = waitersFor(root);
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      state.waiters.delete(waiter);
      if (state.waiters.size === 0) {
        state.observer.disconnect();
        roots.delete(root);
      }
    };

    const waiter: Waiter = {
      selector,
      resolve(element) {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(element as E);
      },
      reject(error) {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    };

    const onAbort = () => waiter.reject(options.signal?.reason);
    if (options.timeout !== undefined) {
      timer = setTimeout(() => waiter.reject(new Error(`[pear] timed out waiting for ${selector}`)), options.timeout);
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    state.waiters.add(waiter);
    // The element may have appeared between the first check and the observer.
    const late = root.querySelector<E>(selector);
    if (late) waiter.resolve(late);
  });
}

export function domReady(): Promise<void> {
  if (document.readyState !== "loading") return Promise.resolve();
  return new Promise((resolve) => document.addEventListener("DOMContentLoaded", () => resolve(), { once: true }));
}
