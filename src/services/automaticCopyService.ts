import { getProfitShareSummary } from "./profitSharingService.js";
import mongoose from "mongoose";
import { CopyExecution, CopyExecutionLock, CopyNotification, CopySubscription } from "../models/copySubscriptionModel.js";
import { Trade } from "../models/tradeModel.js";
import User from "../models/userModel.js";
import { ExchangeConnection } from "../models/exchangeConnectionModel.js";
import { executeTrade, type TradeOutcome } from "./tradeExecutionService.js";
import { exchangeFailureDetails } from "./exchangeApiService.js";
import { getExchangeBalance } from "./tradeService.js";
import { decryptCredentials } from "./exchangeConnectionService.js";
import { sendCopyFailureEmail } from "./emailService.js";
import { ExchangeId } from "../types/index.js";

// Wait for background reconciliation (every 60s) without retrying an entry order.
const SOURCE_PROTECTION_RECHECK_MS = 15_000;
const MAX_SOURCE_PROTECTION_RECHECKS = 6;
const EMAIL_RETRY_MS = 60_000;

class CopyFailure extends Error {}

function copyContext(job: { _id: unknown; copierId: unknown; sourceTradeId: unknown; subscriptionId: unknown; exchangeConnectionId: unknown }) {
  return { executionId: job._id, copierId: job.copierId, sourceTradeId: job.sourceTradeId,
    subscriptionId: job.subscriptionId, exchangeConnectionId: job.exchangeConnectionId };
}

export async function refreshConnectionBalance(connectionId: mongoose.Types.ObjectId, userId: mongoose.Types.ObjectId) {
  const connection = await ExchangeConnection.findOne({ _id: connectionId, userId, isActive: true }).lean();
  if (!connection?.encryptedApiKey || !connection.encryptedApiSecret) throw new Error("Your selected exchange is disconnected. Reconnect it in Exchange Settings.");
  const credentials = decryptCredentials({
    exchange: connection.exchange as ExchangeId, apiKey: connection.encryptedApiKey,
    apiSecret: connection.encryptedApiSecret,
    ...(connection.encryptedPassphrase ? { passphrase: connection.encryptedPassphrase } : {}),
  });
  const result = await getExchangeBalance(connection.exchange as ExchangeId, credentials);
  const balance = Number(result.totalUsdtEquivalent);
  if (!Number.isFinite(balance) || balance < 0) throw new Error("The exchange returned an unavailable balance. Check your exchange account.");
  await ExchangeConnection.updateOne({ _id: connectionId }, { $set: { balanceUsdt: balance, balanceCheckedAt: new Date() } });
  return balance;
}

export async function enqueueAutomaticCopies(sourceTradeId: string) {
  const source = await Trade.findOne({ _id: sourceTradeId, tradeOrigin: "pro" }).lean();
  if (!source || source.copyFanoutAt || source.protectionStatus !== "confirmed") return;
  const subscriptions = await CopySubscription.find({ proTraderId: source.userId, active: true, startedAt: { $lte: source.createdAt } }).lean();
  if (subscriptions.length) await CopyExecution.bulkWrite(subscriptions.map(subscription => ({ updateOne: {
    filter: { sourceTradeId: source._id, exchangeConnectionId: subscription.exchangeConnectionId },
    update: { $setOnInsert: { sourceTradeId: source._id, subscriptionId: subscription._id, copierId: subscription.copierId, exchangeConnectionId: subscription.exchangeConnectionId, status: "queued", availableAt: new Date() } },
    upsert: true,
  } })), { ordered: false });
  await Trade.updateOne({ _id: source._id }, { $set: { copyFanoutAt: new Date() } });
}

type CopyFailureSource = { pair: string; userId: { username?: string | null } | null };
export const copyFailureFallback = "We couldn't complete the automatic copy of this trade.";

function copyFailureMessage(source: CopyFailureSource | null, reason: string | null | undefined) {
  const username = source?.userId?.username;
  const trade = `${source?.pair ? `${source.pair} trade` : "trade"} from ${username ? `@${username}` : "your pro trader"}`;
  return `We couldn't complete the automatic copy of the ${trade}.${reason ? ` ${reason}` : ""}`;
}

