import { BITGET_CATEGORY, bitgetPositions, bitgetStrategies, bitgetOrderHistory, bitgetProtectionParams, bitgetProtectionSide } from "./bitgetUtaService.js";
export { bitgetProtectionSide } from "./bitgetUtaService.js";
import { randomUUID } from "node:crypto";
import type { ExchangeId, RawCredentials } from "../types/index.js";
import { exchangeApi, exchangeFailureDetails, ExchangeRequestError, type ExchangeFailureDetails, type ExchangeRequest } from "./exchangeApiService.js";
import { futuresSymbol } from "./futuresExchangeService.js";
import { D, decimal, TradeRiskError, type RiskSnapshot } from "./tradeRiskService.js";
import { Trade } from "../models/tradeModel.js";
import { ExchangeConnection } from "../models/exchangeConnectionModel.js";
import { decryptCredentials } from "./exchangeConnectionService.js";
import { processTradeClose } from "./profitSharingService.js";
import { cachedBitgetEntry, recordEntryFill, submitRecordedClose, unfilledTradeFilter } from "./tradeFillService.js";

export interface ProtectedOrder {
  tradeId?: string;
  entrySnapshot?: any;
  credentials: RawCredentials; pair: string; direction: "buy" | "sell";
  orderId: string; clientOrderId: string; quantity: string; orderQuantity: string;
  entryPrice: string; tp: string; sl: string; marginMode: string; sizing?: RiskSnapshot;
}
export interface ProtectionDiagnostic {
  stage: "verification" | "repair" | "verification_after_repair" | "connection" | "entry_lookup" | "position_lookup" | "exit_reconciliation";
  code: string;
  message?: string;
  request?: ExchangeFailureDetails;
  details?: Record<string, unknown>;
}
export class ProtectionFailure extends TradeRiskError {
  diagnostics: ProtectionDiagnostic[] = [];
  exchangeFailures: Record<string, unknown>[] = [];
  constructor(public orderId: string, public recovery: "cancelled" | "closed" | "review", public exitPrice: string | null = null, public closedQuantity?: string, public entryFillPrice?: string) {
    super("STOP_LOSS_PROTECTION_FAILED", recovery === "review"
      ? "Stop-loss protection could not be confirmed and recovery is unresolved. Check your exchange position immediately; this trade needs review."
      : "Stop-loss protection could not be confirmed. The entry was cancelled or the position was closed during recovery.");
  }
}
const same = (a: any, b: string) => { try { return new D(a).eq(b); } catch { return false; } };
function hasExecuted(value: unknown, state: string): boolean {
  if (value == null || value === "") {
    if (["Cancelled", "PartiallyFilledCanceled", "Filled", "Deactivated", "Rejected", "filled", "cancelled", "canceled", "rejected"].includes(state)) {
      throw new TradeRiskError("ORDER_REVIEW_REQUIRED", "Terminal entry status has no verified executed quantity. Cancellation cannot be inferred.");
    }
    return false;
  }
  const qty = new D(String(value));
  if (!qty.isFinite() || qty.lt(0)) throw new TradeRiskError("ORDER_REVIEW_REQUIRED", "Invalid entry executed quantity.");
  if (["Filled", "filled"].includes(state) && !qty.gt(0)) throw new TradeRiskError("ORDER_REVIEW_REQUIRED", "Filled entry has no executed quantity.");
  return qty.gt(0);
}
/** Restrict diagnostic snapshots to protection fields; never retain entire exchange rows. */
function protectionFields(row: any) {
  const fields = ["orderId", "symbol", "category", "status", "orderStatus", "side", "posSide", "qty", "total",
    "tpslMode", "takeProfit", "stopLoss", "tpTriggerBy", "slTriggerBy", "tpOrderType", "slOrderType",
    "tpLimitPrice", "slLimitPrice", "reduceOnly"];
  return Object.fromEntries(fields.map(key => [key, row?.[key]]).filter(([, value]) =>
    typeof value === "boolean" || typeof value === "number" && Number.isFinite(value) ||
    typeof value === "string" && value.length <= 128));
}
export async function readEntry(exchange: ExchangeId, api: ExchangeRequest, symbol: string, id: string, clientId?: string, historySince?: number | null, knownEntry?: any) {
  if (exchange === "bybit") {
    const query = { category: "linear", symbol, ...(id ? { orderId: id } : { orderLinkId: clientId }) };
    const recent = await api("GET", "/v5/order/realtime", query);
    const row = recent.result?.list?.[0] ?? (await api("GET", "/v5/order/history", query)).result?.list?.[0];
    if (!row) throw new TradeRiskError("ORDER_REVIEW_REQUIRED", "The exchange has not returned this order. Keep its client order ID for reconciliation.");
    return { row, state: row.orderStatus, pending: ["New", "PartiallyFilled", "Untriggered"].includes(row.orderStatus), filled: hasExecuted(row.cumExecQty, row.orderStatus), quantity: row.qty, price: row.avgPrice };
  }
  if (exchange === "okx") {
    const result = await api("GET", "/api/v5/trade/order", { instId: symbol, ...(id ? { ordId: id } : { clOrdId: clientId }) });
    const row = result.data?.[0];
    if (!row) throw new TradeRiskError("ORDER_REVIEW_REQUIRED", "OKX order details are unavailable.");
    return { row, state: row.state, pending: ["live", "partially_filled"].includes(row.state), filled: hasExecuted(row.accFillSz, row.state), quantity: row.sz, price: row.avgPx };
  }
  let result;
  try {
    result = await api("GET", "/api/v3/trade/order-info", { ...(id ? { orderId: id } : { clientOid: clientId }) });
  } catch (error) {
    if (historySince === null || !(error instanceof ExchangeRequestError) || error.details.exchangeCode !== "25204") throw error;
    const rows = await bitgetOrderHistory(api, symbol, historySince ?? Date.now() - 7 * 86400000);
    const matches = rows.filter(row => row.symbol === symbol && row.category === BITGET_CATEGORY &&
      (id ? row.orderId === id : clientId && row.clientOid === clientId));
    const cached = knownEntry?.orderId === id && knownEntry?.symbol === symbol && knownEntry?.category === BITGET_CATEGORY &&
      ["filled", "cancelled"].includes(knownEntry?.orderStatus) && Number(knownEntry?.cumExecQty) > 0 && Number(knownEntry?.avgPrice) > 0;
    if (matches.length !== 1 && !(matches.length === 0 && cached)) throw new TradeRiskError("ORDER_REVIEW_REQUIRED", "Bitget entry is unavailable in order details and history. Fill reconciliation remains pending; the trade was not cancelled.");
    result = { data: matches[0] ?? knownEntry };
  }
  const row = result.data;
  if (!row) throw new TradeRiskError("ORDER_REVIEW_REQUIRED", "Bitget order details are unavailable.");
  const state = row.orderStatus;
  if (!["live", "new", "partially_filled", "filled", "cancelled"].includes(state)) throw new TradeRiskError("ORDER_REVIEW_REQUIRED", "Bitget UTA returned an unrecognized order state.");
  if (row.symbol && row.symbol !== symbol) throw new TradeRiskError("ORDER_REVIEW_REQUIRED", "Bitget returned a different symbol for this order.");
  if (row.cumExecQty == null || row.cumExecQty === "" || !new D(row.cumExecQty).isFinite() || new D(row.cumExecQty).lt(0) ||
      state === "filled" && !new D(row.cumExecQty).gt(0)) throw new TradeRiskError("ORDER_REVIEW_REQUIRED", "Bitget entry execution quantity could not be verified.");
  return { row, state, pending: ["live", "new", "partially_filled"].includes(state), filled: new D(row.cumExecQty || "0").gt(0) || state === "filled", quantity: row.qty, price: row.avgPrice };
}
export async function position(exchange: ExchangeId, api: ExchangeRequest, symbol: string) {
  const result = exchange === "bybit" ? await api("GET", "/v5/position/list", { category: "linear", symbol })
    : exchange === "okx" ? await api("GET", "/api/v5/account/positions", { instId: symbol })
    : await api("GET", "/api/v3/position/current-position", { symbol, category: BITGET_CATEGORY });
  const rows = exchange === "bybit" ? result.result?.list : exchange === "bitget" ? bitgetPositions(result) : result.data;
  if (!Array.isArray(rows)) throw new TradeRiskError("INVALID_EXCHANGE_RESPONSE", "Position could not be verified.");
  if (exchange === "bitget") {
    const active = rows.filter((p: any) => decimal(p.total, "Bitget UTA position size", true).gt(0));
    if (active.length > 1 || active.some((p: any) => p.symbol !== symbol || p.category !== BITGET_CATEGORY ||
        p.holdMode !== "one_way_mode" || p.marginMode !== "isolated" || !["long", "short"].includes(p.posSide))) {
      throw new TradeRiskError("POSITION_CHANGED", "Bitget UTA position mode or identity changed. Review the position on Bitget.");
    }
  }
  return rows.find((p: any) => new D(exchange === "bybit" ? p.size : exchange === "okx" ? p.pos : p.total).abs().gt(0));
}
function positionQuantity(exchange: ExchangeId, row: any) { return new D(exchange === "bybit" ? row.size : exchange === "okx" ? row.pos : row.total).abs(); }

