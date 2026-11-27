import { fromUnits, toUnits } from "@lokartha/shared";
import { and, desc, eq } from "drizzle-orm";
import { koperasi, relayerJobs, repayments } from "../../db/schema";
import { ensure, ensureEqual, ensureStatus } from "../../devkit/ensure";
import { CHAIN_STATUS, json, within } from "../../devkit/loan-flow";
import { assertLedgerConsistent } from "../../fiat/ledger";
import { MAS_JOSJIS, rupiah } from "../narrate";
import type { Figures, Scenario } from "../scenario";
import type { DemoStack } from "../stack";
import {
  ensureEscrowMatchesCash,
  payManually,
  runNextDay,
  runToday,
  shortCode,
} from "../steps";

const NAME = "Mas Josjis lancar sampai lunas";
const SLUG = "koperasi-maju";
const DEPOSIT = 50_000_000;
const AMOUNT = 5_000_000;
/** The share of the warung's QRIS sales the koperasi collects: 5 percent, in basis points. */
const SPLIT_BPS = 500;
const DAYS_PER_WEEK = 7;

async function play(stack: DemoStack): Promise<Figures> {
  const { flow, narrator: say, signers } = stack;
  const { t } = flow;
  stack.cast = MAS_JOSJIS;

  say.step(
    "Admin membuat koperasi beserta kas pinjamannya; petugas, pengurus, dan pengawas mendaftarkan kunci tanda tangan mereka",
  );
  const setup = await flow.provision(SLUG, signers);
  ensureEqual(await flow.idleCash(setup.pool), 0n, "the new pool's cash");
  say.detail("Kas pinjaman koperasi: Rp0");

  say.step(
    `Koperasi ini memotong ${SPLIT_BPS / 100}% penjualan QRIS Warung Mas Josjis untuk cicilan; kekurangannya dibayar sendiri oleh peminjam`,
  );
  await t.admin
    .update(koperasi)
    .set({ qrisSplitBps: SPLIT_BPS })
    .where(eq(koperasi.id, setup.koperasiId));

  say.step(
    `Pengurus mencatat setoran ${rupiah(DEPOSIT)}, lalu admin menyelesaikannya`,
  );
  await flow.deposit(setup, DEPOSIT, "BANK-DEMO-0001");
  ensureEqual(
    fromUnits(await flow.idleCash(setup.pool)),
    DEPOSIT,
    "the pool's cash after the deposit",
  );
  say.detail(`Kas pinjaman koperasi: ${rupiah(DEPOSIT)}`);

  const applied = await flow.apply(setup, SLUG, AMOUNT);
  say.detail(`Pengajuan: ${rupiah(AMOUNT)} selama 8 minggu`);

  const limit = await flow.scored(applied);
  say.detail(`Batas pinjaman yang disarankan: ${rupiah(limit)}`);

  await flow.reviewed(applied);
  const principal = within(limit);
  ensureEqual(principal, AMOUNT, "the approved principal");
  await flow.approve(applied, principal);
  say.detail(`Pinjaman disetujui: ${rupiah(principal)}`);

  say.step(
    "Mas Josjis membaca syarat pinjaman dan menyetujuinya; pinjaman dicairkan ke rekening Warung Mas Josjis",
  );
  const termsResponse = await t.call(
    applied.did,
    "GET",
    flow.appPath(applied, "/terms"),
  );
  await ensureStatus(termsResponse, 200, "read the terms");
  const terms = await json<{ weeklyInstallment: number }>(termsResponse);
  say.detail(`Cicilan per minggu: ${rupiah(terms.weeklyInstallment)}`);
  await flow.confirmTerms(applied);
  const [disbursement] = await t.db
    .select({ txHash: relayerJobs.txHash })
    .from(relayerJobs)
    .where(
      and(
        eq(relayerJobs.applicationId, applied.applicationId),
        eq(relayerJobs.kind, "disburse"),
      ),
    )
    .orderBy(desc(relayerJobs.createdAt));
  const start = await flow.loanOf(applied);
  ensureEqual(start.status, CHAIN_STATUS.Active, "the loan's status on chain");
  ensureEqual(await flow.dbStatus(applied), "active", "the loan's status");
  say.detail(
    `Kas pinjaman koperasi: ${rupiah(fromUnits(await flow.idleCash(applied.pool)))}; kode verifikasi pencairan ${shortCode(disbursement?.txHash)}`,
  );

  const installment = fromUnits(start.weeklyInstallment);
  const weeks = start.scheduleWeeks;
  say.step(
    `Hari demi hari berjalan selama ${weeks} minggu: ${SPLIT_BPS / 100}% penjualan QRIS dipotong untuk cicilan, dan kekurangan tiap minggu dibayar Mas Josjis sendiri`,
  );
  const totalDue = fromUnits(start.totalDue);
  let weekStart = 0;
  let income = 0;
  for (let day = 0; day < weeks * DAYS_PER_WEEK; day++) {
    const ran = day === 0 ? await runToday(flow) : await runNextDay(flow);
    income += ran.incomeCredited;
    await flow.drainAll();
    if (day % DAYS_PER_WEEK !== DAYS_PER_WEEK - 1) continue;
    const week = (day + 1) / DAYS_PER_WEEK;
    const afterSplits = fromUnits((await flow.loanOf(applied)).paid);
    // What the week's installments still lack, never more than the loan still owes.
    const lacking = Math.max(
      0,
      Math.min(installment * week - afterSplits, totalDue - afterSplits),
    );
    if (lacking > 0) await payManually(flow, applied, lacking);
    const paid = afterSplits + lacking;
    say.detail(
      `Minggu ${week}: potongan QRIS ${rupiah(afterSplits - weekStart)}, dibayar sendiri ${rupiah(lacking)}; terbayar ${rupiah(paid)} dari ${rupiah(totalDue)}`,
    );
    weekStart = paid;
  }

  say.step("Pinjaman lunas; semua catatan diperiksa");
  const loan = await flow.loanOf(applied);
  ensureEqual(loan.status, CHAIN_STATUS.Repaid, "the loan's status on chain");
  ensureEqual(loan.paid, loan.totalDue, "the amount paid");
  ensureEqual(await flow.dbStatus(applied), "repaid", "the loan's status");
  await assertLedgerConsistent(t.db);
  const cash = await ensureEscrowMatchesCash(flow, applied);
  const interest = fromUnits(loan.totalDue) - principal;
  ensureEqual(
    loan.totalDue - toUnits(principal),
    toUnits(interest),
    "the interest",
  );
  ensureEqual(
    cash,
    DEPOSIT + interest,
    "the pool's cash against deposit plus interest",
  );
  const payments = await t.db
    .select({ source: repayments.source, amount: repayments.amount })
    .from(repayments)
    .where(eq(repayments.applicationId, applied.applicationId));
  const by = (source: string): number =>
    payments
      .filter((row) => row.source === source)
      .reduce((sum, row) => sum + row.amount, 0);
  ensure(by("va_manual") > 0, "the borrower paid no shortfall by hand");
  ensure(by("qris_split") > 0, "no QRIS split was collected");
  say.detail(
    `Kas pinjaman koperasi: ${rupiah(cash)} (setoran ${rupiah(DEPOSIT)} + bunga ${rupiah(interest)})`,
  );

  return {
    "Pokok pinjaman": rupiah(principal),
    "Bunga diterima koperasi": rupiah(interest),
    "Dipotong dari QRIS": rupiah(by("qris_split")),
    "Dibayar sendiri": rupiah(by("va_manual")),
    "Sisa penjualan QRIS untuk Warung Mas Josjis": rupiah(income),
    "Kas pinjaman akhir": rupiah(cash),
  };
}

/** Mas Josjis, a warung with steady QRIS sales, takes a loan and pays it off. */
export const happyPath: Scenario = { name: NAME, run: play };
