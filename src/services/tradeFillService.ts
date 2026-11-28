import { Trade } from "../models/tradeModel.js";
import { D, TradeRiskError } from "./tradeRiskService.js";
import type { ExchangeId } from "../types/index.js";
import { ExchangeRequestError } from "./exchangeApiService.js";

export async function submitRecordedClose<T>(tradeId: string | undefined, clientId: string, submit: () => Promise<T>): Promise<T> {
  try { return await submit(); }
  catch (error) {
    // A definitive rejection permits a later retry. Timeouts and duplicate-client
    // responses can conceal an accepted order, so keep their saved identity.
    if (tradeId && error instanceof ExchangeRequestError && error.details.exchangeCode !== "25212") {
      await Trade.updateOne({ _id: tradeId, exchangeCloseClientOrderId: clientId, exchangeCloseOrderId: null }, { $set: { exchangeCloseClientOrderId: null } });
    }
    throw error;
  }
}

/** A zero/missing fill in a later exchange response must never erase an observed fill. */
export async function recordEntryFill(id: string, exchange: ExchangeId, row: any) {
  const orderId = exchange === "okx" ? row.ordId : row.orderId;
  const executed = exchange === "okx" ? row.accFillSz : row.cumExecQty;
  if (executed == null || executed === "") return;
  const qty = new D(executed);
  if (!qty.isFinite() || qty.lt(0)) throw new TradeRiskError("INVALID_FILL", "Invalid entry filled quantity.");
  const price = exchange === "okx" ? row.avgPx : row.avgPrice;
  let validPrice = false;
  try { validPrice = new D(price || "0").isFinite() && new D(price || "0").gt(0); } catch { /* Retain quantity evidence even while price needs reconciliation. */ }
  // Retry if a concurrent stream/REST update records a newer cumulative fill.
  for (let attempt = 0; attempt < 4; attempt++) {
    const trade = await Trade.findById(id).lean();
    if (!trade || !["pending", "filled"].includes(trade.status)) return;
    if (!orderId || String(orderId) !== trade.exchangeOrderId) throw new TradeRiskError("ORDER_ID_MISMATCH", "Entry update belongs to a different order.");
    if (new D(trade.entryFilledQuantity || "0").gt(qty)) return;
    if (qty.isZero() && (trade.status === "filled" || trade.entryFillPrice)) return;
    const previous = trade.rawStatusResponse?.entry;
    const fillPrice = validPrice ? String(price) : qty.eq(trade.entryFilledQuantity || "0") ? trade.entryFillPrice : null;
    const result = await Trade.updateOne({ _id: id, status: trade.status, entryFilledQuantity: trade.entryFilledQuantity ?? null }, { $set: {
      entryFilledQuantity: qty.toFixed(),
      ...(qty.gt(0) ? { status: "filled", entryFillPrice: fillPrice ?? null } : {}),
      rawStatusResponse: { entry: { orderId: String(orderId),
        state: row.orderStatus ?? row.state ?? previous?.state, quantity: row.qty ?? row.sz ?? previous?.quantity,
        filledQuantity: qty.toFixed(), fillPrice: fillPrice ?? null,
        createdTime: row.createdTime ?? row.cTime ?? previous?.createdTime ?? null } },
      lastCheckedAt: new Date(),
    } });
    if (result.matchedCount) return;
  }
  throw new TradeRiskError("FILL_UPDATE_CONFLICT", "Entry fill changed during reconciliation; retry required.");
}

export const unfilledTradeFilter = {
  status: "pending", entryFillPrice: null,
  $or: [{ entryFilledQuantity: null }, { entryFilledQuantity: "0" }],
};

/** Only a previously observed terminal entry can replace an expired lookup. */
export function cachedBitgetEntry(trade: { rawStatusResponse?: any; pair: string; exchangeOrderId?: string | null }) {
  const entry = trade.rawStatusResponse?.entry;
  if (!entry || entry.orderId !== trade.exchangeOrderId || !["filled", "cancelled"].includes(entry.state) ||
      !(Number(entry.filledQuantity) > 0) || !(Number(entry.fillPrice) > 0)) return undefined;
  return { orderId: entry.orderId, symbol: trade.pair.replace(/[-/]/g, ""), category: "USDT-FUTURES",
    orderStatus: entry.state, qty: entry.quantity, cumExecQty: entry.filledQuantity, avgPrice: entry.fillPrice, createdTime: entry.createdTime };
}
