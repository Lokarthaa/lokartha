import { eq } from "drizzle-orm";
import { getAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditLog, users, walletChallenges } from "../db/schema";
import { type TestApp, testApp } from "../test/app";
import { TEST_NOW_MS } from "../test/auth";

let t: TestApp;
beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
});

const FIVE_MINUTES_MS = 5 * 60 * 1000;
const WARUNG = "did:privy:wallet-user";
const OTHER = "did:privy:wallet-other";

async function body(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

async function challenge(did: string): Promise<string> {
  const response = await t.call(did, "POST", "/me/wallet/challenge");
  expect(response.status).toBe(200);
  return (await body(response)).message as string;
}

const walletOf = async (did: string): Promise<string | null> => {
  const [row] = await t.db
    .select({ wallet: users.walletAddress })
    .from(users)
    .where(eq(users.privyDid, did));
  return row?.wallet ?? null;
};

describe("POST /me/wallet/challenge", () => {
  it("needs a token", async () => {
    expect((await t.call(null, "POST", "/me/wallet/challenge")).status).toBe(
      401,
    );
  });

  it("returns the message with the user id and a random nonce, valid for 5 minutes", async () => {
    const userId = await t.userId(WARUNG);
    const response = await t.call(WARUNG, "POST", "/me/wallet/challenge");
    const { message, expiresAt } = (await body(response)) as {
      message: string;
      expiresAt: string;
    };
    expect(message).toMatch(
      new RegExp(
        `^Lokartha: hubungkan wallet ke akun ${userId}\\nNonce: [0-9a-f]{32}$`,
      ),
    );
    expect(Date.parse(expiresAt)).toBe(TEST_NOW_MS + FIVE_MINUTES_MS);
    const second = await challenge(WARUNG);
    expect(second).not.toBe(message);
  });
});

describe("POST /me/wallet", () => {
  it("binds the address of a valid signature, checksummed, and audits it", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const message = await challenge(WARUNG);
    const response = await t.call(WARUNG, "POST", "/me/wallet", {
      // Written in lower case: the stored form is the checksummed one.
      address: account.address.toLowerCase(),
      signature: await account.signMessage({ message }),
    });
    expect(response.status).toBe(200);
    expect(await body(response)).toEqual({ address: account.address });
    expect(await walletOf(WARUNG)).toBe(account.address);
    const audits = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "user.wallet_bound"));
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits[0]?.meta)).not.toContain(account.address);
  });

  it("rejects a replayed challenge", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const message = await challenge(WARUNG);
    const request = {
      address: account.address,
      signature: await account.signMessage({ message }),
    };
    expect((await t.call(WARUNG, "POST", "/me/wallet", request)).status).toBe(
      200,
    );
    const replay = await t.call(WARUNG, "POST", "/me/wallet", request);
    expect(replay.status).toBe(422);
    expect(await body(replay)).toEqual({ error: "INVALID_REQUEST" });
  });

  it("lets exactly one of several parallel binds with the same challenge win", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const message = await challenge(WARUNG);
    const request = {
      address: account.address,
      signature: await account.signMessage({ message }),
    };
    const responses = await Promise.all(
      [0, 1, 2, 3].map(() => t.call(WARUNG, "POST", "/me/wallet", request)),
    );
    expect(responses.map((r) => r.status).sort()).toEqual([200, 422, 422, 422]);
    expect(await walletOf(WARUNG)).toBe(account.address);
    const audits = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "user.wallet_bound"));
    expect(audits).toHaveLength(1);
  });

  it("rejects an expired challenge", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const message = await challenge(WARUNG);
    await t.admin
      .update(walletChallenges)
      .set({ expiresAt: new Date(TEST_NOW_MS - 1) });
    const response = await t.call(WARUNG, "POST", "/me/wallet", {
      address: account.address,
      signature: await account.signMessage({ message }),
    });
    expect(response.status).toBe(422);
    expect(await body(response)).toEqual({ error: "INVALID_REQUEST" });
    expect(await walletOf(WARUNG)).toBeNull();
  });

  it("rejects a binding with no challenge", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const response = await t.call(WARUNG, "POST", "/me/wallet", {
      address: account.address,
      signature: await account.signMessage({ message: "anything" }),
    });
    expect(response.status).toBe(422);
    expect(await body(response)).toEqual({ error: "INVALID_REQUEST" });
  });

  it("rejects a signature of another address", async () => {
    const signer = privateKeyToAccount(generatePrivateKey());
    const claimed = privateKeyToAccount(generatePrivateKey());
    const message = await challenge(WARUNG);
    const response = await t.call(WARUNG, "POST", "/me/wallet", {
      address: claimed.address,
      signature: await signer.signMessage({ message }),
    });
    expect(response.status).toBe(422);
    expect(await body(response)).toEqual({ error: "APPROVAL_SIGNER_MISMATCH" });
    expect(await walletOf(WARUNG)).toBeNull();
  });

  it("rejects a signature of another message", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    await challenge(WARUNG);
    const response = await t.call(WARUNG, "POST", "/me/wallet", {
      address: account.address,
      signature: await account.signMessage({ message: "something else" }),
    });
    expect(response.status).toBe(422);
    expect(await body(response)).toEqual({ error: "APPROVAL_SIGNER_MISMATCH" });
  });

  it("rejects a signature over another user's challenge", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const othersMessage = await challenge(OTHER);
    await challenge(WARUNG);
    const response = await t.call(WARUNG, "POST", "/me/wallet", {
      address: account.address,
      signature: await account.signMessage({ message: othersMessage }),
    });
    expect(response.status).toBe(422);
    expect(await body(response)).toEqual({ error: "APPROVAL_SIGNER_MISMATCH" });
  });

  it("is 409 WALLET_BOUND for an address bound to another user", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    for (const [did, expected] of [
      [OTHER, 200],
      [WARUNG, 409],
    ] as const) {
      const message = await challenge(did);
      const response = await t.call(did, "POST", "/me/wallet", {
        address: account.address.toLowerCase(),
        signature: await account.signMessage({ message }),
      });
      expect(response.status).toBe(expected);
      if (expected === 409) {
        expect(await body(response)).toEqual({ error: "WALLET_BOUND" });
      }
    }
    expect(await walletOf(WARUNG)).toBeNull();
  });

  it("is 409 WALLET_BOUND for a user already bound to a different address", async () => {
    const first = privateKeyToAccount(generatePrivateKey());
    const second = privateKeyToAccount(generatePrivateKey());
    for (const [account, expected] of [
      [first, 200],
      [second, 409],
    ] as const) {
      const message = await challenge(WARUNG);
      const response = await t.call(WARUNG, "POST", "/me/wallet", {
        address: account.address,
        signature: await account.signMessage({ message }),
      });
      expect(response.status).toBe(expected);
      if (expected === 409) {
        expect(await body(response)).toEqual({ error: "WALLET_BOUND" });
      }
    }
    expect(await walletOf(WARUNG)).toBe(first.address);
  });

  it("answers 200 when the same address is bound again", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    for (let i = 0; i < 2; i++) {
      const message = await challenge(WARUNG);
      const response = await t.call(WARUNG, "POST", "/me/wallet", {
        address: account.address,
        signature: await account.signMessage({ message }),
      });
      expect(response.status).toBe(200);
      expect(await body(response)).toEqual({
        address: getAddress(account.address),
      });
    }
  });

  it("rejects a malformed body", async () => {
    await challenge(WARUNG);
    for (const payload of [
      {},
      { address: "0x123", signature: "0x00" },
      { address: privateKeyToAccount(generatePrivateKey()).address },
    ]) {
      const response = await t.call(WARUNG, "POST", "/me/wallet", payload);
      expect(response.status).toBe(400);
    }
  });
});

