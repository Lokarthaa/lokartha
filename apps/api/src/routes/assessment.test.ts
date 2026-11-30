import {
  type AnomalyCode,
  addDays,
  type BankStatement,
  dayNumber,
  generatePersona,
  hashCanonical,
  type IcsResult,
  PERSONA_APPLICATION_DATE,
  type PersonaData,
  type PersonaId,
  RuleBasedExtractor,
  type SourceKind,
  scoreIcs,
  toIcsInput,
} from "@lokartha/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { decryptJson } from "../crypto";
import { createIcsStore } from "../db/ics-store";
import {
  applications,
  attestations,
  auditLog,
  borrowers,
  consents,
  creditObservations,
  creditScores,
  extractedFeatures,
  icsInputs,
  koperasi as koperasiTable,
  relayerJobs,
  users,
} from "../db/schema";
import {
  type SeededKoperasi,
  seedBorrowerMember,
  seedKoperasi,
  type TestApp,
  testApp,
  testConfig,
} from "../test/app";
import { TEST_NOW_MS } from "../test/auth";
import { testDb } from "../test/db";
import {
  DEV_WITNESSES,
  type ProofOptions,
  RECLAIM_CONFIG,
  signProof,
  signReclaimProof,
  statementOfMonth,
} from "../test/proofs";

let t: TestApp;
beforeAll(async () => {
  t = await testApp({ devWitnesses: DEV_WITNESSES, reclaim: RECLAIM_CONFIG });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
});

const WARUNG = "did:privy:warung";
const SECOND = "did:privy:second";
const STRANGER = "did:privy:stranger";

const cashflow = {
  kind: "cashflow_scoring",
  textVersion: "2026-11-v1",
  scope: {
    sources: ["bank", "qris"],
    periodDays: 90,
    purpose: "Cashflow scoring for a loan application",
    retentionDays: 365,
  },
};
const credit = {
  kind: "credit_history_review",
  textVersion: "2026-11-v1",
  scope: {
    sources: ["ideb"],
    periodDays: 90,
    purpose: "Credit history review for a loan application",
    retentionDays: 365,
  },
};

type BorrowerRow = typeof borrowers.$inferSelect;
type ApplicationRow = typeof applications.$inferSelect;

