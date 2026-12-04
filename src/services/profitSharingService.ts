import { accrueProEarning } from "./proFinanceService.js";
import { D } from "./tradeRiskService.js";
import { settlementAmount } from "../helpers/settlement.js";
import User from "../models/userModel.js";
import { profitSplit } from "../helpers/usdt.js";
import mongoose from "mongoose";
import { Trade } from "../models/tradeModel.js";
import {
  PROFIT_SHARE_WITHDRAWAL_THRESHOLD,
} from "../constants.js";
import { queueTradeEmail } from "./emailService.js";

export interface TradeCloseResult {
  tradeId: string;
  realizedPnl: string;
  platformFee: string;
  feeStatus: "pending" | "processing" | "collected" | "failed" | "waived";
  tradeResult: "profit" | "loss" | "breakeven";
}

function calculateRealizedPnl(
  direction: "buy" | "sell",
  entryFillPrice: string,
  exitPrice: string,
  quantity: string,
): InstanceType<typeof D> {
  const entry = new D(entryFillPrice), exit = new D(exitPrice), qty = new D(quantity);
  if (![entry, exit, qty].every(value => value.isFinite() && value.gt(0))) {
    throw new Error("Actual positive entry/exit prices and filled quantity are required to record trade P&L.");
  }
  return (direction === "buy" ? exit.minus(entry) : entry.minus(exit)).mul(qty);
}

function classifyResult(pnl: InstanceType<typeof D>): "profit" | "loss" | "breakeven" {
  return pnl.gt(0) ? "profit" : pnl.lt(0) ? "loss" : "breakeven";
}

/**
 * Persists the close exactly once. Profitable copy-trade fees remain pending
 * until the user's accrued 20% share reaches the collection threshold and the
 * user pays their dashboard settlement invoice.
 */
export async function processTradeClose(
  tradeId: string,
  exitPrice: string,
  closedVia: "tp" | "sl" | "manual",
): Promise<TradeCloseResult> {
  const trade = await Trade.findById(tradeId).lean();
  if (!trade) throw new Error(`[profitSharingService] Trade ${tradeId} not found.`);

  if (trade.status === "closed") {
    return {
      tradeId,
      realizedPnl: trade.realizedPnl || "0",
      platformFee: trade.platformFee || "0",
      feeStatus: (trade.feeStatus as TradeCloseResult["feeStatus"]) || "waived",
      tradeResult: trade.tradeResult || "breakeven",
    };
  }

  if (Number(trade.entryFilledQuantity || 0) > 0 && !(Number(trade.entryFillPrice) > 0)) {
    throw new Error("Actual entry fill price is missing. Keep this trade under reconciliation instead of using the requested entry price.");
  }
  const pnl = calculateRealizedPnl(
    trade.direction as "buy" | "sell",
    trade.entryFillPrice || trade.entryPrice,
    exitPrice,
    trade.quantity,
  );
  const tradeResult = classifyResult(pnl);
  const feeApplies = trade.tradeOrigin === "copy" && tradeResult === "profit";
  const split = feeApplies ? profitSplit(pnl.toFixed(6)) : profitSplit("0");
  const platformFee = split.platformFee;
  const feeStatus = feeApplies ? "pending" : "waived";

  const closed = await mongoose.connection.transaction(async session => {
    const result = await Trade.findOneAndUpdate(
      { _id: tradeId, status: { $ne: "closed" } },
      {
        $set: {
          status: "closed",
          exitPrice,
          closedVia,
          closedAt: trade.closedAt || new Date(),
          realizedPnl: pnl.toFixed(6),
          platformFee,
          feeStatus,
          tradeResult,
          wsMonitoringActive: false,
          monitoringStatus: "disconnected",
          monitoringError: null,
        },
      },
      { new: true, session },
    ).lean();
    if (result && feeApplies) {
      const amount = settlementAmount(split.platformFee);
      const updated = await User.updateOne({ _id: result.userId, settlementOwed: { $gte: settlementAmount("0") } },
        { $inc: { settlementOwed: amount } }, { session });
      if (updated.matchedCount !== 1) throw new Error("Settlement balance unavailable.");
      await accrueProEarning(result, session);
    }
    return result;
  });

  if (!closed) {
    const current = await Trade.findById(tradeId).lean();
    if (!current) throw new Error(`[profitSharingService] Trade ${tradeId} disappeared.`);
    return {
      tradeId,
      realizedPnl: current.realizedPnl || "0",
      platformFee: current.platformFee || "0",
      feeStatus: (current.feeStatus as TradeCloseResult["feeStatus"]) || "waived",
      tradeResult: current.tradeResult || "breakeven",
    };
  }

  queueTradeEmail(closed.userId, "closed", {
    pair: closed.pair,
    direction: closed.direction,
    quantity: closed.quantity,
    entryPrice: closed.entryFillPrice || closed.entryPrice,
    exitPrice: closed.exitPrice ?? null,
    realizedPnl: closed.realizedPnl ?? null,
    tradeResult: closed.tradeResult ?? null,
  });

  if (feeApplies) {
    // Pending fee status is enough for the invoice worker to recover after a crash.
    const { retrySettlementForUser } = await import("./settlementPaymentService.js");
    await retrySettlementForUser(closed.userId).catch((error: unknown) => console.error(
      "[Settlement] Invoice task unavailable", String(closed.userId),
      error instanceof Error ? error.message : "Unknown error",
    ));
  }
  return {
    tradeId,
    realizedPnl: pnl.toFixed(6),
    platformFee,
    feeStatus,
    tradeResult,
  };
}

export interface ProfitShareSummary {
  pendingAmount: string;
  threshold: string;
  withdrawalRequired: boolean;
  processing: boolean;
  settlementRequired: boolean;
}

async function restoreMissingSettlementBalance(userId: mongoose.Types.ObjectId) {
  await mongoose.connection.transaction(async session => {
    if (!await User.exists({ _id: userId, settlementOwed: { $exists: false } }).session(session)) return;
    const unpaid = await Trade.find({ userId, tradeOrigin: "copy", feeStatus: { $in: ["pending", "processing", "failed"] } })
      .select("platformFee").session(session).lean();
    const amount = unpaid.reduce((sum, trade) => sum.plus(trade.platformFee || "0"), new D(0)).toFixed(6);
    await User.updateOne({ _id: userId, settlementOwed: { $exists: false } }, { $set: { settlementOwed: settlementAmount(amount) } }, { session });
  });
}

export async function getProfitShareSummary(
  userId: mongoose.Types.ObjectId,
): Promise<ProfitShareSummary> {
  let user = await User.findById(userId).select("settlementOwed").lean();
  if (user && user.settlementOwed === undefined) {
    await restoreMissingSettlementBalance(userId);
    user = await User.findById(userId).select("settlementOwed").lean();
  }
  const processing = await Trade.exists({ userId, tradeOrigin: "copy", feeStatus: "processing" });
  if (!user || !new D(String(user.settlementOwed)).isFinite() || new D(String(user.settlementOwed)).lt(0)) {
    throw new Error("Settlement balance unavailable.");
  }
  const required = new D(String(user.settlementOwed)).gte(PROFIT_SHARE_WITHDRAWAL_THRESHOLD);
  return {
    pendingAmount: new D(String(user.settlementOwed)).toFixed(6),
    threshold: PROFIT_SHARE_WITHDRAWAL_THRESHOLD.toFixed(2),
    withdrawalRequired: required || Boolean(processing),
    settlementRequired: required || Boolean(processing),
    processing: Boolean(processing),
  };
}
