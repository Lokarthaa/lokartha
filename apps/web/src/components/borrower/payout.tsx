"use client";

import { useCallback, useEffect, useState } from "react";
import type { PayoutAccountView } from "@/lib/api";
import { useApi } from "@/lib/use-api";
import type { Run } from "./run";

type Banks = Array<{ code: string; name: string }>;

export function PayoutForm({
  banks,
  busy,
  onSubmit,
}: {
  banks: Banks;
  busy: string | null;
  onSubmit: (account: {
    bank: string;
    accountNumber: string;
    accountHolder: string;
  }) => void;
}) {
  const [bank, setBank] = useState(banks[0]?.code ?? "");
  const [accountNumber, setAccountNumber] = useState("");
  const [accountHolder, setAccountHolder] = useState("");
  const digits = accountNumber.replace(/\D/g, "");
  const numberValid = digits.length >= 7 && digits.length <= 17;

  return (
    <form
      className="form"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit({ bank, accountNumber: digits, accountHolder });
      }}
    >
      <label>
        Bank
        <select value={bank} onChange={(e) => setBank(e.target.value)}>
          {banks.map((row) => (
            <option key={row.code} value={row.code}>
              {row.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Nomor rekening
        <input
          inputMode="numeric"
          value={accountNumber}
          onChange={(e) => setAccountNumber(e.target.value)}
          aria-invalid={accountNumber !== "" && !numberValid}
        />
        <span className="muted">7 sampai 17 angka.</span>
      </label>
      <label>
        Nama pemilik rekening
        <input
          required
          value={accountHolder}
          onChange={(e) => setAccountHolder(e.target.value)}
          placeholder="Sesuai buku tabungan"
        />
      </label>
      <button
        type="submit"
        className="button primary block"
        disabled={busy !== null || !numberValid || accountHolder.length < 2}
      >
        {busy === "payout" ? "Menyimpan…" : "Simpan rekening"}
      </button>
    </form>
  );
}

/** Where the loan is sent: the saved account, or the form to add one. */
export function PayoutAccount({
  koperasiId,
  banks,
  waiting,
  busy,
  run,
}: {
  koperasiId: string;
  banks: Banks;
  /** A loan is approved and cannot be sent until this is filled in. */
  waiting?: boolean;
  busy: string | null;
  run: Run;
}) {
  const call = useApi();
  const [account, setAccount] = useState<PayoutAccountView | null>(null);
  const [loaded, setLoaded] = useState(false);

  const load = useCallback(
    () =>
      call<PayoutAccountView | null>(
        `/me/payout-account?koperasiId=${koperasiId}`,
      )
        .then(setAccount)
        .catch(() => {})
        .finally(() => setLoaded(true)),
    [call, koperasiId],
  );
  useEffect(() => {
    load();
  }, [load]);

  if (!loaded) return <p className="muted">Memuat rekening…</p>;

  if (account) {
    const bank =
      banks.find((row) => row.code === account.bank)?.name ?? account.bank;
    return (
      <p>
        Dana dikirim ke <strong>{bank}</strong> a.n. {account.accountHolder},
        nomor berakhiran {account.accountLast4}.{" "}
        <button
          type="button"
          className="link"
          disabled={busy !== null}
          onClick={() => setAccount(null)}
        >
          Ubah
        </button>
      </p>
    );
  }

  return (
    <>
      {waiting ? (
        <p className="notice">Isi rekening supaya dana bisa dikirim.</p>
      ) : null}
      <PayoutForm
        banks={banks}
        busy={busy}
        onSubmit={(body) =>
          run("payout", async () => {
            await call("/me/payout-account", {
              body: { koperasiId, ...body },
            });
            await load();
          })
        }
      />
    </>
  );
}
