import { ProtectionFailure, recordProtectionFailure } from "../services/tradeProtectionService.js";
import { D, TradeRiskError, validateAmendmentRisk } from "../services/tradeRiskService.js";
import { Request, Response } from "express";
import mongoose from "mongoose";
import AuditLog from "../models/auditLogModel.js";
import { Signal } from "../models/signalModel.js";
import { Trade } from "../models/tradeModel.js";
import { ExchangeConnection } from "../models/exchangeConnectionModel.js";
import {
  amendTradeOrder,
  closeTradeOrder,
  getOrderStatus,
  resolveExchangeOrderId,
} from "../services/tradeService.js";
import { decryptCredentials } from "../services/exchangeConnectionService.js";
import { getTradeMonitorService } from "../services/tradeMonitorService.js";
import { ExchangeId } from "../types/index.js";
import { queueCopiedTradeUpdate, triggerCopiedTradeClosures } from "../services/copiedTradeUpdateService.js";
import { withCurrentMarketPrices } from "../services/tradeMarketPriceService.js";
import { processTradeClose } from "../services/profitSharingService.js";
import { unfilledTradeFilter } from "../services/tradeFillService.js";

export const getProTrades = async (req: Request, res: Response) => {
  try {
    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
    const requestedStatus = String(req.query.status || "all");
    const filter: Record<string, unknown> = { userId: req.user, tradeOrigin: "pro" };
    if (requestedStatus === "active") filter.status = { $in: ["pending", "filled"] };
    else if (requestedStatus === "history") filter.status = { $in: ["closed", "cancelled", "failed"] };
    else if (requestedStatus !== "all") filter.status = requestedStatus;
    const [trades, total] = await Promise.all([
      Trade.find(filter)
        .populate("signalId", "notes")
        .populate("exchangeConnectionId", "exchange label")
        .sort({ createdAt: -1 })
        .limit(limit)
        .skip((page - 1) * limit)
        .lean(),
      Trade.countDocuments(filter),
    ]);

    const tradeIds = trades.map((trade) => trade._id);
    const copyStats = await Trade.aggregate<{
      _id: mongoose.Types.ObjectId;
      total: number;
      active: number;
      profitable: number;
      copiedVolume: number;
      copierRealizedPnl: number;
      settlementAmount: number;
      proTraderShare: number;
      creditedProTraderShare: number;
    }>([
      { $match: { tradeOrigin: "copy", sourceTradeId: { $in: tradeIds } } },
      {
        $group: {
          _id: "$sourceTradeId",
          total: { $sum: 1 },
          active: { $sum: { $cond: [{ $in: ["$status", ["pending", "filled"]] }, 1, 0] } },
          profitable: { $sum: { $cond: [{ $eq: ["$tradeResult", "profit"] }, 1, 0] } },
          copiedVolume: { $sum: { $convert: { input: "$quantity", to: "double", onError: 0, onNull: 0 } } },
          copierRealizedPnl: { $sum: { $convert: { input: "$realizedPnl", to: "double", onError: 0, onNull: 0 } } },
          settlementAmount: { $sum: { $convert: { input: "$platformFee", to: "double", onError: 0, onNull: 0 } } },
          proTraderShare: { $sum: { $convert: { input: "$proTraderShare", to: "double", onError: 0, onNull: 0 } } },
          creditedProTraderShare: {
            $sum: {
              $cond: [
                { $eq: ["$proTraderCreditStatus", "credited"] },
                { $convert: { input: "$proTraderShare", to: "double", onError: 0, onNull: 0 } },
                0,
              ],
            },
          },
        },
      },
    ]);
    const statsByTrade = new Map(copyStats.map((item) => [String(item._id), item]));

    return res.status(200).json({
      success: true,
      message: "Trades retrieved successfully",
      trades: await withCurrentMarketPrices(trades.map((trade) => ({
        ...trade,
        copyStats: statsByTrade.get(String(trade._id)) ?? {
          total: 0,
          active: 0,
          profitable: 0,
          copiedVolume: 0,
          copierRealizedPnl: 0,
          settlementAmount: 0,
          proTraderShare: 0,
          creditedProTraderShare: 0,
        },
      }))),
      page,
      limit,
      pageSize: trades.length,
      pages: Math.max(Math.ceil(total / limit), 1),
    });
  } catch (error) {
    console.error("Error fetching pro trades:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch trades",
    });
  }
};