interface Enrolled {
  did: string;
  borrower: BorrowerRow;
  application: ApplicationRow;
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
function png(): File {
  const bytes = new Uint8Array(1024);
  bytes.set(PNG);
  return new File([bytes], "a.png", { type: "image/png" });
}

/** An active borrower with eKYC (as `fixtureId`), both consents and an application. */
async function enroll(
  koperasi: SeededKoperasi,
  did: string,
  fixtureId: string | null = "warung_qris_lancar",
): Promise<Enrolled> {
  await seedBorrowerMember(t, koperasi.koperasiId, koperasi.managerDid, did);
  for (const body of [cashflow, credit]) {
    const response = await t.call(did, "POST", "/consents", {
      ...body,
      koperasiId: koperasi.koperasiId,
    });
    if (response.status !== 201) throw new Error("consent seed failed");
  }
  if (fixtureId !== null) {
    const form = new FormData();
    form.set("ktp", png());
    form.set("selfie", png());
    form.set("fixtureId", fixtureId);
    form.set("koperasiId", koperasi.koperasiId);
    const kyc = await t.callForm(did, "POST", "/kyc", form);
    // An unknown fixture is a failed eKYC (422), which some tests want.
    if (![200, 201, 422].includes(kyc.status)) {
      throw new Error(`kyc seed failed: ${kyc.status}`);
    }
  }
  const userId = await t.userId(did);
  const [borrower] = await t.db
    .select()
    .from(borrowers)
    .where(
      and(
        eq(borrowers.userId, userId),
        eq(borrowers.koperasiId, koperasi.koperasiId),
      ),
    );
  if (!borrower) throw new Error("no borrower");
  const [application] = await t.db
    .insert(applications)
    .values({
      borrowerId: borrower.id,
      koperasiId: koperasi.koperasiId,
      applicationRef: `app-ref-${Math.random().toString(36).slice(2, 12)}`,
      amount: 2_000_000,
      tenorWeeks: 8,
      purpose: "stok barang",
      applicationDate: PERSONA_APPLICATION_DATE,
      status: "submitted",
    })
    .returning();
  if (!application) throw new Error("no application");
  return { did, borrower, application };
}

/** Submit one proof, a dev one unless `reclaim`; fails the test setup unless it is accepted. */
async function prove(
  enrolled: Enrolled,
  persona: PersonaData,
  kind: SourceKind,
  opts: ProofOptions & { reclaim?: boolean } = {},
): Promise<void> {
  const binding = {
    applicationRef: enrolled.application.applicationRef,
    applicantRef: enrolled.borrower.applicantRef,
  };
  const proof =
    opts.reclaim && (kind === "bank" || kind === "qris")
      ? await signReclaimProof(persona, kind, binding, opts)
      : await signProof(persona, kind, binding, opts);
  const response = await t.call(
    enrolled.did,
    "POST",
    `/applications/${enrolled.application.id}/proofs`,
    opts.month === undefined ? { proof } : { proof, month: opts.month },
  );
  if (response.status !== 201) {
    throw new Error(
      `proof seed failed: ${JSON.stringify(await response.json())}`,
    );
  }
}

/** The persona's bank, QRIS and payroll proofs, whichever it has. */
async function proveCashflow(
  enrolled: Enrolled,
  persona: PersonaData,
): Promise<void> {
  await prove(enrolled, persona, "bank");
  if (persona.qris) await prove(enrolled, persona, "qris");
  if (persona.payroll) await prove(enrolled, persona, "payroll");
}

const features = (enrolled: Enrolled, did: string | null = enrolled.did) =>
  t.call(did, "POST", `/applications/${enrolled.application.id}/features`);
const score = (enrolled: Enrolled, did: string | null = enrolled.did) =>
  t.call(did, "POST", `/applications/${enrolled.application.id}/scores`);
const getScore = (enrolled: Enrolled, did: string | null = enrolled.did) =>
  t.call(did, "GET", `/applications/${enrolled.application.id}/scores`);

async function revoke(
  enrolled: Enrolled,
  kind: "cashflow_scoring" | "credit_history_review",
): Promise<void> {
  await t.db
    .update(consents)
    .set({ revokedAt: new Date(TEST_NOW_MS) })
    .where(
      and(
        eq(consents.borrowerId, enrolled.borrower.id),
        eq(consents.kind, kind),
      ),
    );
}

async function errorOf(response: Response): Promise<string> {
  return ((await response.json()) as { error: string }).error;
}

/** What the shared package says for the persona, with no API in between. */
function direct(persona: PersonaData): IcsResult {
  const extracted = new RuleBasedExtractor().extract({
    statement: persona.statement,
    ...(persona.qris ? { qris: persona.qris } : {}),
    ...(persona.payroll ? { payroll: persona.payroll } : {}),
    applicant: persona.applicant,
  });
  return scoreIcs(toIcsInput(extracted));
}

async function koperasi(): Promise<SeededKoperasi> {
  return seedKoperasi(t, "alpha");
}

async function scored(
  enrolled: Enrolled,
  persona: PersonaData,
): Promise<IcsResult> {
  await proveCashflow(enrolled, persona);
  expect((await features(enrolled)).status).toBe(201);
  const response = await score(enrolled);
  expect(response.status).toBe(201);
  // No pool is confirmed on chain here, so the score is not signed yet.
  const { signed, ...result } = (await response.json()) as IcsResult & {
    signed: boolean;
  };
  expect(signed).toBe(false);
  return result;
}

const lancar = generatePersona("warung_qris_lancar");

/** Move the application of `enrolled` to `date`, before any proof is sent. */
async function dateApplication(
  enrolled: Enrolled,
  date: string,
): Promise<void> {
  await t.db
    .update(applications)
    .set({ applicationDate: date })
    .where(eq(applications.id, enrolled.application.id));
}

/** The statement's `days` days from `from`, moved to start on `to`. */
function shiftedStatement(
  statement: BankStatement,
  from: string,
  to: string,
  days: number,
): BankStatement {
  const move = (date: string): string =>
    addDays(to, dayNumber(date) - dayNumber(from));
  const inside = statement.transactions.filter(
    (tx) => tx.date >= from && tx.date < addDays(from, days),
  );
  return {
    ...statement,
    periodStart: to,
    periodEnd: addDays(to, days - 1),
    openingBalance:
      statement.transactions.filter((tx) => tx.date < from).at(-1)
        ?.balanceAfter ?? statement.openingBalance,
    transactions: inside.map((tx) => ({ ...tx, date: move(tx.date) })),
  };
}

describe("POST /applications/:id/features", () => {
  it("extracts, stores three rows and answers codes only", async () => {
    const enrolled = await enroll(await koperasi(), WARUNG);
    await proveCashflow(enrolled, lancar);
    const response = await features(enrolled);
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      modelVersion: string;
      outputHash: string;
      anomalies: AnomalyCode[];
    };
    expect(Object.keys(body).sort()).toEqual([
      "anomalies",
      "modelVersion",
      "outputHash",
    ]);
    expect(body.modelVersion).toBe(
      new RuleBasedExtractor().extract({
        statement: lancar.statement,
        ...(lancar.qris ? { qris: lancar.qris } : {}),
        applicant: lancar.applicant,
      }).modelVersion,
    );
    expect(body.outputHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(body.anomalies).toEqual([]);

    const [row] = await t.db.select().from(extractedFeatures);
    expect(row).toMatchObject({
      applicationId: enrolled.application.id,
      modelVersion: body.modelVersion,
      outputHash: body.outputHash,
    });
    const stored = decryptJson<Record<string, unknown>>(
      testConfig.columnKey,
      row?.featuresEnc ?? "",
    );
    expect(stored).not.toHaveProperty("creditObservations");
    expect(stored).toHaveProperty("inferred");
    const [ics] = await t.db.select().from(icsInputs);
    expect(ics?.input).toEqual(
      toIcsInput(
        new RuleBasedExtractor().extract({
          statement: lancar.statement,
          ...(lancar.qris ? { qris: lancar.qris } : {}),
          applicant: lancar.applicant,
        }),
      ),
    );
    expect(await t.db.select().from(creditObservations)).toHaveLength(1);

    const [entry] = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "features.extracted"));
    expect(entry).toMatchObject({
      actorUserId: enrolled.borrower.userId,
      meta: {
        applicationId: enrolled.application.id,
        modelVersion: body.modelVersion,
        outputHash: body.outputHash,
      },
    });
  });