/** A flat position alone cannot establish a trade's actual exit price. */
export async function readConfirmedExit(exchange: ExchangeId, api: ExchangeRequest, symbol: string, entry: Awaited<ReturnType<typeof readEntry>>, direction: "buy" | "sell") {
  const opened = Number(entry.row.createdTime ?? entry.row.cTime);
  if (!opened) return null;
  const result = exchange === "bybit" ? await api("GET", "/v5/order/history", { category: "linear", symbol, limit: 50 })
    : exchange === "okx" ? await api("GET", "/api/v5/trade/orders-history", { instType: "SWAP", instId: symbol, state: "filled", limit: 100 })
    : { data: await bitgetOrderHistory(api, symbol, opened) };
  const rows: any[] = exchange === "bybit" ? result.result?.list : result.data;
  if (!Array.isArray(rows)) return null;
  const filledQty = new D(exchange === "bybit" ? entry.row.cumExecQty : exchange === "okx" ? entry.row.accFillSz : entry.row.cumExecQty);
  let quantity = new D(0), value = new D(0);
  for (const row of rows) {
    const time = Number(row.createdTime ?? row.cTime);
    const reduce = row.reduceOnly === true || ["true", "YES", "yes"].includes(row.reduceOnly) || row.tradeSide === "close";
    const side = String(row.side || "").toLowerCase();
    // A cancelled remainder can still have executions that contribute to the exit.
    const filled = ["Filled", "filled", "full_fill", "Cancelled", "cancelled", "canceled", "PartiallyFilledCanceled"].includes(row.orderStatus ?? row.state ?? row.status);
    if (!reduce || !filled || time < opened || side !== (direction === "buy" ? "sell" : "buy")) continue;
    const qty = new D(exchange === "bybit" ? row.cumExecQty : exchange === "okx" ? row.accFillSz : row.cumExecQty);
    if (!qty.gt(0)) continue;
    const price = new D(row.avgPrice ?? row.avgPx ?? row.priceAvg);
    if (!qty.gt(0) || !price.gt(0)) continue;
    quantity = quantity.plus(qty); value = value.plus(qty.mul(price));
  }
  return quantity.gt(0) && quantity.eq(filledQty) ? { exitPrice: value.div(quantity).toFixed(), orderQuantity: quantity.toFixed() } : null;
}


