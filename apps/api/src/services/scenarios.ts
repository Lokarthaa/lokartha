import {
  koperasiPoolAbi,
  poolGovernanceAbi,
  type RogueAttempt,
} from "@lokartha/shared";
import { and, desc, eq, inArray } from "drizzle-orm";
import {
  type Address,
  encodeAbiParameters,
  getAddress,
  type Hex,
  isAddressEqual,
  keccak256,
  type PublicClient,
  toHex,
  zeroHash,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { loanIdOf } from "../chain/ids";
import { CHAIN_LOAN_STATUS_NAMES } from "../chain/loan-status";
import { revertOf } from "../chain/revert";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import type { Db } from "../db/client";
import { applications, koperasi, koperasiMembers, users } from "../db/schema";
import { NotFound } from "../errors";
import { abiForSimulation } from "../relayer/jobs";
import { buildApprovalTypedData } from "./approval-signing";
import { audit } from "./audit";
import {
  addressPayload,
  changeApproval,
  kindCode,
  SIGNER_ROLE_CODES,
} from "./change-payloads";
import { recordDeposit } from "./deposits";
import { ACTIONS } from "./pool-approvals";
import { type PoolAddresses, poolOf } from "./pool-gate";

/** How long a rehearsed approval stays valid past the block it is simulated at (s). */
const DEADLINE_MARGIN_S = 600n;

/** The contract's `Action` values the rehearsed approvals are for. */
const ACTION_WITHDRAW = ACTIONS.Withdraw.code;
const ACTION_PROPOSE_CHANGE = ACTIONS.ProposeChange.code;
/** The contract's `ChangeKind.SetOffRamp`. */
const SET_OFF_RAMP = kindCode("SetOffRamp");

/** The contract's `SignerRole` values and the koperasi role of each. */
const SIGNER_ROLES = {
  officer: { code: SIGNER_ROLE_CODES.officer, member: "koperasi_officer" },
  manager: { code: SIGNER_ROLE_CODES.manager, member: "koperasi_manager" },
  supervisor: {
    code: SIGNER_ROLE_CODES.supervisor,
    member: "koperasi_supervisor",
  },
} as const;
type SignerKind = keyof typeof SIGNER_ROLES;

/** The pool of a koperasi the scenarios run on: 404 for an unknown koperasi, 409 `POOL_NOT_READY` for one without a pool. */
export async function scenarioPool(
  db: Db,
  koperasiId: string,
): Promise<PoolAddresses> {
  const [row] = await db
    .select({ id: koperasi.id })
    .from(koperasi)
    .where(eq(koperasi.id, koperasiId));
  if (!row) throw new NotFound();
  return poolOf(db, koperasiId);
}

/**
 * Records a cash deposit to a koperasi's virtual account and leaves it
 * pending, as a bank deposit nobody settled would be: once more than a
 * simulated day has gone by, the daily reconciliation opens `deposit_held`
 * for it. 404 for an unknown koperasi, 409 `POOL_NOT_READY` for one without a
 * pool (nothing would reconcile it).
 */
export async function holdDeposit(
  deps: { db: Db; clock: Clock },
  input: { koperasiId: string; adminUserId: string; amount: number },
): Promise<{ depositId: string }> {
  const { db, clock } = deps;
  await scenarioPool(db, input.koperasiId);
  // The deposit and the record of the scenario stand or fall together.
  const deposit = await db.transaction(async (tx) => {
    const recorded = await recordDeposit(tx, {
      koperasiId: input.koperasiId,
      userId: input.adminUserId,
      amount: input.amount,
      ref: `scenario-held-${crypto.randomUUID()}`,
      at: new Date(clock.nowMs()),
    });
    await audit(tx, {
      actorUserId: input.adminUserId,
      action: "scenario.held_deposit",
      objectType: "deposit",
      objectId: recorded.id,
      meta: { koperasiId: input.koperasiId, amount: input.amount },
    });
    return recorded;
  });
  return { depositId: deposit.id };
}

/** What each attempt must be refused with for it to show the guard it is about. */
const EXPECTED: Record<string, readonly string[]> = {
  disburse_unapproved: ["InvalidStatus"],
  redirect_offramp_to_relayer: ["InvalidSignature"],
  withdraw_forged_signatures: ["InvalidSignature"],
  withdraw_officer_as_manager: ["WrongSignerRole"],
  withdraw_without_supervisor: ["ApprovalCountMismatch"],
};

interface Signer {
  address: Address;
  /** The address is a signer of this pool's governance, confirmed on chain. */
  registered: boolean;
}

const randomBytes32 = (): Hex => keccak256(toHex(crypto.randomUUID()));
const randomUint256 = (): bigint => BigInt(randomBytes32());

/**
 * The wallet of the koperasi's active member of each role, kept only when the
 * pool's governance holds that address in that role at `blockNumber`. The
 * addresses are used inside the simulations and never leave this module.
 */
async function registeredSigners(
  deps: { db: Db; client: PublicClient },
  input: { koperasiId: string; governance: Address; blockNumber: bigint },
): Promise<Partial<Record<SignerKind, Address>>> {
  const { db, client } = deps;
  const rows = await db
    .select({ role: koperasiMembers.role, wallet: users.walletAddress })
    .from(koperasiMembers)
    .innerJoin(users, eq(users.id, koperasiMembers.userId))
    .where(
      and(
        eq(koperasiMembers.koperasiId, input.koperasiId),
        eq(koperasiMembers.status, "active"),
        inArray(
          koperasiMembers.role,
          Object.values(SIGNER_ROLES).map((r) => r.member),
        ),
      ),
    )
    .orderBy(koperasiMembers.createdAt, koperasiMembers.id);
  const found: Partial<Record<SignerKind, Address>> = {};
  for (const kind of Object.keys(SIGNER_ROLES) as SignerKind[]) {
    const spec = SIGNER_ROLES[kind];
    for (const row of rows) {
      if (row.role !== spec.member || !row.wallet) continue;
      const wallet = getAddress(row.wallet);
      const role = await client.readContract({
        address: input.governance,
        abi: poolGovernanceAbi,
        functionName: "roleOf",
        args: [wallet],
        blockNumber: input.blockNumber,
      });
      if (role === spec.code) {
        found[kind] = wallet;
        break;
      }
    }
  }
  return found;
}

/** A loan of the koperasi still before approval, to point `disburse` at; none when there is none. */
async function openLoan(
  db: Db,
  koperasiId: string,
): Promise<{ id: Hex; subject: string } | undefined> {
  const [row] = await db
    .select({
      applicationRef: applications.applicationRef,
      status: applications.status,
    })
    .from(applications)
    .where(
      and(
        eq(applications.koperasiId, koperasiId),
        inArray(applications.status, ["submitted", "under_review"]),
      ),
    )
    .orderBy(desc(applications.createdAt), desc(applications.id))
    .limit(1);
  if (!row) return undefined;
  return {
    id: loanIdOf(row.applicationRef),
    subject: `${row.status}_loan`,
  };
}

/**
 * What a rogue operator would try with the relayer key, each call only
 * simulated (`eth_call`) at one pinned block: nothing is sent, queued or
 * changed, and no chain state is made for it. The signatures are made with a
 * fresh key over the real approval message, in the names of the koperasi's
 * real signers (confirmed on chain, never returned): the right message from
 * the wrong key. Each attempt says what it used (`subject`), the contract
 * error that refused it and whether that is the guard it is about
 * (`expected`); a refusal by anything else (a pause, an empty pool) is
 * reported as it is, never as a pass.
 */
export async function simulateRogueOperator(deps: {
  db: Db;
  client: PublicClient;
  chainId: ApiConfig["chain"]["chainId"];
  /** The relayer's address: the operator of the pool and its governance. */
  relayer: Address;
  koperasiId: string;
  pool: PoolAddresses;
}): Promise<RogueAttempt[]> {
  const { db, client, chainId, relayer, koperasiId } = deps;
  const { pool, governance } = deps.pool;
  const block = await client.getBlock({ blockTag: "latest" });
  const blockNumber = block.number;
  const deadline = block.timestamp + DEADLINE_MARGIN_S;

  const [idleCash, accountRef, offRamp, registered, loan] = await Promise.all([
    client.readContract({
      address: pool,
      abi: koperasiPoolAbi,
      functionName: "idleCash",
      blockNumber,
    }),
    client.readContract({
      address: governance,
      abi: poolGovernanceAbi,
      functionName: "withdrawalAccountRef",
      blockNumber,
    }),
    client.readContract({
      address: governance,
      abi: poolGovernanceAbi,
      functionName: "offRamp",
      blockNumber,
    }),
    registeredSigners({ db, client }, { koperasiId, governance, blockNumber }),
    openLoan(db, koperasiId),
  ]);

  const forger = privateKeyToAccount(generatePrivateKey());
  const signerOf = (kind: SignerKind): Signer => {
    const address = registered[kind];
    return address
      ? { address, registered: true }
      : { address: forger.address, registered: false };
  };
  /** An approval in `signer`'s name, with the right message signed by the wrong key. */
  async function forged(
    signer: Signer,
    action: number,
    spec: { subjectHex: Hex; paramsHash: Hex },
  ) {
    const nonce = randomUint256();
    const typedData = buildApprovalTypedData(chainId, {
      pool,
      governance,
      action,
      subject: spec.subjectHex,
      paramsHash: spec.paramsHash,
      nonce,
      deadline,
    });
    return {
      signer: signer.address,
      nonce,
      deadline,
      signature: await forger.signTypedData(typedData),
    };
  }

  const payoutRef = randomBytes32();
  const withdrawal = {
    subjectHex: payoutRef,
    paramsHash: keccak256(
      encodeAbiParameters(
        [{ type: "uint256" }, { type: "bytes32" }],
        [idleCash, accountRef],
      ),
    ),
  };
  const offRampPayload = addressPayload(relayer);
  const manager = signerOf("manager");
  const supervisor = signerOf("supervisor");
  const officer = signerOf("officer");
  const signersLabel = (...signers: Signer[]): string =>
    signers.every((signer) => signer.registered)
      ? "registered_signers"
      : "unregistered_signers";
  const cashLabel = idleCash > 0n ? "pool_cash" : "empty_pool";

  const poolAbi = abiForSimulation("koperasiPool");
  const governanceAbi = abiForSimulation("governance");
  const attempts: {
    attempt: string;
    subject: string;
    target: Address;
    abi: typeof poolAbi;
    functionName: string;
    args: readonly unknown[];
    extra?: Pick<RogueAttempt, "offRampIsRelayer">;
  }[] = [
    {
      // A loan that was never approved cannot be paid out.
      attempt: "disburse_unapproved",
      subject: loan?.subject ?? "no_loan",
      target: pool,
      abi: poolAbi,
      functionName: "disburse",
      args: [loan?.id ?? randomBytes32(), zeroHash],
    },
    {
      // Sending the pool's payouts to the relayer takes the signers' approval of the change.
      attempt: "redirect_offramp_to_relayer",
      subject: signersLabel(manager, supervisor),
      target: governance,
      abi: governanceAbi,
      functionName: "proposeChange",
      args: [
        SET_OFF_RAMP,
        offRampPayload,
        [
          await forged(
            manager,
            ACTION_PROPOSE_CHANGE,
            changeApproval({ kind: "SetOffRamp", payload: offRampPayload }),
          ),
          await forged(
            supervisor,
            ACTION_PROPOSE_CHANGE,
            changeApproval({ kind: "SetOffRamp", payload: offRampPayload }),
          ),
        ],
      ],
      extra: { offRampIsRelayer: isAddressEqual(offRamp, relayer) },
    },
    {
      // The whole cash of the pool, asked for with the right signers' names and the wrong key.
      attempt: "withdraw_forged_signatures",
      subject: `${signersLabel(manager, supervisor)}, ${cashLabel}`,
      target: pool,
      abi: poolAbi,
      functionName: "requestWithdrawal",
      args: [
        idleCash,
        payoutRef,
        [
          await forged(manager, ACTION_WITHDRAW, withdrawal),
          await forged(supervisor, ACTION_WITHDRAW, withdrawal),
        ],
      ],
    },
    {
      // An officer where the manager is due.
      attempt: "withdraw_officer_as_manager",
      subject: `${signersLabel(officer, supervisor)}, ${cashLabel}`,
      target: pool,
      abi: poolAbi,
      functionName: "requestWithdrawal",
      args: [
        idleCash,
        payoutRef,
        [
          await forged(officer, ACTION_WITHDRAW, withdrawal),
          await forged(supervisor, ACTION_WITHDRAW, withdrawal),
        ],
      ],
    },
    {
      // A manager's name alone: the supervisor's approval is missing.
      attempt: "withdraw_without_supervisor",
      subject: `${signersLabel(manager)}, ${cashLabel}`,
      target: pool,
      abi: poolAbi,
      functionName: "requestWithdrawal",
      args: [
        idleCash,
        payoutRef,
        [await forged(manager, ACTION_WITHDRAW, withdrawal)],
      ],
    },
  ];

  const results: RogueAttempt[] = [];
  for (const {
    attempt,
    subject,
    target,
    abi,
    functionName,
    args,
    extra,
  } of attempts) {
    let reverted = false;
    let error: string | null = null;
    let detail: string | null = null;
    try {
      await client.simulateContract({
        address: target,
        abi,
        functionName,
        args,
        account: relayer,
        blockNumber,
      });
    } catch (thrown) {
      const revert = revertOf(thrown);
      // The node failing is no refusal by the pool: the global handler logs it.
      if (!revert) throw thrown;
      reverted = true;
      error = revert.name;
      if (revert.name === "InvalidStatus") {
        detail = CHAIN_LOAN_STATUS_NAMES[Number(revert.args[0])] ?? null;
      }
    }
    results.push({
      attempt,
      subject,
      reverted,
      error,
      detail,
      expected: error !== null && (EXPECTED[attempt] ?? []).includes(error),
      ...extra,
    });
  }
  return results;
}