  it("replaces the rows on re-extraction", async () => {
    const enrolled = await enroll(await koperasi(), WARUNG);
    await proveCashflow(enrolled, lancar);
    expect((await features(enrolled)).status).toBe(201);
    expect((await features(enrolled)).status).toBe(201);
    expect(await t.db.select().from(extractedFeatures)).toHaveLength(1);
    expect(await t.db.select().from(icsInputs)).toHaveLength(1);
    expect(await t.db.select().from(creditObservations)).toHaveLength(1);
  });

  it("keeps loans out of ics_inputs and in credit_observations", async () => {
    const pinjol = generatePersona("warung_pinjol_tersembunyi");
    const enrolled = await enroll(
      await koperasi(),
      WARUNG,
      "warung_pinjol_tersembunyi",
    );
    await proveCashflow(enrolled, pinjol);
    await prove(enrolled, pinjol, "ideb", {
      payload: {
        facilities: [
          {
            lender: "KREDIT SIGAP TIRUAN",
            type: "kredit_modal_kerja",
            outstanding: 6_500_000,
            collectibility: 5,
            daysPastDue: 200,
          },
        ],
      },
    });
    expect((await features(enrolled)).status).toBe(201);

    const [observations] = await t.db.select().from(creditObservations);
    const loans = decryptJson<{ category: string }[]>(
      testConfig.columnKey,
      observations?.observationsEnc ?? "",
    );
    expect(loans.length).toBeGreaterThan(0);
    expect(loans.every((l) => l.category === "pinjaman")).toBe(true);

    const [ics] = await t.db.select().from(icsInputs);
    const keys = new Set<string>();
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value !== null && typeof value === "object") {
        for (const [key, inner] of Object.entries(value)) {
          keys.add(key);
          walk(inner);
        }
      }
    };
    walk(ics?.input);
    for (const forbidden of ["ideb", "creditObservations", "transactions"]) {
      expect(keys.has(forbidden), forbidden).toBe(false);
    }
  });

  it("merges three monthly bank proofs like the full statement", async () => {
    const enrolled = await enroll(await koperasi(), WARUNG);
    for (const month of ["2026-08", "2026-09", "2026-10"]) {
      await prove(enrolled, lancar, "bank", {
        month,
        payload: statementOfMonth(lancar.statement, month),
      });
    }
    await prove(enrolled, lancar, "qris");
    expect((await features(enrolled)).status).toBe(201);
    // Only the transaction indexes differ, so the aggregates are the same.
    const [ics] = await t.db.select().from(icsInputs);
    expect(ics?.input).toEqual(
      toIcsInput(
        new RuleBasedExtractor().extract({
          statement: lancar.statement,
          ...(lancar.qris ? { qris: lancar.qris } : {}),
          applicant: lancar.applicant,
        }),
      ),
    );
  });

  it("scores the same for an application dated well after the evidence ends", async () => {
    // The statement ends 2026-10-31; the window follows the evidence, not the date.
    const grades: [string, number][] = [];
    for (const date of ["2026-11-01", "2026-11-20"]) {
      await t.reset();
      const enrolled = await enroll(await koperasi(), WARUNG);
      await dateApplication(enrolled, date);
      const result = await scored(enrolled, lancar);
      grades.push([result.grade, result.score]);
      const [stored] = await t.db
        .select()
        .from(applications)
        .where(eq(applications.id, enrolled.application.id));
      expect(stored?.applicationDate).toBe(date);
    }
    expect(grades).toEqual([
      ["A", 98],
      ["A", 98],
    ]);
  });

  describe("monthly proofs across the year end", () => {
    // Nov-Feb is 120 days; Dec-Feb is 90, one short of the extractor's window.
    const winter = shiftedStatement(
      lancar.statement,
      lancar.statement.periodStart,
      "2025-11-01",
      120,
    );
    // The application is dated 2026-03-10, so the clock is too: evidence that
    // ended in February is fresh for the registry only on a clock near it.
    const MARCH_10_MS = Date.UTC(2026, 2, 10);
    let outer: TestApp;
    beforeAll(async () => {
      outer = t;
      t = await testApp({ devWitnesses: DEV_WITNESSES }, MARCH_10_MS);
    });
    afterAll(async () => {
      await t.close();
      t = outer;
    });

    async function proveMonths(
      enrolled: Enrolled,
      months: string[],
    ): Promise<void> {
      for (const month of months) {
        await prove(enrolled, lancar, "bank", {
          timestampS: MARCH_10_MS / 1000 - 60,
          month,
          payload: statementOfMonth(winter, month),
        });
      }
    }

    it("raises no PERIOD_GAP for November to February and a March application", async () => {
      const enrolled = await enroll(await koperasi(), WARUNG);
      await dateApplication(enrolled, "2026-03-10");
      await proveMonths(enrolled, ["2025-11", "2025-12", "2026-01", "2026-02"]);
      const response = await features(enrolled);
      expect(response.status).toBe(201);
      const body = (await response.json()) as { anomalies: AnomalyCode[] };
      expect(body.anomalies).not.toContain("PERIOD_GAP");
    });

    it("answers 422 INCOMPLETE_BANK_EVIDENCE for December to February alone", async () => {
      const enrolled = await enroll(await koperasi(), WARUNG);
      await dateApplication(enrolled, "2026-03-10");
      await proveMonths(enrolled, ["2025-12", "2026-01", "2026-02"]);
      const response = await features(enrolled);
      expect(response.status).toBe(422);
      expect(await errorOf(response)).toBe("INCOMPLETE_BANK_EVIDENCE");
    });
  });

  it("answers 422 INCOMPLETE_BANK_EVIDENCE for two monthly proofs", async () => {
    const enrolled = await enroll(await koperasi(), WARUNG);
    for (const month of ["2026-09", "2026-10"]) {
      await prove(enrolled, lancar, "bank", {
        month,
        payload: statementOfMonth(lancar.statement, month),
      });
    }
    const response = await features(enrolled);
    expect(response.status).toBe(422);
    expect(await errorOf(response)).toBe("INCOMPLETE_BANK_EVIDENCE");
    expect(await t.db.select().from(icsInputs)).toHaveLength(0);
  });

  it("answers 422 INCOMPLETE_QRIS_EVIDENCE for QRIS months that do not add up", async () => {
    const enrolled = await enroll(await koperasi(), WARUNG);
    await prove(enrolled, lancar, "bank");
    for (const month of ["2026-09", "2026-10"]) {
      await prove(enrolled, lancar, "qris", {
        month,
        payload: {
          ...lancar.qris,
          settlements: lancar.qris?.settlements.filter((s) =>
            s.date.startsWith(month),
          ),
        },
      });
    }
    const response = await features(enrolled);
    expect(response.status).toBe(422);
    expect(await errorOf(response)).toBe("INCOMPLETE_QRIS_EVIDENCE");
  });

  it("answers 422 INCOMPLETE_BANK_EVIDENCE without a bank proof", async () => {
    const enrolled = await enroll(await koperasi(), WARUNG);
    await prove(enrolled, lancar, "qris");
    const response = await features(enrolled);
    expect(response.status).toBe(422);
    expect(await errorOf(response)).toBe("INCOMPLETE_BANK_EVIDENCE");
  });

  it("answers 409 CONSENT_REQUIRED after the consent was revoked", async () => {
    const enrolled = await enroll(await koperasi(), WARUNG);
    await proveCashflow(enrolled, lancar);
    await t.db
      .update(consents)
      .set({ revokedAt: new Date(TEST_NOW_MS) })
      .where(
        and(
          eq(consents.borrowerId, enrolled.borrower.id),
          eq(consents.kind, "cashflow_scoring"),
        ),
      );
    const response = await features(enrolled);
    expect(response.status).toBe(409);
    expect(await errorOf(response)).toBe("CONSENT_REQUIRED");
    expect(await t.db.select().from(extractedFeatures)).toHaveLength(0);
  });

  it.each([
    ["a failed", "nobody"],
    ["no", null],
  ])("answers 409 EKYC_REQUIRED with %s eKYC", async (_name, fixtureId) => {
    const enrolled = await enroll(await koperasi(), WARUNG, fixtureId);
    await proveCashflow(enrolled, lancar);
    const response = await features(enrolled);
    expect(response.status).toBe(409);
    expect(await errorOf(response)).toBe("EKYC_REQUIRED");
  });

  it("lets an officer of the koperasi run it, and nobody else", async () => {
    const seeded = await koperasi();
    const enrolled = await enroll(seeded, WARUNG);
    await proveCashflow(enrolled, lancar);
    const other = await seedKoperasi(t, "beta");

    for (const did of [STRANGER, other.officerDid, seeded.managerDid]) {
      const denied = await features(enrolled, did);
      expect(denied.status, did).toBe(404);
      expect(await errorOf(denied)).toBe("NOT_FOUND");
    }
    expect((await features(enrolled, null)).status).toBe(401);
    expect((await features(enrolled, seeded.officerDid)).status).toBe(201);
  });

  it("answers 404 for a malformed application id", async () => {
    const response = await t.call(
      WARUNG,
      "POST",
      "/applications/not-a-uuid/features",
    );
    expect(response.status).toBe(404);
  });
});

