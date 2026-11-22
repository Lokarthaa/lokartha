import type { Deployments } from "../chain/deployments";
import { MockFiatBridge } from "../fiat/bridge";
import { submitConfirmed } from "../services/applications";
import { approvalConfirmed } from "../services/approvals";
import { approveConfirmed } from "../services/approve-job";
import { recordConfirmed } from "../services/attestations";
import { depositConfirmed } from "../services/deposits";
import {
  burnConfirmed,
  disburseConfirmed,
  termsConfirmed,
} from "../services/disbursement";
import { type HandlerRegistry, registerHandler } from "./handlers";

/**
 * Registers what runs when a job of each kind is confirmed. Every app instance
 * calls it once on its own registry.
 */
export function registerJobHandlers(
  registry: HandlerRegistry,
  deployments: Pick<Deployments, "attestationRegistry" | "mockIdrx">,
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
  const bridge = new MockFiatBridge(deployments.mockIdrx);
  registerHandler(registry, "confirmTerms", termsConfirmed);
  registerHandler(
    registry,
    "disburse",
    disburseConfirmed(deployments.mockIdrx),
  );
  registerHandler(registry, "burnFrom", burnConfirmed(bridge));
  registerHandler(registry, "mintToPool", depositConfirmed(bridge));
}
