import { RogueOperatorResult } from "@lokartha/shared";
import { ensure, ensureEqual } from "../../devkit/ensure";
import { ADMIN_DID } from "../../test/app";
import { rupiah } from "../narrate";
import type { Figures, Scenario } from "../scenario";
import type { DemoStack } from "../stack";
import { ensureEscrowMatchesCash, send } from "../steps";

const NAME = "Operator jahat ditolak kontrak";
const SLUG = "koperasi-operator-jahat";
const DEPOSIT = 20_000_000;

/** What each attempt tried and which guard turned it away, in plain Indonesian. */
const ATTEMPTS: Record<string, { tried: string; guard: string }> = {
  disburse_unapproved: {
    tried: "mencairkan pinjaman yang baru diajukan dan belum disetujui",
    guard: "kontrak hanya mencairkan pinjaman yang sudah disetujui petugas",
  },
  redirect_offramp_to_relayer: {
    tried:
      "mengalihkan rekening tujuan penarikan koperasi ke dirinya sendiri, atas nama pengurus dan pengawas",
    guard:
      "tanda tangan palsu: kontrak memeriksa siapa yang sebenarnya menandatangani",
  },
  withdraw_forged_signatures: {
    tried:
      "menarik seluruh kas koperasi dengan tanda tangan palsu atas nama pengurus dan pengawas",
    guard:
      "tanda tangan palsu: kontrak memeriksa siapa yang sebenarnya menandatangani",
  },
  withdraw_officer_as_manager: {
    tried: "menarik kas dengan seorang petugas menggantikan pengurus",
    guard:
      "kontrak memeriksa peran penanda tangan: penarikan harus disetujui pengurus, bukan petugas",
  },
  withdraw_without_supervisor: {
    tried: "menarik kas hanya dengan tanda tangan pengurus, tanpa pengawas",
    guard: "kontrak menuntut persetujuan pengurus dan pengawas, tidak kurang",
  },
};

async function play(stack: DemoStack): Promise<Figures> {
  const { flow, narrator: say } = stack;
  stack.cast = { person: "Pak Dedi", warung: "Warung Pak Dedi" };

  say.step(
    "Admin membuat koperasi baru beserta kas pinjamannya; petugas, pengurus, dan pengawasnya mendaftarkan kunci tanda tangan mereka",
  );
  const setup = await flow.provision(SLUG);
  say.step(
    `Pengurus mencatat setoran ${rupiah(DEPOSIT)}, lalu admin menyelesaikannya`,
  );
  await flow.deposit(setup, DEPOSIT, "BANK-DEMO-0004");
  ensureEqual(
    await ensureEscrowMatchesCash(flow, setup),
    DEPOSIT,
    "the pool's cash after the deposit",
  );

  const applied = await flow.apply(setup, SLUG);
  ensureEqual(await flow.dbStatus(applied), "submitted", "the loan's status");

  say.step(
    "Operator sistem, pemegang kunci pengirim transaksi, mencoba lima cara memindahkan uang koperasi; semuanya hanya diuji coba, tidak ada yang dikirim",
  );
  const { attempts } = RogueOperatorResult.parse(
    await send(
      flow,
      ADMIN_DID,
      "/admin/scenarios/rogue-operator",
      { koperasiId: setup.koperasiId },
      200,
      "the rogue operator",
    ),
  );
  ensureEqual(attempts.length, Object.keys(ATTEMPTS).length, "the attempts");
  for (const [index, attempt] of attempts.entries()) {
    const text = ATTEMPTS[attempt.attempt];
    ensure(text !== undefined, `unknown attempt ${attempt.attempt}`);
    ensure(
      attempt.reverted && attempt.expected,
      `${attempt.attempt} was not refused by the guard it is about (${attempt.error})`,
    );
    ensure(
      attempt.offRampIsRelayer !== true,
      "the payout destination already is the operator's",
    );
    // The unapproved loan is a real one: the application made above.
    if (attempt.attempt === "disburse_unapproved") {
      ensureEqual(attempt.subject, "submitted_loan", "the loan it aimed at");
    }
    say.detail(
      `Percobaan ${index + 1}: operator mencoba ${text.tried}. Ditolak (${attempt.error}): ${text.guard}`,
    );
  }

  say.step("Tidak ada uang yang berpindah; semua catatan diperiksa");
  const cash = await ensureEscrowMatchesCash(flow, setup);
  ensureEqual(cash, DEPOSIT, "the pool's cash after the attempts");
  say.detail(`Kas pinjaman koperasi tetap ${rupiah(cash)}`);

  return {
    "Percobaan ditolak kontrak": `${attempts.length} dari ${attempts.length}`,
    "Kas pinjaman koperasi": rupiah(cash),
  };
}

/** The operator's key tries to move a koperasi's cash five ways; the pool refuses each. */
export const rogueOperator: Scenario = { name: NAME, run: play };