export const getProTradeCopiers = async (req: Request, res: Response) => {
  try {
    const { tradeId } = req.params;
    if (!mongoose.isValidObjectId(tradeId)) {
      return res.status(400).json({ success: false, message: "Invalid trade ID." });
    }
    const source = await Trade.findOne({
      _id: tradeId,
      userId: req.user,
      tradeOrigin: "pro",
    }).select("_id pair status tradeResult").lean();
    if (!source) return res.status(404).json({ success: false, message: "Pro trade not found." });

    const copies = await Trade.find({ sourceTradeId: source._id, tradeOrigin: "copy" })
      .select("userId status tradeResult quantity entryFillPrice entryPrice exitPrice realizedPnl platformFee proTraderShare proTraderCreditStatus closedAt")
      .populate("userId", "firstName lastName traderID profilePhoto")
      .sort({ createdAt: 1 })
      .lean();
    return res.status(200).json({
      success: true,
      trade: source,
      copiers: copies,
      totals: {
        count: copies.length,
        profitable: copies.filter((copy) => copy.tradeResult === "profit").length,
        copierRealizedPnl: copies.reduce((sum, copy) => sum + Number(copy.realizedPnl || 0), 0).toFixed(6),
        settlementAmount: copies.reduce((sum, copy) => sum + Number(copy.platformFee || 0), 0).toFixed(6),
        proTraderShare: copies.reduce((sum, copy) => sum + Number(copy.proTraderShare || 0), 0).toFixed(6),
        creditedProTraderShare: copies.reduce(
          (sum, copy) => sum + (copy.proTraderCreditStatus === "credited" ? Number(copy.proTraderShare || 0) : 0),
          0,
        ).toFixed(6),
      },
    });
  } catch (error) {
    console.error("Error fetching pro trade copiers:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch copied-trade outcomes." });
  }
};

