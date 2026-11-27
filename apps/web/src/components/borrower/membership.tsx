"use client";

import { useState } from "react";
import type { KoperasiSummary } from "@/lib/api";
import { StepFrame } from "./step-frame";

export function MembershipScreen({
  koperasi,
  pending,
  busy,
  onSubmit,
  onRefresh,
}: {
  koperasi: KoperasiSummary[];
  /** Name of the koperasi whose approval the borrower is waiting for. */
  pending: string | undefined;
  busy: string | null;
  onSubmit: (body: unknown) => void;
  onRefresh: () => void;
}) {
  const [koperasiId, setKoperasiId] = useState(koperasi[0]?.id ?? "");
  const [businessName, setBusinessName] = useState("");
  const [businessType, setBusinessType] = useState("Warung kelontong");
  const [address, setAddress] = useState("");

  if (pending !== undefined || koperasi.length === 0) {
    return (
      <StepFrame
        step="membership"
        title={
          pending !== undefined
            ? "Menunggu disetujui koperasi"
            : "Belum ada koperasi"
        }
        hint={
          pending !== undefined
            ? `Pendaftaranmu di ${pending} sedang diperiksa pengurus.`
            : "Belum ada koperasi yang bisa dipilih. Coba lagi nanti."
        }
      >
        <button
          type="button"
          className="button primary block"
          disabled={busy !== null}
          onClick={onRefresh}
        >
          {busy === "refresh" ? "Memeriksa…" : "Periksa lagi"}
        </button>
      </StepFrame>
    );
  }

  return (
    <StepFrame
      step="membership"
      title="Gabung koperasi"
      hint="Pinjaman disalurkan lewat koperasi. Pilih koperasimu dan isi data usaha."
    >
      <form
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit({
            koperasiId,
            businessProfile: { businessName, businessType, address },
          });
        }}
      >
        <label>
          Koperasi
          <select
            value={koperasiId}
            onChange={(e) => setKoperasiId(e.target.value)}
          >
            {koperasi.map((row) => (
              <option key={row.id} value={row.id}>
                {row.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Nama usaha
          <input
            required
            value={businessName}
            onChange={(e) => setBusinessName(e.target.value)}
            placeholder="Warung Bu Sari"
          />
        </label>
        <label>
          Jenis usaha
          <input
            required
            value={businessType}
            onChange={(e) => setBusinessType(e.target.value)}
          />
        </label>
        <label>
          Alamat usaha
          <input
            required
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="Jl. Contoh No. 1, Bandung"
          />
        </label>
        <button
          type="submit"
          className="button primary block"
          disabled={busy !== null}
        >
          {busy === "membership" ? "Mengirim…" : "Daftar jadi anggota"}
        </button>
      </form>
    </StepFrame>
  );
}