export async function hasProtection(exchange: ExchangeId, p: ProtectedOrder, api: ExchangeRequest, report?: (code: string, details?: Record<string, unknown>) => void) {
  const fail = (code: string, details?: Record<string, unknown>) => { report?.(code, details); return false; };
  const symbol = futuresSymbol(exchange, p.pair), entry = await readEntry(exchange, api, symbol, p.orderId, undefined, undefined, p.entrySnapshot);
  if (p.tradeId) await recordEntryFill(p.tradeId, exchange, entry.row);
  if (!same(entry.quantity, p.orderQuantity) || (!entry.pending && !entry.filled)) return fail("ENTRY_STATE_OR_QUANTITY_MISMATCH", {
    state: entry.state, quantity: entry.quantity, expectedQuantity: p.orderQuantity,
  });
  const live = await position(exchange, api, symbol);
  if (entry.pending && !(exchange === "bitget" && entry.filled) && !same(entry.row.price ?? entry.row.px, p.entryPrice)) return fail("ENTRY_PRICE_MISMATCH");
  if (live) {
    const long = exchange === "bybit" ? live.side === "Buy" : exchange === "okx" ? new D(live.pos).gt(0) : live.posSide === "long";
    if (long !== (p.direction === "buy")) return fail("POSITION_SIDE_MISMATCH");
    const liquidation = live.liqPrice ?? live.liqPx ?? live.liquidationPrice;
    if (liquidation && new D(liquidation).gt(0) && (p.direction === "buy" ? new D(liquidation).gte(p.sl) : new D(liquidation).lte(p.sl))) return fail("LIQUIDATION_BEFORE_STOP_LOSS");
    if (positionQuantity(exchange, live).gt(p.orderQuantity)) return fail("POSITION_QUANTITY_EXCEEDED");
    const fillPrice = live.avgPrice ?? live.avgPx ?? live.openPriceAvg;
    if (p.sizing && fillPrice) {
      const base = positionQuantity(exchange, live).mul(p.sizing.exchangeInstrumentRules.contractSize);
      const risk = new D(fillPrice).minus(p.sl).abs().mul(base).plus(new D(fillPrice).plus(p.sl).mul(base).mul(p.sizing.takerFeeRate));
      if (risk.gt(p.sizing.riskAmount)) return fail("FILLED_RISK_BUDGET_EXCEEDED");
    }
  }
  if (!live && entry.filled) return fail("FILLED_POSITION_UNAVAILABLE"); // A missing position is not proof of the exit price.
  if (exchange === "bybit") {
    const levels = live ?? entry.row;
    return same(levels.stopLoss, p.sl) && same(levels.takeProfit, p.tp) &&
      (!live ? entry.row.tpslMode === "Full" && !new D(entry.row.slLimitPrice || "0").gt(0) && entry.row.slTriggerBy === "MarkPrice" : true) ||
      fail("NATIVE_PROTECTION_MISMATCH", { source: live ? "position" : "entry", expected: { stopLoss: p.sl, takeProfit: p.tp },
        entry: protectionFields(entry.row), position: protectionFields(live) });
  }
  if (exchange === "okx") {
    if (!live) return entry.row.attachAlgoOrds?.some((r: any) => same(r.slTriggerPx, p.sl) && same(r.tpTriggerPx, p.tp) && r.slOrdPx === "-1") === true;
    for (const ordType of ["conditional", "oco"]) {
      const orders = await api("GET", "/api/v5/trade/orders-algo-pending", { instId: symbol, ordType });
      if (orders.data?.some((r: any) => same(r.slTriggerPx, p.sl) && same(r.tpTriggerPx, p.tp) && r.slOrdPx === "-1" &&
          new D(r.sz || "0").gte(positionQuantity(exchange, live)) && r.side === (p.direction === "buy" ? "sell" : "buy"))) return true;
    }
    return false;
  }
  const levelsMatch = (r: any, field: "stopLoss" | "takeProfit", price: string) =>
    same(r[field], price) && r[field === "stopLoss" ? "slTriggerBy" : "tpTriggerBy"] === "mark" &&
    r[field === "stopLoss" ? "slOrderType" : "tpOrderType"] === "market";
  const pendingProtected = levelsMatch(entry.row, "stopLoss", p.sl) && levelsMatch(entry.row, "takeProfit", p.tp);
  const expected = { ...bitgetProtectionParams(p.tp, p.sl), side: p.direction === "buy" ? "sell" : "buy",
    posSide: p.direction === "buy" ? "long" : "short", qty: live ? positionQuantity(exchange, live).toFixed() : p.orderQuantity };
  if (entry.pending && !pendingProtected) return fail("NATIVE_PROTECTION_MISMATCH", {
    source: "entry", expected, entry: protectionFields(entry.row),
  });
  if (!live) return pendingProtected;
  const rows = await bitgetStrategies(api, symbol, "tpsl");
  const covers = (r: any) => r.status === "pending" && bitgetProtectionSide(r, p.direction) &&
    decimal(r.qty, "Bitget UTA protection quantity", true).gte(positionQuantity(exchange, live));
  const stopLossConfirmed = rows.some(r => covers(r) && levelsMatch(r, "stopLoss", p.sl));
  const takeProfitConfirmed = rows.some(r => covers(r) && levelsMatch(r, "takeProfit", p.tp));
  return stopLossConfirmed && takeProfitConfirmed || fail("NATIVE_PROTECTION_MISMATCH", {
    source: "position_strategies", expected, entry: protectionFields(entry.row), position: protectionFields(live),
    stopLossConfirmed, takeProfitConfirmed, strategyCount: rows.length, strategiesTruncated: rows.length > 20,
    strategies: rows.slice(0, 20).map(protectionFields),
  });
}

