import { useEffect, useSyncExternalStore } from "react";

// Each report is numbered so the screen shows it once: reopening the screen does not show an old result again.
let feedback = { message: "", seq: 0 };
let shown = 0;
const listeners = new Set<() => void>();
export function reportControl(message: string) {
  feedback = { message, seq: feedback.seq + 1 };
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
/** Hands each slash command result to `show` exactly once, on whichever screen is open when it arrives or opens next. */
export function useControlFeedback(show: (message: string) => void) {
  const current = useSyncExternalStore(subscribe, () => feedback);
  useEffect(() => {
    if (current.seq <= shown) return;
    shown = current.seq;
    show(current.message);
  }, [current, show]);
}
