import type { ExchangeRequest } from "../src/services/exchangeApiService.js";
import { BITGET_CATEGORY, bitgetList } from "../src/services/bitgetUtaService.js";
import { D, TradeRiskError } from "../src/services/tradeRiskService.js";

async function pages(api: ExchangeRequest, path: string, query: Record<string, unknown>) {
  const rows: any[] = [], cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 100; page++) {
    const response = await api("GET", path, { ...query, limit: 100, ...(cursor ? { cursor } : {}) });
    rows.push(...bitgetList(response.data?.list, "recovery history"));
    const next = response.data?.cursor;
    if (!next) return rows;
    if (typeof next !== "string" || cursors.has(next)) break;
    cursors.add(next); cursor = next;
  }
  throw new TradeRiskError("ORDER_REVIEW_REQUIRED", "Bitget recovery pagination is incomplete. No recovery can be applied.");
}

function uniqueFills(rows: any[]) {
  const fills = new Map<string, any>();
  for (const row of rows) {
    if (typeof row.execId !== "string" || !row.execId || typeof row.orderId !== "string" || !row.orderId) throw new TradeRiskError("ORDER_REVIEW_REQUIRED", "Bitget fill has no execution or order ID.");
    const previous = fills.get(row.execId);
    if (previous && ["orderId", "symbol", "category", "side", "tradeSide", "execQty", "execPrice", "createdTime"].some(key => previous[key] !== row[key])) {
      throw new TradeRiskError("ORDER_REVIEW_REQUIRED", "Bitget returned conflicting copies of an execution.");
    }
    fills.set(row.execId, row);
  }
  return [...fills.values()];
}

function totals(rows: any[]) {
  let quantity = new D(0), value = new D(0);
  for (const row of rows) {
    const qty = new D(row.execQty), price = new D(row.execPrice);
    if (!qty.isFinite() || !qty.gt(0) || !price.isFinite() || !price.gt(0) || !Number.isFinite(Number(row.createdTime)) || Number(row.createdTime) <= 0) {
      throw new TradeRiskError("ORDER_REVIEW_REQUIRED", "Bitget execution price, quantity or time is invalid.");
    }
    quantity = quantity.plus(qty); value = value.plus(qty.mul(price));
  }
  if (!quantity.gt(0)) throw new TradeRiskError("ORDER_REVIEW_REQUIRED", "No executed quantity is available.");
  return { quantity, price: value.div(quantity).toFixed() };
}

/** Recover executions independently of order records. Never submits exchange mutations. */
export async function recoverBitgetFills(api: ExchangeRequest, p: {
  orderId: string; clientOrderId?: string | null; symbol: string; direction: "buy" | "sell";
  requestedQuantity: string; closedAt: Date;
}) {
  // Deliberately omit database timestamps here: the native order ID is authoritative.
  const returned = uniqueFills(await pages(api, "/api/v3/trade/fills", { category: BITGET_CATEGORY, orderId: p.orderId }));
  const entries = returned.filter(row => row.orderId === p.orderId && row.symbol === p.symbol && row.category === BITGET_CATEGORY &&
    row.side === p.direction && row.tradeSide === "open" && (!p.clientOrderId || row.clientOid === p.clientOrderId));
  if (!entries.length || entries.length !== returned.length) throw new TradeRiskError("ORDER_REVIEW_REQUIRED",
    `Order history was unavailable; exact-order fill lookup returned ${returned.length} executions, ${entries.length} matching this entry. ` +
    `Exchange order ID: ${p.orderId}. Export the original account's UTA order and fill history if no matching executions are returned. No records changed.`);
  const entry = totals(entries);
  if (entry.quantity.gt(p.requestedQuantity)) throw new TradeRiskError("ORDER_REVIEW_REQUIRED", "Entry executions exceed the trade's requested quantity.");
  const opened = Math.min(...entries.map(row => Number(row.createdTime))), ended = p.closedAt.getTime();
  if (ended < opened || ended - opened > 30 * 86400000) throw new TradeRiskError("ORDER_REVIEW_REQUIRED", "Recorded closure time conflicts with the actual entry fills or exceeds the supported query window.");

  const openOrders = await pages(api, "/api/v3/trade/unfilled-orders", { category: BITGET_CATEGORY, symbol: p.symbol });
  if (openOrders.some(row => row.orderId === p.orderId || p.clientOrderId && row.clientOid === p.clientOrderId)) {
    throw new TradeRiskError("ORDER_REVIEW_REQUIRED", "The entry still has an open remainder on Bitget. Historical recovery cannot close an active order.");
  }

  const all = uniqueFills(await pages(api, "/api/v3/trade/fills", {
    category: BITGET_CATEGORY, startTime: String(opened), endTime: String(ended),
  })).filter(row => row.category === BITGET_CATEGORY && row.symbol === p.symbol && Number(row.createdTime) >= opened && Number(row.createdTime) <= ended);
  // A different opening order makes attribution ambiguous, even if the quantities happen to match.
  if (all.some(row => row.orderId !== p.orderId && row.tradeSide !== "close")) throw new TradeRiskError("ORDER_REVIEW_REQUIRED", "Another entry or an unclassified execution exists in this symbol's recovery window; review its fills individually.");
  const seen = new Set(all.map(row => row.execId));
  if (entries.some(row => !seen.has(row.execId))) throw new TradeRiskError("ORDER_REVIEW_REQUIRED", "The window fill history does not include all verified entry executions.");
  const exits = all.filter(row => row.orderId !== p.orderId && row.tradeSide === "close" && row.side === (p.direction === "buy" ? "sell" : "buy"));
  if (!exits.length) throw new TradeRiskError("ORDER_REVIEW_REQUIRED", "Entry fills were found, but no matching close executions were returned before the recorded closure time.");
  const exit = totals(exits);
  if (!entry.quantity.eq(exit.quantity)) throw new TradeRiskError("ORDER_REVIEW_REQUIRED",
    `Entry quantity ${entry.quantity.toFixed()} does not equal exit quantity ${exit.quantity.toFixed()}. No P&L or status correction was applied.`);
  let balance = new D(0);
  for (const row of all.sort((a, b) => Number(a.createdTime) - Number(b.createdTime) || (a.orderId === p.orderId ? -1 : 1))) {
    balance = row.orderId === p.orderId ? balance.plus(row.execQty) : balance.minus(row.execQty);
    if (balance.lt(0)) throw new TradeRiskError("ORDER_REVIEW_REQUIRED", "Close executions exceed this entry's exposure during the recovery window.");
  }
  if (!balance.isZero()) throw new TradeRiskError("ORDER_REVIEW_REQUIRED", "Recovery executions do not leave this trade flat.");
  return { entryFillPrice: entry.price, exitPrice: exit.price, orderQuantity: entry.quantity.toFixed(),
    evidence: { source: "bitget-uta-fills", openedAt: new Date(opened).toISOString(),
      entryOrderId: p.orderId, exitOrderIds: [...new Set(exits.map(row => row.orderId))],
      entryExecutionIds: entries.map(row => row.execId), exitExecutionIds: exits.map(row => row.execId) } };
}
