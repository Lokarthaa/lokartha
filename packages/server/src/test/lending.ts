import {
  generatePersona,
  PERSONA_APPLICATION_DATE,
  type PersonaData,
  type PersonaId,
  type SourceKind,
} from "@lokartha/shared";
import { and, eq } from "drizzle-orm";
import { applications, borrowers } from "../db/schema";
import { type SeededKoperasi, seedBorrowerMember, type TestApp } from "./app";
import { signProof } from "./proofs";

/** Test helpers for the financing flow: an enrolled borrower with an application, then a score. */
const consentBody = (
  kind: "cashflow_scoring" | "credit_history_review",
  sources: string[],
) => ({
  kind,
  textVersion: "2026-11-v1",
  scope: { sources, periodDays: 90, purpose: kind, retentionDays: 365 },
});

function png(): File {
  const bytes = new Uint8Array(1024);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return new File([bytes], "a.png", { type: "image/png" });
}

export interface Enrolled {
  did: string;
  persona: PersonaData;
  applicantRef: string;
  applicationId: string;
  applicationRef: string;
}

export async function json<T = Record<string, unknown>>(
  response: Response,
): Promise<T> {
  return (await response.json()) as T;
}

export async function enroll(
  t: TestApp,
  koperasi: SeededKoperasi,
  did: string,
  personaId: PersonaId,
  application: {
    amount: number;
    tenorMonths: number;
    segment?: "micro" | "small";
    tenorDays?: number;
  },
): Promise<Enrolled> {
  await seedBorrowerMember(t, koperasi.koperasiId, koperasi.managerDid, did);
  for (const body of [
    consentBody("cashflow_scoring", ["bank", "qris", "payroll"]),
    consentBody("credit_history_review", ["ideb"]),
  ]) {
    const response = await t.call(did, "POST", "/consents", {
      ...body,
      koperasiId: koperasi.koperasiId,
    });
    if (response.status !== 201) throw new Error("consent seed failed");
  }
  const form = new FormData();
  form.set("ktp", png());
  form.set("selfie", png());
  form.set("fixtureId", personaId);
  form.set("koperasiId", koperasi.koperasiId);
  const kyc = await t.callForm(did, "POST", "/kyc", form);
  if (![200, 201].includes(kyc.status)) throw new Error("kyc seed failed");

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
  // Inserted directly: POST /applications also needs a pool on chain.
  const [row] = await t.db
    .insert(applications)
    .values({
      borrowerId: borrower.id,
      koperasiId: koperasi.koperasiId,
      applicationRef: `app-ref-${Math.random().toString(36).slice(2, 12)}`,
      amount: application.amount,
      tenorMonths: application.tenorMonths,
      segment: application.segment ?? "micro",
      tenorDays: application.tenorDays ?? null,
      purpose: "stok barang",
      applicationDate: PERSONA_APPLICATION_DATE,
      status: "submitted",
    })
    .returning();
  if (!row) throw new Error("no application");
  return {
    did,
    persona: generatePersona(personaId),
    applicantRef: borrower.applicantRef,
    applicationId: row.id,
    applicationRef: row.applicationRef,
  };
}

async function prove(
  t: TestApp,
  enrolled: Enrolled,
  kind: SourceKind,
): Promise<void> {
  const proof = await signProof(enrolled.persona, kind, {
    applicationRef: enrolled.applicationRef,
    applicantRef: enrolled.applicantRef,
  });
  const response = await t.call(
    enrolled.did,
    "POST",
    `/applications/${enrolled.applicationId}/proofs`,
    { proof },
  );
  if (response.status !== 201) throw new Error(`proof seed failed: ${kind}`);
}

export async function score(
  t: TestApp,
  enrolled: Enrolled,
): Promise<{ grade: string }> {
  const { persona } = enrolled;
  await prove(t, enrolled, "bank");
  if (persona.qris) await prove(t, enrolled, "qris");
  if (persona.payroll) await prove(t, enrolled, "payroll");
  await prove(t, enrolled, "ideb");
  const base = `/applications/${enrolled.applicationId}`;
  await t.call(enrolled.did, "POST", `${base}/features`);
  const response = await t.call(enrolled.did, "POST", `${base}/scores`);
  if (response.status !== 201) throw new Error("score seed failed");
  return json(response);
}