describe("POST /applications/:id/features, attestation freshness", () => {
  it("answers 422 STALE_DATA and writes nothing when the evidence is too old for the registry", async () => {
    const enrolled = await enroll(await koperasi(), WARUNG);
    // Ends on the oldest day the intake takes (application date less 30 days);
    // the test clock runs 20 days past the application date, so the period
    // ended 49 days ago, past the registry's 45 days less a day.
    const oldest = addDays(PERSONA_APPLICATION_DATE, -30);
    const statement = {
      ...lancar.statement,
      periodEnd: oldest,
      transactions: lancar.statement.transactions.filter(
        (tx) => tx.date <= oldest,
      ),
    };
    await prove(enrolled, lancar, "bank", { payload: statement });
    const response = await features(enrolled);
    expect(response.status).toBe(422);
    expect(await errorOf(response)).toBe("STALE_DATA");
    expect(await t.db.select().from(extractedFeatures)).toHaveLength(0);
    expect(await t.db.select().from(attestations)).toHaveLength(0);
    expect(await t.db.select().from(relayerJobs)).toHaveLength(0);
  });

  it("accepts a full-period bank statement and payroll of the month before", async () => {
    const bergaji = generatePersona("pekerja_informal_bergaji");
    const enrolled = await enroll(await koperasi(), WARUNG);
    await prove(enrolled, bergaji, "bank");
    await prove(enrolled, bergaji, "payroll");
    expect((await features(enrolled)).status).toBe(201);
    const rows = await t.db.select().from(attestations);
    expect(rows.map((row) => row.kind).sort()).toEqual(["bank", "payroll"]);
  });
});

