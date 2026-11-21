import {
  DevProofSchema,
  DevProofVerifier,
  type PersonaId,
  PROVIDERS,
  type SourceKind,
} from "@lokartha/shared";
import type { Hono } from "hono";
import type { Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import type { DemoSourcesConfig } from "./config";
import { SERVICES, type ServiceDef } from "./services";
import { harness, login, START } from "./test-harness";

const APPLICATION = "application-0001";
const APPLICANT = "applicant-aaaa";
const MAX_AGE_S = 86_400;

function witnesses(config: DemoSourcesConfig): Record<SourceKind, Address[]> {
  const address = (kind: SourceKind): Address[] => [
    privateKeyToAccount(config.signerKeys[kind]).address,
  ];
  return {
    bank: address("bank"),
    qris: address("qris"),
    payroll: address("payroll"),
    ideb: address("ideb"),
  };
}

async function postProof(
  app: Hono,
  svc: string,
  body: unknown,
  cookie?: string,
  contentType = "application/json",
): Promise<Response> {
  return await app.request(`/${svc}/api/dev-proof`, {
    method: "POST",
    headers: {
      "content-type": contentType,
      ...(cookie ? { cookie } : {}),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function service(kind: SourceKind): ServiceDef {
  return SERVICES.find((s) => s.kind === kind) as ServiceDef;
}

const CASES: ReadonlyArray<[SourceKind, PersonaId]> = [
  ["bank", "warung_qris_lancar"],
  ["qris", "warung_qris_lancar"],
  ["payroll", "pekerja_informal_bergaji"],
  ["ideb", "warung_qris_lancar"],
];

describe("POST /{svc}/api/dev-proof", () => {
  it.each(CASES)(
    "signs a %s proof for %s that DevProofVerifier accepts",
    async (kind, persona) => {
      const { app, config } = harness();
      const svc = service(kind).prefix;
      const cookie = await login(app, svc, persona);
      const res = await postProof(
        app,
        svc,
        { applicationRef: APPLICATION, applicantRef: APPLICANT },
        cookie,
      );
      expect(res.status).toBe(200);
      const proof = DevProofSchema.parse(await res.json());
      expect(proof.claimData.provider).toBe(PROVIDERS[kind]);
      expect(proof.claimData.timestampS).toBe(Math.floor(START / 1000));

      const verified = await new DevProofVerifier().verify(proof, {
        applicationRef: APPLICATION,
        applicantRef: APPLICANT,
        nowS: Math.floor(START / 1000) + 60,
        maxAgeS: MAX_AGE_S,
        trustedWitnesses: witnesses(config),
      });
      expect(verified.ok).toBe(true);
      if (verified.ok) {
        expect(verified.source.kind).toBe(kind);
      }
    },
  );

  it.each(CASES)(
    "carries exactly the data the %s endpoint serves for %s",
    async (kind, persona) => {
      const { app } = harness();
      const { prefix, endpoints } = service(kind);
      const cookie = await login(app, prefix, persona);
      const served = await app.request(
        `/${prefix}${endpoints[0]?.path as string}`,
        { headers: { cookie } },
      );
      const res = await postProof(
        app,
        prefix,
        { applicationRef: APPLICATION, applicantRef: APPLICANT },
        cookie,
      );
      const proof = DevProofSchema.parse(await res.json());
      expect(JSON.parse(proof.extractedParameterValues.data)).toEqual(
        await served.json(),
      );
    },
  );

  it.each(["bank", "qris"] as const)(
    "carries exactly the per-month data the %s endpoint serves",
    async (kind) => {
      const { app } = harness();
      const { prefix, endpoints } = service(kind);
      const cookie = await login(app, prefix, "warung_qris_lancar");
      const served = await app.request(
        `/${prefix}${endpoints[0]?.path as string}?month=2026-09`,
        { headers: { cookie } },
      );
      const res = await postProof(
        app,
        prefix,
        {
          applicationRef: APPLICATION,
          applicantRef: APPLICANT,
          month: "2026-09",
        },
        cookie,
      );
      const proof = DevProofSchema.parse(await res.json());
      const data: unknown = JSON.parse(proof.extractedParameterValues.data);
      expect(data).toEqual(await served.json());
      expect(JSON.stringify(data)).toContain("2026-09");
    },
  );

  it("signs the absolute data url, from the public base url when set", async () => {
    const { app } = harness({ publicBaseUrl: "https://tiruan.example.test/" });
    const cookie = await login(app, "bank", "warung_qris_lancar");
    const res = await postProof(
      app,
      "bank",
      {
        applicationRef: APPLICATION,
        applicantRef: APPLICANT,
        month: "2026-10",
      },
      cookie,
    );
    const proof = DevProofSchema.parse(await res.json());
    expect(JSON.parse(proof.claimData.parameters)).toEqual({
      url: "https://tiruan.example.test/bank/api/statement?month=2026-10",
      method: "GET",
    });
  });

  it("falls back to a localhost url and omits the month query when absent", async () => {
    const { app } = harness();
    const cookie = await login(app, "qris", "warung_qris_lancar");
    const res = await postProof(
      app,
      "qris",
      { applicationRef: APPLICATION, applicantRef: APPLICANT },
      cookie,
    );
    const proof = DevProofSchema.parse(await res.json());
    expect(JSON.parse(proof.claimData.parameters)).toEqual({
      url: "http://localhost:4100/qris/api/settlements",
      method: "GET",
    });
  });

  it.each(["bank", "qris"] as const)(
    "signs a per-month %s proof the verifier accepts for that month",
    async (kind) => {
      const { app, config } = harness();
      const svc = service(kind).prefix;
      const cookie = await login(app, svc, "warung_qris_lancar");
      const res = await postProof(
        app,
        svc,
        {
          applicationRef: APPLICATION,
          applicantRef: APPLICANT,
          month: "2026-09",
        },
        cookie,
      );
      expect(res.status).toBe(200);
      const proof = DevProofSchema.parse(await res.json());
      const base = {
        applicationRef: APPLICATION,
        applicantRef: APPLICANT,
        nowS: Math.floor(START / 1000),
        trustedWitnesses: witnesses(config),
      };
      const verifier = new DevProofVerifier();
      expect(
        (await verifier.verify(proof, { ...base, month: "2026-09" })).ok,
      ).toBe(true);
      expect(
        await verifier.verify(proof, { ...base, month: "2026-10" }),
      ).toEqual({ ok: false, reason: "WRONG_APPLICATION" });
    },
  );

  it.each([
    ["applicationRef", { applicationRef: "bad ref!", applicantRef: APPLICANT }],
    ["applicantRef", { applicationRef: APPLICATION, applicantRef: "short" }],
    ["missing refs", {}],
    [
      "month format",
      { applicationRef: APPLICATION, applicantRef: APPLICANT, month: "2026-1" },
    ],
    ["not json", "{nope"],
    [
      "unexpected key",
      { applicationRef: APPLICATION, applicantRef: APPLICANT, extra: 1 },
    ],
  ])("rejects an invalid body (%s) with 400", async (_name, body) => {
    const { app } = harness();
    const cookie = await login(app, "bank", "warung_qris_lancar");
    const res = await postProof(app, "bank", body, cookie);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "INVALID_REQUEST" });
  });

  it("answers 415 unless the body is JSON, ignoring content-type parameters", async () => {
    const { app } = harness();
    const cookie = await login(app, "bank", "warung_qris_lancar");
    const body = { applicationRef: APPLICATION, applicantRef: APPLICANT };
    for (const type of [
      "text/plain",
      "application/x-www-form-urlencoded",
      "",
    ]) {
      const res = await postProof(app, "bank", body, cookie, type);
      expect(res.status).toBe(415);
      expect(await res.json()).toEqual({ error: "UNSUPPORTED_MEDIA_TYPE" });
    }
    const withParams = await postProof(
      app,
      "bank",
      body,
      cookie,
      "Application/JSON; charset=utf-8",
    );
    expect(withParams.status).toBe(200);
  });

  it("answers 413 for a body over 4096 bytes", async () => {
    const { app } = harness();
    const cookie = await login(app, "bank", "warung_qris_lancar");
    const big = {
      applicationRef: APPLICATION,
      applicantRef: APPLICANT,
      padding: "x".repeat(5000),
    };
    const res = await postProof(app, "bank", big, cookie);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "PAYLOAD_TOO_LARGE" });
  });

  it("checks in order: 401, then 413, then 415, then 400", async () => {
    const { app } = harness();
    const cookie = await login(app, "bank", "warung_qris_lancar");
    const big = "x".repeat(5000);
    expect((await postProof(app, "bank", big)).status).toBe(401);
    expect(
      (await postProof(app, "bank", big, cookie, "text/plain")).status,
    ).toBe(413);
    expect(
      (await postProof(app, "bank", "{}", cookie, "text/plain")).status,
    ).toBe(415);
    expect((await postProof(app, "bank", "{}", cookie)).status).toBe(400);
  });

  it.each(["hr", "ideb"] as const)(
    "rejects a month for the %s service with 400",
    async (svc) => {
      const { app } = harness();
      const cookie = await login(app, svc, "pekerja_informal_bergaji");
      const res = await postProof(
        app,
        svc,
        {
          applicationRef: APPLICATION,
          applicantRef: APPLICANT,
          month: "2026-09",
        },
        cookie,
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "MONTH_NOT_SUPPORTED" });
    },
  );

  it.each(SERVICES.map((s) => s.prefix))(
    "requires a session on %s",
    async (svc) => {
      const { app } = harness();
      const res = await postProof(app, svc, {
        applicationRef: APPLICATION,
        applicantRef: APPLICANT,
      });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "UNAUTHENTICATED" });
    },
  );

  it("answers 404 NO_DATA for a persona without QRIS", async () => {
    const { app } = harness();
    const cookie = await login(app, "qris", "warung_tanpa_qris");
    const res = await postProof(
      app,
      "qris",
      { applicationRef: APPLICATION, applicantRef: APPLICANT },
      cookie,
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "NO_DATA" });
  });

  it("answers 404 NO_DATA for a QRIS month without settlements", async () => {
    const { app } = harness();
    const cookie = await login(app, "qris", "warung_qris_lancar");
    const res = await postProof(
      app,
      "qris",
      {
        applicationRef: APPLICATION,
        applicantRef: APPLICANT,
        month: "2026-01",
      },
      cookie,
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "NO_DATA" });
  });

  it("answers 404 NO_DATA for a persona without payroll", async () => {
    const { app } = harness();
    const cookie = await login(app, "hr", "warung_qris_lancar");
    const res = await postProof(
      app,
      "hr",
      { applicationRef: APPLICATION, applicantRef: APPLICANT },
      cookie,
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "NO_DATA" });
  });

  it("answers 404 NO_DATA for a bank month outside the period", async () => {
    const { app } = harness();
    const cookie = await login(app, "bank", "warung_qris_lancar");
    const res = await postProof(
      app,
      "bank",
      {
        applicationRef: APPLICATION,
        applicantRef: APPLICANT,
        month: "2026-11",
      },
      cookie,
    );
    expect(res.status).toBe(404);
  });

  it("lets two applicants prove the same account with equal account fingerprints", async () => {
    const { app, config } = harness();
    const cookie = await login(app, "bank", "rekening_dipakai_dua_pemohon");
    const verifier = new DevProofVerifier();
    const results = [];
    for (const applicantRef of ["applicant-aaaa", "applicant-bbbb"]) {
      const res = await postProof(
        app,
        "bank",
        { applicationRef: APPLICATION, applicantRef },
        cookie,
      );
      results.push(
        await verifier.verify(await res.json(), {
          applicationRef: APPLICATION,
          applicantRef,
          nowS: Math.floor(START / 1000),
          maxAgeS: MAX_AGE_S,
          trustedWitnesses: witnesses(config),
        }),
      );
    }
    const [first, second] = results;
    expect(first?.ok).toBe(true);
    expect(second?.ok).toBe(true);
    if (first?.ok && second?.ok) {
      expect(first.accountFingerprint).toBe(second.accountFingerprint);
      expect(first.claimIdentifier).not.toBe(second.claimIdentifier);
    }
  });

  it("is untrusted when the witness list names another source's key", async () => {
    const { app, config } = harness();
    const cookie = await login(app, "bank", "warung_qris_lancar");
    const res = await postProof(
      app,
      "bank",
      { applicationRef: APPLICATION, applicantRef: APPLICANT },
      cookie,
    );
    const verified = await new DevProofVerifier().verify(await res.json(), {
      applicationRef: APPLICATION,
      applicantRef: APPLICANT,
      nowS: Math.floor(START / 1000),
      maxAgeS: MAX_AGE_S,
      trustedWitnesses: { ...witnesses(config), bank: witnesses(config).qris },
    });
    expect(verified).toEqual({ ok: false, reason: "UNTRUSTED_WITNESS" });
  });

  it("stamps the proof from the injected clock", async () => {
    const { app, config, advance } = harness();
    const cookie = await login(app, "bank", "warung_qris_lancar");
    advance(5_000);
    const res = await postProof(
      app,
      "bank",
      { applicationRef: APPLICATION, applicantRef: APPLICANT },
      cookie,
    );
    const proof = DevProofSchema.parse(await res.json());
    expect(proof.claimData.timestampS).toBe(Math.floor((START + 5_000) / 1000));
    const stale = await new DevProofVerifier().verify(proof, {
      applicationRef: APPLICATION,
      applicantRef: APPLICANT,
      nowS: proof.claimData.timestampS + MAX_AGE_S + 1,
      maxAgeS: MAX_AGE_S,
      trustedWitnesses: witnesses(config),
    });
    expect(stale).toEqual({ ok: false, reason: "STALE" });
  });
});
