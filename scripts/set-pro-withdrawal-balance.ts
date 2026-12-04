import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import mongoose from "mongoose";
import User from "../src/models/userModel.js";
import AuditLog from "../src/models/auditLogModel.js";
import { formatUsdt, usdtUnits } from "../src/helpers/usdt.js";

type Options = { userId?: string; email?: string; amount: string; reason?: string; apply?: boolean };

/** Sets only the currently available balance; historical earnings stay intact. */
export async function setProWithdrawalBalance(options: Options) {
  if (Boolean(options.userId) === Boolean(options.email)) throw new Error("Specify exactly one of --user-id or --email.");
  if (options.userId && !/^[a-f\d]{24}$/i.test(options.userId)) throw new Error("Invalid user ID.");
  const units = usdtUnits(options.amount);
  const reason = options.reason?.trim();
  if (options.apply && !reason) throw new Error("--reason is required with --apply.");
  const filter = { role: "ProTrader", ...(options.userId
    ? { _id: new mongoose.Types.ObjectId(options.userId) }
    : { email: options.email!.trim().toLowerCase() }) };

  const inspect = async (session?: mongoose.ClientSession) => {
    const user = await User.findOne(filter).session(session ?? null).lean();
    if (!user) throw new Error("Pro trader not found.");
    const previousUnits = user.proBalanceUnits ?? 0;
    formatUsdt(previousUnits);
    if (units > 0 && (user.proNetworkFeeOwedUnits ?? 0) > 0) {
      throw new Error("Outstanding network fees must be reconciled before setting a positive available balance.");
    }
    return { user, previousUnits };
  };
  const report = (user: Awaited<ReturnType<typeof inspect>>["user"], previousUnits: number) => ({
    applied: Boolean(options.apply), database: mongoose.connection.name,
    userId: String(user._id), email: user.email, status: user.status, isVerified: user.isVerified,
    previousAvailable: formatUsdt(previousUnits), available: formatUsdt(units),
    change: `${units < previousUnits ? "-" : "+"}${formatUsdt(Math.abs(units - previousUnits))}`,
    withdrawalAddress: user.withdrawalAddress || null,
    networkFeeOwed: formatUsdt(user.proNetworkFeeOwedUnits ?? 0), reason: reason || null,
  });
  if (!options.apply) {
    const { user, previousUnits } = await inspect();
    return report(user, previousUnits);
  }
  return mongoose.connection.transaction(async session => {
    const { user, previousUnits } = await inspect(session);
    await User.updateOne({ _id: user._id, role: "ProTrader" },
      { $set: { proBalanceUnits: units } }, { session, runValidators: true });
    await AuditLog.create([{
      userId: user._id, action: "Pro Withdrawal Balance Manually Set", targetId: user._id, targetType: "User",
      details: { source: "set-pro-withdrawal-balance", reason, previousUnits, units, changeUnits: units - previousUnits },
    }], { session });
    return report(user, previousUnits);
  }, { writeConcern: { w: "majority" }, readConcern: { level: "snapshot" } });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: {
      "user-id": { type: "string" }, email: { type: "string" }, amount: { type: "string" },
      reason: { type: "string" }, apply: { type: "boolean", default: false }, help: { type: "boolean" },
    } });
    if (values.help) {
      console.log('npm run pro:set-withdrawal-balance -- --email pro@example.com --amount 25');
      console.log('Add --apply --reason "Withdrawal flow test" to save. Use --user-id <ID> instead of --email if preferred.');
      console.log("Amount is the target available USDT balance, not an increment. Default: preview only. Supports zero and up to 6 decimals.");
    } else {
      if (!values.amount) throw new Error("--amount is required.");
      // Validate before connecting, without printing connection credentials.
      usdtUnits(values.amount);
      await import("dotenv/config");
      if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required.");
      await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 15_000 });
      console.log(JSON.stringify(await setProWithdrawalBalance({ userId: values["user-id"], email: values.email,
        amount: values.amount, reason: values.reason, apply: values.apply }), null, 2));
    }
  } catch (error) {
    console.error(error instanceof mongoose.Error || (error instanceof Error && error.name.startsWith("Mongo"))
      ? "Database operation failed. Verify MONGO_URI and database access."
      : error instanceof Error ? error.message : "Balance adjustment failed.");
    process.exitCode = 1;
  } finally { await mongoose.disconnect(); }
}