describe("POST /me/saldo-wallet", () => {
  const saldoOf = async (did: string): Promise<string | null> => {
    const [row] = await t.db
      .select({ saldo: users.saldoAddress })
      .from(users)
      .where(eq(users.privyDid, did));
    return row?.saldo ?? null;
  };
  const bind = async (did: string, key = generatePrivateKey()) => {
    const account = privateKeyToAccount(key);
    const message = await challenge(did);
    return {
      account,
      response: await t.call(did, "POST", "/me/saldo-wallet", {
        address: account.address,
        signature: await account.signMessage({ message }),
      }),
    };
  };

  it("binds the saldo wallet apart from the connected wallet, and shows it on /me", async () => {
    const { account, response } = await bind(WARUNG);
    expect(response.status).toBe(200);
    expect(await saldoOf(WARUNG)).toBe(account.address);
    expect(await walletOf(WARUNG)).toBeNull();
    const me = await body(await t.call(WARUNG, "GET", "/me"));
    expect(me.saldoAddress).toBe(account.address);
  });

  it("keeps the first one: the same again is fine, another is refused", async () => {
    const key = generatePrivateKey();
    expect((await bind(WARUNG, key)).response.status).toBe(200);
    expect((await bind(WARUNG, key)).response.status).toBe(200);
    expect((await bind(WARUNG)).response.status).toBe(409);
  });

  it("refuses an address another user already holds", async () => {
    const key = generatePrivateKey();
    expect((await bind(WARUNG, key)).response.status).toBe(200);
    expect((await bind(OTHER, key)).response.status).toBe(409);
  });

  it("refuses a signature from another address", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const other = privateKeyToAccount(generatePrivateKey());
    const message = await challenge(WARUNG);
    const response = await t.call(WARUNG, "POST", "/me/saldo-wallet", {
      address: account.address,
      signature: await other.signMessage({ message }),
    });
    expect(response.status).toBe(422);
    expect(await saldoOf(WARUNG)).toBeNull();
  });
});
