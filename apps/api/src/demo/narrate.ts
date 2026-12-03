import type { FlowStep } from "../devkit/loan-flow";
import type { ScenarioResult } from "./scenario";

/** Rupiah with dot separators: `Rp50.000.000`. */
export function rupiah(amount: number): string {
  const sign = amount < 0 ? "-" : "";
  return `${sign}Rp${Math.abs(Math.round(amount))
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ".")}`;
}

/** The borrower a scenario is about, as the narration names them. */
export interface Cast {
  person: string;
  warung: string;
}

export const MAS_JOSJIS: Cast = {
  person: "Mas Josjis",
  warung: "Warung Mas Josjis",
};

/** What the demo says as the loan flow reaches each stage, about `cast`. */
export function flowStepText(step: FlowStep, cast: Cast): string {
  const { person, warung } = cast;
  switch (step) {
    case "membership":
      return `${person} mendaftar jadi anggota koperasi dan pengurus menyetujuinya`;
    case "kyc":
      return `Identitas ${person} dicocokkan lewat eKYC (KTP dan swafoto)`;
    case "consents":
      return `${warung} memberi dua persetujuan data: arus kas dan riwayat kredit`;
    case "application":
      return `${person} mengajukan pinjaman`;
    case "proofs":
      return `${warung} mengirim bukti mutasi rekening bank dan penjualan QRIS dari sumber datanya`;
    case "features":
      return "Sistem menghitung ciri-ciri arus kas dari bukti itu";
    case "score":
      return `Sistem menilai kelayakan ${warung} dan menandatangani skornya`;
    case "start_review":
      return "Petugas koperasi memulai peninjauan dengan tanda tangannya";
    case "credit_review":
      return "Petugas memeriksa riwayat kredit dan mencatat tinjauannya";
    case "field_visit":
      return `Petugas mengunjungi ${warung} dan mengisi hasil kunjungan`;
    case "decision":
      return "Petugas memutuskan menyetujui pinjaman";
    case "approval_signature":
      return "Petugas menandatangani persetujuan, lalu kas pinjaman mencatatnya";
  }
}

export interface Narrator {
  readonly quiet: boolean;
  /** A plain line, outside any scenario. */
  note(text: string): void;
  /** Opens a scenario: a heading, and the step count starts again. */
  scenario(title: string): void;
  /** The next numbered step. */
  step(text: string): void;
  /** A detail under the current step. */
  detail(text: string): void;
  /** The table of results that closes the demo. */
  summary(results: ScenarioResult[]): void;
}

const PASS = "LULUS";
const FAIL = "GAGAL";

/** One row of the summary table per figure; the name and result sit on the first. */
function summaryRows(results: ScenarioResult[]): string[][] {
  return results.flatMap((result) => {
    const verdict = result.ok ? PASS : FAIL;
    const figures = Object.entries(result.figures).map(
      ([label, value]) => `${label}: ${value}`,
    );
    const lines = result.ok ? figures : [result.error ?? "gagal", ...figures];
    const [first = "", ...rest] = lines;
    return [
      [result.name, verdict, first],
      ...rest.map((line) => ["", "", line]),
    ];
  });
}

export function formatSummary(results: ScenarioResult[]): string {
  const header = ["Skenario", "Hasil", "Angka penting"];
  const rows = [header, ...summaryRows(results)];
  const widths = header.map((_, column) =>
    Math.max(...rows.map((row) => (row[column] ?? "").length)),
  );
  const line = (row: string[]): string =>
    row
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join("  | ")
      .trimEnd();
  const rule = widths.map((width) => "-".repeat(width)).join("--+-");
  const [head, ...body] = rows;
  return [line(head ?? header), rule, ...body.map(line)].join("\n");
}

/** Plain-Indonesian narration to `write` (the console by default), or silence with `quiet`. */
export function createNarrator(
  options: { quiet?: boolean; write?: (text: string) => void } = {},
): Narrator {
  const quiet = options.quiet ?? false;
  const write = options.write ?? ((text: string) => console.log(text));
  let steps = 0;
  const say = (text: string): void => {
    if (!quiet) write(text);
  };
  return {
    quiet,
    note: say,
    scenario(title) {
      steps = 0;
      say(`\n=== ${title} ===`);
    },
    step(text) {
      steps += 1;
      say(`Langkah ${steps}: ${text}`);
    },
    detail(text) {
      say(`    ${text}`);
    },
    summary(results) {
      say(`\n${formatSummary(results)}`);
    },
  };
}
