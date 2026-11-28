import mongoose from "mongoose";
import { ExchangeRequestError } from "../src/services/exchangeApiService.js";
import { TradeRiskError } from "../src/services/tradeRiskService.js";

export function recoveryFailure(error: unknown): string {
  if (error instanceof mongoose.Error || (error instanceof Error && error.name.startsWith("Mongo"))) {
    return "Database operation failed. Verify MONGO_URI and database access.";
  }
  // These domain errors contain sanitized messages, unlike Axios transport errors.
  if (error instanceof ExchangeRequestError) {
    const { method, endpoint, exchangeCode, parameter } = error.details;
    return `${error.code}: ${error.message} Request: ${method} ${endpoint}; exchange code: ${exchangeCode}${parameter ? `; parameter: ${parameter}` : ""}.`;
  }
  if (error instanceof TradeRiskError) return `${error.code}: ${error.message}`;
  if (error instanceof Error && error.constructor === Error) return error.message;
  return "Recovery failed. Check exchange access and history availability.";
}
