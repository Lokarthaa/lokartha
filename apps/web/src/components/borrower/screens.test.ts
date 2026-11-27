/**
 * Renders every borrower screen to static HTML and checks what a borrower can
 * read: plain words only, and one main button per screen.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { API_ERROR_CODES } from "../../../../../packages/server/src/errors";
import { ApiError } from "../../lib/api";
import {
  borrowerDecisionNote,
  borrowerErrorMessage,
} from "../../lib/borrower-copy";
import { JARGON, visibleText } from "../../test/plain-words";
import { screenFixtures } from "./screen-fixtures";

vi.mock("@privy-io/react-auth", () => ({
  usePrivy: () => ({
    ready: true,
    authenticated: false,
    login: () => {},
    logout: () => {},
    getAccessToken: async () => null,
  }),
}));

describe.each(screenFixtures)("$name", ({ element, primary }) => {
  const html = renderToStaticMarkup(element);

  it("uses no web3 or technical terms", () => {
    expect(visibleText(html).match(JARGON)?.[0]).toBeUndefined();
  });

  it(`has ${primary} main button`, () => {
    expect(html.match(/class="button primary[^"]*"/g)?.length ?? 0).toBe(
      primary,
    );
  });
});

describe("borrowerDecisionNote", () => {
  // The exact notes `ensureLoan` writes when it rejects on its own.
  it.each([
    "Peringkat D: ditolak otomatis.",
    "Peringkat C hanya untuk segmen mikro.",
    "Plafon di bawah batas minimum segmen.",
    "Pemohon ada di daftar hitam.",
  ])("rewords %s", (note) => {
    const reworded = borrowerDecisionNote(note);
    expect(reworded).not.toBe(note);
    expect(reworded).not.toMatch(JARGON);
    expect(reworded).not.toMatch(/peringkat/i);
  });

  it("keeps what an officer wrote", () => {
    expect(borrowerDecisionNote("Warung sedang tutup saat survei.")).toBe(
      "Warung sedang tutup saat survei.",
    );
  });
});

describe("borrowerErrorMessage", () => {
  it.each(API_ERROR_CODES)("explains %s in plain words", (code) => {
    const message = borrowerErrorMessage(new ApiError(400, code));
    expect(message).not.toContain(code);
    expect(message.match(JARGON)?.[0]).toBeUndefined();
  });

  it("does not repeat a technical error to the borrower", () => {
    expect(
      borrowerErrorMessage(new Error("wallet provider RPC failed")),
    ).not.toMatch(JARGON);
  });

  it("says what to do about stale evidence", () => {
    expect(borrowerErrorMessage(new ApiError(422, "STALE_DATA"))).toMatch(
      /terbaru/,
    );
  });
});
