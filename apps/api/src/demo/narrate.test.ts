import { describe, expect, it } from "vitest";
import {
  createNarrator,
  FLOW_STEP_TEXT,
  formatSummary,
  rupiah,
} from "./narrate";

const JARGON = /\b(wallet|token|gas|seed phrase|blockchain)\b/i;

describe("narration", () => {
  it("writes Rupiah with dot separators", () => {
    expect(rupiah(50_000_000)).toBe("Rp50.000.000");
    expect(rupiah(634_775)).toBe("Rp634.775");
    expect(rupiah(0)).toBe("Rp0");
  });

  it("numbers the steps of a scenario and starts again for the next", () => {
    const lines: string[] = [];
    const say = createNarrator({ write: (text) => lines.push(text) });
    say.scenario("Satu");
    say.step("pertama");
    say.step("kedua");
    say.scenario("Dua");
    say.step("lagi");
    expect(lines.filter((line) => line.startsWith("Langkah"))).toEqual([
      "Langkah 1: pertama",
      "Langkah 2: kedua",
      "Langkah 1: lagi",
    ]);
  });

  it("prints nothing when quiet", () => {
    const lines: string[] = [];
    const say = createNarrator({ quiet: true, write: (t) => lines.push(t) });
    say.scenario("Satu");
    say.step("pertama");
    say.summary([]);
    expect(lines).toEqual([]);
  });

  it("keeps jargon out of the lines the flow prints", () => {
    for (const text of Object.values(FLOW_STEP_TEXT)) {
      expect(text).not.toMatch(JARGON);
    }
  });

  it("tabulates each scenario with its result and figures", () => {
    const table = formatSummary([
      { name: "Lancar", ok: true, figures: { Pokok: "Rp1", Bunga: "Rp2" } },
      { name: "Macet", ok: false, figures: {}, error: "rusak" },
    ]);
    expect(table).toContain("Lancar");
    expect(table).toContain("LULUS");
    expect(table).toContain("Bunga: Rp2");
    expect(table).toMatch(/Macet\s+\| GAGAL\s+\| rusak/);
  });
});
