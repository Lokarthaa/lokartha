"use client";

import { usePrivy, useWallets } from "@privy-io/react-auth";
import { useCallback, useEffect, useState } from "react";
import { useT } from "@/components/d/bahasa";
import {
  ApiError,
  errorMessage,
  type KoperasiSummary,
  type Me,
  type PoolTransaction,
} from "@/lib/api";
import { useApi } from "@/lib/use-api";
import { AuthPanel } from "./auth-panel";
import { Loading } from "./loading";
import { WalletBinding } from "./wallet-binding";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONFIRM_ATTEMPTS = 20;
const CONFIRM_INTERVAL_MS = 3_000;

function parseIds(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((value) => value.trim())
    .filter(Boolean);
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function AdminPanel() {
  const { ready, authenticated } = usePrivy();
  if (!ready) return <Loading />;
  if (!authenticated) return <AuthPanel />;
  return <AdminHome />;
}

function AdminHome() {
  const t = useT();
  const call = useApi();
  const [me, setMe] = useState<Me | null>(null);
  const [koperasi, setKoperasi] = useState<KoperasiSummary[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [account, list] = await Promise.all([
      call<Me>("/me"),
      call<{ koperasi: KoperasiSummary[] }>("/koperasi"),
    ]);
    setMe(account);
    setKoperasi(list.koperasi);
  }, [call]);

  useEffect(() => {
    load().catch((cause) => setError(errorMessage(cause)));
  }, [load]);

  if (error && !me) {
    return (
      <p className="notice" role="alert">
        {error}
      </p>
    );
  }
  if (!me)
    return <Loading label={t("Memuat akun…", "Loading account…")} lines={2} />;

  if (!me.isAdmin) {
    return (
      <section className="panel">
        <h2>{t("Akses ditolak", "Access denied")}</h2>
        <p className="muted">
          {t(
            <>
              Halaman ini khusus admin Lokartha. Tambahkan DID Privy-mu ke{" "}
              <code>ADMIN_PRIVY_DIDS</code> di <code>.env.local</code>, lalu
              restart aplikasi. ID akun Lokartha-mu:
            </>,
            <>
              This page is for Lokartha admins only. Add your Privy DID to{" "}
              <code>ADMIN_PRIVY_DIDS</code> in <code>.env.local</code>, then
              restart the app. Your Lokartha account ID:
            </>,
          )}
        </p>
        <code>{me.id}</code>
      </section>
    );
  }

  return (
    <>
      <section className="panel wide">
        <h2>{t("Akun admin", "Admin account")}</h2>
        <dl className="facts">
          <dt>{t("ID akun", "Account ID")}</dt>
          <dd>
            <code>{me.id}</code>
          </dd>
        </dl>
        <WalletBinding
          boundAddress={me.walletAddress}
          onBound={() => load().catch((c) => setError(errorMessage(c)))}
        />
      </section>

      <CreateKoperasi
        onCreated={() => load().catch((c) => setError(errorMessage(c)))}
      />

      <section aria-labelledby="list">
        <h2 id="list">{t("Koperasi", "Cooperatives")}</h2>
        {koperasi.length === 0 ? (
          <p className="muted">
            {t("Belum ada koperasi.", "No cooperatives yet.")}
          </p>
        ) : (
          <ul className="cards">
            {koperasi.map((row) => (
              <PoolCard key={row.id} koperasi={row} />
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

function CreateKoperasi({ onCreated }: { onCreated: () => void }) {
  const t = useT();
  const call = useApi();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [officers, setOfficers] = useState("");
  const [managers, setManagers] = useState("");
  const [supervisors, setSupervisors] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const groups = [officers, managers, supervisors].map(parseIds);
  const all = groups.flat();
  const invalid = all.filter((id) => !UUID.test(id));
  const duplicate = new Set(all).size !== all.length;
  const missingGroup = groups.some((ids) => ids.length === 0);
  const tooMany = groups.some((ids) => ids.length > 10);
  const problem =
    invalid.length > 0
      ? t(
          `Bukan ID akun yang valid: ${invalid.join(", ")}`,
          `Not a valid account ID: ${invalid.join(", ")}`,
        )
      : duplicate
        ? t(
            "Satu akun hanya boleh memegang satu peran penanda tangan.",
            "One account can only hold one signer role.",
          )
        : tooMany
          ? t(
              "Maksimal 10 penanda tangan per peran.",
              "At most 10 signers per role.",
            )
          : null;

  const submit = async () => {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const created = await call<KoperasiSummary>("/koperasi", {
        body: {
          name: name.trim(),
          slug,
          signers: {
            officerUserIds: groups[0],
            managerUserIds: groups[1],
            supervisorUserIds: groups[2],
          },
        },
      });
      setDone(
        t(
          `Koperasi “${created.name}” dibuat.`,
          `Cooperative “${created.name}” created.`,
        ),
      );
      setName("");
      setSlug("");
      setSlugTouched(false);
      setOfficers("");
      setManagers("");
      setSupervisors("");
      onCreated();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel wide" aria-labelledby="create">
      <h2 id="create">{t("Buat koperasi", "Create a cooperative")}</h2>
      <p className="muted">
        {t(
          "Penanda tangan diisi dengan ID akun Lokartha (UUID) yang terlihat di halaman dashboard koperasi setelah orang itu masuk. Pisahkan dengan koma atau baris baru.",
          "Fill in signers with their Lokartha account ID (UUID), shown on the cooperative dashboard once they've signed in. Separate with commas or new lines.",
        )}
      </p>
      <form
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <label>
          {t("Nama koperasi", "Cooperative name")}
          <input
            required
            maxLength={120}
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              if (!slugTouched) setSlug(slugify(event.target.value));
            }}
            placeholder="Koperasi Sejahtera Bersama"
          />
        </label>
        <label>
          Slug
          <input
            required
            pattern="[a-z0-9]+(-[a-z0-9]+)*"
            maxLength={64}
            value={slug}
            onChange={(event) => {
              setSlugTouched(true);
              setSlug(event.target.value);
            }}
          />
        </label>
        <label>
          {t("Petugas (officer)", "Officers")}
          <textarea
            rows={2}
            value={officers}
            onChange={(e) => setOfficers(e.target.value)}
          />
        </label>
        <label>
          {t("Manajer", "Managers")}
          <textarea
            rows={2}
            value={managers}
            onChange={(e) => setManagers(e.target.value)}
          />
        </label>
        <label>
          {t("Pengawas (supervisor)", "Supervisors")}
          <textarea
            rows={2}
            value={supervisors}
            onChange={(e) => setSupervisors(e.target.value)}
          />
        </label>
        {problem ? <span className="error">{problem}</span> : null}
        <button
          type="submit"
          className="button primary"
          disabled={busy || problem !== null || missingGroup || !slug}
        >
          {busy
            ? t("Membuat…", "Creating…")
            : t(
                t("Buat koperasi", "Create a cooperative"),
                "Create cooperative",
              )}
        </button>
        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}
        {done ? (
          <p className="muted" role="status">
            {done}
          </p>
        ) : null}
      </form>
    </section>
  );
}

type PoolState =
  | { kind: "idle" }
  | { kind: "prepared"; tx: PoolTransaction }
  | { kind: "exists" }
  | {
      kind: "created";
      poolAddress: string;
      governanceAddress: string;
    };

function PoolCard({ koperasi }: { koperasi: KoperasiSummary }) {
  const t = useT();
  const call = useApi();
  const { wallets } = useWallets();
  const [state, setState] = useState<PoolState>({ kind: "idle" });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [manualHash, setManualHash] = useState("");

  const run = async (label: string, action: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  const prepare = () =>
    run("prepare", async () => {
      try {
        const tx = await call<PoolTransaction>(
          `/koperasi/${koperasi.id}/pool/transaction`,
        );
        setState({ kind: "prepared", tx });
      } catch (cause) {
        if (cause instanceof ApiError && cause.code === "POOL_EXISTS") {
          setState({ kind: "exists" });
          return;
        }
        throw cause;
      }
    });

  /** The receipt may lag the broadcast, so a missing event is retried. */
  const confirm = async (txHash: string) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const created = await call<{
          poolAddress: string;
          governanceAddress: string;
        }>(`/koperasi/${koperasi.id}/pool`, { body: { txHash } });
        setState({ kind: "created", ...created });
        return;
      } catch (cause) {
        const pending =
          cause instanceof ApiError &&
          cause.code === "NO_MATCHING_ONCHAIN_EVENT";
        if (!pending || attempt >= CONFIRM_ATTEMPTS) throw cause;
        await wait(CONFIRM_INTERVAL_MS);
      }
    }
  };

  const send = (tx: PoolTransaction) =>
    run("send", async () => {
      const wallet =
        wallets.find((w) => w.walletClientType === "privy") ?? wallets[0];
      if (!wallet)
        throw new Error(
          t("Tidak ada wallet yang terhubung.", "No wallet connected."),
        );
      await wallet.switchChain(tx.chainId);
      const provider = await wallet.getEthereumProvider();
      const txHash = (await provider.request({
        method: "eth_sendTransaction",
        params: [{ from: wallet.address, to: tx.to, data: tx.data }],
      })) as string;
      await confirm(txHash);
    });

  return (
    <li className="panel">
      <h3>{koperasi.name}</h3>
      <p className="muted">
        <code>{koperasi.slug}</code>
      </p>

      {state.kind === "idle" ? (
        <button
          type="button"
          className="button"
          disabled={busy !== null}
          onClick={prepare}
        >
          {busy === "prepare"
            ? t("Menyiapkan…", "Preparing…")
            : t("Siapkan pool on-chain", "Prepare on-chain pool")}
        </button>
      ) : null}

      {state.kind === "exists" ? (
        <p className="muted">
          {t("✓ Pool sudah dibuat.", "✓ Pool already created.")}
        </p>
      ) : null}

      {state.kind === "created" ? (
        <dl className="facts">
          <dt>Pool</dt>
          <dd>
            <code>{state.poolAddress}</code>
          </dd>
          <dt>Governance</dt>
          <dd>
            <code>{state.governanceAddress}</code>
          </dd>
        </dl>
      ) : null}

      {state.kind === "prepared" ? (
        <>
          <p>{state.tx.summary}</p>
          <dl className="facts">
            <dt>Chain</dt>
            <dd>{state.tx.chainId}</dd>
            <dt>{t("Kontrak", "Contract")}</dt>
            <dd>
              <code>{state.tx.to}</code>
            </dd>
          </dl>
          <button
            type="button"
            className="button primary"
            disabled={busy !== null}
            onClick={() => send(state.tx)}
          >
            {busy === "send"
              ? t(
                  "Mengirim & menunggu konfirmasi…",
                  "Sending & waiting for confirmation…",
                )
              : t(
                  "Kirim transaksi dari wallet",
                  "Send the transaction from your wallet",
                )}
          </button>
          <form
            className="form"
            onSubmit={(event) => {
              event.preventDefault();
              run("manual", () => confirm(manualHash.trim()));
            }}
          >
            <label>
              {t(
                "Atau tempel hash transaksi yang dikirim dari wallet lain",
                "Or paste the hash of a transaction sent from another wallet",
              )}
              <input
                value={manualHash}
                onChange={(event) => setManualHash(event.target.value)}
                pattern="0x[0-9a-fA-F]{64}"
                placeholder="0x…"
              />
            </label>
            <button
              type="submit"
              className="button"
              disabled={busy !== null || !manualHash}
            >
              {busy === "manual"
                ? t("Memeriksa…", "Checking…")
                : t("Konfirmasi hash", "Confirm hash")}
            </button>
          </form>
        </>
      ) : null}

      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : null}
    </li>
  );
}
