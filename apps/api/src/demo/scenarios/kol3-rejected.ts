import { fromUnits, type IdebFacility } from "@lokartha/shared";
import { ensure, ensureEqual } from "../../devkit/ensure";
import { CHAIN_STATUS } from "../../devkit/loan-flow";
import type { PersonaChoice } from "../../devkit/persona-time";
import { rupiah } from "../narrate";
import type { Figures, Scenario } from "../scenario";
import type { DemoStack } from "../stack";
import {
  depositNarrated,
  ensureEscrowMatchesCash,
  provisionNarrated,
  read,
} from "../steps";

const NAME = "Arus kas bagus, tetapi riwayat kredit macet: pinjaman ditolak";
const SLUG = "koperasi-riwayat-kredit";
const DEPOSIT = 20_000_000;
const AMOUNT = 5_000_000;
const PERSONA: PersonaChoice = { id: "warung_kol3_arus_kas_bagus", seed: 1 };
const REASON =
  "Riwayat kredit menunjukkan pinjaman lain yang masih berjalan dengan kolektibilitas 3";
const COLLECTIBILITY_LABEL: Record<number, string> = {
  1: "lancar",
  2: "dalam perhatian khusus",
  3: "kurang lancar",
  4: "diragukan",
  5: "macet",
};

interface Score {
  grade: string;
}

interface CreditReview {
  ideb: { verified: boolean; facilities: IdebFacility[] }[];
  flags: string[];
}

async function play(stack: DemoStack): Promise<Figures> {
  const { flow, narrator: say } = stack;
  stack.cast = { person: "Pak Hendra", warung: "Warung Pak Hendra" };

  const setup = await provisionNarrated(stack, SLUG);
  await depositNarrated(stack, setup, DEPOSIT, "BANK-DEMO-0002");
  const applied = await flow.apply(setup, SLUG, AMOUNT, PERSONA);
  const limit = await flow.scored(applied);

  const score = await read<Score>(
    flow,
    applied.officerDid,
    flow.appPath(applied, "/scores"),
    "read the score",
  );
  ensure(
    score.grade === "A" || score.grade === "B",
    `the cash flow grade should be good, not ${score.grade}`,
  );
  say.detail(
    `Penilaian arus kas: nilai ${score.grade}, batas pinjaman yang disarankan ${rupiah(limit)}`,
  );

  say.step(
    "Warung Pak Hendra juga mengirim laporan riwayat kredit (iDeb) dari sumber datanya",
  );
  await flow.prove(applied, "ideb");

  say.step("Petugas koperasi memulai peninjauan dengan tanda tangannya");
  await flow.recover(applied, "StartReview");

  say.step("Petugas membaca tinjauan riwayat kredit");
  const review = await read<CreditReview>(
    flow,
    applied.officerDid,
    flow.appPath(applied, "/credit-review"),
    "read the credit review",
  );
  const [report] = review.ideb;
  ensure(report?.verified === true, "the credit history is not verified");
  const [facility] = report.facilities;
  ensure(facility !== undefined, "the credit history lists no loan");
  ensureEqual(facility.collectibility, 3, "the collectibility");
  ensure(
    review.flags.includes("COLLECTIBILITY_3_PLUS_ACTIVE"),
    "the review does not flag collectibility 3",
  );
  const label = COLLECTIBILITY_LABEL[facility.collectibility] ?? "";
  say.detail(
    `Riwayat kredit terverifikasi: pinjaman lain di ${facility.lender}, sisa ${rupiah(facility.outstanding)}, terlambat ${facility.daysPastDue} hari, kolektibilitas ${facility.collectibility} (${label})`,
  );
  say.detail(
    "Tinjauan menandai kolektibilitas 3 pada pinjaman yang masih berjalan: tanda bahaya yang harus dijawab petugas",
  );

  say.step(
    "Petugas menolak pinjaman dengan alasan tertulis dan menandatanganinya; kas pinjaman tidak tersentuh",
  );
  const cashBefore = await flow.idleCash(applied.pool);
  ensureEqual(fromUnits(cashBefore), DEPOSIT, "the pool's cash before");
  await flow.recover(applied, "Reject", { reason: REASON });
  ensureEqual(await flow.dbStatus(applied), "rejected", "the loan's status");
  ensureEqual(
    (await flow.loanOf(applied)).status,
    CHAIN_STATUS.Rejected,
    "the loan's status on chain",
  );
  ensureEqual(await flow.idleCash(applied.pool), cashBefore, "the pool's cash");
  await ensureEscrowMatchesCash(flow, applied);
  say.detail(`Alasan penolakan: ${REASON}`);
  say.detail(`Kas pinjaman koperasi: ${rupiah(fromUnits(cashBefore))}`);

  return {
    "Nilai kelayakan arus kas": `${score.grade} (batas ${rupiah(limit)})`,
    "Kolektibilitas riwayat kredit": `${facility.collectibility} (${label}), terlambat ${facility.daysPastDue} hari`,
    "Keputusan petugas": "Ditolak",
  };
}

/** A warung with a strong cash flow and a bad credit history: the score is good, the officer still says no. */
export const kol3Rejected: Scenario = { name: NAME, run: play };
