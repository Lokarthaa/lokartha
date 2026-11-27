import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const callApi = vi.fn();
vi.mock("@lokartha/server/next", () => ({ callApi }));

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("DEMO_SOURCES_URL", "http://sources.internal:4100/");
  vi.stubEnv("DEMO_SOURCES_PUBLIC_URL", "http://127.0.0.1:4100");
  vi.stubEnv("DEMO_SOURCES_LOGIN_PASSWORD", "secret");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const route = () => import("./route");
const open = (query: string) =>
  new Request(`http://localhost:3001/api/demo-proof?${query}`);
const post = (body: unknown, token = "t") =>
  new Request("http://localhost:3001/api/demo-proof", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });

describe("opening the mock bank", () => {
  it("sends the browser to the bank's public address", async () => {
    const { GET } = await route();
    const response = await GET(
      open(
        "bank=CIMB%20Niaga&product=invoice&return=http%3A%2F%2Flocalhost%3A3001%2Fapply",
      ),
    );
    expect(response.status).toBe(302);
    const target = new URL(response.headers.get("location") ?? "");
    expect(target.origin + target.pathname).toBe(
      "http://127.0.0.1:4100/bank/connect",
    );
    expect(Object.fromEntries(target.searchParams)).toEqual({
      bank: "CIMB Niaga",
      product: "invoice",
      return: "http://localhost:3001/apply",
    });
  });

  it("refuses an incomplete request", async () => {
    const { GET } = await route();
    expect((await GET(open("bank=BSI&product=invoice"))).status).toBe(400);
  });
});

describe("collecting what the bank allowed", () => {
  it("hands the code to the bank with this request's references", async () => {
    callApi.mockResolvedValue(
      Response.json({ applicationRef: "app", applicantRef: "who" }),
    );
    const fetched = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ proof: 1, creditProof: 2 }));
    const { POST } = await route();
    const response = await POST(
      post({ directLoanId: "loan-1", code: "abc.def" }),
    );
    expect(await response.json()).toEqual({ proof: 1, creditProof: 2 });
    expect(callApi).toHaveBeenCalledWith(
      "t",
      "/direct-loans/loan-1/demo/binding",
    );
    expect(String(fetched.mock.calls[0]?.[0])).toBe(
      "http://sources.internal:4100/bank/api/connected-proofs",
    );
    expect(JSON.parse(String(fetched.mock.calls[0]?.[1]?.body))).toEqual({
      code: "abc.def",
      applicationRef: "app",
      applicantRef: "who",
    });
  });

  it("collects nothing for a request that is not the caller's", async () => {
    callApi.mockResolvedValue(Response.json({}, { status: 404 }));
    const fetched = vi.spyOn(globalThis, "fetch");
    const { POST } = await route();
    const response = await POST(post({ directLoanId: "x", code: "abc.def" }));
    expect(response.status).toBe(404);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("says when the bank's permission has run out", async () => {
    callApi.mockResolvedValue(
      Response.json({ applicationRef: "app", applicantRef: "who" }),
    );
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ error: "UNAUTHENTICATED" }, { status: 401 }),
    );
    const { POST } = await route();
    const response = await POST(post({ directLoanId: "x", code: "old.code" }));
    expect([response.status, await response.json()]).toEqual([
      409,
      { error: "BANK_CODE_EXPIRED" },
    ]);
  });
});
