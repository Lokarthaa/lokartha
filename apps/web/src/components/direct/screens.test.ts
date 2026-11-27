/** Renders every level 1 screen and checks what a person can read on it. */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { JARGON, visibleText } from "../../test/plain-words";
import { borrowerFixtures, lenderFixtures } from "./fixtures";

vi.mock("@privy-io/react-auth", () => ({
  usePrivy: () => ({
    ready: true,
    authenticated: false,
    login: () => {},
    getAccessToken: async () => null,
  }),
}));

/** Lenders may be crypto users and can sign in with a wallet; nothing else technical. */
const LENDER_JARGON = new RegExp(JARGON.source.replace("wallet|", ""), "i");

const primaryButtons = (html: string) =>
  html.match(/class="button primary[^"]*"/g)?.length ?? 0;

describe.each(borrowerFixtures)("borrower: $name", ({ element, primary }) => {
  const html = renderToStaticMarkup(element);
  it("uses everyday words only", () => {
    expect(visibleText(html).match(JARGON)?.[0]).toBeUndefined();
  });
  it(`has ${primary} main button`, () => {
    expect(primaryButtons(html)).toBe(primary);
  });
});

describe.each(lenderFixtures)("lender: $name", ({ element, primary }) => {
  const html = renderToStaticMarkup(element);
  it("uses no technical terms beyond signing in with a wallet", () => {
    expect(visibleText(html).match(LENDER_JARGON)?.[0]).toBeUndefined();
  });
  it(`has ${primary} main button`, () => {
    expect(primaryButtons(html)).toBe(primary);
  });
});
