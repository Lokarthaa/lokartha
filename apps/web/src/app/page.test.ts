/** The landing page is read by shop owners too: no web3 or technical terms. */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { JARGON, visibleText } from "../test/plain-words";
import Home from "./page";

describe("landing page", () => {
  const text = visibleText(renderToStaticMarkup(createElement(Home)));

  it("uses no web3 or technical terms", () => {
    expect(text.match(JARGON)?.[0]).toBeUndefined();
  });

  it("offers both ways to get funding", () => {
    expect(text).toMatch(/Pinjaman/);
    expect(text).toMatch(/tagihan/i);
  });
});
