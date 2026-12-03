/**
 * The estimate the visitor typed in the hero, shared with the cost row in
 * "Risiko dan biaya" lower on the same page. Empty until something valid is typed.
 */
import { useSyncExternalStore } from "react";

export interface HeroExample {
  amount: number;
  weeks: number;
  cost: number;
}

let current: HeroExample | null = null;
const listeners = new Set<() => void>();

export function setHeroExample(next: HeroExample | null): void {
  if (
    current?.amount === next?.amount &&
    current?.weeks === next?.weeks &&
    current?.cost === next?.cost
  ) {
    return;
  }
  current = next;
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const useHeroExample = (): HeroExample | null =>
  useSyncExternalStore(
    subscribe,
    () => current,
    () => null,
  );
