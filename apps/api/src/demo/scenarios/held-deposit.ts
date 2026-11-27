import {
  fromUnits,
  type ReconciliationAlarmView,
  ReconciliationList,
} from "@lokartha/shared";
import { ensure, ensureEqual } from "../../devkit/ensure";
import { assertLedgerConsistent } from "../../fiat/ledger";
import { ADMIN_DID } from "../../test/app";
import { rupiah } from "../narrate";
import type { Figures, Scenario } from "../scenario";
import type { DemoStack } from "../stack";
import {
  ensureEscrowMatchesCash,
  escrowOf,
  provisionNarrated,
  read,
  runNextDay,
  send,
} from "../steps";

const NAME = "Selisih setoran terdeteksi lalu tertutup sendiri";
const SLUG = "koperasi-setoran-tertahan";
const AMOUNT = 7_500_000;

async function alarmsOf(
  stack: DemoStack,
  koperasiId: string,
  scope: "open" | "all",
): Promise<ReconciliationAlarmView[]> {
  const body = ReconciliationList.parse(
    await read(
      stack.flow,
      ADMIN_DID,
      `/admin/reconciliation?koperasiId=${koperasiId}&alarms=${scope}`,
      "read the alarms",
    ),
  );
  return body.alarms;
}

async function play(stack: DemoStack): Promise<Figures> {
  const { flow, narrator: say } = stack;

  const setup = await provisionNarrated(stack, SLUG);

  say.step(
    `Setoran ${rupiah(AMOUNT)} dicatat tetapi sengaja dibiarkan menunggu, seperti kiriman bank yang tidak ada yang menyelesaikan`,
  );
  const held = await send<{ depositId: string }>(
    flow,
    ADMIN_DID,
    "/admin/scenarios/held-deposit",
    { koperasiId: setup.koperasiId, amount: AMOUNT },
    201,
    "hold the deposit",
  );
  ensureEqual(
    (await alarmsOf(stack, setup.koperasiId, "open")).length,
    0,
    "the alarms on the first day",
  );

  say.step(
    "Dua hari berjalan; tiap malam kas pool dan rekening escrow dicocokkan",
  );
  await runNextDay(flow);
  await runNextDay(flow);
  const [alarm, ...others] = await alarmsOf(stack, setup.koperasiId, "open");
  ensure(
    alarm !== undefined && others.length === 0,
    "expected exactly one open alarm",
  );
  ensureEqual(alarm.kind, "deposit_held", "the alarm");
  ensureEqual(alarm.details.depositId, held.depositId, "the deposit it names");
  ensureEqual(alarm.amount, AMOUNT, "the amount it names");
  say.detail(
    `Peringatan terbuka: setoran ${rupiah(alarm.amount)} sudah dicatat tetapi belum masuk ke pool lebih dari satu hari`,
  );
  // Nothing reached the escrow either: it has no account until the deposit is settled.
  ensureEqual(
    fromUnits(await flow.idleCash(setup.pool)),
    0,
    "the cash while the deposit is held",
  );
  ensureEqual(
    await escrowOf(flow, setup.koperasiId),
    undefined,
    "the escrow while the deposit is held",
  );

  say.step("Admin menyelesaikan setoran itu; uangnya masuk ke pool");
  await send(
    flow,
    ADMIN_DID,
    `/fiat/deposits/${held.depositId}/settle`,
    undefined,
    202,
    "settle the deposit",
  );
  await flow.drainAll();

  say.step("Pencocokan berikutnya berjalan");
  await send(
    flow,
    ADMIN_DID,
    "/admin/reconciliation/run",
    { koperasiId: setup.koperasiId },
    200,
    "reconcile",
  );
  ensureEqual(
    (await alarmsOf(stack, setup.koperasiId, "open")).length,
    0,
    "the open alarms",
  );
  const closed = (await alarmsOf(stack, setup.koperasiId, "all")).find(
    (row) => row.id === alarm.id,
  );
  ensure(
    closed?.resolvedAt != null && closed.note === "auto",
    "the alarm did not close by itself",
  );
  await assertLedgerConsistent(flow.t.db);
  const cash = await ensureEscrowMatchesCash(flow, setup);
  ensureEqual(cash, AMOUNT, "the pool's cash after the settlement");
  say.detail(
    `Peringatan tertutup sendiri; kas pinjaman koperasi ${rupiah(cash)} sama dengan rekening escrow`,
  );

  return {
    "Setoran tertahan": rupiah(AMOUNT),
    "Peringatan setelah dua hari": "setoran tertahan (deposit_held)",
    "Peringatan setelah setoran selesai": "tertutup sendiri",
    "Kas pinjaman akhir": rupiah(cash),
  };
}

/** A deposit left pending raises an alarm after two days, and settling it clears the alarm. */
export const heldDeposit: Scenario = { name: NAME, run: play };
