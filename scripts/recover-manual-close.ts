import "dotenv/config";
import { parseArgs } from "node:util";
import mongoose from "mongoose";
import { Trade } from "../src/models/tradeModel.js";
import { ExchangeConnection } from "../src/models/exchangeConnectionModel.js";
import { decryptCredentials } from "../src/services/exchangeConnectionService.js";
import { exchangeApi, type ExchangeRequest } from "../src/services/exchangeApiService.js";
import { getExchangeMode } from "../src/services/exchangeEnvironment.js";
import { readConfirmedExit } from "../src/services/tradeProtectionService.js";
import { futuresSymbol } from "../src/services/futuresExchangeService.js";
import { D, TradeRiskError } from "../src/services/tradeRiskService.js";
import { processTradeClose } from "../src/services/profitSharingService.js";
import type { ExchangeId } from "../src/types/index.js";
import { recoveryFailure } from "./recoveryDiagnostics.js";
import { recoverBitgetEntry } from "./recoverBitgetEntry.js";
import { recoverBitgetFills } from "./recoverBitgetFills.js";

let stage = "connecting to database";
let currentTradeId: string | undefined;
let endpoint: string | undefined;

const { values } = parseArgs({ options: {
  "trade-id": { type: "string" }, apply: { type: "boolean", default: false },
  help: { type: "boolean" },
} });

