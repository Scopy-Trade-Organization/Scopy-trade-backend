import { Schema, model, InferSchemaType, HydratedDocument } from "mongoose";
import validator from "validator";
import bcrypt from "bcrypt";

export const USERNAME_PATTERN = /^[a-zA-Z0-9_]{3,30}$/;
export const PUBLIC_TRADER_FIELDS = "username profilePhoto";

const userSchema = new Schema(
  {
    firstName: {
      type: String,
      required: true,
      trim: true,
    },
    lastName: {
      type: String,
      required: true,
      trim: true,
    },
    username: { type: String, trim: true, lowercase: true, match: USERNAME_PATTERN },
    googleId: {
      type: String,
      sparse: true,
    },
    email: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      lowercase: true,
    },
    oauthProviders: {
      google: String,
    },
    role: {
      type: String,
      enum: ["CopyTrader", "ProTrader"],
      default: "CopyTrader",
    },
    sponsored: {
      type: Boolean,
      default: false,
    },
    traderID: {
      type: String,
      unique: true,
      required: true,
    },
    phone: {
      type: String,
      sparse: true,
      trim: true,
      validator: function (value: string) {
        // Allow empty phone numbers (since sparse: true)
        if (!value) return true;
        return validator.isMobilePhone(value, "any");
      },
    },
    password: {
      type: String,
      minlength: 8,
      select: false,
    },
    sessionVersion: { type: Number, default: 0, select: false },
    profilePhoto: {
      publicId: { type: String },
      url: { type: String },
    },
    status: {
      type: String,
      enum: ["pending", "active", "suspended"],
      default: "active",
    },
    isVerified: {
      type: Boolean,
      default: false,
    },
    suspendReason: {
      type: String,
    },
    address: {
      type: String,
    },
    gender: {
      type: String,
      enum: ["male", "female"],
    },
    withdrawalAddress: {
      type: String,
      trim: true,
    },
    withdrawalAddressChangedAt: { type: Date, default: null },
    // Actual USDT amount, stored as an exact decimal (for example, 12.500000).
    settlementOwed: {
      type: Schema.Types.Decimal128,
      default: "0",
      validate: (value: { toString(): string }) => /^(0|[1-9]\d{0,9})(\.\d{1,6})?$/.test(value.toString()),
    },
    // Available pro-trader earnings after withdrawal reservations, in USDT micro-units.
    proBalanceUnits: {
      type: Number,
      default: 0,
      min: 0,
      validate: Number.isSafeInteger,
    },
    proNetworkFeeOwedUnits: {
      type: Number,
      default: 0,
      min: 0,
      validate: Number.isSafeInteger,
    },
    financeOtpSentAt: { type: Date, default: null },
  },
  { timestamps: true },
);

userSchema.methods.comparePassword = async function (enteredPassword: string) {
  return await bcrypt.compare(enteredPassword, this.password);
};

userSchema.index({ status: 1, createdAt: -1 });
userSchema.index({ isVerified: 1, createdAt: -1 });
userSchema.index({ username: 1 }, { unique: true, partialFilterExpression: { username: { $type: "string" } } });

export type IUser = InferSchemaType<typeof userSchema>;
export type UserDocument = HydratedDocument<IUser>;

const User = model("User", userSchema);

export default User;
