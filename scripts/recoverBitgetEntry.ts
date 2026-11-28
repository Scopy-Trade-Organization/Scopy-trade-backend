import { ExchangeRequestError, type ExchangeRequest } from "../src/services/exchangeApiService.js";
import { BITGET_CATEGORY, bitgetOrderHistory } from "../src/services/bitgetUtaService.js";
import { readEntry } from "../src/services/tradeProtectionService.js";
import { TradeRiskError } from "../src/services/tradeRiskService.js";

/** Closed orders may no longer be available through order-info. Match their exact identity in history. */
export async function recoverBitgetEntry(api: ExchangeRequest, symbol: string, orderId: string,
  clientOrderId: string | null | undefined, createdAt: Date, closedAt: Date) {
  try {
    return await readEntry("bitget", api, symbol, orderId, undefined, null);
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
  if (matches.length !== 1) {
    const byOrderId = rows.filter(row => row.orderId === orderId);
    const byClientId = clientOrderId ? rows.filter(row => row.clientOid === clientOrderId) : [];
    throw new TradeRiskError("ORDER_REVIEW_REQUIRED",
      `UTA history returned ${rows.length} rows; exchange order ID matches: ${byOrderId.length}; client order ID matches: ${byClientId.length}; fully matching rows: ${matches.length}. ` +
      `Expected exchange order ID: ${orderId}; symbol: ${symbol}; category: ${BITGET_CATEGORY}. ` +
      `Window: ${new Date(Math.max(0, createdAt.getTime() - 60000)).toISOString()} to ${closedAt.toISOString()}. ` +
      (byOrderId.length > 0
        ? `For matching exchange order IDs: symbol matches: ${byOrderId.filter(row => row.symbol === symbol).length}; category matches: ${byOrderId.filter(row => row.category === BITGET_CATEGORY).length}; client ID matches: ${byOrderId.filter(row => !clientOrderId || row.clientOid === clientOrderId).length}. `
        : "The exchange order ID was absent from the returned UTA history. ") +
      "Export UTA order and fill history for the original account to verify this order. This result does not establish that the order was Classic.");
  }
  // Reuse the normal entry validation and fill parsing for the historical row.
  return readEntry("bitget", async () => ({ data: matches[0] }), symbol, orderId);
}
