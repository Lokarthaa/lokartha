import { type ExtractorInput, RuleBasedExtractor } from "../features";
import {
  APPLICANT,
  buildStatement,
  healthySpecs,
  type TxSpec,
} from "../features/extractor-fixtures";
import { scoreIcs, toIcsInput } from "../ics";
import { generatePersona, PERSONA_IDS, type PersonaId } from "../personas";
import {
  JevExtractor,
  type JevMessage,
  type JevModel,
  type JevTx,
  jevTotals,
} from "./extractor";

/**
 * Offline stand-in for the model: answers from the true labels of the eval case. It is not AI; it
 * exists so the pipeline, the guards and the eval run with no key and no network.
 */
export function labelOracleModel(labels: readonly string[]): JevModel {
  return {
    name: "label-oracle",
    async complete(messages: readonly JevMessage[]) {
      const user = messages.find((m) => m.role === "user");
      const { transactions } = JSON.parse(user?.content ?? "{}") as {
        transactions: JevTx[];
      };
      const allowedIn = new Set(["penjualan", "transfer_pribadi", "lainnya"]);
      const allowedOut = new Set([
        "belanja_usaha",
        "tarik_tunai",
        "transfer_pribadi",
        "lainnya",
      ]);
      const items = transactions.flatMap((t) => {
        const category = labels[t.index];
        const ok = t.direction === "in" ? allowedIn : allowedOut;
        return category !== undefined && ok.has(category)
          ? [{ index: t.index, category, confidence: 0.75, reason: "oracle" }]
          : [];
      });
      return JSON.stringify({ check: jevTotals(transactions), items });
    },
  };
}

export interface JevEvalCase {
  id: string;
  input: ExtractorInput;
  /** True category per statement transaction index. */
  labels: readonly string[];
}

type LabelledSpec = TxSpec & { label?: string };

/**
 * Synthetic case with wording the rules do not know (cooking gas, neighbourhood savings club,
 * money from family). Labels are explicit for these; every other transaction is labelled with the
 * rules' own category, so the case measures only the ambiguous ones.
 */
export function ambiguousCase(): JevEvalCase {
  const extra: LabelledSpec[] = [
    {
      offset: 10,
      direction: "out",
      amount: 85_000,
      party: "AGEN GAS",
      desc: "beli gas elpiji 3kg",
      label: "belanja_usaha",
    },
    {
      offset: 20,
      direction: "out",
      amount: 100_000,
      party: "BU RT",
      desc: "arisan rt",
      label: "transfer_pribadi",
    },
    {
      offset: 30,
      direction: "in",
      amount: 3_000_000,
      party: "IBU SITI",
      desc: "titip uang untuk adik",
      label: "transfer_pribadi",
    },
    {
      offset: 40,
      direction: "out",
      amount: 150_000,
      party: "UD SEJAHTERA",
      desc: "bayar kemasan plastik",
      label: "belanja_usaha",
    },
    {
      offset: 50,
      direction: "in",
      amount: 2_500_000,
      party: "PAK JOKO",
      desc: "pelunasan pesanan katering",
      label: "penjualan",
    },
  ];
  const specs: LabelledSpec[] = [...healthySpecs(), ...extra];
  const input: ExtractorInput = {
    statement: buildStatement(specs),
    applicant: APPLICANT,
  };
  const rules = new RuleBasedExtractor().extract(input);
  const sorted = [...specs].sort((a, b) => a.offset - b.offset);
  const labels = sorted.map(
    (spec, i) =>
      spec.label ??
      rules.inferred.transactions.find((t) => t.index === i)?.category ??
      "pinjaman",
  );
  return { id: "synthetic_ambigu", input, labels };
}

export function personaCases(
  ids: readonly PersonaId[] = PERSONA_IDS,
  seed = 1,
): JevEvalCase[] {
  return ids.map((id) => {
    const p = generatePersona(id, seed);
    return {
      id,
      labels: p.labels,
      input: {
        statement: p.statement,
        ...(p.qris ? { qris: p.qris } : {}),
        ...(p.payroll ? { payroll: p.payroll } : {}),
        applicant: p.applicant,
      },
    };
  });
}

export interface JevEvalRow {
  persona: string;
  transactions: number;
  sent: number;
  source: "jev" | "rules";
  fallback: string;
  changed: number;
  /** Share of transactions where JEV and the rules chose the same category. */
  agreement: number;
  rulesAccuracy: number;
  jevAccuracy: number;
  rulesGrade: string;
  jevGrade: string;
}

const ratio = (a: number, b: number) => (b === 0 ? 1 : a / b);

/**
 * Runs rules and JEV on each case. `makeModel` gets the case's true labels so an offline fake can
 * answer; a real model ignores them. Accuracy is against the labels.
 */
export async function runJevEval(
  makeModel: (labels: readonly string[]) => JevModel,
  cases: readonly JevEvalCase[] = [...personaCases(), ambiguousCase()],
): Promise<JevEvalRow[]> {
  const rows: JevEvalRow[] = [];
  for (const { id, input, labels } of cases) {
    const rules = new RuleBasedExtractor().extract(input);
    const jev = await new JevExtractor(makeModel(labels)).extractAsync(input);
    const jevByIndex = new Map(
      jev.features.inferred.transactions.map((t) => [t.index, t.category]),
    );
    let agree = 0;
    let rulesRight = 0;
    let jevRight = 0;
    const txs = rules.inferred.transactions;
    for (const t of txs) {
      const j = jevByIndex.get(t.index);
      if (j === t.category) agree += 1;
      if (t.category === labels[t.index]) rulesRight += 1;
      if (j === labels[t.index]) jevRight += 1;
    }
    rows.push({
      persona: id,
      transactions: txs.length,
      sent: txs.filter((t) => t.confidence < 0.8).length,
      source: jev.source,
      fallback: jev.fallback ?? "-",
      changed: jev.refined,
      agreement: ratio(agree, txs.length),
      rulesAccuracy: ratio(rulesRight, txs.length),
      jevAccuracy: ratio(jevRight, txs.length),
      rulesGrade: scoreIcs(toIcsInput(rules)).grade,
      jevGrade: scoreIcs(toIcsInput(jev.features)).grade,
    });
  }
  return rows;
}

const pct = (n: number) => `${(n * 100).toFixed(1)}%`;

export function formatJevEval(rows: readonly JevEvalRow[]): string {
  const head =
    "case                           tx  sent changed source fallback              agree  rules  jev    grade(r>j)";
  const lines = rows.map(
    (r) =>
      `${r.persona.padEnd(30)} ${String(r.transactions).padStart(3)} ${String(r.sent).padStart(5)} ${String(r.changed).padStart(7)} ${r.source.padEnd(6)} ${r.fallback.padEnd(21)} ${pct(r.agreement).padStart(6)} ${pct(r.rulesAccuracy).padStart(6)} ${pct(r.jevAccuracy).padStart(6)} ${r.rulesGrade}>${r.jevGrade}`,
  );
  const total = rows.reduce((s, r) => s + r.transactions, 0);
  const agreed = rows.reduce((s, r) => s + r.agreement * r.transactions, 0);
  return [
    head,
    ...lines,
    `overall agreement rules vs jev: ${pct(ratio(agreed, total))} over ${total} transactions`,
  ].join("\n");
}
