/** Renders every level 1 screen and checks what a person can read on it. */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { JARGON, visibleText } from "../../test/plain-words";
import { borrowerFixtures, buyerFixtures, lenderFixtures } from "./fixtures";

vi.mock("@privy-io/react-auth", () => ({
  usePrivy: () => ({
    ready: true,
    authenticated: false,
    login: () => {},
    getAccessToken: async () => null,
  }),
  useLogin: () => ({ login: () => {} }),
  useSignTypedData: () => ({
    signTypedData: async () => ({ signature: "0x" }),
  }),
}));

/**
 * Lenders may be crypto users: a wallet sign-in, USDC and the name of the test
 * network its faucet asks for are theirs to read; nothing else.
 */
const LENDER_JARGON = new RegExp(
  ["wallet|", "\\bUSDC\\b|", "sepolia|"].reduce(
    (source, word) => source.replace(word, ""),
    JARGON.source,
  ),
  "i",
);

const primaryButtons = (html: string) =>
  html.match(/class="button primary[^"]*"/g)?.length ?? 0;

describe.each(buyerFixtures)("buyer: $name", ({ element, primary }) => {
  const html = renderToStaticMarkup(element);

  it("renders with one clear action and plain words", () => {
    expect(visibleText(html)).not.toMatch(JARGON);
    expect(primaryButtons(html)).toBe(primary);
  });
});

describe("QRIS payment", () => {
  it("reads like a real payment, with no simulation notice", () => {
    const element = borrowerFixtures.find(
      (row) => row.name === "bayar-qris",
    )?.element;
    const text = visibleText(renderToStaticMarkup(element as never));
    expect(text).not.toMatch(/simulasi/i);
    expect(text).toContain("Scan QRIS");
  });
});

describe("borrower who applied before", () => {
  it("is told so, and can still apply", () => {
    const element = borrowerFixtures.find(
      (row) => row.name === "choose-again",
    )?.element;
    const text = visibleText(renderToStaticMarkup(element as never));
    expect(text).toContain("Kamu sudah pernah mengajukan 1 kali");
    expect(text).toContain("ditolak");
    expect(text).toContain("Kamu tetap bisa mengajukan lagi");
  });
});

describe.each(borrowerFixtures)("borrower: $name", ({ element, primary }) => {
  const html = renderToStaticMarkup(element);
  it("uses everyday words only", () => {
    expect(visibleText(html).match(JARGON)?.[0]).toBeUndefined();
  });
  it(`has ${primary} main button`, () => {
    expect(primaryButtons(html)).toBe(primary);
  });
});

describe.each(lenderFixtures)("lender: $name", ({ element, primary }) => {
  const html = renderToStaticMarkup(element);
  it("uses no technical terms beyond signing in with a wallet", () => {
    expect(visibleText(html).match(LENDER_JARGON)?.[0]).toBeUndefined();
  });
  it(`has ${primary} main button`, () => {
    expect(primaryButtons(html)).toBe(primary);
  });
});

const textOf = (name: string, list = borrowerFixtures) => {
  const fixture = list.find((row) => row.name === name);
  if (!fixture) throw new Error(`no fixture ${name}`);
  return visibleText(renderToStaticMarkup(fixture.element));
};

