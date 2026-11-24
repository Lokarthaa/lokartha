import type { Deployments } from "../chain/deployments";
import type { Clock } from "../clock";
import { DEPOSIT_KIND, MockFiatBridge, REPAYMENT_KIND } from "../fiat/bridge";
import { submitConfirmed } from "../services/applications";
import { approvalConfirmed } from "../services/approvals";
import { approveConfirmed } from "../services/approve-job";
import { recordConfirmed } from "../services/attestations";
import {
  cancelChangeConfirmed,
  executeConfirmed,
  proposeConfirmed,
} from "../services/change-handlers";
import { depositConfirmed } from "../services/deposits";
import {
  burnConfirmed,
  disburseConfirmed,
  termsConfirmed,
} from "../services/disbursement";
import { recoveryConfirmed } from "../services/loan-recovery";
import {
  recoveryCancelledConfirmed,
  recoveryExecutedConfirmed,
} from "../services/recovery-handlers";
import { repaymentConfirmed } from "../services/repayments";
import {
  cancelConfirmed,
  executedConfirmed,
  requestConfirmed,
  withdrawalBurnConfirmed,
} from "../services/withdrawal-handlers";
import {
  type HandlerRegistry,
  type JobHandler,
  registerHandler,
} from "./handlers";

/**
 * Registers what runs when a job of each kind is confirmed. Every app instance
 * calls it once on its own registry. `clock` is the app's and has no default:
 * it dates the collection case moves of a restructure and a write-down on the
 * simulated day, which the system clock would get wrong.
 */
export function registerJobHandlers(
  registry: HandlerRegistry,
  deployments: Pick<Deployments, "attestationRegistry" | "mockIdrx">,
  clock: Clock,
): void {
  registerHandler(registry, "submit", submitConfirmed);
  registerHandler(
    registry,
    "record",
    recordConfirmed(deployments.attestationRegistry),
  );
  registerHandler(registry, "startReview", approvalConfirmed("StartReview"));
  registerHandler(registry, "approve", approveConfirmed);
  registerHandler(registry, "reject", approvalConfirmed("Reject"));
  registerHandler(registry, "reverify", approvalConfirmed("Reverify"));
  registerHandler(registry, "cancel", approvalConfirmed("Cancel"));
  registerHandler(
    registry,
    "restructure",
    recoveryConfirmed("Restructure", clock),
  );
  registerHandler(
    registry,
    "markDefault",
    recoveryConfirmed("MarkDefault", clock),
  );
  registerHandler(registry, "writeDown", recoveryConfirmed("WriteDown", clock));
  const bridge = new MockFiatBridge(deployments.mockIdrx);
  registerHandler(registry, "confirmTerms", termsConfirmed);
  registerHandler(
    registry,
    "disburse",
    disburseConfirmed(deployments.mockIdrx),
  );
  registerHandler(
    registry,
    "burnFrom",
    burnOf(burnConfirmed(bridge), withdrawalBurnConfirmed(bridge, clock)),
  );
  registerHandler(registry, "requestWithdrawal", requestConfirmed(clock));
  registerHandler(
    registry,
    "executeWithdrawal",
    executedConfirmed(deployments.mockIdrx),
  );
  registerHandler(registry, "cancelWithdrawal", cancelConfirmed(clock));
  registerHandler(registry, "proposeChange", proposeConfirmed(clock));
  registerHandler(registry, "executeChange", executeConfirmed(clock));
  registerHandler(registry, "cancelChange", cancelChangeConfirmed(clock));
  registerHandler(
    registry,
    "executeRecovery",
    recoveryExecutedConfirmed(clock),
  );
  registerHandler(
    registry,
    "cancelRecovery",
    recoveryCancelledConfirmed(clock),
  );
  registerHandler(
    registry,
    "mintToPool",
    mintConfirmed(depositConfirmed(bridge), repaymentConfirmed(bridge)),
  );
}

/** A mint is a deposit or a repayment by the kind it was called with; the bridge checks the rest. */
const mintConfirmed =
  (deposit: JobHandler, repayment: JobHandler): JobHandler =>
  (tx, job, receipt) => {
    const kind = Array.isArray(job.args) ? Number(job.args[2]) : Number.NaN;
    if (kind === DEPOSIT_KIND) return deposit(tx, job, receipt);
    if (kind === REPAYMENT_KIND) return repayment(tx, job, receipt);
    throw new Error(`mintToPool job ${job.id} has an unknown kind`);
  };

/** A burn belongs to a loan's disbursement or to a koperasi's withdrawal, by the application its job names. */
const burnOf =
  (disbursement: JobHandler, withdrawal: JobHandler): JobHandler =>
  (tx, job, receipt) =>
    (job.applicationId ? disbursement : withdrawal)(tx, job, receipt);
