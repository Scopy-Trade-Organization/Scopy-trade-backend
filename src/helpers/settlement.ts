import { Types } from "mongoose";
import { formatUsdt, usdtUnits } from "./usdt.js";

/** Store USDT as an exact decimal; integer units belong at payment boundaries. */
export function settlementAmount(value: unknown): Types.Decimal128 {
  const amount = String(value ?? "0");
  usdtUnits(amount);
  return Types.Decimal128.fromString(amount);
}

/** The platform and pro each receive half of the copier's 20% settlement. */
export function settlementShares(amount: string | null | undefined) {
  const units = usdtUnits(amount || "0");
  const pro = Math.floor(units / 2);
  return { platformShare: formatUsdt(units - pro), proTraderShare: formatUsdt(pro) };
}
