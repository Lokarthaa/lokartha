/** The landing page is read by shop owners too: no web3 or technical terms. */
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { BahasaTetap } from "../components/d/bahasa";
import type { Bahasa } from "../lib/bahasa";
import { JARGON, visibleText } from "../test/plain-words";

let bahasa = "id";
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === "lk-bahasa" ? { name, value: bahasa } : undefined,
  }),
}));

const { default: Home } = await import("./page");

const render = async (b: Bahasa) => {
  bahasa = b;
  const halaman = (await Home()) as ReactElement;
  return visibleText(
    renderToStaticMarkup(
      // biome-ignore lint/correctness/noChildrenProp: createElement's typing wants children in props here.
      createElement(BahasaTetap, { bahasa: b, children: halaman }),
    ),
  );
};

describe("landing page", async () => {
  const text = await render("id");
  const english = await render("en");

  it("uses no web3 or technical terms", () => {
    expect(text.match(JARGON)?.[0]).toBeUndefined();
    expect(english.match(JARGON)?.[0]).toBeUndefined();
  });

  it("offers both ways to get funding", () => {
    expect(text).toMatch(/Pinjaman/);
    expect(text).toMatch(/tagihan/i);
    expect(english).toMatch(/loans/i);
    expect(english).toMatch(/invoice/i);
  });

  it("reads in English when English is chosen", () => {
    expect(english).toMatch(/Working capital, paid back weekly\./);
    expect(english).not.toMatch(/\b(dicicil|pinjaman|cicilan|pendana)\b/i);
  });
});
