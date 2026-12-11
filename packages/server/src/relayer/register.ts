import type { Address } from "viem";
import type { Deployments } from "../chain/deployments";
import { submitConfirmed } from "../services/applications";
import { recordConfirmed } from "../services/attestations";
import { directChainHandlers } from "../services/direct-chain";
import { matchFundedHandler } from "../services/matching";
import { poolStepConfirmed } from "../services/pool-chain";
import { saldoFundedHandler } from "../services/saldo-fund";
import { saldoRepaidHandler } from "../services/saldo-repay";
import { type HandlerRegistry, registerHandler } from "./handlers";

/**
 * Registers what runs when a job of each kind is confirmed. Every app instance
 * calls it once on its own registry. `custody` is the bridge account's
 * address, the level 1 mirror's on-chain actor.
 */
export function registerJobHandlers(
  registry: HandlerRegistry,
  deployments: Pick<
    Deployments,
    "attestationRegistry" | "directLoanBook" | "invoiceBook" | "mockIdrx"
  >,
  custody?: Address,
): void {
  registerHandler(registry, "submit", submitConfirmed);
  registerHandler(
    registry,
    "record",
    recordConfirmed(deployments.attestationRegistry),
  );
  // Always there, so steps queued before POOL_ONCHAIN was turned off finish.
  registerHandler(
    registry,
    "poolStep",
    poolStepConfirmed(deployments.mockIdrx),
  );
  if (custody) {
    const direct = directChainHandlers({
      book: deployments.directLoanBook,
      invoiceBook: deployments.invoiceBook,
      idrx: deployments.mockIdrx,
      custody,
    });
    registerHandler(registry, "directCreate", direct.created);
    registerHandler(registry, "directCancel", direct.cancelled);
    registerHandler(registry, "directStep", direct.step);
    registerHandler(
      registry,
      "saldoRepay",
      saldoRepaidHandler({
        book: deployments.directLoanBook,
        invoiceBook: deployments.invoiceBook,
        idrx: deployments.mockIdrx,
        custody,
      }),
    );
    registerHandler(
      registry,
      "saldoFund",
      saldoFundedHandler({ idrx: deployments.mockIdrx, custody }),
    );
    registerHandler(
      registry,
      "matchFund",
      matchFundedHandler({
        book: deployments.directLoanBook,
        invoiceBook: deployments.invoiceBook,
        idrx: deployments.mockIdrx,
        custody,
      }),
    );
  }
}