describe("POST /applications/:id/features, attestation verifier kind", () => {
  /** The `verifierKind` each queued record job carries, by evidence kind. */
  async function queuedKinds(): Promise<Record<string, number>> {
    const rows = await t.db
      .select({ kind: attestations.kind, args: relayerJobs.args })
      .from(attestations)
      .innerJoin(relayerJobs, eq(relayerJobs.id, attestations.relayerJobId));
    return Object.fromEntries(
      rows.map((row) => [
        row.kind,
        (row.args as [{ verifierKind: number }])[0].verifierKind,
      ]),
    );
  }

  it("attests dev evidence as kind 0", async () => {
    const enrolled = await enroll(await koperasi(), WARUNG);
    await prove(enrolled, lancar, "bank");
    await prove(enrolled, lancar, "qris");
    expect((await features(enrolled)).status).toBe(201);
    expect(await queuedKinds()).toEqual({ bank: 0, qris: 0 });
  });

  it("attests evidence that is all Reclaim as kind 1", async () => {
    const enrolled = await enroll(await koperasi(), WARUNG);
    await prove(enrolled, lancar, "bank", { reclaim: true });
    await prove(enrolled, lancar, "qris", { reclaim: true });
    expect((await features(enrolled)).status).toBe(201);
    expect(await queuedKinds()).toEqual({ bank: 1, qris: 1 });
  });

  it("attests each kind of evidence on its own proofs", async () => {
    const enrolled = await enroll(await koperasi(), WARUNG);
    await prove(enrolled, lancar, "bank", { reclaim: true });
    await prove(enrolled, lancar, "qris");
    expect((await features(enrolled)).status).toBe(201);
    expect(await queuedKinds()).toEqual({ bank: 1, qris: 0 });
  });

  it("attests evidence of Reclaim and dev proofs mixed as kind 0", async () => {
    const enrolled = await enroll(await koperasi(), WARUNG);
    const months = ["2026-08", "2026-09", "2026-10"];
    for (const month of months) {
      await prove(enrolled, lancar, "bank", {
        month,
        payload: statementOfMonth(lancar.statement, month),
        reclaim: month !== "2026-08",
      });
    }
    await prove(enrolled, lancar, "qris", { reclaim: true });
    expect((await features(enrolled)).status).toBe(201);
    expect(await queuedKinds()).toEqual({ bank: 0, qris: 1 });
  });
});

