"use client";

import { useEffect, useState } from "react";
import { useApi } from "@/lib/use-api";
import type { Run } from "./run";

const DOC_KINDS = [
  ["nib", "NIB"],
  ["npwp", "NPWP"],
  ["akta", "Akta pendirian"],
  ["ktp_direktur", "KTP direktur"],
] as const;

async function sha256Hex(file: File): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    await file.arrayBuffer(),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** NIB / member number (micro, §6.1) and documents (small, §6.2). Files stay on the phone. */
export function BusinessLegal({
  koperasiId,
  busy,
  run,
}: {
  koperasiId: string;
  busy: string | null;
  run: Run;
}) {
  const call = useApi();
  const [nib, setNib] = useState("");
  const [npwp, setNpwp] = useState("");
  const [memberNumber, setMemberNumber] = useState("");
  const [documents, setDocuments] = useState<
    Array<{ kind: string; fileName: string; sha256: string }>
  >([]);

  useEffect(() => {
    call<{
      nib: string | null;
      npwp: string | null;
      memberNumber: string | null;
      documents: typeof documents;
    }>(`/me/business-legal?koperasiId=${koperasiId}`)
      .then((row) => {
        setNib(row.nib ?? "");
        setNpwp(row.npwp ?? "");
        setMemberNumber(row.memberNumber ?? "");
        setDocuments(row.documents);
      })
      .catch(() => {});
  }, [call, koperasiId]);

  return (
    <form
      className="form"
      onSubmit={(event) => {
        event.preventDefault();
        run("legal", async () => {
          await call("/me/business-legal", {
            body: {
              koperasiId,
              ...(nib ? { nib } : {}),
              ...(npwp ? { npwp } : {}),
              ...(memberNumber ? { memberNumber } : {}),
              documents,
            },
          });
        });
      }}
    >
      <label>
        NIB (13 angka)
        <input
          value={nib}
          onChange={(e) => setNib(e.target.value.replace(/\D/g, ""))}
          inputMode="numeric"
          maxLength={13}
        />
      </label>
      <label>
        Nomor anggota koperasi
        <input
          value={memberNumber}
          onChange={(e) => setMemberNumber(e.target.value)}
        />
      </label>
      <details className="fold">
        <summary>Dokumen usaha kecil</summary>
        <label>
          NPWP
          <input
            value={npwp}
            onChange={(e) => setNpwp(e.target.value)}
            placeholder="00.000.000.0-000.000"
          />
        </label>
        {DOC_KINDS.map(([kind, label]) => {
          const doc = documents.find((d) => d.kind === kind);
          return (
            <label key={kind} className="file-row">
              File {label}
              <input
                type="file"
                onChange={async (event) => {
                  const file = event.target.files?.[0];
                  if (!file) return;
                  const sha256 = await sha256Hex(file);
                  setDocuments((current) => [
                    ...current.filter((d) => d.kind !== kind),
                    { kind, fileName: file.name, sha256 },
                  ]);
                }}
              />
              {doc ? <span className="muted">✓ {doc.fileName}</span> : null}
            </label>
          );
        })}
        <span className="muted">
          Isi file tidak diunggah dan tetap di HP kamu. Yang dikirim hanya nama
          file dan kode pengenalnya.
        </span>
      </details>
      <button
        type="submit"
        className="button block"
        disabled={busy !== null || (nib !== "" && nib.length !== 13)}
      >
        {busy === "legal" ? "Menyimpan…" : "Simpan data usaha"}
      </button>
    </form>
  );
}
