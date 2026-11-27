import { toUnits } from "@lokartha/shared";
import { and, eq } from "drizzle-orm";
import { privateKeyToAccount } from "viem/accounts";
import { revertOf } from "../../chain/revert";
import { relayerJobs, withdrawals } from "../../db/schema";
import { ensure, ensureEqual } from "../../devkit/ensure";
import type { PreparedBody } from "../../devkit/loan-flow";
import { abiForSimulation } from "../../relayer/jobs";
import { signRaw } from "../../test/withdrawal-signing";
import { rupiah } from "../narrate";
import type { Figures, Scenario } from "../scenario";
import type { DemoStack } from "../stack";
import { ensureEscrowMatchesCash, read, send } from "../steps";

const NAME = "Penarikan kas tanpa pengawas ditolak";
const SLUG = "koperasi-tarik-kas";
const DEPOSIT = 20_000_000;
const AMOUNT = 8_000_000;

interface Detail {
  status: string;
  signing: { manager: string; supervisor: string };
}

async function play(stack: DemoStack): Promise<Figures> {
  const { flow, narrator: say, chain } = stack;
  const { t } = flow;

  say.step(
    "Admin membuat koperasi baru beserta kas pinjamannya; petugas, pengurus, dan pengawasnya mendaftarkan kunci tanda tangan mereka",
  );
  const setup = await flow.provision(SLUG);
  say.step(
    `Pengurus mencatat setoran ${rupiah(DEPOSIT)}, lalu admin menyelesaikannya`,
  );
  await flow.deposit(setup, DEPOSIT, "BANK-DEMO-0005");
  const cashBefore = await ensureEscrowMatchesCash(flow, setup);
  ensureEqual(cashBefore, DEPOSIT, "the pool's cash after the deposit");

  const base = `/koperasi/${setup.koperasiId}/withdrawals`;
  say.step(
    `Pengurus mengajukan penarikan ${rupiah(AMOUNT)} dari kas koperasi dan menandatanganinya`,
  );
  const { id } = await send<{ id: string }>(
    flow,
    setup.managerDid,
    base,
    { amount: AMOUNT },
    201,
    "request the withdrawal",
  );
  const prepared = await send<PreparedBody>(
    flow,
    setup.managerDid,
    `${base}/${id}/prepare`,
    undefined,
    200,
    "prepare the manager's signature",
  );
  const signature = await signRaw(setup.managerKey, prepared);
  const signed = await send<{ jobId: string | null }>(
    flow,
    setup.managerDid,
    `${base}/${id}/sign`,
    { nonce: prepared.nonce, signature },
    202,
    "sign as the manager",
  );

  say.step(
    "Sistem menahan permintaan itu: tanpa tanda tangan pengawas, tidak ada yang dikirim ke kontrak",
  );
  ensureEqual(signed.jobId, null, "the job the signature queued");
  const detail = await read<Detail>(
    flow,
    setup.officerDid,
    `${base}/${id}`,
    "read the withdrawal",
  );
  ensureEqual(detail.status, "signing", "the withdrawal's status");
  ensureEqual(detail.signing.manager, "signed", "the manager's signature");
  ensureEqual(detail.signing.supervisor, "pending", "the supervisor's");
  const jobs = await t.db
    .select({ id: relayerJobs.id })
    .from(relayerJobs)
    .where(
      and(
        eq(relayerJobs.koperasiId, setup.koperasiId),
        eq(relayerJobs.kind, "requestWithdrawal"),
      ),
    );
  ensureEqual(jobs.length, 0, "the withdrawal jobs queued for the relayer");
  say.detail(
    "Status penarikan: menunggu tanda tangan; tidak ada tugas untuk pengirim transaksi",
  );

  say.step(
    "Seandainya permintaan itu dikirim juga dengan tanda tangan pengurus yang asli saja, kontrak mengujinya: ditolak",
  );
  const [row] = await t.db
    .select({ payoutRef: withdrawals.payoutRef })
    .from(withdrawals)
    .where(eq(withdrawals.id, id));
  ensure(row !== undefined, "the withdrawal row is missing");
  let refusal: string | undefined;
  try {
    await flow.clients.public.simulateContract({
      address: setup.pool,
      abi: abiForSimulation("koperasiPool"),
      functionName: "requestWithdrawal",
      args: [
        toUnits(AMOUNT),
        row.payoutRef as `0x${string}`,
        [
          {
            signer: privateKeyToAccount(setup.managerKey).address,
            nonce: BigInt(prepared.nonce),
            deadline: BigInt(prepared.typedData.message.deadline),
            signature,
          },
        ],
      ],
      account: privateKeyToAccount(chain.keys.relayer).address,
    });
  } catch (thrown) {
    refusal = revertOf(thrown)?.name;
  }
  ensureEqual(refusal, "ApprovalCountMismatch", "the contract's refusal");
  say.detail(
    "Kontrak menolak (ApprovalCountMismatch): penarikan kas harus disetujui pengurus dan pengawas sekaligus",
  );

  say.step(
    "Pengawas tidak kunjung menandatangani, jadi pengurus menarik kembali permintaan itu: belum ada yang dikirim, jadi tidak ada yang perlu dibatalkan di kontrak",
  );
  await send(
    flow,
    setup.managerDid,
    `${base}/${id}/discard`,
    undefined,
    200,
    "discard the withdrawal",
  );
  const dropped = await read<Detail>(
    flow,
    setup.officerDid,
    `${base}/${id}`,
    "read the dropped withdrawal",
  );
  ensureEqual(dropped.status, "cancelled", "the dropped withdrawal's status");
  const jobsAfter = await t.db
    .select({ id: relayerJobs.id })
    .from(relayerJobs)
    .where(
      and(
        eq(relayerJobs.koperasiId, setup.koperasiId),
        eq(relayerJobs.kind, "requestWithdrawal"),
      ),
    );
  ensureEqual(jobsAfter.length, 0, "the withdrawal jobs after the discard");
  const cashAfter = await ensureEscrowMatchesCash(flow, setup);
  ensureEqual(cashAfter, cashBefore, "the pool's cash");
  say.detail(
    `Penarikan dibatalkan tanpa tugas ke kontrak; kas pinjaman koperasi tetap ${rupiah(cashAfter)}`,
  );

  return {
    "Penarikan diajukan": rupiah(AMOUNT),
    "Status penarikan": "ditarik kembali sebelum dikirim",
    "Penolakan kontrak": "ApprovalCountMismatch (persetujuan kurang)",
    "Kas yang berpindah": rupiah(cashBefore - cashAfter),
  };
}

/** The manager asks for a withdrawal and signs; without the supervisor it is never sent, the pool would refuse it, and the manager drops it. */
export const withdrawNoSupervisor: Scenario = { name: NAME, run: play };
