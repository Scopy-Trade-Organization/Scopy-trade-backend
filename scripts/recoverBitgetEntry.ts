import { ExchangeRequestError, type ExchangeRequest } from "../src/services/exchangeApiService.js";
import { BITGET_CATEGORY, bitgetOrderHistory } from "../src/services/bitgetUtaService.js";
import { readEntry } from "../src/services/tradeProtectionService.js";
import { TradeRiskError } from "../src/services/tradeRiskService.js";

/** Closed orders may no longer be available through order-info. Match their exact identity in history. */
export async function recoverBitgetEntry(api: ExchangeRequest, symbol: string, orderId: string,
  clientOrderId: string | null | undefined, createdAt: Date, closedAt: Date) {
  try {
    return await readEntry("bitget", api, symbol, orderId);
  } catch (error) {
    if (!(error instanceof ExchangeRequestError) || error.details.exchangeCode !== "25204") throw error;
  }
  const historyApi: ExchangeRequest = (method, path, params = {}) => {
    if (method !== "GET") throw new Error("Recovery only permits exchange GET requests.");
    return api(method, path, { ...params, endTime: String(closedAt.getTime()) });
  };
  const rows = await bitgetOrderHistory(historyApi, symbol, Math.max(0, createdAt.getTime() - 60000));
  const matches = rows.filter(row => row.orderId === orderId && row.symbol === symbol && row.category === BITGET_CATEGORY &&
    (!clientOrderId || row.clientOid === clientOrderId));
  if (matches.length !== 1) throw new TradeRiskError("ORDER_REVIEW_REQUIRED",
    "The exact entry order was not found uniquely in Bitget UTA history. Check the original account and Classic account history or export the order/fill history from Bitget.");
  // Reuse the normal entry validation and fill parsing for the historical row.
  return readEntry("bitget", async () => ({ data: matches[0] }), symbol, orderId);
}