export const updateProTrade = async (req: Request, res: Response) => {
  try {
    const { tradeId } = req.params;
    const trade = await Trade.findOne({
      _id: tradeId,
      userId: req.user,
      tradeOrigin: "pro",
      status: { $in: ["pending", "filled"] },
    });

    if (!trade) {
      return res.status(404).json({
        success: false,
        message: "Active pro trade not found.",
      });
    }

    const connection = await ExchangeConnection.findOne({
      _id: trade.exchangeConnectionId,
      userId: req.user,
      isActive: true,
    }).lean();
    if (!connection?.encryptedApiKey || !connection.encryptedApiSecret) {
      return res.status(409).json({
        success: false,
        message: "The exchange connection for this trade is unavailable.",
      });
    }
    if (!trade.exchangeOrderId) {
      return res.status(409).json({
        success: false,
        message: "This trade has no exchange order to amend.",
      });
    }

    const credentials = decryptCredentials({
      exchange: connection.exchange as ExchangeId,
      apiKey: connection.encryptedApiKey,
      apiSecret: connection.encryptedApiSecret,
      ...(connection.encryptedPassphrase
        ? { passphrase: connection.encryptedPassphrase }
        : {}),
    });
    const live = await getOrderStatus(
      connection.exchange as ExchangeId,
      credentials,
      trade.pair,
      trade.exchangeOrderId,
    );
    if (!["pending", "filled"].includes(live.status)) {
      return res.status(409).json({
        success: false,
        message: `The exchange reports this order as ${live.status}; it can no longer be edited.`,
      });
    }

    const raw = live.raw as any;
    const partiallyFilled =
      Number(raw?.executedQty ?? 0) > 0 ||
      raw?.result?.list?.[0]?.orderStatus === "PartiallyFilled" ||
      raw?.data?.[0]?.state === "partially_filled" ||
      raw?.data?.orderStatus === "partially_filled" ||
      Number(raw?.data?.cumExecQty ?? 0) > 0 ||
      raw?.data?.status === "partial_fill";
    const entryLocked =
      live.status === "filled" || trade.status === "filled" || partiallyFilled ||
      !!trade.entryFillPrice || Number(trade.entryFilledQuantity ?? 0) > 0;

    const requestedEntry = String(req.body.entryPrice ?? trade.entryPrice);
    const requestedTp = String(req.body.tp ?? trade.tp);
    const requestedSl = String(req.body.sl ?? trade.sl);
    const values = [requestedEntry, requestedTp, requestedSl].map(Number);
    if (values.some((value) => !Number.isFinite(value) || value <= 0)) {
      return res.status(400).json({
        success: false,
        message: "Entry, take-profit, and stop-loss must be positive numbers.",
      });
    }
    if (entryLocked && !new D(requestedEntry).eq(trade.entryPrice)) {
      return res.status(409).json({
        success: false,
        message: "Entry price cannot be changed after the order starts filling.",
      });
    }

    const liveFillPrice = Number(live.filledPrice) > 0 ? live.filledPrice : null;
    const effectiveEntry = Number(
      entryLocked ? liveFillPrice || trade.entryFillPrice || trade.entryPrice : requestedEntry,
    );
    const takeProfit = Number(requestedTp);
    const stopLoss = Number(requestedSl);
    const validLevels =
      trade.direction === "buy"
        ? stopLoss < effectiveEntry && effectiveEntry < takeProfit
        : takeProfit < effectiveEntry && effectiveEntry < stopLoss;
    if (!validLevels) {
      return res.status(422).json({
        success: false,
        message:
          trade.direction === "buy"
            ? "A long trade requires stop loss < entry < take profit."
            : "A short trade requires take profit < entry < stop loss.",
      });
    }

    const entryChanged = !new D(requestedEntry).eq(trade.entryPrice);
    const tpChanged = !new D(requestedTp).eq(trade.tp);
    const slChanged = !new D(requestedSl).eq(trade.sl);
    if (!entryChanged && !tpChanged && !slChanged) {
      return res.status(200).json({
        success: true,
        message: "Trade parameters are unchanged.",
        trade: {
          ...trade.toObject(),
          exchangeConnectionId: {
            _id: connection._id,
            exchange: connection.exchange,
            label: connection.label,
          },
          entryEditable: !entryLocked,
        },
      });
    }
    const sizing = validateAmendmentRisk(trade, String(entryLocked ? effectiveEntry : requestedEntry), requestedTp, requestedSl);
    const amended = await amendTradeOrder(connection.exchange as ExchangeId, {
      credentials,
      sizing, marginMode: trade.marginMode || (connection.exchange === "okx" ? "isolated" : "crossed"),
      ...(trade.exchangeClientOrderId ? { clientOrderId: trade.exchangeClientOrderId } : {}),
      pair: trade.pair,
      direction: trade.direction as "buy" | "sell",
      quantity: trade.quantity,
      entryPrice: requestedEntry,
      tp: requestedTp,
      sl: requestedSl,
      orderId: trade.exchangeOrderId,
      status: entryLocked ? "filled" : "pending",
      entryChanged,
      protectionChanged: tpChanged || slChanged,
      protectionOrderIds: trade.exchangeProtectionOrderIds,
      ...(trade.exchangeProtectionOrderTransport !== undefined
        ? { protectionTransport: trade.exchangeProtectionOrderTransport }
        : {}),
    });

    trade.sizing = sizing;
    trade.entryPrice = amended.entryPrice;
    trade.tp = amended.tp;
    trade.sl = amended.sl;
    if (amended.orderId) trade.exchangeOrderId = amended.orderId;
    if (live.status === "filled") trade.status = "filled";
    if (entryLocked && liveFillPrice) trade.entryFillPrice = liveFillPrice;
    if (amended.protectionOrderIds) {
      trade.exchangeProtectionOrderIds = amended.protectionOrderIds;
      trade.exchangeProtectionOrderTransport = amended.protectionTransport ?? "algo";
    }
    trade.rawStatusResponse = {
      status: live.raw,
      lastAmendment: amended.raw,
      amendedAt: new Date().toISOString(),
    };
    await trade.save();
    await Signal.updateOne(
      { _id: trade.signalId },
      { $set: { entry: trade.entryPrice, tp: trade.tp, sl: trade.sl } },
    );

    if (tpChanged || slChanged) {
      queueCopiedTradeUpdate(String(trade._id), { tp: trade.tp, sl: trade.sl });
    }

    const monitor = getTradeMonitorService();
    await monitor.startMonitoring(String(trade._id));
    monitor.emit("tradeUpdate", {
      tradeId: String(trade._id),
      exchangeOrderId: trade.exchangeOrderId,
      status: trade.status,
      entryPrice: trade.entryPrice,
      tp: trade.tp,
      sl: trade.sl,
      timestamp: new Date(),
    });

    await AuditLog.create({
      userId: req.user,
      action: "Pro Trade Parameters Updated",
      details: {
        tradeId: trade._id,
        entryPrice: trade.entryPrice,
        tp: trade.tp,
        sl: trade.sl,
        entryLocked,
        exchange: connection.exchange,
      },
      targetId: trade._id,
      targetType: "Trade",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });

    return res.status(200).json({
      success: true,
      message: "Trade parameters updated successfully. Copied positions are syncing in the background.",
      trade: {
        ...trade.toObject(),
        exchangeConnectionId: {
          _id: connection._id,
          exchange: connection.exchange,
          label: connection.label,
        },
        entryEditable: !entryLocked,
      },
    });
  } catch (error) {
    if (error instanceof ProtectionFailure) await recordProtectionFailure(String(req.params.tradeId), error);
    return res.status(error instanceof TradeRiskError && !(error instanceof ProtectionFailure) ? 422 : 502).json({
      success: false, code: error instanceof TradeRiskError ? error.code : "AMENDMENT_FAILED",
      message: error instanceof TradeRiskError ? error.message : "Failed to update trade parameters.",
    });
  }
};