describe("the next thing to do is on screen", () => {
  it("tells a borrower the money has arrived and can be withdrawn", () => {
    expect(textOf("repaying-just-paid-out")).toMatch(/sudah cair ke saldo/);
    expect(textOf("repaying")).not.toMatch(/sudah cair ke saldo/);
  });

  it("says the money has arrived even once some of it was sent on", () => {
    expect(textOf("repaying-spent")).toMatch(/sudah cair ke saldo/);
  });

  it("says where a loan stands along its journey", () => {
    const text = textOf("journey");
    for (const word of ["Ajukan", "Setuju", "Pembeli", "Terkumpul", "Lunas"]) {
      expect(text).toContain(word);
    }
  });

  it("calls what is left to pay what it is: interest included", () => {
    expect(textOf("repaying")).toMatch(/Sisa yang harus dibayar/);
    expect(textOf("repaying")).toMatch(/termasuk biaya pinjam/);
  });

  it("explains why the income shown is lower than the bank's", () => {
    expect(textOf("offer")).toMatch(/Transfer antar rekeningmu sendiri/);
  });

  it("tells a lender the platform's part is already taken off", () => {
    expect(textOf("home", lenderFixtures)).toMatch(
      /sudah dipotong bagian platform/,
    );
  });

  it("lets a borrower pay a supplier by bank or e-wallet", () => {
    const text = textOf("send-money");
    for (const word of ["Bayar supplier", "GoPay", "DANA", "BCA", "Mandiri"]) {
      expect(text).toContain(word);
    }
  });

  it("offers real banks, saying clearly that demo ones are simulated", () => {
    const text = textOf("bank-picker");
    for (const bank of ["BCA", "BRI", "Mandiri", "BNI", "BSI"]) {
      expect(text).toContain(bank);
    }
    expect(text).toMatch(/simulasi/i);
    // Nothing is picked from a list here: the data lives at the bank.
    expect(text).toMatch(/masuk di (situs|halaman) bank/i);
    expect(textOf("bank-picker-unavailable")).toMatch(/belum tersedia/i);
    expect(textOf("bank-picker-unavailable")).not.toMatch(/simulasi/i);
  });

  it("shows the live rate, then the exact Rupiah before signing", () => {
    const open = textOf("usdc", lenderFixtures);
    expect(open).toContain("18.385,62");
    expect(open).toContain("20 USDC");
    expect(open).toMatch(/jaringan uji/i);
    expect(open).not.toMatch(/belum aktif/i);
    const quoted = textOf("usdc-quoted", lenderFixtures);
    expect(quoted).toContain("183.856");
    expect(quoted).toMatch(/tanda tangani/i);
  });

  it("asks the borrower to agree to the offer, late fee included", () => {
    const text = textOf("offer");
    expect(text).toMatch(/Aku paham denda dan akibat telat/);
    expect(text).toContain("5.072.000");
    expect(text).toMatch(/0,1% per hari/);
    expect(text).toMatch(/5%/);
  });

  it("states the six month QRIS requirement before and while asking", () => {
    expect(textOf("choose")).toMatch(/QRIS minimal 6 bulan/);
    expect(textOf("bank-picker")).toMatch(/6 bulan.*QRIS/s);
    expect(textOf("verify-demo")).toMatch(/6 bulan/);
    expect(textOf("bank-picker")).not.toMatch(/3 bulan/);
  });

  it("asks permission before any data is read", () => {
    expect(textOf("bank-picker")).toMatch(/Saya setuju.*mutasi rekening/);
    expect(textOf("bank-picker")).not.toMatch(/faktur/i);
    expect(textOf("bank-picker-invoice")).toMatch(/Saya setuju.*faktur/);
  });

  it("reminds a late borrower what the delay costs, and offers QRIS", () => {
    const text = textOf("repaying-late");
    expect(text).toMatch(/telat 3 hari/i);
    expect(text).toContain("3.775");
    expect(text).toMatch(/Bayar dari bank atau dompet digital/);
    expect(textOf("repaying")).not.toMatch(/denda berjalan/i);
  });

  it("warns a lender that nothing guarantees the money", () => {
    const text = textOf("fund-confirm", lenderFixtures);
    expect(text).toMatch(/tidak ada agunan/i);
    expect(text).toMatch(/Aku paham/);
  });

  it("tells a lender their rate after the platform's part", () => {
    const text = textOf("home", lenderFixtures);
    expect(text).toContain("7,5% per tahun");
    expect(text).toContain("5.060.000");
    expect(text).toMatch(/platform/i);
  });

  it("shows when funding closes", () => {
    expect(textOf("waiting-dated")).toMatch(/5 Des/);
  });

  it("gives an invoice borrower the link to send their buyer", () => {
    const text = textOf("confirm-wait");
    expect(text).toContain("https://contoh.test/confirm?loan=inv");
    expect(text).toContain("kode=abc");
    expect(text).toContain("PT Sinar Ritel Nusantara");
    expect(textOf("expired")).toMatch(/7 hari/);
    expect(textOf("rejected-evidence")).toMatch(/QRIS/);
    expect(textOf("rejected-buyer")).toMatch(/pembeli/i);
  });

  it("keeps Home's saldo short and sends top-ups to the Bayar tab", () => {
    const text = textOf("saldo-ringkas");
    expect(text).toContain("5.740.245");
    expect(text).toMatch(/Keluar bulan ini/);
    expect(text).toMatch(/Kirim ke Sarah/);
    expect(text).not.toMatch(/Bayar pakai|Nominal/);
  });

  it("tops up by going straight to the payment page", () => {
    const text = textOf("saldo");
    expect(text).toMatch(/halaman pembayaran/);
    expect(text).toMatch(/Tahan untuk isi Rp500\.000/);
    expect(text).not.toMatch(/Bayar pakai/);
    expect(text).not.toMatch(/Bank tujuan/);
  });

  it("never brings back an old in-app code or account; top-ups use the payment page", () => {
    for (const name of ["saldo-qris", "saldo-transfer-bank"]) {
      const text = textOf(name);
      expect(text).not.toMatch(/Menunggu pembayaran|scan kode ini/);
      expect(text).not.toContain("8808123456789012");
      expect(text).toMatch(/Isi saldo/);
    }
  });

  it("offers the way back to an unfinished payment", () => {
    expect(textOf("saldo-pending")).toMatch(/Lanjutkan bayar/);
    // The same page can be a top-up or a loan payment.
    expect(textOf("saldo-pending")).toMatch(/belum dibayar/);
    expect(textOf("saldo-pending")).toContain("250.000");
    expect(textOf("saldo")).not.toMatch(/Lanjutkan bayar/);
  });

  it("asks the buyer to confirm, then to pay to an account", () => {
    const waiting = textOf("buyer-waiting", buyerFixtures);
    expect(waiting).toContain("Kafe Senja");
    expect(waiting).toContain("80.000.000");
    expect(waiting).toMatch(/Saya/);
    expect(textOf("buyer-pay", buyerFixtures)).toMatch(/Buat nomor pembayaran/);
    expect(textOf("buyer-account", buyerFixtures)).toContain(
      "8808999998766541",
    );
    expect(textOf("buyer-paid", buyerFixtures)).toMatch(/sudah dibayar/i);
    expect(textOf("buyer-closed", buyerFixtures)).toMatch(/tidak bisa/i);
  });

  it("keeps a lender from funding before the identity check", () => {
    const text = textOf("home-unverified", lenderFixtures);
    expect(text).toMatch(/Cek identitas dulu/);
    expect(textOf("identity-lender")).toMatch(/mendanai/);
  });

  it("shows the measures as counts and shares", () => {
    const text = textOf("metrics", lenderFixtures);
    expect(text).toContain("7 dari 10");
    expect(text).toContain("50%");
  });

  it("marks each turn of a loan with a stamp", () => {
    expect(textOf("waiting")).toMatch(/Dikumpulkan/);
    expect(textOf("repaying-just-paid-out")).toMatch(/Berjalan/);
    expect(textOf("repaid")).toMatch(/Lunas/);
    expect(textOf("defaulted")).toMatch(/Macet/);
    expect(textOf("repaid")).not.toMatch(/🎉/);
  });

  it("shows the request filling up and what happens next", () => {
    const text = textOf("waiting");
    expect(text).toMatch(/Berikutnya/);
    expect(text).toMatch(/Cicilan pertama/);
    expect(textOf("invoice-waiting")).toMatch(/Berikutnya/);
  });

  it("lays the offer out as a receipt with the total to return", () => {
    expect(textOf("offer")).toMatch(/Total kamu kembalikan/);
    expect(textOf("invoice-offer")).toMatch(/Total kamu kembalikan/);
    expect(textOf("invoice-offer")).toMatch(/Sekali bayar, jatuh tempo/);
  });

  it("tells a lender whether each shop is on time", () => {
    const text = textOf("home", lenderFixtures);
    expect(text).toMatch(/Berjalan/);
    expect(text).toMatch(/Yang kamu danai/);
  });

  it("sends a lender without money to top up first", () => {
    expect(textOf("home-without-saldo", lenderFixtures)).toMatch(
      /Isi saldo dulu/,
    );
  });

  it("offers invoice financing, and says when it is closed", () => {
    expect(textOf("choose")).toMatch(/70%/);
    expect(textOf("choose")).not.toMatch(/segera hadir|belum tersedia/i);
    expect(textOf("choose-no-invoice")).toMatch(/belum tersedia/i);
  });

  it("tells an invoice borrower what arrives, and what is paid once", () => {
    for (const name of ["invoice-offer", "invoice-waiting"]) {
      const text = textOf(name);
      expect(text).toContain("PT Sinar Ritel Nusantara");
      expect(text).toContain("56.000.000");
      expect(text).toContain("56.724.932");
      expect(text).toMatch(/sekali bayar|sekaligus/i);
      expect(text).not.toMatch(/cicil|minggu/i);
    }
    const repaying = textOf("invoice-repaying");
    expect(repaying).toMatch(/Bayar tagihan/);
    expect(repaying).not.toMatch(/cicil|minggu/i);
    expect(textOf("invoice-closed")).toMatch(/pendanaan sudah ditutup/i);
    expect(textOf("invoice-rejected-paid")).toMatch(/sudah dibayar/i);
    expect(textOf("invoice-rejected-small")).toMatch(/25 juta/);
  });

  it("shows a lender who owes the invoice and when it is repaid", () => {
    const text = textOf("home-invoice", lenderFixtures);
    expect(text).toContain("PT Sinar Ritel Nusantara");
    expect(text).toContain("80.000.000");
    expect(text).toMatch(/Faktur/);
    expect(text).toMatch(/sekali bayar|sekaligus/i);
    expect(text).not.toMatch(/minggu/i);
  });

  it("tells a wallet lender the invoice's right is in their wallet", () => {
    const text = textOf("home-invoice-wallet", lenderFixtures);
    expect(text).toContain("Hak tagih atas faktur ini ada di wallet kamu");
    expect(text).toContain(
      "Bukti kepemilikan hakmu atas faktur ini. Siapa yang memegangnya menerima pembayarannya.",
    );
    expect(text).toMatch(/Bisa diambil: Rp\s?20\.250\.000/);
    expect(text).toContain("Ambil ke wallet");
    expect(text).toContain("#000042");
    const html = renderToStaticMarkup(
      lenderFixtures.find((row) => row.name === "home-invoice-wallet")
        ?.element ?? null,
    );
    expect(html).toContain(
      `https://sepolia.basescan.org/token/0x${"9b".repeat(20)}?a=1000042`,
    );
    // A saldo lender on an invoice sees none of it.
    expect(textOf("home-invoice", lenderFixtures)).not.toMatch(
      /Hak tagih|Bukti #/,
    );
  });

  it("lets a wallet lender fund from the wallet and take money back to it", () => {
    const text = textOf("home-wallet", lenderFixtures);
    expect(text).toMatch(/Isi wallet-mu/);
    expect(text).toContain("Kamu danai langsung dari wallet");
    expect(text).toMatch(/Bisa diambil: Rp\s?400\.000/);
    expect(text).toMatch(/Bisa diambil: Rp\s?1\.000\.000/);
    expect(text).toContain("Ambil ke wallet");
    expect(text).toMatch(/Ambil kembali .* ke wallet-mu/);
    expect(text).not.toMatch(/sudah kembali ke saldo/);
  });
});

