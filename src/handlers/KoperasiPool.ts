import { indexer, type Loan } from "envio";

/** The fields of a `Loan` row that a handler may set; everything else is carried from the last event. */
type LoanPatch = Partial<Omit<Loan, "id" | "pool" | "lastEventBlock">> & {
  status: string;
};

interface LoanEvent {
  readonly params: { readonly loanId: string };
  readonly block: { readonly number: number };
  readonly srcAddress: string;
}

interface LoanContext {
  readonly Loan: {
    get(id: string): Promise<Loan | undefined>;
    set(loan: Loan): void;
  };
}

/** Reads the current loan, merges `patch`, and writes it back. */
async function updateLoan(
  context: LoanContext,
  event: LoanEvent,
  patch: LoanPatch,
): Promise<void> {
  const id = event.params.loanId;
  const existing = await context.Loan.get(id);
  const block = BigInt(event.block.number);
  context.Loan.set({
    id,
    pool: existing?.pool ?? event.srcAddress,
    status: patch.status,
    principal: patch.principal ?? existing?.principal ?? undefined,
    totalDue: patch.totalDue ?? existing?.totalDue ?? undefined,
    aprBps: patch.aprBps ?? existing?.aprBps ?? undefined,
    termWeeks: patch.termWeeks ?? existing?.termWeeks ?? undefined,
    isOverride: patch.isOverride ?? existing?.isOverride ?? undefined,
    repaidAmount: patch.repaidAmount ?? existing?.repaidAmount ?? 0n,
    submittedBlock: existing?.submittedBlock ?? block,
    approvedBlock: patch.approvedBlock ?? existing?.approvedBlock ?? undefined,
    disbursedBlock:
      patch.disbursedBlock ?? existing?.disbursedBlock ?? undefined,
    closedBlock: patch.closedBlock ?? existing?.closedBlock ?? undefined,
    lastEventBlock: block,
  });
}

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanSubmitted" },
  async ({ event, context }) => {
    const block = BigInt(event.block.number);
    await updateLoan(context, event, {
      status: "submitted",
      submittedBlock: block,
    });
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanApproved" },
  async ({ event, context }) => {
    await updateLoan(context, event, {
      status: "approved",
      principal: event.params.principal,
      termWeeks: Number(event.params.termWeeks),
      aprBps: Number(event.params.aprBps),
      isOverride: event.params.isOverride,
      approvedBlock: BigInt(event.block.number),
    });
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanDisbursed" },
  async ({ event, context }) => {
    await updateLoan(context, event, {
      status: "active",
      principal: event.params.principal,
      totalDue: event.params.totalDue,
      disbursedBlock: BigInt(event.block.number),
    });
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanRepaid" },
  async ({ event, context }) => {
    const existing = await context.Loan.get(event.params.loanId);
    await updateLoan(context, event, {
      status: existing?.status ?? "active",
      repaidAmount: (existing?.repaidAmount ?? 0n) + event.params.amount,
    });
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanFullyRepaid" },
  async ({ event, context }) => {
    await updateLoan(context, event, {
      status: "repaid",
      closedBlock: BigInt(event.block.number),
    });
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanRejected" },
  async ({ event, context }) => {
    await updateLoan(context, event, {
      status: "rejected",
      closedBlock: BigInt(event.block.number),
    });
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanDefaulted" },
  async ({ event, context }) => {
    await updateLoan(context, event, {
      status: "defaulted",
      closedBlock: BigInt(event.block.number),
    });
  },
);

// These events record servicing decisions without changing the loan's coarse
// status; the last block is still advanced so a reader can see activity.
indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanRestructured" },
  async (args) => {
    const existing = await args.context.Loan.get(args.event.params.loanId);
    await updateLoan(args.context, args.event, {
      status: existing?.status ?? "active",
    });
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanWrittenDown" },
  async (args) => {
    const existing = await args.context.Loan.get(args.event.params.loanId);
    await updateLoan(args.context, args.event, {
      status: existing?.status ?? "active",
    });
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "ReviewStarted" },
  async (args) => {
    const existing = await args.context.Loan.get(args.event.params.loanId);
    await updateLoan(args.context, args.event, {
      status: existing?.status ?? "active",
    });
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "TermsConfirmed" },
  async (args) => {
    const existing = await args.context.Loan.get(args.event.params.loanId);
    await updateLoan(args.context, args.event, {
      status: existing?.status ?? "active",
    });
  },
);
