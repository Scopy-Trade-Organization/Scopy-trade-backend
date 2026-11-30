import mongoose from "mongoose";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import User from "../src/models/userModel.js";
import { Trade } from "../src/models/tradeModel.js";
import { Transaction } from "../src/models/transactionModel.js";
import { PROFIT_SHARE_WITHDRAWAL_THRESHOLD } from "../src/constants.js";
import { formatUsdt, usdtUnits } from "../src/helpers/usdt.js";
import { settlementWallet } from "../src/services/settlementPaymentService.js";

/** Invoice the stored balance; an explicit adjustment accounts for debt without trades. */
export async function createUserSettlement(userId: string, apply = false, reason = "Created from stored settlementOwed by operator script") {
  if (!/^[a-f\d]{24}$/i.test(userId)) throw new Error("Provide a valid MongoDB user ID.");
  if (!reason.trim()) throw new Error("Provide a nonempty adjustment reason.");
  const id = new mongoose.Types.ObjectId(userId);
  const address = settlementWallet();
  return mongoose.connection.transaction(async session => {
    const user = await User.findById(id).select("role settlementOwed").session(session).lean();
    if (!user) throw new Error("User not found.");
    if (user.role !== "CopyTrader") throw new Error("User must be a CopyTrader.");
    const existing = await Transaction.findOne({ userId: id, type: "settlement", status: "AWAITING_PAYMENT" }).session(session).lean();
    if (existing) return { applied: false, existing: true, invoiceId: String(existing._id), amount: formatUsdt(existing.units), address: existing.address, memo: existing.memo };
    const units = usdtUnits(user.settlementOwed?.toString());
    if (units < usdtUnits(String(PROFIT_SHARE_WITHDRAWAL_THRESHOLD))) throw new Error(`Settlement owed must be at least ${PROFIT_SHARE_WITHDRAWAL_THRESHOLD} USDT.`);
    const processing = await Trade.exists({ userId: id, tradeOrigin: "copy", feeStatus: "processing" }).session(session);
    if (processing) throw new Error("Processing trade fees exist without an open invoice. Reconcile those records first.");
    const filter = { userId: id, tradeOrigin: "copy", tradeResult: "profit", feeStatus: { $in: ["pending", "failed"] } };
    const trades = await Trade.find(filter).select("platformFee").session(session).lean();
    const tradeUnits = trades.reduce((sum, trade) => sum + usdtUnits(trade.platformFee || "0"), 0);
    if (!Number.isSafeInteger(tradeUnits) || tradeUnits > units) throw new Error("Unpaid trade fees exceed settlementOwed. Reconcile the balance first.");
    const adjustmentUnits = units - tradeUnits;
    const invoiceId = new mongoose.Types.ObjectId();
    const memo = `SCOPY-${invoiceId}`;
    if (apply) {
      // Write the user in the same transaction so concurrent debt changes force a retry.
      const locked = await User.updateOne({ _id: id, settlementOwed: user.settlementOwed }, { $inc: { settlementOwed: mongoose.Types.Decimal128.fromString("0") } }, { session });
      if (locked.matchedCount !== 1) throw new Error("Settlement balance changed. Run the script again.");
      await Transaction.create([{
        _id: invoiceId, userId: id, type: "settlement", settlementRecordKind: "invoice",
        units, address, memo, status: "AWAITING_PAYMENT", tradeIds: trades.map(trade => trade._id),
        settlementAdjustmentUnits: adjustmentUnits,
        ...(adjustmentUnits ? { settlementAdjustmentReason: reason.trim() } : {}),
      }], { session });
      const assigned = await Trade.updateMany({ ...filter, _id: { $in: trades.map(trade => trade._id) } }, { $set: { feeStatus: "processing" } }, { session });
      if (assigned.modifiedCount !== trades.length) throw new Error("Trade fees changed. Run the script again.");
    }
    return {
      applied: apply, existing: false, ...(apply ? { invoiceId: String(invoiceId), memo } : {}),
      amount: formatUsdt(units), address, network: "TRON (TRC-20)",
      linkedTrades: trades.length, tradeFees: formatUsdt(tradeUnits),
      balanceAdjustment: formatUsdt(adjustmentUnits),
      ...(adjustmentUnits ? { adjustmentReason: reason.trim() } : {}),
    };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: {
      "user-id": { type: "string" }, apply: { type: "boolean", default: false },
      reason: { type: "string" }, help: { type: "boolean" },
    } });
    if (values.help) {
      console.log('npm run settlement:create -- --user-id <USER_ID> [--apply] [--reason "Manual balance correction"]');
      console.log("Defaults to a preview. Reads MONGO_URI and SYSTEM_WALLET_ADDRESS from .env. Existing open invoices are returned unchanged.");
    } else {
      if (!values["user-id"]) throw new Error("--user-id is required. Use --help for usage.");
      await import("dotenv/config");
      if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required.");
      await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 15_000 });
      if (values.apply) await Transaction.createIndexes();
      console.log(JSON.stringify(await createUserSettlement(values["user-id"], values.apply, values.reason), null, 2));
    }
  } catch (error) {
    console.error(error instanceof mongoose.Error || (error instanceof Error && error.name.startsWith("Mongo"))
      ? "Database operation failed. Verify database access, replica set support, and transaction indexes."
      : error instanceof Error ? error.message : "Invoice creation failed.");
    process.exitCode = 1;
  } finally { await mongoose.disconnect(); }
}