export async function repairProtection(exchange: ExchangeId, p: ProtectedOrder, api: ExchangeRequest) {
  const symbol = futuresSymbol(exchange, p.pair), live = await position(exchange, api, symbol);
  if (exchange === "bybit") {
    await api("POST", live ? "/v5/position/trading-stop" : "/v5/order/amend", {
      category: "linear", symbol, ...(live ? { positionIdx: 0 } : { orderId: p.orderId }),
      takeProfit: p.tp, stopLoss: p.sl, tpslMode: "Full", tpOrderType: "Market", slOrderType: "Market", tpTriggerBy: "MarkPrice", slTriggerBy: "MarkPrice",
    });
  } else if (exchange === "okx") {
    if (!live) throw new Error("Pending OKX protection was not accepted.");
    await api("POST", "/api/v5/trade/order-algo", { instId: symbol, tdMode: p.marginMode, side: p.direction === "buy" ? "sell" : "buy", posSide: "net",
      ordType: "oco", sz: positionQuantity(exchange, live).toFixed(), reduceOnly: true, algoClOrdId: `${p.clientOrderId}r`.slice(0, 32),
      tpTriggerPx: p.tp, tpOrdPx: "-1", slTriggerPx: p.sl, slOrdPx: "-1", tpTriggerPxType: "mark", slTriggerPxType: "mark" });
  } else if (live) {
    const entry = await readEntry(exchange, api, symbol, p.orderId);
    if (entry.pending) await api("POST", "/api/v3/trade/modify-order", {
      category: BITGET_CATEGORY, symbol, orderId: p.orderId, qty: entry.quantity, autoCancel: "no",
      ...bitgetProtectionParams(p.tp, p.sl),
    });
    await setBitgetPositionProtection(api, symbol, p, positionQuantity(exchange, live).toFixed());
  } else {
    await api("POST", "/api/v3/trade/modify-order", {
      category: BITGET_CATEGORY, symbol, orderId: p.orderId, price: p.entryPrice, autoCancel: "no",
      ...bitgetProtectionParams(p.tp, p.sl),
    });
  }
}

