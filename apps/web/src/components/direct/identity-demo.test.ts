import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { visibleText } from "../../test/plain-words";
import { hitungKetuk, IdentityCard } from "./borrower-screens";

vi.mock("@privy-io/react-auth", () => ({
  usePrivy: () => ({ ready: true }),
  useLogin: () => ({ login: () => {} }),
}));

const card = (onDemo?: () => void) =>
  renderToStaticMarkup(
    createElement(IdentityCard, {
      status: "pending" as const,
      busy: null,
      onStart: () => {},
      onRefresh: () => {},
      ...(onDemo ? { onDemo } : {}),
    }),
  );

describe("hidden demo skip on the ID check", () => {
  it("fires only on the third quick tap", () => {
    let s = { n: 0, t: 0 };
    let r = hitungKetuk(s, 1000);
    expect(r.pukul).toBe(false);
    s = r.next;
    r = hitungKetuk(s, 1200);
    expect(r.pukul).toBe(false);
    s = r.next;
    r = hitungKetuk(s, 1400);
    expect(r.pukul).toBe(true);
  });

  it("restarts when the taps are too far apart", () => {
    const r = hitungKetuk({ n: 2, t: 1000 }, 3000);
    expect(r.pukul).toBe(false);
    expect(r.next.n).toBe(1);
  });

  it("adds an invisible control only when a demo skip is allowed", () => {
    expect(card()).not.toContain("lewati-demo");
    const demo = card(() => {});
    expect(demo).toContain("lewati-demo");
    // The audience sees no skip: the control carries no readable label.
    expect(visibleText(demo)).not.toMatch(/lewati|skip|demo|contoh/i);
  });

  it("shows a lender a labelled demo button, only when allowed", () => {
    const lender = (onDemo?: () => void) =>
      visibleText(
        renderToStaticMarkup(
          createElement(IdentityCard, {
            side: "lender",
            status: "pending" as const,
            busy: null,
            onStart: () => {},
            onRefresh: () => {},
            ...(onDemo ? { onDemo } : {}),
          }),
        ),
      );
    expect(lender(() => {})).toContain("Pakai KTP demo");
    expect(lender()).not.toContain("Pakai KTP demo");
  });
});