export const closeProTrade = async (req: Request, res: Response) => {
  try {
    const { tradeId } = req.params;
    const trade = await Trade.findOne({
      _id: tradeId,
      userId: req.user,
      tradeOrigin: "pro",
      status: { $in: ["pending", "filled"] },
    });
    if (!trade) {
      return res.status(404).json({ success: false, message: "Active pro trade not found." });
    }
    const connection = await ExchangeConnection.findOne({
      _id: trade.exchangeConnectionId,
      userId: req.user,
      isActive: true,
    }).lean();
    if (!connection?.encryptedApiKey || !connection.encryptedApiSecret) {
      return res.status(409).json({ success: false, message: "The exchange connection for this trade is unavailable." });
    }
    const exchange = connection.exchange as ExchangeId;
    const credentials = decryptCredentials({
      exchange,
      apiKey: connection.encryptedApiKey,
      apiSecret: connection.encryptedApiSecret,
      ...(connection.encryptedPassphrase ? { passphrase: connection.encryptedPassphrase } : {}),
    });
    if (!trade.exchangeOrderId) {
      try {
        trade.exchangeOrderId = await resolveExchangeOrderId(exchange, credentials, trade.pair, trade.exchangeClientOrderId);
        await trade.save();
      } catch (error) {
        if (!(error instanceof TradeRiskError)) throw error;
        return res.status(409).json({ success: false, code: error.code, message: error.message });
      }
    }
    // The close helper checks actual fills and exposure. A cancelled remainder
    // can still have a filled position that must be closed and receive P&L.
    const result = await closeTradeOrder(exchange, {
      tradeId: String(trade._id), createdAt: trade.createdAt,
      credentials,
      pair: trade.pair,
      direction: trade.direction as "buy" | "sell",
      quantity: trade.quantity,
      orderId: trade.exchangeOrderId,
      status: trade.status as "pending" | "filled",
      ...(trade.sizing ? { sizing: trade.sizing } : {}),
    });

    const monitor = getTradeMonitorService();
    if (result.status === "cancelled") {
      const cancelled = await Trade.updateOne({ _id: trade._id, ...unfilledTradeFilter }, { $set: {
        status: "cancelled", closedAt: new Date(), closedVia: "manual", wsMonitoringActive: false, monitoringStatus: "disconnected",
      } });
      if (!cancelled.matchedCount) throw new TradeRiskError("ORDER_REVIEW_REQUIRED", "A fill was recorded during cancellation. The trade remains under reconciliation.");
    } else {
      await Trade.updateOne({ _id: trade._id }, { $set: { ...(result.closedQuantity ? { quantity: result.closedQuantity } : {}), ...(result.entryFillPrice ? { entryFillPrice: result.entryFillPrice } : {}) } });
      await processTradeClose(String(trade._id), result.exitPrice!, "manual");
    }
    await monitor.stopMonitoring(String(trade._id));

    // Deliberately do not await copy closures. The pro close has succeeded and the propagation has been triggered.
    triggerCopiedTradeClosures(String(trade._id));
    const updated = await Trade.findById(trade._id)
      .populate("exchangeConnectionId", "exchange label")
      .lean();
    monitor.emit("tradeUpdate", { tradeId: String(trade._id), status: result.status,
      realizedPnl: updated?.realizedPnl, tradeResult: updated?.tradeResult,
      exitPrice: updated?.exitPrice, closedVia: updated?.closedVia, closedAt: updated?.closedAt, timestamp: new Date() });
    await AuditLog.create({
      userId: req.user,
      action: "Pro Trade Closed Manually",
      details: { tradeId: trade._id, exchange, copyCloseTriggered: true },
      targetId: trade._id,
      targetType: "Trade",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });
    return res.status(200).json({
      success: true,
      message: result.status === "closed"
        ? "Trade closed. Copied trades are being closed in the background."
        : "Pending trade cancelled. Copied trades are being closed in the background.",
      trade: updated,
    });
  } catch (error) {
    return res.status(502).json({ success: false, code: error instanceof TradeRiskError ? error.code : "CLOSE_FAILED", message: error instanceof TradeRiskError ? error.message : "Failed to close pro trade." });
  }
};

