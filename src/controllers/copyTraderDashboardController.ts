import { Request, Response } from "express";
import { Trade } from "../models/tradeModel.js";
import { PUBLIC_TRADER_FIELDS } from "../models/userModel.js";
import { Transaction } from "../models/transactionModel.js";
import mongoose from "mongoose";
import { withCurrentMarketPrices } from "../services/tradeMarketPriceService.js";
import { formatUsdt } from "../helpers/usdt.js";
import { ensureSettlement, verifySettlement, settlementWallet } from "../services/settlementPaymentService.js";
import {
  getProfitShareSummary,
} from "../services/profitSharingService.js";

export async function getActiveProTrades(req: Request, res: Response) {
  try {
    const userId = req.user as mongoose.Types.ObjectId;
    const trades = await Trade.find({
      tradeOrigin: "pro",
      status: { $in: ["pending", "filled"] },
    })
      .populate("userId", PUBLIC_TRADER_FIELDS)
      .populate("exchangeConnectionId", "exchange label")
      .sort({ createdAt: -1 })
      .lean();

    const sourceIds = trades.map((trade) => trade._id);
    const [myCopies, copierCounts] = await Promise.all([
      Trade.find({
        userId,
        tradeOrigin: "copy",
        sourceTradeId: { $in: sourceIds },
      })
        .select("sourceTradeId status tradeResult")
        .lean(),
      Trade.aggregate<{ _id: mongoose.Types.ObjectId; count: number }>([
        {
          $match: {
            tradeOrigin: "copy",
            sourceTradeId: { $in: sourceIds },
          },
        },
        { $group: { _id: "$sourceTradeId", count: { $sum: 1 } } },
      ]),
    ]);

    const myCopyBySource = new Map(
      myCopies.map((trade) => [String(trade.sourceTradeId), trade]),
    );
    const countBySource = new Map(
      copierCounts.map((entry) => [String(entry._id), entry.count]),
    );

    return res.status(200).json({
      success: true,
      trades: await withCurrentMarketPrices(trades.map((trade) => ({
        ...trade,
        copiers: countBySource.get(String(trade._id)) ?? 0,
        myTrade: myCopyBySource.get(String(trade._id)) ?? null,
      }))),
    });
  } catch (err) {
    console.error("[getActiveProTrades]", err);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch active pro trades.",
    });
  }
}

export async function getProTradeById(req: Request, res: Response) {
  try {
    const { tradeId } = req.params;
    if (!mongoose.isValidObjectId(tradeId)) {
      return res.status(400).json({ success: false, message: "Invalid trade ID." });
    }

    const trade = await Trade.findOne({
      _id: tradeId,
      tradeOrigin: "pro",
      status: { $in: ["pending", "filled"] },
    })
      .populate("userId", PUBLIC_TRADER_FIELDS)
      .populate("exchangeConnectionId", "exchange label")
      .lean();

    if (!trade) {
      return res.status(404).json({ success: false, message: "Active pro trade not found." });
    }

    const [pricedTrade] = await withCurrentMarketPrices([trade]);
    return res.status(200).json({ success: true, trade: pricedTrade });
  } catch (err) {
    console.error("[getProTradeById]", err);
    return res.status(500).json({ success: false, message: "Failed to fetch trade." });
  }
}

async function profitSharePayload(userId: mongoose.Types.ObjectId) {
  const settlement = await ensureSettlement(userId);
  return {
    ...await getProfitShareSummary(userId),
    settlement: settlement ? { ...settlement, amount: formatUsdt(settlement.units), destinationAddress: settlement.address } : null,
    paymentInstructions: {
      destinationAddress: settlement?.address || settlementWallet(),
      asset: "USDT",
      network: "TRON (TRC-20)",
      amount: settlement ? formatUsdt(settlement.units) : null,
      memo: settlement?.memo || null,
    },
  };
}

export async function getProfitShare(req: Request, res: Response) {
  try {
    return res.json({ success: true, profitShare: await profitSharePayload(req.user as mongoose.Types.ObjectId) });
  } catch {
    return res.status(503).json({ success: false, message: "Settlement details are temporarily unavailable. Please try again." });
  }
}

export async function getSettlementHistory(req: Request, res: Response) {
  try {
    const page = Math.max(1, Math.min(10000, Number.parseInt(String(req.query.page || 1), 10) || 1));
    const limit = 20;
    const filter = { userId: req.user, type: "settlement", settlementRecordKind: { $ne: "payment" } };
    const [invoices, total] = await Promise.all([
      Transaction.find(filter)
        .select("units status address memo transactionId createdAt completedAt")
        .sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      Transaction.countDocuments(filter),
    ]);
    return res.json({
      success: true,
      settlements: invoices.map(invoice => ({
        _id: invoice._id,
        amount: formatUsdt(invoice.units),
        status: invoice.status,
        destinationAddress: invoice.address,
        memo: invoice.memo,
        transactionId: invoice.transactionId,
        createdAt: invoice.createdAt,
        completedAt: invoice.completedAt,
      })),
      pagination: { total, page, limit, pages: Math.max(1, Math.ceil(total / limit)) },
    });
  } catch {
    return res.status(500).json({ success: false, message: "Settlement history is temporarily unavailable. Please try again." });
  }
}

// Compatibility route creates/displays an invoice; it never debits an exchange.
export async function approveProfitShare(req: Request, res: Response) {
  return getProfitShare(req, res);
}

export async function verifyProfitShare(req: Request, res: Response) {
  try {
    const { settlementId, transactionHash } = req.body;
    if (typeof settlementId !== "string" || typeof transactionHash !== "string") {
      return res.status(400).json({ success: false, message: "Provide a settlement ID and transaction hash." });
    }
    await verifySettlement(req.user as mongoose.Types.ObjectId, settlementId, transactionHash);
    return res.json({ success: true, message: "Settlement confirmed.", profitShare: await profitSharePayload(req.user as mongoose.Types.ObjectId) });
  } catch (error) {
    const message = error instanceof Error && !('isAxiosError' in error) && !('code' in error)
      ? error.message : "Payment could not be verified. Check the hash and try again after confirmation.";
    return res.status(422).json({ success: false, message });
  }
}
