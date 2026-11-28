import {
  D,
  decimal,
  calculateTradeRisk,
  TradeRiskError,
} from "./tradeRiskService.js";
import { getFuturesContext } from "./futuresExchangeService.js";
import { getCurrentPrice } from "./tradeService.js";
import { shouldRebaseTestnetTrades } from "./exchangeEnvironment.js";
import {
  DEFAULT_MAX_ENTRY_DEVIATION,
  SUPPORTED_PAIRS,
  SUPPORTED_TRADE_EXCHANGES,
} from "../constants.js";
import type { ExchangeId, RawCredentials } from "../types/index.js";

export interface PlanningDependencies {
  getFuturesContext?: typeof getFuturesContext;
  getCurrentPrice?: typeof getCurrentPrice;
}

/** Read-only preparation shared by preview, manual execution and every copier. */
export async function planTrade(
  exchange: ExchangeId,
  credentials: RawCredentials,
  parameters: {
    pair: string;
    direction: "buy" | "sell";
    entry: string;
    sl: string;
    tp: string;
  },
  dependencies: PlanningDependencies = {},
) {
  if (!SUPPORTED_TRADE_EXCHANGES.includes(exchange))
    throw new TradeRiskError(
      "UNSUPPORTED_EXCHANGE",
      "Exchange is not supported for trading.",
    );
  const pair = parameters.pair.toUpperCase().replace(/[/-]/g, "");
  if (!SUPPORTED_PAIRS.includes(pair as any))
    throw new TradeRiskError(
      "UNSUPPORTED_INSTRUMENT",
      "Trading pair is not currently supported.",
    );
  const entry = decimal(parameters.entry, "Trade entry");
  const market = await (dependencies.getCurrentPrice ?? getCurrentPrice)(
    exchange,
    pair,
  );
  const current = decimal(market.price, "Current market price");
  const deviation = current.minus(entry).abs().div(entry);
  const configured = Number(process.env.TRADE_ENTRY_DEVIATION_LIMIT);
  const maxDeviation =
    Number.isFinite(configured) && configured > 0
      ? configured
      : DEFAULT_MAX_ENTRY_DEVIATION;
  const rebased = shouldRebaseTestnetTrades();
  if (!rebased && deviation.gt(maxDeviation))
    throw new TradeRiskError(
      "ENTRY_DEVIATION",
      "Current market price is too far from the parameters entry price.",
    );
  const scale = rebased ? current.div(entry) : new D(1);
  const context = await (dependencies.getFuturesContext ?? getFuturesContext)(
    exchange,
    credentials,
    pair,
  );
  const sizing = calculateTradeRisk({
    exchange,
    ...context,
    entry: rebased ? current.toFixed() : entry.toFixed(),
    sl: decimal(parameters.sl, "Trade stop").mul(scale).toFixed(),
    tp: decimal(parameters.tp, "Trade target").mul(scale).toFixed(),
    direction: parameters.direction,
  });
  return {
    sizing,
    context,
    currentMarketPrice: market.price,
    tradePricesRebased: rebased,
    deviation: deviation.toNumber(),
    maxDeviation,
  };
}