export const createSignal = async (req: Request, res: Response) => {
  try {
    const { pair, tp, notes, sl, direction, entry } = req.body;

    const traderId = req.user;

    // Validate required fields
    if (!pair || !tp || !sl || !direction || !entry) {
      return res.status(400).json({
        success: false,
        message: "All fields are required",
      });
    }

    const newSignal = await Signal.create({
      pair,
      tp,
      sl,
      entry,
      direction,
      notes,
      trader: traderId,
    });

    await AuditLog.create({
      userId: req.user,
      action: "New Trade Signal Created",
      details: {
        signalId: newSignal._id,
        pair,
        tp,
        sl,
        entry,
        direction,
      },
      targetId: newSignal._id,
      targetType: "Signal Creation",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });

    return res.status(201).json({
      success: true,
      message: "Signal created successfully",
      signal: newSignal,
    });
  } catch (error) {
    console.error("Error creating signal:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
};

export const deleteSignal = async (req: Request, res: Response) => {
  try {
    const { signalId } = req.params;
    const signal = await Signal.findOneAndDelete({
      _id: signalId,
      trader: req.user,
    });

    if (!signal) {
      return res.status(404).json({
        success: false,
        message: "Signal not found for this trader",
      });
    }

    await AuditLog.create({
      userId: req.user,
      action: "Trade Signal Deleted",
      details: { signalId },
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });

    return res.status(200).json({
      success: true,
      message: "Signal deleted successfully",
    });
  } catch (error) {
    console.error("Error deleting signal:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
};

export const updateSignal = async (req: Request, res: Response) => {
  try {
    const { signalId } = req.params;
    const { pair, tp, notes, sl, direction, entry } = req.body;

    const signal = await Signal.findOne({ _id: signalId, trader: req.user });

    if (!signal) {
      return res.status(404).json({
        success: false,
        message: "Signal not found for this trader",
      });
    }

    if (signal.status === "expired") {
      return res.status(400).json({
        success: false,
        message: "Cannot update an expired signal",
      });
    }

    const updatedSignal = await Signal.findOneAndUpdate(
      { _id: signalId, trader: req.user },
      { pair, tp, notes, sl, direction, entry },
      { new: true },
    );

    if (!updatedSignal) {
      return res.status(404).json({
        success: false,
        message: "Signal not found",
      });
    }

    await AuditLog.create({
      userId: req.user,
      action: "Trade Signal Updated",
      details: {
        signalId,
        pair,
        tp,
        notes,
        sl,
        direction,
        entry,
      },
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });

    return res.status(200).json({
      success: true,
      message: "Signal updated successfully",
      signal: updatedSignal,
    });
  } catch (error) {
    console.error("Error updating signal:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
};

export const getAllSignals = async (req: Request, res: Response) => {
  try {
    const { page = 1 } = req.query;

    const limit = 10;
    const currentPage = Number(page);
    const skip = (currentPage - 1) * limit;

    const signals = await Signal.find({ trader: req.user })
      .sort({ createdAt: -1 })
      .limit(limit)
      .skip(skip);

    return res.status(200).json({
      success: true,
      message: "Signals retrieved successfully",
      signals,
      page: currentPage,
      limit,
      pageSize: signals.length,
      pages: Math.ceil((await Signal.countDocuments({ trader: req.user })) / limit),
    });
  } catch (error) {
    console.error("Error fetching signals:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
};

