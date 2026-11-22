import type { PersonaId } from "@lokartha/shared";

export const PERSONA_LABELS: Record<PersonaId, string> = {
  warung_qris_lancar: "Warung dengan penjualan QRIS yang lancar",
  warung_kol3_arus_kas_bagus:
    "Warung dengan riwayat kolektibilitas 3 tetapi arus kas kini bagus",
  warung_tanpa_qris: "Warung tanpa QRIS, pembayaran lewat transfer",
  warung_pinjol_tersembunyi:
    "Warung dengan cicilan pinjol yang tidak dilaporkan",
  pekerja_informal_bergaji: "Pekerja informal dengan gaji bulanan",
  warung_celah_10_hari: "Warung dengan celah data 10 hari",
  warung_transfer_berputar:
    "Warung dengan transfer berputar (indikasi sirkular)",
  rekening_dipakai_dua_pemohon: "Rekening yang dipakai oleh dua pemohon",
};