// Older alerts recorded the pro trader's real name in their message.
export async function getCopyFailureMessages(executionIds: mongoose.Types.ObjectId[]) {
  if (!executionIds.length) return new Map<string, string>();
  const executions = await CopyExecution.find({ _id: { $in: executionIds } }).select("sourceTradeId reason")
    .populate<{ sourceTradeId: CopyFailureSource | null }>({ path: "sourceTradeId", select: "pair userId",
      populate: { path: "userId", select: "username" } }).lean();
  return new Map(executions.map(job => [String(job._id), copyFailureMessage(job.sourceTradeId, job.reason)]));
}

async function notifyFailure(job: { _id: mongoose.Types.ObjectId; copierId: mongoose.Types.ObjectId; sourceTradeId: mongoose.Types.ObjectId }, reason: string) {
  const source = await Trade.findById(job.sourceTradeId).select("pair userId").populate<{ userId: CopyFailureSource["userId"] }>("userId", "username").lean();
  const title = `Automatic copy failed${source ? `: ${source.pair}` : ""}`;
  const message = copyFailureMessage(source, reason);
  await CopyNotification.updateOne({ executionId: job._id }, { $setOnInsert: {
    kind: "copy_failure", userId: job.copierId, title, message, emailLeaseUntil: new Date(),
  } }, { upsert: true });
  await CopyExecution.updateOne({ _id: job._id }, { $set: { failureNotifiedAt: new Date() } });
}

export async function deliverCopyFailureEmails() {
  for (let i = 0; i < 20; i++) {
    const now = new Date();
    const lease = new Date(now.getTime() + 5 * 60_000);
    const notification = await CopyNotification.findOneAndUpdate({
      kind: "copy_failure", emailSentAt: null, emailLeaseUntil: { $lte: now },
    }, { $set: { emailLeaseUntil: lease } }, { new: true, sort: { emailLeaseUntil: 1 } });
    if (!notification) break;
    const claimed = { _id: notification._id, emailLeaseUntil: lease };
    try {
      const messages = await getCopyFailureMessages(notification.executionId ? [notification.executionId] : []);
      await sendCopyFailureEmail(notification.userId, notification.title, messages.get(String(notification.executionId)) ?? copyFailureFallback);
    } catch (error) {
      console.error("[automaticCopy] email delivery failed", JSON.stringify({ executionId: notification.executionId,
        copierId: notification.userId, errorCode: (error as { code?: string } | null)?.code }));
      await CopyNotification.updateOne(claimed, { $set: {
        emailLastError: "Email delivery failed; retry scheduled.", emailLeaseUntil: new Date(Date.now() + EMAIL_RETRY_MS),
      } });
      continue;
    }
    await CopyNotification.updateOne(claimed, { $set: { emailSentAt: new Date(), emailLastError: null } });
  }
}

// Customer messages come from execution's safe messages or fixed explanations of exchange rejections.
function safeFailure(result: TradeOutcome) {
  if (result.body.code === "EXCHANGE_REJECTED") {
    const response = result.diagnostics?.exchangeFailure?.response;
    const detail = [response?.message, ...(response?.orders ?? []).map(order => order.message)].join(" ");
    if (/insufficient|not enough|available balance/i.test(detail)) return "The exchange reported insufficient funds or margin. Check your available futures balance and open positions.";
    if (/permission|unauthorized|authentication/i.test(detail)) return "The exchange rejected your API credentials or trading permissions. Check your connection in Exchange Settings.";
    if (/minimum|min.?notional|lot.?size|precision/i.test(detail)) return "The order does not meet this exchange's size or precision requirements. Review your available futures balance and exchange limits.";
  }
  return String(result.body.message || "This trade could not be copied.");
}

