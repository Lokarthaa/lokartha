/** The landing page is read by shop owners too: no web3 or technical terms. */
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { BahasaTetap } from "../components/d/bahasa";
import type { Bahasa } from "../lib/bahasa";
import { JARGON, visibleText } from "../test/plain-words";

let bahasa = "id";
let peran: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === "lk-bahasa"
        ? { name, value: bahasa }
        : name === "lokartha-peran" && peran
          ? { name, value: peran }
          : undefined,
  }),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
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
    expect(english).toMatch(/Working capital, paid back monthly\./);
    expect(english).not.toMatch(/\b(dicicil|pinjaman|cicilan|pendana)\b/i);
  });
});

const markup = async () =>
  renderToStaticMarkup(
    createElement(BahasaTetap, {
      bahasa: "id",
      // biome-ignore lint/correctness/noChildrenProp: createElement's typing wants children in props here.
      children: (await Home()) as ReactElement,
    }),
  );

describe("someone signed in on this browser", () => {
  it.each([
    ["borrower", "/beranda"],
    ["lender", "/lend"],
  ])(
    "a %s keeps the landing, with a chip to their home",
    async (side, home) => {
      peran = side;
      const html = await markup();
      peran = undefined;
      expect(html).toContain(`class="lp-akun" href="${home}"`);
      expect(html).not.toMatch(/href="\/mulai">Masuk/);
    },
  );

  it("ignores a cookie that names no side", async () => {
    peran = "admin";
    const html = await markup();
    peran = undefined;
    expect(html).not.toContain("lp-akun");
  });
});
