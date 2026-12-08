import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DirectOverview } from "./direct";
import { bacaTerakhir, lupakanTerakhir, tulisTerakhir } from "./terakhir";
import { isiToken, lupakanToken, simpanToken, tokenCepat } from "./token-cepat";

const NOW_MS = Date.UTC(2026, 11, 8, 4, 0, 0);

/** A JWT with the claims the page reads; the API checks the signature, not this. */
function jwt(claims: Record<string, unknown>): string {
  const bagian = (o: unknown) =>
    btoa(JSON.stringify(o))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  return `${bagian({ alg: "ES256" })}.${bagian(claims)}.tanda`;
}

function storage(): Storage {
  const isi = new Map<string, string>();
  return {
    get length() {
      return isi.size;
    },
    clear: () => isi.clear(),
    getItem: (k) => isi.get(k) ?? null,
    key: (i) => [...isi.keys()][i] ?? null,
    removeItem: (k) => void isi.delete(k),
    setItem: (k, v) => void isi.set(k, String(v)),
  };
}

beforeEach(() => {
  vi.stubGlobal("sessionStorage", storage());
  lupakanTerakhir();
});

describe("tokenCepat", () => {
  const sub = "did:privy:abc";
  const exp = Math.floor(NOW_MS / 1000) + 3_600;

  it("reads the account and the end of a token", () => {
    expect(isiToken(jwt({ sub, exp }))).toEqual({ sub, expMs: exp * 1000 });
    expect(isiToken("bukan-token")).toBeNull();
    expect(isiToken(jwt({ sub }))).toBeNull();
  });

  it("gives back a kept token while it has more than a minute left", () => {
    const token = jwt({ sub, exp });
    simpanToken(token);
    expect(tokenCepat(NOW_MS)).toEqual({ token, sub });
    expect(tokenCepat(exp * 1000 - 30_000)).toBeNull();
  });

  it("forgets the token on sign-out", () => {
    simpanToken(jwt({ sub, exp }));
    lupakanToken();
    expect(tokenCepat(NOW_MS)).toBeNull();
  });
});

describe("terakhir", () => {
  const overview = { borrowing: [] } as unknown as DirectOverview;

  it("shows the last answer to the same account only", () => {
    tulisTerakhir({ akun: "did:privy:a", overview, wallet: null });
    expect(bacaTerakhir("did:privy:a")?.overview).toEqual(overview);
    expect(bacaTerakhir("did:privy:b")).toBeNull();
    expect(bacaTerakhir("")).toBeNull();
  });

  it("is gone after sign-out", () => {
    tulisTerakhir({ akun: "did:privy:a", overview, wallet: null });
    lupakanTerakhir();
    expect(bacaTerakhir("did:privy:a")).toBeNull();
  });
});