export async function setBitgetPositionProtection(api: ExchangeRequest, symbol: string, p: Pick<ProtectedOrder, "direction" | "tp" | "sl" | "clientOrderId">, quantity: string) {
  const rows = (await bitgetStrategies(api, symbol, "tpsl")).filter(r => bitgetProtectionSide(r, p.direction) && r.status === "pending");
  if (rows.length) {
    const loss = rows.filter(r => new D(r.stopLoss || "0").gt(0));
    const profit = rows.filter(r => new D(r.takeProfit || "0").gt(0));
    if (loss.length > 1 || profit.length > 1 || rows.some(r => !r.orderId)) {
      throw new TradeRiskError("PROTECTION_ID_UNAVAILABLE", "Bitget UTA position protection could not be identified uniquely.");
    }
    // Amend existing protection before adding any missing leg. Never duplicate a confirmed leg.
    for (const row of rows) {
      const params = bitgetProtectionParams(p.tp, p.sl);
      await api("POST", "/api/v3/trade/modify-strategy-order", { orderId: row.orderId, qty: quantity,
        ...(new D(row.stopLoss || "0").gt(0) ? { stopLoss: params.stopLoss, slTriggerBy: params.slTriggerBy, slOrderType: params.slOrderType } : {}),
        ...(new D(row.takeProfit || "0").gt(0) ? { takeProfit: params.takeProfit, tpTriggerBy: params.tpTriggerBy, tpOrderType: params.tpOrderType } : {}),
      });
    }
    if (loss.length && profit.length) return;
    const missing = bitgetProtectionParams(p.tp, p.sl);
    await api("POST", "/api/v3/trade/place-strategy-order", {
      category: BITGET_CATEGORY, symbol, type: "tpsl", tpslMode: "partial", qty: quantity, marginMode: "isolated",
      posSide: p.direction === "buy" ? "long" : "short",
      side: p.direction === "buy" ? "sell" : "buy", reduceOnly: "yes", clientOid: `${p.clientOrderId}r`.slice(0, 32),
      ...(!loss.length ? { stopLoss: missing.stopLoss, slTriggerBy: missing.slTriggerBy, slOrderType: missing.slOrderType } : {}),
      ...(!profit.length ? { takeProfit: missing.takeProfit, tpTriggerBy: missing.tpTriggerBy, tpOrderType: missing.tpOrderType } : {}),
    });
    return;
  }
  await api("POST", "/api/v3/trade/place-strategy-order", {
    category: BITGET_CATEGORY, symbol, type: "tpsl", tpslMode: "partial", qty: quantity, marginMode: "isolated",
    posSide: p.direction === "buy" ? "long" : "short",
    side: p.direction === "buy" ? "sell" : "buy", reduceOnly: "yes", clientOid: `${p.clientOrderId}r`.slice(0, 32),
    ...bitgetProtectionParams(p.tp, p.sl),
  });
}