async function main() {
  if (values.help) {
    console.log("Preview: npx tsx scripts/recover-manual-close.ts --trade-id SCT-DAD47D65B320");
    console.log("Add --apply to recover cancelled manual closures and their copies using verified exchange history.");
    return;
  }
  if (!values["trade-id"] || !/^SCT-[A-F0-9]{12}$/.test(values["trade-id"])) throw new Error("Specify --trade-id SCT-XXXXXXXXXXXX.");
  if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required.");
  await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 15000 });
  stage = "finding source trade and copies";
  const source = await Trade.findOne({ tradeId: values["trade-id"], tradeOrigin: "pro" }).lean();
  if (!source) throw new Error("Source pro trade not found in the configured database.");
  const trades = [source, ...await Trade.find({ sourceTradeId: source._id, tradeOrigin: "copy" }).lean()];
  const plans = [];
  for (const trade of trades) {
    currentTradeId = trade.tradeId;
    stage = "validating stored trade";
    endpoint = undefined;
    if (trade.status === "closed" && trade.exitPrice != null && trade.realizedPnl != null) {
      console.log(JSON.stringify({ tradeId: trade.tradeId, status: "already recovered" }));
      continue;
    }
    if (trade.status !== "cancelled" || trade.closedVia !== "manual" || !trade.closedAt ||
        trade.realizedPnl != null || trade.exitPrice != null || trade.feeStatus != null) {
      throw new Error(`${trade.tradeId}: requires individual review; expected an unsettled cancelled manual closure.`);
    }
    if (trade.rawOrderResponse?.exchangeMode !== getExchangeMode()) throw new Error(`${trade.tradeId}: EXCHANGE_MODE does not match the original order.`);
    const connection = await ExchangeConnection.findOne({ _id: trade.exchangeConnectionId, userId: trade.userId }).lean();
    if (!connection?.encryptedApiKey || !connection.encryptedApiSecret || !trade.exchangeOrderId) throw new Error(`${trade.tradeId}: exchange credentials/order ID unavailable.`);
    const exchange = connection.exchange as ExchangeId;
    if (exchange !== "bitget") throw new Error(`${trade.tradeId}: this recovery command currently supports Bitget only.`);
    stage = "decrypting exchange credentials";
    const credentials = decryptCredentials({ exchange, apiKey: connection.encryptedApiKey,
      apiSecret: connection.encryptedApiSecret,
      ...(connection.encryptedPassphrase ? { passphrase: connection.encryptedPassphrase } : {}) });
    const api = exchangeApi(exchange, credentials);
    const end = trade.closedAt.getTime();
    // Restrict history to the original closure, excluding subsequent trades.
    // This wrapper cannot submit an order or change an exchange position.
    const readOnly: ExchangeRequest = (method, path, params = {}) => {
      if (method !== "GET") throw new Error("Recovery only permits exchange GET requests.");
      endpoint = path;
      return api(method, path, path === "/api/v3/trade/history-orders" ? { ...params, endTime: String(end) } : params);
    };
    const symbol = futuresSymbol(exchange, trade.pair);
    stage = "reading entry order";
    let recovered: { entryFillPrice: string; exitPrice: string; orderQuantity: string; evidence: unknown } | undefined;
    try {
      const entry = await recoverBitgetEntry(readOnly, symbol, trade.exchangeOrderId, trade.exchangeClientOrderId, trade.createdAt, trade.closedAt);
      if (entry.pending || !entry.filled || !new D(entry.price || "0").gt(0)) throw new Error(`${trade.tradeId}: a completed entry fill could not be verified.`);
      stage = "reading exit history";
      const exit = await readConfirmedExit(exchange, readOnly, symbol, entry, trade.direction as "buy" | "sell");
      if (exit) recovered = { entryFillPrice: entry.price, exitPrice: exit.exitPrice, orderQuantity: exit.orderQuantity, evidence: { source: "bitget-uta-order-history" } };
    } catch (error) {
      if (!(error instanceof TradeRiskError) || error.code !== "ORDER_REVIEW_REQUIRED") throw error;
      console.log(`${trade.tradeId}: order records unavailable; checking actual executions by exchange order ID.`);
    }
    if (!recovered) {
      stage = "reading execution history";
      recovered = await recoverBitgetFills(readOnly, { orderId: trade.exchangeOrderId, clientOrderId: trade.exchangeClientOrderId ?? null,
        symbol, direction: trade.direction as "buy" | "sell", requestedQuantity: trade.sizing?.orderQuantity ?? trade.quantity, closedAt: trade.closedAt });
    }
    const quantity = new D(recovered.orderQuantity).mul(trade.sizing?.exchangeInstrumentRules.contractSize ?? "1").toFixed();
    const pnl = new D(recovered.exitPrice).minus(recovered.entryFillPrice).mul(quantity).mul(trade.direction === "buy" ? 1 : -1).toFixed(6);
    const plan = { trade, entryFillPrice: recovered.entryFillPrice, exitPrice: recovered.exitPrice, quantity,
      orderQuantity: recovered.orderQuantity, evidence: recovered.evidence };
    plans.push(plan);
    console.log(JSON.stringify({ tradeId: trade.tradeId, from: trade.status, to: "closed", entryFillPrice: plan.entryFillPrice,
      exitPrice: plan.exitPrice, quantity, realizedPnl: pnl, closedAt: trade.closedAt, evidence: plan.evidence }));
  }
  if (!values.apply) {
    console.log("Preview only. No database records or exchange positions changed. Add --apply to persist these corrections using normal profit sharing.");
    return;
  }
  // Validate every account before beginning writes. Re-running skips completed repairs.
  for (const plan of plans) {
    currentTradeId = plan.trade.tradeId;
    stage = "saving recovered closure";
    endpoint = undefined;
    const updated = await Trade.updateOne({ _id: plan.trade._id, status: "cancelled", closedVia: "manual",
      updatedAt: plan.trade.updatedAt, realizedPnl: null, exitPrice: null, feeStatus: null },
    { $set: { entryFillPrice: plan.entryFillPrice, entryFilledQuantity: plan.orderQuantity, quantity: plan.quantity,
      rawStatusResponse: { ...(plan.trade.rawStatusResponse ?? {}), recovery: { evidence: plan.evidence, recoveredAt: new Date() } } } });
    if (updated.matchedCount !== 1) throw new Error(`${plan.trade.tradeId}: changed during preview; rerun recovery.`);
    await processTradeClose(String(plan.trade._id), plan.exitPrice, "manual");
    console.log(`${plan.trade.tradeId}: recovered (including normal copy fee accounting).`);
  }
}

try { await main(); }
catch (error) {
  // Never dump transport errors: they can contain signed request headers.
  console.error(JSON.stringify({ tradeId: currentTradeId, stage, endpoint, error: recoveryFailure(error) }, null, 2));
  process.exitCode = 1;
} finally { await mongoose.disconnect(); }