describe("the offer starts with the business check result", () => {
  const offer = borrowerFixtures.find((fixture) => fixture.name === "offer");
  const html = renderToStaticMarkup(offer?.element as never);
  const text = visibleText(html);

  it("shows the score and what it means, before the money and the late fee", () => {
    expect(text).toContain("Hasil penilaian usahamu");
    expect(text).toMatch(/92\s*\/ 100/);
    expect(text).toContain("Peringkat A: Sangat baik");
    // All four ratings with where each starts and what it costs.
    expect(text).toContain("80–100");
    expect(text).toContain("65–79");
    expect(text).toContain("50–64");
    expect(text).toContain("&lt; 50");
    const result = text.indexOf("Hasil penilaian usahamu");
    expect(result).toBeGreaterThanOrEqual(0);
    expect(result).toBeLessThan(text.indexOf("Kamu terima"));
    expect(result).toBeLessThan(text.indexOf("Kalau telat"));
  });
});

describe("matching", () => {
  it("asks the lender for a minimum rate and shows what they keep", () => {
    const text = textOf("mandat-form", lenderFixtures);
    expect(text).toMatch(/Bunga minimal yang kamu mau/);
    expect(text).toMatch(/paling sedikit 7,5% per tahun/);
    expect(text).toMatch(/batas minimal, bukan bunga tetap/);
  });

  it("puts a manual match to the lender with the time left", () => {
    const text = textOf("mandat-panel", lenderFixtures);
    expect(text).toMatch(/Setuju, danai/);
    expect(text).toMatch(/jam untuk menjawab/);
    expect(text).toMatch(/Didanai/);
  });

  it("asks the borrower for the highest rate they can pay", () => {
    expect(textOf("apply")).toMatch(
      /Bunga paling tinggi yang sanggup kamu bayar/,
    );
  });

  it("asks for whole months, paid monthly", () => {
    const text = textOf("apply");
    expect(text).toMatch(/sekali sebulan/);
    expect(text).not.toMatch(/minggu/i);
  });

  it("lets the first lender name the rate, up to what the business can pay", () => {
    const text = textOf("request-first-lender", lenderFixtures);
    expect(text).toMatch(/Kamu mau bunga berapa/);
    expect(text).toMatch(/Usaha ini sanggup sampai 10,0%/);
    expect(text).toMatch(/Kamu terima 8,5%/);
  });

  it("shows later lenders the rate that is set, with nothing to choose", () => {
    const text = textOf("request-rate-set", lenderFixtures);
    expect(text).toMatch(/Bunganya sudah ditentukan 9,5%/);
    expect(text).not.toMatch(/Kamu mau bunga berapa/);
  });
});