async function recoverUnprotected(exchange: ExchangeId, p: ProtectedOrder, api: ExchangeRequest): Promise<ProtectionFailure> {
  const symbol = futuresSymbol(exchange, p.pair);
  try {
    let entry = await readEntry(exchange, api, symbol, p.orderId, undefined, undefined, p.entrySnapshot);
    if (p.tradeId) await recordEntryFill(p.tradeId, exchange, entry.row);
    if (entry.pending) {
      const path = exchange === "bybit" ? "/v5/order/cancel" : exchange === "okx" ? "/api/v5/trade/cancel-order" : "/api/v3/trade/cancel-order";
      await api("POST", path, exchange === "bybit" ? { category: "linear", symbol, orderId: p.orderId } : exchange === "okx" ? { instId: symbol, ordId: p.orderId } : { symbol, category: BITGET_CATEGORY, orderId: p.orderId });
      entry = await readEntry(exchange, api, symbol, p.orderId);
      if (p.tradeId) await recordEntryFill(p.tradeId, exchange, entry.row);
      if (entry.pending) return new ProtectionFailure(p.orderId, "review");
    }
    const live = await position(exchange, api, symbol);
    if (!live) {
      const stored = p.tradeId ? await Trade.findById(p.tradeId).lean() : null;
      const knownFill = entry.filled || stored?.status === "filled" || !!stored?.entryFillPrice || new D(stored?.entryFilledQuantity || "0").gt(0);
      return new ProtectionFailure(p.orderId, knownFill ? "review" : "cancelled");
    }
    const qty = D.min(positionQuantity(exchange, live), p.orderQuantity).toFixed();
    const side = p.direction === "buy" ? "sell" : "buy";
    const clientId = `scr${randomUUID().replace(/-/g, "").slice(0, 24)}`;
    if (p.tradeId) {
      const claimed = await Trade.updateOne({ _id: p.tradeId, status: { $in: ["pending", "filled"] }, exchangeCloseClientOrderId: null }, { $set: { exchangeCloseClientOrderId: clientId } });
      if (!claimed.matchedCount) return new ProtectionFailure(p.orderId, "review");
    }
    const close = await submitRecordedClose(p.tradeId, clientId, async () => exchange === "bybit"
      ? await api("POST", "/v5/order/create", { category: "linear", symbol, side: side === "buy" ? "Buy" : "Sell", orderType: "Market", qty, positionIdx: 0, reduceOnly: true, orderLinkId: clientId })
      : exchange === "okx"
        ? await api("POST", "/api/v5/trade/order", { instId: symbol, tdMode: p.marginMode, side, posSide: "net", ordType: "market", sz: qty, reduceOnly: true, clOrdId: clientId })
        : await api("POST", "/api/v3/trade/place-order", { symbol, category: BITGET_CATEGORY, marginMode: "isolated", side, orderType: "market", qty, reduceOnly: "yes", clientOid: clientId }));
    const id = exchange === "bybit" ? close.result?.orderId : exchange === "okx" ? close.data?.[0]?.ordId : close.data?.orderId;
    if (p.tradeId && id) await Trade.updateOne({ _id: p.tradeId, exchangeCloseClientOrderId: clientId }, { $set: { exchangeCloseOrderId: String(id) } });
    for (let attempt = 0; attempt < 3; attempt++) {
      const exit = await readEntry(exchange, api, symbol, String(id || ""), clientId);
      if (!(await position(exchange, api, symbol)) && exit.filled && new D(exit.price || "0").gt(0)) return new ProtectionFailure(p.orderId, "closed", exit.price,
        new D(qty).mul(p.sizing?.exchangeInstrumentRules.contractSize ?? "1").toFixed(), entry.price);
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  } catch { /* A timeout never authorizes another entry or an opposite non-reduce-only order. */ }
  return new ProtectionFailure(p.orderId, "review");
}

export async function verifyOrRecoverProtection(exchange: ExchangeId, p: ProtectedOrder, api = exchangeApi(exchange, p.credentials)) {
  const diagnostics: ProtectionDiagnostic[] = [];
  const exchangeFailures: Record<string, unknown>[] = [];
  const recordError = (stage: ProtectionDiagnostic["stage"], error: unknown) => {
    const exchangeFailure = exchangeFailureDetails(error);
    if (exchangeFailure) exchangeFailures.push({ stage, ...exchangeFailure });
    // Never retain arbitrary transport errors, which may contain signed requests or credentials.
    diagnostics.push(error instanceof TradeRiskError
      ? { stage, code: error.code, message: error.message, ...(error instanceof ExchangeRequestError ? { request: error.details } : {}) }
      : { stage, code: "PROTECTION_LOOKUP_OR_REQUEST_FAILED" });
  };
  const verify = async (stage: "verification" | "verification_after_repair") => {
    for (let attempt = 0; attempt < 3; attempt++) {
      let reason = "NATIVE_PROTECTION_MISMATCH";
      let details: Record<string, unknown> | undefined;
      try {
        if (await hasProtection(exchange, p, api, (code, snapshot) => { reason = code; details = snapshot; })) return true;
        diagnostics.push({ stage, code: reason, ...(details ? { details } : {}) });
      } catch (error) { recordError(stage, error); }
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 200));
    }
    return false;
  };
  if (await verify("verification")) return;
  try {
    await repairProtection(exchange, p, api);
    if (await verify("verification_after_repair")) return;
  } catch (error) { recordError("repair", error); }
  const failure = await recoverUnprotected(exchange, p, api);
  failure.diagnostics = diagnostics;
  failure.exchangeFailures = exchangeFailures;
  console.warn("[tradeProtection] Protection failed", JSON.stringify({ exchange, symbol: p.pair, orderId: p.orderId, recovery: failure.recovery, diagnostics }));
  throw failure;
}