let running = false;
export async function drainCopyQueue(dependencies: { executeTrade?: typeof executeTrade; refreshConnectionBalance?: typeof refreshConnectionBalance } = {}) {
  if (running) return;
  running = true;
  try {
    // Recover interrupted work conservatively: never blindly repeat an exchange order.
    const interrupted = await CopyExecution.find({ status: "processing", startedAt: { $lt: new Date(Date.now() - 10 * 60_000) } }).lean();
    for (const job of interrupted) {
      const existing = await Trade.findOne({ sourceTradeId: job.sourceTradeId, exchangeConnectionId: job.exchangeConnectionId })
        .select("status protectionStatus exchangeOrderId exchangeClientOrderId protectionDiagnostics").lean();
      const confirmed = existing?.protectionStatus === "confirmed" && !["failed", "cancelled"].includes(existing.status);
      const reason = "Order confirmation was interrupted. Check your exchange order history and contact support before retrying.";
      const recovered = await CopyExecution.updateOne({ _id: job._id, status: "processing" }, { $set: {
        status: confirmed ? "completed" : "failed", reason: confirmed ? null : reason,
        failureCode: confirmed ? null : "ORDER_CONFIRMATION_INTERRUPTED", completedAt: new Date(),
      } });
      if (recovered.matchedCount && !confirmed) console.warn("[automaticCopy] failed", JSON.stringify({
        ...copyContext(job), stage: "recover_interrupted_order", reason, previousTrade: existing,
      }));
    }
    const outcomes = await Promise.allSettled(Array.from({ length: 8 }, async () => {
      for (let i = 0; i < 25; i++) {
        const job = await CopyExecution.findOneAndUpdate({ status: "queued", $or: [{ availableAt: null }, { availableAt: { $lte: new Date() } }] }, { $set: { status: "processing", startedAt: new Date() } }, { new: true, sort: { createdAt: 1 } }).lean();
        if (!job) break;
        const context = copyContext(job);
        let locked = false, retainLock = false;
        let failureCode: string | null = null;
        let stage = "check_subscription_and_source";
        let sourceContext: Record<string, unknown> | undefined;
        let executionResult: TradeOutcome | undefined;
        let previousAttempt: Record<string, unknown> | undefined;
        try {
          const subscription = await CopySubscription.findOne({ _id: job.subscriptionId, active: true }).lean();
          const source = await Trade.findById(job.sourceTradeId).select("userId pair status protectionStatus protectionCheckedAt protectionError protectionDiagnostics exchangeConnectionId exchangeOrderId createdAt").lean();
          if (!subscription || (source && subscription.startedAt > source.createdAt)) {
            const reason = "Subscription was stopped or restarted before execution.";
            await CopyExecution.updateOne({ _id: job._id }, { $set: { status: "skipped", reason, completedAt: new Date() } });
            console.info("[automaticCopy] skipped", JSON.stringify({ ...context, stage, reason }));
            continue;
          }
          if (!source) throw new CopyFailure("The pro trader's original trade is no longer available.");
          sourceContext = { proTraderId: source.userId, pair: source.pair, sourceStatus: source.status, sourceProtectionStatus: source.protectionStatus };
          stage = "check_copier_account";
          if (!await User.exists({ _id: job.copierId, role: "CopyTrader", status: "active" })) throw new CopyFailure("Your account is currently unavailable for copying. Contact support.");
          stage = "check_pro_account";
          if (!await User.exists({ _id: source.userId, role: "ProTrader", status: "active" })) throw new CopyFailure("This pro trader is currently unavailable for copying.");
          stage = "check_source_trade_status";
          if (!["pending", "filled"].includes(source.status)) throw new CopyFailure("The pro trader's position closed or its entry became inactive before your copy could be opened.");
          stage = "check_source_protection";
          if (source.protectionStatus !== "confirmed") {
            // Preserve the evidence as observed, even if monitoring later clears it.
            const snapshot = { observedAt: new Date(), sourceTradeId: source._id, pair: source.pair,
              status: source.status, protectionStatus: source.protectionStatus,
              protectionCheckedAt: source.protectionCheckedAt, protectionError: source.protectionError,
              protectionDiagnostics: source.protectionDiagnostics, exchangeConnectionId: source.exchangeConnectionId,
              exchangeOrderId: source.exchangeOrderId };
            const checks = job.sourceProtectionChecks ?? 0;
            const waiting = ["pending", "review"].includes(source.protectionStatus ?? "") && checks < MAX_SOURCE_PROTECTION_RECHECKS;
            await CopyExecution.updateOne({ _id: job._id, status: "processing" }, { $set: {
              sourceProtectionSnapshot: snapshot,
              ...(waiting ? { status: "queued", startedAt: null, availableAt: new Date(Date.now() + SOURCE_PROTECTION_RECHECK_MS),
                sourceProtectionChecks: checks + 1 } : {}),
            } });
            if (waiting) {
              console.warn("[automaticCopy] deferred", JSON.stringify({ ...context, ...sourceContext, stage,
                rechecks: checks + 1, protectionDiagnostics: source.protectionDiagnostics }));
              continue;
            }
            sourceContext.sourceProtectionDiagnostics = source.protectionDiagnostics;
            failureCode = "SOURCE_PROTECTION_UNCONFIRMED";
            throw new CopyFailure("The pro trader's stop-loss protection is not confirmed. This trade cannot be copied.");
          }
          stage = "check_previous_copy";
          const existingTrade = await Trade.findOne({ sourceTradeId: job.sourceTradeId, exchangeConnectionId: job.exchangeConnectionId })
            .select("status protectionStatus exchangeOrderId exchangeClientOrderId protectionDiagnostics").lean();
          if (existingTrade) {
            if (existingTrade.protectionStatus !== "confirmed" || ["failed", "cancelled"].includes(existingTrade.status)) {
              retainLock = existingTrade.protectionStatus === "review";
              previousAttempt = existingTrade;
              throw new CopyFailure("An earlier copy attempt failed or needs exchange review. Check your exchange order history.");
            }
            await CopyExecution.updateOne({ _id: job._id }, { $set: { status: "completed", completedAt: new Date() } });
            continue;
          }
          stage = "acquire_copy_connection_lock";
          try {
            await CopyExecutionLock.create({ connectionId: job.exchangeConnectionId, executionId: job._id });
            locked = true;
          } catch (error) {
            if ((error as { code?: number }).code !== 11000) throw error;
            const lock = await CopyExecutionLock.findOne({ connectionId: job.exchangeConnectionId }).lean();
            if (lock && await CopyExecution.exists({ _id: lock.executionId, status: "processing" })) {
              await CopyExecution.updateOne({ _id: job._id }, { $set: { status: "queued", startedAt: null, availableAt: new Date(Date.now() + 15_000) } });
              console.info("[automaticCopy] deferred", JSON.stringify({ ...context, ...sourceContext, stage, blockingExecutionId: lock.executionId }));
              continue;
            }
            previousAttempt = { blockingExecutionId: lock?.executionId };
            throw new CopyFailure("Another automatic order is processing or needs review on this exchange account. Check your order history or contact support.");
          }
          // Recheck immediately before execution so stopping a queued subscription takes effect.
          stage = "recheck_subscription";
          if (!await CopySubscription.exists({ _id: job.subscriptionId, active: true, startedAt: subscription.startedAt })) {
            const reason = "Subscription was stopped or restarted before execution.";
            await CopyExecution.updateOne({ _id: job._id }, { $set: { status: "skipped", reason, completedAt: new Date() } });
            console.info("[automaticCopy] skipped", JSON.stringify({ ...context, ...sourceContext, stage, reason }));
            continue;
          }
          stage = "check_profit_share";
          if ((await getProfitShareSummary(job.copierId)).settlementRequired) throw new CopyFailure("Settle your outstanding profit share in your dashboard before copying new trades.");
          stage = "execute_trade";
          executionResult = await (dependencies.executeTrade ?? executeTrade)(job.copierId, { sourceTradeId: String(job.sourceTradeId), exchangeConnectionId: String(job.exchangeConnectionId) }, false);
          retainLock = executionResult.body.code === "ORDER_REVIEW_REQUIRED";
          if (executionResult.status !== 201) {
            failureCode = typeof executionResult.body.code === "string" ? executionResult.body.code : null;
            throw new CopyFailure(safeFailure(executionResult));
          }
          stage = "record_completed_copy";
          await CopyExecution.updateOne({ _id: job._id }, { $set: { status: "completed", completedAt: new Date() } });
        } catch (error) {
          const reason = error instanceof CopyFailure ? error.message : "Automatic copying could not be confirmed. Check your exchange order history and contact support.";
          const result = executionResult?.body;
          console.warn("[automaticCopy] failed", JSON.stringify({ ...context, ...sourceContext, stage, reason, failureCode,
            executionStatus: executionResult?.status, executionMessage: result?.message, tradeId: result?.tradeId ?? result?.trade?._id,
            exchangeOrderId: result?.exchangeOrderId ?? result?.trade?.exchangeOrderId, clientOrderId: result?.clientOrderId,
            recovery: result?.recovery, protectionDiagnostics: result?.protectionDiagnostics, accountConfiguration: result?.accountConfiguration,
            executionDiagnostics: executionResult?.diagnostics, previousAttempt, lockRetained: retainLock,
            errorName: error instanceof Error ? error.name : undefined, exchangeFailure: exchangeFailureDetails(error),
          }));
          if (executionResult?.status === 201) throw error; // Reconciliation can confirm this order; it was accepted.
          await CopyExecution.updateOne({ _id: job._id }, { $set: { status: "failed", reason, failureCode, completedAt: new Date() } });
        } finally {
          if (locked && !retainLock) await CopyExecutionLock.deleteOne({ connectionId: job.exchangeConnectionId, executionId: job._id });
        }
      }
    }));
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") console.error("[automaticCopy] worker", outcome.reason);
    }
    // Notification persistence can be retried without ever retrying an order.
    const failures = await CopyExecution.find({ status: "failed", reason: { $ne: null }, failureNotifiedAt: null }).limit(500).lean();
    for (const job of failures) {
      try { await notifyFailure(job, job.reason!); }
      catch (error) {
        console.error("[automaticCopy] notification persistence failed", JSON.stringify({ ...copyContext(job),
          errorName: error instanceof Error ? error.name : undefined }));
      }
    }
  } finally { running = false; }
}

