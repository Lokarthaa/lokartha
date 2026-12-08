import type { ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * Puts an overlay straight in <body>, so `position: fixed` holds to the
 * screen even when a page wrapper is animated with a transform. On the
 * server (and in render tests) it stays in place.
 */
export function keBody(el: ReactNode, body?: HTMLElement): ReactNode {
  const tujuan =
    body ?? (typeof document === "undefined" ? null : document.body);
  return tujuan ? createPortal(el, tujuan) : el;
}
