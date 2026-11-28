import mongoose from "mongoose";
import { pathToFileURL } from "node:url";
import { D } from "../src/services/tradeRiskService.js";
import { formatUsdt } from "../src/helpers/usdt.js";
import { settlementAmount } from "../src/helpers/settlement.js";

export const obsoleteTradeFields = [
  "signalId", "platformShare", "proTraderShare", "settlementNetwork",
  "settlementAddress", "settlementTransactionId", "settlementBlockchainTransactionId",
  "settlementError", "settlementInvoicePending", "settlementInvoiceRetryAt",
  "settlementStartedAt", "settlementBatchId", "settlementCompletedAt",
  "proTraderCreditStatus", "proTraderCreditedAt",
];

/** Run with the old application stopped. Default invocation only validates data. */
export async function migrateTradeStorage(apply = false) {
  const db = mongoose.connection.db;
  if (!db) throw new Error("Database is not connected.");
  const users = db.collection("users"), trades = db.collection("trades");
  let balances = 0, notes = 0;
  for await (const trade of trades.find({ proTraderCreditStatus: "credited" }, { projection: { _id: 1 } })) {
    if (!await db.collection("earnings").findOne({ tradeId: trade._id })) {
      throw new Error(`Trade ${trade._id} is marked credited without an earning record. Reconcile it before migration.`);
    }
  }
  // Validate every balance before performing writes. Existing decimal balances
  // take precedence on reruns; never rescale an amount already migrated.
  for await (const user of users.find({}, { projection: { settlementOwed: 1, settlementOwedUnits: 1 } })) {
    if (user.settlementOwed != null) settlementAmount(user.settlementOwed);
    else if (user.settlementOwedUnits != null) formatUsdt(user.settlementOwedUnits);
    else {
      const unpaid = await trades.find({ userId: user._id, tradeOrigin: "copy", feeStatus: { $in: ["pending", "processing", "failed"] } }, { projection: { platformFee: 1 } }).toArray();
      settlementAmount(unpaid.reduce((sum, trade) => sum.plus(trade.platformFee || "0"), new D(0)).toFixed(6));
    }
  }
  for await (const user of users.find({}, { projection: { settlementOwed: 1, settlementOwedUnits: 1 } })) {
    if (user.settlementOwed == null) {
      let amount: string;
      if (user.settlementOwedUnits != null) amount = formatUsdt(user.settlementOwedUnits);
      else {
        const unpaid = await trades.find({ userId: user._id, tradeOrigin: "copy", feeStatus: { $in: ["pending", "processing", "failed"] } }, { projection: { platformFee: 1 } }).toArray();
        amount = unpaid.reduce((sum, trade) => sum.plus(trade.platformFee || "0"), new D(0)).toFixed(6);
      }
      balances++;
      if (apply) await users.updateOne({ _id: user._id, settlementOwed: null }, { $set: { settlementOwed: settlementAmount(amount) } });
    }
  }
  for await (const trade of trades.find({ signalId: { $exists: true }, notes: null }, { projection: { signalId: 1 } })) {
    const signal = await db.collection("signals").findOne({ _id: trade.signalId }, { projection: { notes: 1 } });
    if (typeof signal?.notes === "string" && signal.notes) {
      notes++;
      if (apply) await trades.updateOne({ _id: trade._id, notes: null }, { $set: { notes: signal.notes } });
    }
  }
  const indexes = await trades.listIndexes().toArray().catch((error: { code?: number }) => {
    if (error.code === 26) return [];
    throw error;
  });
  const obsoleteIndexes = indexes.filter(index => "signalId" in index.key || "settlementInvoicePending" in index.key);
  if (apply) {
    // Drop the old unique signal key before unsetting it on multiple trades.
    for (const index of obsoleteIndexes) await trades.dropIndex(index.name!);
    // Invoice membership already lives in Transaction.tradeIds, and each pro
    // credit has a unique Earning.tradeId. Those collections remain untouched.
    await trades.updateMany({}, { $unset: Object.fromEntries(obsoleteTradeFields.map(field => [field, ""])) });
    await users.updateMany({ settlementOwed: { $exists: true } }, { $unset: { settlementOwedUnits: "" } });
    await db.collection("copysubscriptions").updateMany({}, { $unset: { allocation: "" } });
    await db.collection("transactions").updateMany({}, { $unset: { retryable: "", confirmedAt: "" } });
    await trades.createIndex({ tradeOrigin: 1, feeStatus: 1, userId: 1 });
  }
  return { applied: apply, balances, notes, obsoleteIndexes: obsoleteIndexes.map(index => index.name) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await import("dotenv/config");
    if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required.");
    await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false });
    console.log(JSON.stringify(await migrateTradeStorage(process.argv.includes("--apply")), null, 2));
  } catch (error) {
    console.error(error instanceof Error && !/mongodb/i.test(error.message) ? error.message : "Migration failed. Verify database access and review the stored balances.");
    process.exitCode = 1;
  } finally { await mongoose.disconnect(); }
}
