import { definePlugin } from "@pear/sdk";
import { OPEN_CLASS, toastsClosedDuringBatch, type ToastClassChange } from "./batch.ts";

const AUTO_CLOSE_MS = 3_000;

type Toast = HTMLElement & { close?: () => void };

export default definePlugin({
  id: "toast-autoclose",
  name: "Close toasts after three seconds",
  description: "Closes YTM's notifications in the bottom left after three seconds.",
  enabledByDefault: true,
  page: {
    start(ctx) {
      // performance.disableHeavyObservers: skip the app-wide class watcher.
      if (ctx.core?.("performance").disableHeavyObservers === true) return;
      const root = ctx.$<HTMLElement>("app") ?? document.body;
      const timers = new Map<Toast, ReturnType<typeof setTimeout>>();
      /** Toasts already told to close, until they close or leave the page. */
      const fired = new WeakSet<Toast>();
      let frame: number | undefined;

      const stopTimer = (toast: Toast) => {
        const timer = timers.get(toast);
        if (timer !== undefined) ctx.clearTimeout(timer);
        timers.delete(toast);
      };

      const forget = (node: Element) => {
        if (!(node instanceof HTMLElement)) return;
        if (node.localName === "tp-yt-paper-toast") {
          stopTimer(node as Toast);
          fired.delete(node as Toast);
        }
        for (const toast of node.querySelectorAll<Toast>("tp-yt-paper-toast")) {
          stopTimer(toast);
          fired.delete(toast);
        }
      };

      const closeToast = (toast: Toast) => {
        timers.delete(toast);
        if (!toast.isConnected || !toast.classList.contains(OPEN_CLASS)) return;
        if (fired.has(toast)) return;
        fired.add(toast);

        const closeButton = toast.querySelector<HTMLElement>("#close-button button");
        if (closeButton) closeButton.click();
        else toast.close?.();
      };

      const arm = (toast: Toast) => {
        if (timers.has(toast) || fired.has(toast)) return;
        if (!toast.classList.contains(OPEN_CLASS)) return;
        timers.set(
          toast,
          ctx.setTimeout(() => closeToast(toast), AUTO_CLOSE_MS),
        );
      };

      const scan = () => {
        for (const toast of [...timers.keys()]) {
          if (!toast.isConnected || !toast.classList.contains(OPEN_CLASS)) {
            stopTimer(toast);
            fired.delete(toast);
          }
        }
        for (const toast of ctx.$$<Toast>("toast", root)) arm(toast);
      };

      // One scan per batch of DOM changes, however many mutations it took.
      const schedule = () => {
        if (frame !== undefined) return;
        frame = requestAnimationFrame(() => {
          frame = undefined;
          scan();
        });
      };

      const toastOf = (node: Node): Toast | null => (node instanceof Element ? node.closest<Toast>("tp-yt-paper-toast") : null);

      const isToastRelated = (node: Node) =>
        toastOf(node) !== null || (node instanceof Element && node.querySelector("tp-yt-paper-toast") !== null);

      /** Forgets every toast that closed in this batch, so a reused element is re-armed by the scan. */
      const forgetClosed = (mutations: MutationRecord[]) => {
        const changes: ToastClassChange<Toast>[] = [];
        for (const mutation of mutations) {
          if (mutation.type !== "attributes" || mutation.attributeName !== "class") continue;
          // Only a toast's own class change can close it; scanning every class
          // change in the app was the expensive part of this observer.
          if (!(mutation.target instanceof HTMLElement) || mutation.target.localName !== "tp-yt-paper-toast") continue;
          changes.push({ toast: mutation.target as Toast, oldValue: mutation.oldValue });
        }
        for (const toast of toastsClosedDuringBatch(changes, (toast) => toast.classList.contains(OPEN_CLASS))) forget(toast);
      };

      scan();
      // attributeOldValue: a close+reopen inside one batch must not keep the old message's deadline.
      ctx.observe(
        root,
        { childList: true, subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ["class"] },
        (mutations) => {
          forgetClosed(mutations);
          let relevant = false;
          for (const mutation of mutations) {
            for (const node of mutation.removedNodes) if (node instanceof Element) forget(node);
            // A reused toast opens by changing its own class, with no childList mutation.
            if (mutation.type === "attributes") {
              if (mutation.target instanceof HTMLElement && mutation.target.localName === "tp-yt-paper-toast") relevant = true;
              continue;
            }
            if (relevant) continue;
            if (isToastRelated(mutation.target) || [...mutation.addedNodes].some(isToastRelated)) relevant = true;
          }
          if (relevant) schedule();
        },
      );

      ctx.onCleanup(() => {
        if (frame !== undefined) cancelAnimationFrame(frame);
        for (const timer of timers.values()) ctx.clearTimeout(timer);
        timers.clear();
      });
    },
  },
});