const checks = new Map<string, Promise<boolean>>();
/** Called after fills and during restart reconciliation. No entry is ever resubmitted. */
export function enforceStoredTradeProtection(id: string): Promise<boolean> {
  const current = checks.get(id);
  if (current) return current;
  const work = (async () => {
    const trade = await Trade.findOne({ _id: id, status: { $in: ["pending", "filled"] } });
    if (!trade) return false;
    let stage: ProtectionDiagnostic["stage"] = "connection";
    try {
      const connection = await ExchangeConnection.findById(trade.exchangeConnectionId).lean();
      if (!connection?.encryptedApiKey || !connection.encryptedApiSecret) throw new TradeRiskError("CONNECTION_UNAVAILABLE", "The exchange connection is unavailable for protection verification.");
      const exchange = connection.exchange as ExchangeId;
      const credentials = decryptCredentials({ exchange, apiKey: connection.encryptedApiKey, apiSecret: connection.encryptedApiSecret,
        ...(connection.encryptedPassphrase ? { passphrase: connection.encryptedPassphrase } : {}) });
      const api = exchangeApi(exchange, credentials), symbol = futuresSymbol(exchange, trade.pair);
      stage = "entry_lookup";
      let entry = await readEntry(exchange, api, symbol, trade.exchangeOrderId || "", trade.exchangeClientOrderId || undefined, trade.createdAt.getTime(), cachedBitgetEntry(trade));
      const orderId = String(exchange === "bybit" ? entry.row.orderId : exchange === "okx" ? entry.row.ordId : entry.row.orderId);
      if (!orderId || orderId === "undefined") throw new TradeRiskError("ORDER_ID_UNAVAILABLE", "Order ID unavailable.");
      trade.exchangeOrderId = orderId;
      if (trade.isModified("exchangeOrderId")) await trade.save();
      await recordEntryFill(id, exchange, entry.row);
      if (entry.filled && new D(entry.price || "0").gt(0)) trade.entryFillPrice = entry.price;
      const sizing = trade.sizing as RiskSnapshot | null;
      let quantity = sizing?.orderQuantity ?? trade.quantity;
      if (!sizing && exchange === "okx") {
        const instrument = (await api("GET", "/api/v5/public/instruments", { instType: "SWAP", instId: symbol })).data?.[0];
        quantity = new D(trade.quantity).div(new D(instrument.ctVal).mul(instrument.ctMult)).toFixed();
      }
      stage = "position_lookup";
      const live = await position(exchange, api, symbol);
      if (!entry.pending && !entry.filled && !live) {
        const cancelled = await Trade.updateOne({ _id: id, ...unfilledTradeFilter }, { $set: { status: "cancelled", closedAt: new Date() } });
        if (!cancelled.matchedCount) throw new TradeRiskError("FILL_STATE_CONFLICT", "An earlier fill is recorded. Exit reconciliation is required; this trade cannot be cancelled.");
        return false;
      }
      if (entry.filled && !live) {
        stage = "exit_reconciliation";
        if (entry.pending) {
          await api("POST", exchange === "bybit" ? "/v5/order/cancel" : exchange === "okx" ? "/api/v5/trade/cancel-order" : "/api/v3/trade/cancel-order",
            exchange === "bybit" ? { category: "linear", symbol, orderId } : exchange === "okx" ? { instId: symbol, ordId: orderId } : { symbol, category: BITGET_CATEGORY, orderId });
          entry = await readEntry(exchange, api, symbol, orderId);
          await recordEntryFill(id, exchange, entry.row);
          if (entry.pending) throw new TradeRiskError("ORDER_CANCEL_UNCONFIRMED", "Remaining entry cancellation is unconfirmed.");
        }
        const exit = await readConfirmedExit(exchange, api, symbol, entry, trade.direction as "buy" | "sell");
        if (!exit || await position(exchange, api, symbol)) throw new TradeRiskError("EXIT_UNVERIFIABLE", "Actual exit could not be reconciled.");
        const multiplier = sizing?.exchangeInstrumentRules.contractSize ?? (exchange === "okx" ? new D(trade.quantity).div(quantity).toFixed() : "1");
        await Trade.updateOne({ _id: id }, { $set: { quantity: new D(exit.orderQuantity).mul(multiplier).toFixed(), ...(entry.price ? { entryFillPrice: entry.price } : {}) } });
        await processTradeClose(id, exit.exitPrice, "manual");
        return false;
      }
      stage = "verification";
      await verifyOrRecoverProtection(exchange, { tradeId: id, credentials, pair: trade.pair, direction: trade.direction as "buy" | "sell",
        entrySnapshot: exchange === "bitget" ? entry.row : undefined,
        orderId, clientOrderId: trade.exchangeClientOrderId || `sc${String(trade._id)}`, quantity: trade.quantity, orderQuantity: quantity,
        entryPrice: trade.entryPrice, sl: trade.sl, tp: trade.tp, marginMode: trade.marginMode || (exchange === "okx" ? "isolated" : "crossed"),
        ...(sizing ? { sizing } : {}) }, api);
      await Trade.updateOne({ _id: id, status: { $in: ["pending", "filled"] } }, { $set: {
        ...(entry.filled ? { status: "filled" } : {}),
        protectionStatus: "confirmed", protectionCheckedAt: new Date(), protectionError: null, protectionDiagnostics: null,
        ...(sizing && trade.entryFillPrice ? { "sizing.acceptedEntryPrice": trade.entryFillPrice,
          "sizing.estimatedRiskAtFill": new D(trade.entryFillPrice).minus(trade.sl).abs().mul(trade.quantity)
            .plus(new D(trade.entryFillPrice).plus(trade.sl).mul(trade.quantity).mul(sizing.takerFeeRate)).toFixed() } : {}),
      } });
      return true;
    } catch (error) {
      const failure = error instanceof ProtectionFailure ? error : null;
      // Never persist arbitrary transport messages; they may contain signed URLs.
      const diagnostics: ProtectionDiagnostic[] = failure?.diagnostics ?? [{ stage,
        code: error instanceof TradeRiskError ? error.code : "PROTECTION_LOOKUP_OR_REQUEST_FAILED",
        ...(error instanceof ExchangeRequestError ? { request: error.details } : {}),
      }];
      console.warn("[tradeProtection] Stored protection check failed", JSON.stringify({ sourceTradeId: id,
        pair: trade.pair, entryStatus: trade.status, previousProtectionStatus: trade.protectionStatus,
        protectionStatus: failure && failure.recovery !== "review" ? "failed" : "review", diagnostics }));
      await Trade.updateOne({ _id: id, status: { $in: ["pending", "filled"] } }, { $set: {
        protectionStatus: failure && failure.recovery !== "review" ? "failed" : "review",
        protectionError: failure?.message ?? "Exchange protection could not be verified; review required.",
        protectionDiagnostics: diagnostics, protectionCheckedAt: new Date(),
        ...(failure?.closedQuantity ? { quantity: failure.closedQuantity } : {}),
        ...(failure?.entryFillPrice ? { entryFillPrice: failure.entryFillPrice } : {}),
      } });
      if (failure?.recovery === "cancelled") await Trade.updateOne({ _id: id, ...unfilledTradeFilter }, { $set: { status: "cancelled", closedAt: new Date() } });
      if (failure?.recovery === "closed" && failure.exitPrice) await processTradeClose(id, failure.exitPrice, "manual");
      return false;
    }
  })().finally(() => checks.delete(id));
  checks.set(id, work);
  return work;
}

export async function recordProtectionFailure(id: string, failure: ProtectionFailure) {
  await Trade.updateOne({ _id: id, status: { $in: ["pending", "filled"] } }, { $set: {
    protectionStatus: failure.recovery === "review" ? "review" : "failed", protectionError: failure.message,
    protectionDiagnostics: failure.diagnostics, protectionCheckedAt: new Date(),
    ...(failure.closedQuantity ? { quantity: failure.closedQuantity } : {}),
    ...(failure.entryFillPrice ? { entryFillPrice: failure.entryFillPrice } : {}),
  } });
  if (failure.recovery === "cancelled") await Trade.updateOne({ _id: id, ...unfilledTradeFilter }, { $set: { status: "cancelled", closedAt: new Date() } });
  if (failure.recovery === "closed" && failure.exitPrice) await processTradeClose(id, failure.exitPrice, "manual");
}
