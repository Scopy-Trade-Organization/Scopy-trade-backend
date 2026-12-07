import mongoose from "mongoose";
import { pathToFileURL } from "node:url";

/** Preview by default. Stop the old application before applying. */
export async function migrateUserStatuses(apply = false) {
  const db = mongoose.connection.db;
  if (!db) throw new Error("Database is not connected.");
  const users = db.collection("users");
  // Preserve verification and suspension; never verify an account by migration.
  const legacy = { status: { $in: ["live", "waitlist"] } };
  const active = await users.countDocuments({ ...legacy, isVerified: true });
  const pending = await users.countDocuments({ ...legacy, isVerified: { $ne: true } });
  if (apply) {
    await users.updateMany(legacy, [{ $set: {
      status: { $cond: [{ $eq: ["$isVerified", true] }, "active", "pending"] },
    } }]);
  }
  return { applied: apply, active, pending };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await import("dotenv/config");
    if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required.");
    await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false });
    console.log(JSON.stringify(await migrateUserStatuses(process.argv.includes("--apply")), null, 2));
  } catch {
    console.error("User status migration failed. Check database access and configuration.");
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}