export function triggerAutomaticCopies(sourceTradeId: string): void {
  setImmediate(() => void enqueueAutomaticCopies(sourceTradeId).then(() => drainCopyQueue()).catch(error => console.error("[automaticCopy]", error)));
}

export function initializeAutomaticCopying() {
  const recover = async () => {
    // Recover fan-out missed between persisting a pro order and scheduling its helper.
    const sources = await Trade.find({ tradeOrigin: "pro", copyFanoutAt: null, protectionStatus: "confirmed", status: { $in: ["pending", "filled"] } }).sort({ createdAt: 1 }).select("_id").limit(500).lean();
    for (const source of sources) await enqueueAutomaticCopies(String(source._id));
    await drainCopyQueue();
  };
  let recovering = false;
  const tick = () => {
    if (recovering) return;
    recovering = true;
    void recover().catch(error => console.error("[automaticCopy] recovery", error)).finally(() => { recovering = false; });
  };
  tick();
  const timer = setInterval(tick, 15_000);
  timer.unref();
  let delivering = false;
  const deliver = () => {
    if (delivering) return;
    delivering = true;
    void deliverCopyFailureEmails().catch(error => console.error("[automaticCopy] email queue", error))
      .finally(() => { delivering = false; });
  };
  deliver();
  const emailTimer = setInterval(deliver, 15_000);
  emailTimer.unref();
  // Keep connected-balance evidence fresh for rank eligibility.
  let refreshing = false;
  const refreshBalances = async () => {
    if (refreshing) return;
    refreshing = true;
    try {
      const subscriptions = await CopySubscription.find({ active: true }).distinct("exchangeConnectionId");
      const connections = await ExchangeConnection.find({ _id: { $in: subscriptions }, isActive: true, $or: [{ balanceCheckedAt: null }, { balanceCheckedAt: { $lt: new Date(Date.now() - 15 * 60_000) } }] }).select("_id userId").limit(100).lean();
      for (let i = 0; i < connections.length; i += 5) await Promise.allSettled(connections.slice(i, i + 5).map(row => refreshConnectionBalance(row._id, row.userId)));
    } finally { refreshing = false; }
  };
  const balanceTimer = setInterval(() => void refreshBalances().catch(error => console.error("[automaticCopy] balances", error)), 60_000);
  balanceTimer.unref();
}