describe("POST /applications/:id/scores", () => {
  it("scores warung_qris_lancar as grade A, equal to the shared package", async () => {
    const enrolled = await enroll(await koperasi(), WARUNG);
    const result = await scored(enrolled, lancar);
    expect(result.grade).toBe("A");
    expect(result.rulesVersion).toBe("ics-1.1.0");
    expect(result).toEqual(direct(lancar));

    const [row] = await t.db.select().from(creditScores);
    expect(row).toMatchObject({
      applicationId: enrolled.application.id,
      rulesVersion: "ics-1.1.0",
      rulesHash: result.versions.rulesHash,
    });
    expect(row?.result).toEqual(result);
    const [ics] = await t.db.select().from(icsInputs);
    expect(row?.inputHash).toBe(hashCanonical(ics?.input));

    const [entry] = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "score.computed"));
    expect(entry?.meta).toEqual({
      applicationId: enrolled.application.id,
      rulesVersion: "ics-1.1.0",
    });
  });

  it("answers 200 with the same body on a second call and writes no second audit row", async () => {
    const enrolled = await enroll(await koperasi(), WARUNG);
    const first = await scored(enrolled, lancar);
    const again = await score(enrolled);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ...first, signed: false });
    expect(await t.db.select().from(creditScores)).toHaveLength(1);
    expect(
      await t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "score.computed")),
    ).toHaveLength(1);
  });

  it("answers 409 SCORE_LOCKED when features are posted after scoring, changing nothing", async () => {
    const enrolled = await enroll(await koperasi(), WARUNG);
    const first = await scored(enrolled, lancar);
    const before = await t.db.select().from(extractedFeatures);
    const audits = () =>
      t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "features.extracted"));
    expect(await audits()).toHaveLength(1);

    const locked = await features(enrolled);
    expect(locked.status).toBe(409);
    expect(await errorOf(locked)).toBe("SCORE_LOCKED");
    expect(await t.db.select().from(extractedFeatures)).toEqual(before);
    expect(await audits()).toHaveLength(1);
    // The stored score is untouched and still replays.
    const again = await score(enrolled);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ...first, signed: false });
  });

  it("answers 409 FEATURES_CHANGED when the inputs differ from the scored ones", async () => {
    const enrolled = await enroll(await koperasi(), WARUNG);
    const first = await scored(enrolled, lancar);
    // Features cannot be re-posted after scoring, so rewrite the aggregates
    // the way a row stored before the lock could differ.
    const other = generatePersona("pekerja_informal_bergaji");
    await t.db.update(icsInputs).set({
      input: toIcsInput(
        new RuleBasedExtractor().extract({
          statement: other.statement,
          ...(other.payroll ? { payroll: other.payroll } : {}),
          applicant: other.applicant,
        }),
      ),
    });
    const response = await score(enrolled);
    expect(response.status).toBe(409);
    expect(await errorOf(response)).toBe("FEATURES_CHANGED");
    // The stored score is untouched and still readable, flagged stale.
    const stored = await getScore(enrolled);
    expect(await stored.json()).toEqual({
      ...first,
      stale: true,
      signed: false,
    });
  });

  it("scores warung_kol3_arus_kas_bagus as A: ICS ignores iDeb", async () => {
    const kol3 = generatePersona("warung_kol3_arus_kas_bagus");
    const enrolled = await enroll(
      await koperasi(),
      WARUNG,
      "warung_kol3_arus_kas_bagus",
    );
    await prove(enrolled, kol3, "ideb");
    const result = await scored(enrolled, kol3);
    expect(result.grade).toBe("A");
    expect(result).toEqual(direct(kol3));
  });

  it("gives grade D with ACCOUNT_REUSED to the second borrower of an account", async () => {
    const reused = generatePersona("rekening_dipakai_dua_pemohon");
    const seeded = await koperasi();
    const first = await enroll(seeded, WARUNG, "rekening_dipakai_dua_pemohon");
    const second = await enroll(seeded, SECOND, "rekening_dipakai_dua_pemohon");
    const firstResult = await scored(first, reused);
    expect(firstResult.reasons.map((r) => r.code)).not.toContain(
      "ACCOUNT_REUSED",
    );
    const secondResult = await scored(second, reused);
    expect(secondResult.grade).toBe("D");
    expect(secondResult.reasons.map((r) => r.code)).toContain("ACCOUNT_REUSED");
  });

  it("F-10: identical cash flow, different iDeb, identical credit_scores.result", async () => {
    const seeded = await koperasi();
    const clean = await enroll(seeded, WARUNG);
    const flagged = await enroll(seeded, SECOND);
    await proveCashflow(clean, lancar);
    // A distinct account, so the only difference is the credit history.
    await prove(flagged, lancar, "bank", {
      payload: {
        ...lancar.statement,
        accountFingerprint: `${lancar.statement.accountFingerprint}-b`,
      },
    });
    await prove(flagged, lancar, "qris");
    await prove(flagged, lancar, "ideb", {
      payload: {
        facilities: [
          {
            lender: "KREDIT MACET TIRUAN",
            type: "kredit_modal_kerja",
            outstanding: 9_000_000,
            collectibility: 5,
            daysPastDue: 400,
          },
        ],
      },
    });
    for (const enrolled of [clean, flagged]) {
      expect((await features(enrolled)).status).toBe(201);
      expect((await score(enrolled)).status).toBe(201);
    }
    const rows = await t.db.select().from(creditScores);
    expect(rows).toHaveLength(2);
    const [a, b] = rows;
    expect(a?.result).toEqual(b?.result);
  });

  it.each(["cashflow_scoring", "credit_history_review"] as const)(
    "answers 409 CONSENT_REQUIRED on POST and GET once %s is revoked",
    async (kind) => {
      const enrolled = await enroll(await koperasi(), WARUNG);
      await scored(enrolled, lancar);
      await revoke(enrolled, kind);
      for (const response of [
        await score(enrolled),
        await getScore(enrolled),
      ]) {
        expect(response.status).toBe(409);
        expect(await errorOf(response)).toBe("CONSENT_REQUIRED");
      }
    },
  );

  it("answers 404 to another borrower of the same koperasi", async () => {
    const seeded = await koperasi();
    const enrolled = await enroll(seeded, WARUNG);
    await enroll(seeded, SECOND);
    await proveCashflow(enrolled, lancar);
    expect((await features(enrolled)).status).toBe(201);
    expect((await score(enrolled, SECOND)).status).toBe(404);
    expect((await getScore(enrolled, SECOND)).status).toBe(404);
  });

  it("adds the missing audit row when a stored score is replayed", async () => {
    const enrolled = await enroll(await koperasi(), WARUNG);
    await proveCashflow(enrolled, lancar);
    expect((await features(enrolled)).status).toBe(201);
    // A score stored by a call that died before its audit row was written.
    const store = createIcsStore(t.db);
    const input = await store.readInput(enrolled.application.id);
    if (!input) throw new Error("no input");
    const result = scoreIcs(input);
    await store.insertScore(
      enrolled.application.id,
      result,
      result.rulesVersion,
      result.versions.rulesHash,
      hashCanonical(input),
    );
    const audits = () =>
      t.db.select().from(auditLog).where(eq(auditLog.action, "score.computed"));
    expect(await audits()).toHaveLength(0);
    expect((await score(enrolled)).status).toBe(200);
    expect(await audits()).toHaveLength(1);
    expect((await score(enrolled)).status).toBe(200);
    expect(await audits()).toHaveLength(1);
  });

  it("answers 409 FEATURES_REQUIRED before features exist", async () => {
    const enrolled = await enroll(await koperasi(), WARUNG);
    const response = await score(enrolled);
    expect(response.status).toBe(409);
    expect(await errorOf(response)).toBe("FEATURES_REQUIRED");
  });

  it("lets an officer score, and nobody else", async () => {
    const seeded = await koperasi();
    const enrolled = await enroll(seeded, WARUNG);
    await proveCashflow(enrolled, lancar);
    expect((await features(enrolled)).status).toBe(201);
    for (const did of [STRANGER, seeded.managerDid]) {
      expect((await score(enrolled, did)).status, did).toBe(404);
    }
    expect((await score(enrolled, null)).status).toBe(401);
    expect((await score(enrolled, seeded.officerDid)).status).toBe(201);
  });
});

