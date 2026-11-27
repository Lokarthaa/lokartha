import { VIRTUAL_ACCOUNT_BANKS } from "@lokartha/shared";
import { bankName } from "./pay-code";

/** "" means QRIS; anything else is the bank of a virtual account. */
export function MethodSelect({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label>
      Cara bayar
      <select value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">QRIS</option>
        {VIRTUAL_ACCOUNT_BANKS.map((bank) => (
          <option key={bank} value={bank}>
            Transfer bank (VA {bankName(bank)})
          </option>
        ))}
      </select>
    </label>
  );
}
