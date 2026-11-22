import type { Deployments } from "../chain/deployments";
import { submitConfirmed } from "../services/applications";
import { approvalConfirmed } from "../services/approvals";
import { recordConfirmed } from "../services/attestations";
import { type HandlerRegistry, registerHandler } from "./handlers";

/**
 * Registers what runs when a job of each kind is confirmed. Every app instance
 * calls it once on its own registry.
 */
export function registerJobHandlers(
  registry: HandlerRegistry,
  deployments: Pick<Deployments, "attestationRegistry">,
): void {
  registerHandler(registry, "submit", submitConfirmed);
  registerHandler(
    registry,
    "record",
    recordConfirmed(deployments.attestationRegistry),
  );
  registerHandler(registry, "startReview", approvalConfirmed("StartReview"));
  registerHandler(registry, "reject", approvalConfirmed("Reject"));
  registerHandler(registry, "reverify", approvalConfirmed("Reverify"));
  registerHandler(registry, "cancel", approvalConfirmed("Cancel"));
}