describe("GET /applications/:id/scores", () => {
  it("answers 404 before a score exists", async () => {
    const enrolled = await enroll(await koperasi(), WARUNG);
    expect((await getScore(enrolled)).status).toBe(404);
  });

  it("returns the stored result to the owner and an officer, not others", async () => {
    const seeded = await koperasi();
    const enrolled = await enroll(seeded, WARUNG);
    const result = await scored(enrolled, lancar);
    for (const did of [enrolled.did, seeded.officerDid]) {
      const response = await getScore(enrolled, did);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        ...result,
        stale: false,
        signed: false,
      });
    }
    expect((await getScore(enrolled, STRANGER)).status).toBe(404);
    expect((await getScore(enrolled, null)).status).toBe(401);
  });
});

describe("persona matrix", () => {
  it.each<PersonaId>([
    "warung_tanpa_qris",
    "pekerja_informal_bergaji",
    "warung_pinjol_tersembunyi",
  ])("%s scores like the shared package", async (id) => {
    const persona = generatePersona(id);
    const enrolled = await enroll(await koperasi(), WARUNG, id);
    expect(await scored(enrolled, persona)).toEqual(direct(persona));
  });
});

/** Copy the user, koperasi, borrower and application rows, so `ics_inputs` can reference them. */
async function copyApplicationTree(
  from: TestApp["db"],
  to: TestApp["db"],
  applicationId: string,
): Promise<void> {
  const [application] = await from
    .select()
    .from(applications)
    .where(eq(applications.id, applicationId));
  const [borrower] = await from
    .select()
    .from(borrowers)
    .where(eq(borrowers.id, application?.borrowerId ?? ""));
  const [owner] = await from
    .select()
    .from(users)
    .where(eq(users.id, borrower?.userId ?? ""));
  const [coop] = await from
    .select()
    .from(koperasiTable)
    .where(eq(koperasiTable.id, application?.koperasiId ?? ""));
  if (!application || !borrower || !owner || !coop) throw new Error("no tree");
  await to.insert(users).values(owner);
  await to.insert(koperasiTable).values(coop);
  await to.insert(borrowers).values(borrower);
  await to.insert(applications).values(application);
}

