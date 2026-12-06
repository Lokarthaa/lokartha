import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** A chip only looks chosen when its row has the class that styles `.chip.on`. */
describe("apply form chips", () => {
  const css = readFileSync("apps/web/src/app/layar.css", "utf8");
  const form = readFileSync(
    "apps/web/src/components/direct/borrower-screens.tsx",
    "utf8",
  );

  it("styles a chosen chip only inside a cepat row", () => {
    expect(css).toContain(".chip-baris.cepat .chip.on");
  });

  it("puts the business kind and age chips in such a row", () => {
    const rows = form.split("JENIS_USAHA.map")[0] ?? "";
    expect(rows.slice(-200)).toContain('className="chip-baris cepat"');
    const lama = form.split("LAMA_USAHA.map")[0] ?? "";
    expect(lama.slice(-200)).toContain('className="chip-baris cepat"');
  });
});