describe("with a separate ICS connection", () => {
  it("reads and writes scores through icsDb only", async () => {
    const ics = await testDb();
    const split = await testApp(
      { devWitnesses: DEV_WITNESSES },
      undefined,
      ics.db,
    );
    try {
      const seeded = await seedKoperasi(split, "gamma");
      await seedBorrowerMember(
        split,
        seeded.koperasiId,
        seeded.managerDid,
        WARUNG,
      );
      const [row] = await split.db.select().from(borrowers);
      const [application] = await split.db
        .insert(applications)
        .values({
          borrowerId: row?.id ?? "",
          koperasiId: seeded.koperasiId,
          applicationRef: "app-ref-split-0001",
          amount: 2_000_000,
          tenorWeeks: 8,
          purpose: "stok barang",
          applicationDate: PERSONA_APPLICATION_DATE,
          status: "submitted",
        })
        .returning();
      if (!row || !application) throw new Error("seed failed");
      const input = toIcsInput(
        new RuleBasedExtractor().extract({
          statement: lancar.statement,
          ...(lancar.qris ? { qris: lancar.qris } : {}),
          applicant: lancar.applicant,
        }),
      );
      for (const kind of ["cashflow_scoring", "credit_history_review"]) {
        await split.db.insert(consents).values({
          borrowerId: row.id,
          kind,
          scope: {},
          textVersion: "2026-11-v1",
        });
      }
      // Only the ICS database holds the aggregates, so only it can score.
      await copyApplicationTree(split.db, ics.db, application.id);
      await ics.db
        .insert(icsInputs)
        .values({ applicationId: application.id, input });

      const response = await split.call(
        WARUNG,
        "POST",
        `/applications/${application.id}/scores`,
      );
      expect(response.status).toBe(201);
      expect(await ics.db.select().from(creditScores)).toHaveLength(1);
      expect(await split.db.select().from(creditScores)).toHaveLength(0);
    } finally {
      await split.close();
      await ics.close();
    }
  });
});
