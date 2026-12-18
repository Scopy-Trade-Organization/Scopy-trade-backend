import mongoose from "mongoose";
import AuditLog from "../models/auditLogModel.js";
import { BITGET_CATEGORY, bitgetList, bitgetPositions, bitgetStrategies, bitgetSymbolSettings, bitgetAvailableBalance } from "./bitgetUtaService.js";
import type { ExchangeId, RawCredentials } from "../types/index.js";
import { exchangeApi, type ExchangeRequest } from "./exchangeApiService.js";
import {
  D,
  decimal,
  TradeRiskError,
  type InstrumentRules,
  type RiskSnapshot,
} from "./tradeRiskService.js";

export function futuresSymbol(exchange: ExchangeId, pair: string) {
  const symbol = pair.toUpperCase().replace(/[-/]/g, "").replace(/SWAP$/, "");
  if (!/^[A-Z0-9]+USDT$/.test(symbol))
    throw new TradeRiskError(
      "UNSUPPORTED_INSTRUMENT",
      "Only linear USDT perpetual futures are supported.",
    );
  return exchange === "okx" ? symbol.replace(/USDT$/, "-USDT-SWAP") : symbol;
}

export interface BybitAccountConfiguration {
  exchange: "bybit";
  symbol: string;
  positionMode: "one_way" | "hedge" | "unknown";
  positionIndices: number[];
  marginMode: "isolated" | "cross" | "portfolio" | "unknown";
  rawMarginMode: string | null;
  unifiedMarginStatus: number | null;
  nonUsdtCollateralCoins: Array<{
    coin: string;
    equity: string;
    collateralSwitch: boolean;
  }>;
  checks: {
    oneWayMode: boolean | null;
    isolatedMargin: boolean | null;
    singleUsdtCollateral: boolean | null;
    usdtBalanceAvailable: boolean | null;
  };
  usdtAvailableBalance: string | null;
  usdtEquity: string | null;
  compatibility: {
    accountCompatible: boolean | null;
    tradeReady: boolean | null;
  };
  missingRequirements: string[];
}

export interface FuturesContext {
  availableBalance: string;
  accountBalance: string;
  takerFeeRate: string;
  marginMode: string;
  accountConfiguration?: BybitAccountConfiguration;
  rules: InstrumentRules;
}
const rejectMode = (details?: Record<string, any>) =>
  new TradeRiskError(
    "UNSUPPORTED_ACCOUNT_MODE",
    "Use a supported USDT futures account in one-way position mode. Portfolio, hedge and multi-asset modes are not supported for automatic risk management.",
    details,
  );
const busy = () =>
  new TradeRiskError(
    "EXISTING_EXPOSURE",
    "This symbol already has a position, entry order or protection order on the exchange. Close or cancel it before opening another Scopytrade trade.",
  );
const unsupportedCross = (details?: Record<string, any>) => new TradeRiskError("UNSUPPORTED_MARGIN_MODE",
  "Liquidation safety requires isolated margin. Cross account-wide exposure cannot be verified by this planner; select isolated margin on the exchange.", details);

function buildBybitAccountConfiguration(params: {
  symbol: string;
  positionIndices?: unknown[];
  rawMarginMode?: unknown;
  unifiedMarginStatus?: unknown;
  accountCoins?: any[];
}): BybitAccountConfiguration {
  const rawPositionIndices = params.positionIndices ?? [];
  const positionIndices = rawPositionIndices.filter(
    (idx): idx is number => typeof idx === "number" && Number.isInteger(idx),
  );
  const hasMalformedOrUnexpectedPositionIdx =
    rawPositionIndices.length > 0 &&
    rawPositionIndices.some((idx) => idx !== 0 && idx !== 1 && idx !== 2);
  const positionMode: BybitAccountConfiguration["positionMode"] =
    rawPositionIndices.length === 0 || hasMalformedOrUnexpectedPositionIdx
      ? "unknown"
      : positionIndices.some((idx) => idx === 1 || idx === 2)
        ? "hedge"
        : "one_way";

  const rawMarginMode =
    typeof params.rawMarginMode === "string" && params.rawMarginMode.trim()
      ? params.rawMarginMode.trim()
      : null;
  const marginMode: BybitAccountConfiguration["marginMode"] =
    rawMarginMode === "ISOLATED_MARGIN"
      ? "isolated"
      : rawMarginMode === "REGULAR_MARGIN"
        ? "cross"
        : rawMarginMode === "PORTFOLIO_MARGIN"
          ? "portfolio"
          : "unknown";

  const unifiedMarginStatus =
    typeof params.unifiedMarginStatus === "number" &&
    Number.isFinite(params.unifiedMarginStatus)
      ? params.unifiedMarginStatus
      : null;

  const hasAccountCoins = Array.isArray(params.accountCoins);
  const nonUsdtCollateralCoins = hasAccountCoins
    ? params.accountCoins!
        .filter(
          (c) =>
            c &&
            c.coin !== "USDT" &&
            Boolean(c.collateralSwitch) &&
            decimal(c.equity, "Collateral equity", true).gt(0),
        )
        .map((c) => ({
          coin: String(c.coin),
          equity: String(c.equity),
          collateralSwitch: Boolean(c.collateralSwitch),
        }))
    : [];

  let usdtAvailableBalance: string | null = null;
  let usdtEquity: string | null = null;
  let usdtBalanceAvailable: boolean | null = hasAccountCoins ? false : null;
  if (hasAccountCoins) {
    const usdtCoin = params.accountCoins!.find((c) => c && c.coin === "USDT");
    if (usdtCoin) {
      try {
        usdtEquity = decimal(usdtCoin.equity, "USDT equity", true).toFixed();
      } catch {
        usdtEquity = null;
      }
      try {
        const computed = decimal(usdtCoin.walletBalance, "USDT wallet balance", true)
          .minus(decimal(usdtCoin.totalPositionIM, "Position margin", true))
          .minus(decimal(usdtCoin.totalOrderIM, "Order margin", true))
          .minus(decimal(usdtCoin.locked, "Locked balance", true))
          .minus(decimal(usdtCoin.bonus ?? "0", "Bonus", true))
          .minus(decimal(usdtCoin.spotBorrow ?? "0", "Borrowed balance", true));
        if (computed.gt(0)) {
          usdtAvailableBalance = computed.toFixed();
          usdtBalanceAvailable = true;
        } else {
          usdtAvailableBalance = "0";
          usdtBalanceAvailable = false;
        }
      } catch {
        usdtAvailableBalance = null;
        usdtBalanceAvailable = null;
      }
    }
  }

  const checks: BybitAccountConfiguration["checks"] = {
    oneWayMode: positionMode === "unknown" ? null : positionMode === "one_way",
    isolatedMargin:
      rawMarginMode === null ? null : rawMarginMode === "ISOLATED_MARGIN",
    singleUsdtCollateral: hasAccountCoins
      ? nonUsdtCollateralCoins.length === 0
      : null,
    usdtBalanceAvailable,
  };

  const accountCompatible =
    checks.oneWayMode === null || checks.isolatedMargin === null
      ? null
      : checks.oneWayMode && checks.isolatedMargin;
  const tradeReady =
    accountCompatible === null || checks.usdtBalanceAvailable === null
      ? null
      : accountCompatible && checks.usdtBalanceAvailable;

  const missingRequirements: string[] = [];
  if (positionMode === "hedge") {
    missingRequirements.push(
      "Position mode is Hedge Mode (positionIdx 1 or 2); switch to One-Way Mode for this contract in Bybit.",
    );
  } else if (hasMalformedOrUnexpectedPositionIdx) {
    missingRequirements.push(
      "Bybit returned an unrecognized or missing positionIdx; position mode could not be verified.",
    );
  }
  if (rawMarginMode === "REGULAR_MARGIN") {
    missingRequirements.push(
      "Margin mode is Cross Margin (REGULAR_MARGIN); switch to Isolated Margin (ISOLATED_MARGIN) in Bybit.",
    );
  } else if (rawMarginMode === "PORTFOLIO_MARGIN") {
    missingRequirements.push(
      "Margin mode is Portfolio Margin (PORTFOLIO_MARGIN); switch to Isolated Margin (ISOLATED_MARGIN) in Bybit.",
    );
  } else if (rawMarginMode !== null && rawMarginMode !== "ISOLATED_MARGIN") {
    missingRequirements.push(
      `Margin mode is ${rawMarginMode}; switch to Isolated Margin (ISOLATED_MARGIN) in Bybit.`,
    );
  } else if (rawMarginMode === null && hasAccountCoins) {
    missingRequirements.push(
      "Bybit account margin mode could not be verified; ensure Unified Trading Account is set to Isolated Margin.",
    );
  }
  if (hasAccountCoins && checks.isolatedMargin === true && checks.usdtBalanceAvailable === false) {
    missingRequirements.push(
      "Insufficient or unavailable USDT balance for isolated margin trading.",
    );
  }

  return {
    exchange: "bybit",
    symbol: params.symbol,
    positionMode,
    positionIndices,
    marginMode,
    rawMarginMode,
    unifiedMarginStatus,
    nonUsdtCollateralCoins,
    checks,
    usdtAvailableBalance,
    usdtEquity,
    compatibility: {
      accountCompatible,
      tradeReady,
    },
    missingRequirements,
  };
}
function array(value: any, name: string): any[] {
  if (!Array.isArray(value))
    throw new TradeRiskError(
      "INVALID_EXCHANGE_RESPONSE",
      `${name} could not be verified.`,
    );
  return value;
}
function amount(value: any, name: string, zero = false) {
  return decimal(value, name, zero).toFixed();
}

export async function assertSymbolFree(
  exchange: ExchangeId,
  api: ExchangeRequest,
  symbol: string,
): Promise<{ positionIndices?: unknown[] }> {
  if (exchange === "bybit") {
    const [positions, orders] = await Promise.all([
      api("GET", "/v5/position/list", { category: "linear", symbol }),
      api("GET", "/v5/order/realtime", {
        category: "linear",
        symbol,
        openOnly: 0,
        limit: 50,
      }),
    ]);
    const rows = array(positions.result?.list, "Bybit positions");
    const positionIndices = rows.map((p) => p?.positionIdx);
    if (rows.some((p) => p.positionIdx !== 0)) {
      throw rejectMode({
        accountConfiguration: buildBybitAccountConfiguration({
          symbol,
          positionIndices,
        }),
      });
    }
    if (
      rows.some((p) => decimal(p.size, "Position size", true).gt(0)) ||
      array(orders.result?.list, "Bybit orders").length
    )
      throw busy();
    return { positionIndices };
  } else if (exchange === "okx") {
    const [positions, orders, stops, oco] = await Promise.all([
      api("GET", "/api/v5/account/positions", { instId: symbol }),
      api("GET", "/api/v5/trade/orders-pending", {
        instId: symbol,
        instType: "SWAP",
      }),
      api("GET", "/api/v5/trade/orders-algo-pending", {
        instId: symbol,
        ordType: "conditional",
      }),
      api("GET", "/api/v5/trade/orders-algo-pending", {
        instId: symbol,
        ordType: "oco",
      }),
    ]);
    if (
      array(positions.data, "OKX positions").some((p) =>
        new D(p.pos).abs().gt(0),
      ) ||
      [orders, stops, oco].some((r) => array(r.data, "OKX orders").length)
    )
      throw busy();
  } else {
    const params = { symbol, category: BITGET_CATEGORY };
    const [positions, orders, stops] = await Promise.all([
      api("GET", "/api/v3/position/current-position", params),
      api("GET", "/api/v3/trade/unfilled-orders", params),
      bitgetStrategies(api, symbol),
    ]);
    const rows = bitgetPositions(positions);
    if (rows.some(p => p.holdMode !== "one_way_mode")) throw rejectMode();
    const pending = bitgetList(orders.data?.list, "open orders");
    if (orders.data?.cursor && !pending.length) throw new TradeRiskError("INVALID_EXCHANGE_RESPONSE", "Bitget UTA returned an incomplete open-order page.");
    if (rows.some(p => decimal(p.total, "Position size", true).gt(0)) || pending.length || stops.length) throw busy();
  }
  return {};
}

async function bybitContext(
  api: ExchangeRequest,
  symbol: string,
  positionIndices?: unknown[],
): Promise<FuturesContext> {
  const [instrument, wallet, settings, fees, limits] = await Promise.all([
    api("GET", "/v5/market/instruments-info", { category: "linear", symbol }),
    api("GET", "/v5/account/wallet-balance", { accountType: "UNIFIED" }),
    api("GET", "/v5/account/info"),
    api("GET", "/v5/account/fee-rate", { category: "linear", symbol }),
    api("GET", "/v5/market/risk-limit", { category: "linear", symbol }),
  ]);
  const info = instrument.result?.list?.find(
    (item: any) => item.symbol === symbol,
  );
  if (
    !info ||
    info.status !== "Trading" ||
    info.settleCoin !== "USDT" ||
    info.quoteCoin !== "USDT" ||
    info.contractType !== "LinearPerpetual"
  )
    throw new TradeRiskError(
      "UNSUPPORTED_INSTRUMENT",
      "Bybit requires an active linear USDT perpetual instrument.",
    );
  const riskRows = array(limits.result?.list, "Bybit risk tiers").filter(r => r.symbol === symbol)
    .sort((a, b) => decimal(a.riskLimitValue, "Tier limit").cmp(decimal(b.riskLimitValue, "Tier limit")));
  if (riskRows[0]?.isLowestRisk !== 1) throw new TradeRiskError("LIQUIDATION_UNVERIFIABLE", "Bybit did not return the lowest maintenance tier; liquidation cannot be verified.");
  const account = wallet.result?.list?.[0],
    mode = settings.result?.marginMode;
  const accountConfiguration = buildBybitAccountConfiguration({
    symbol,
    ...(positionIndices ? { positionIndices } : {}),
    rawMarginMode: mode,
    unifiedMarginStatus: settings.result?.unifiedMarginStatus,
    ...(Array.isArray(account?.coin) ? { accountCoins: account.coin } : {}),
  });
  if (!account || !["REGULAR_MARGIN", "ISOLATED_MARGIN"].includes(mode))
    throw rejectMode({ accountConfiguration });
  if (mode !== "ISOLATED_MARGIN") throw unsupportedCross({ accountConfiguration });
  // Isolated Margin USDT perpetuals only consume USDT margin; non-USDT holdings
  // (even with collateralSwitch enabled) are allowed and excluded from sizing.
  const coins = array(account.coin, "Bybit balances");
  const coin = coins.find((c: any) => c.coin === "USDT");
  if (!coin)
    throw new TradeRiskError(
      "BALANCE_UNAVAILABLE",
      "No USDT futures trading balance was returned by Bybit.",
      { accountConfiguration },
    );
  const isolatedAvailable = () =>
    decimal(coin.walletBalance, "USDT wallet balance", true)
      .minus(decimal(coin.totalPositionIM, "Position margin", true))
      .minus(decimal(coin.totalOrderIM, "Order margin", true))
      .minus(decimal(coin.locked, "Locked balance", true))
      .minus(decimal(coin.bonus ?? "0", "Bonus", true))
      .minus(decimal(coin.spotBorrow ?? "0", "Borrowed balance", true));
  const available = isolatedAvailable();
  let availableBalance: string;
  try {
    availableBalance = amount(available, "Available futures balance");
  } catch (err) {
    if (err instanceof TradeRiskError && !err.details) {
      err.details = { accountConfiguration };
    }
    throw err;
  }
  return {
    availableBalance,
    accountBalance: amount(coin.equity, "USDT equity", true),
    takerFeeRate: amount(
      fees.result?.list?.[0]?.takerFeeRate,
      "Bybit taker fee",
      true,
    ),
    marginMode: mode === "ISOLATED_MARGIN" ? "isolated" : "cross",
    accountConfiguration,
    rules: {
      symbol,
      quantityStep: amount(info.lotSizeFilter?.qtyStep, "Quantity step"),
      minimumQuantity: amount(
        info.lotSizeFilter?.minOrderQty,
        "Minimum quantity",
      ),
      maximumQuantity: D.min(
        decimal(info.lotSizeFilter?.maxOrderQty, "Maximum quantity"),
        decimal(
          info.lotSizeFilter?.maxMktOrderQty,
          "Maximum stop-exit quantity",
        ),
      ).toFixed(),
      minimumNotional: amount(
        info.lotSizeFilter?.minNotionalValue,
        "Minimum notional",
        true,
      ),
      priceTickSize: amount(info.priceFilter?.tickSize, "Price tick"),
      contractSize: "1",
      minimumLeverage: amount(
        info.leverageFilter?.minLeverage,
        "Minimum leverage",
      ),
      maximumLeverage: amount(
        info.leverageFilter?.maxLeverage,
        "Maximum leverage",
      ),
      leverageStep: amount(info.leverageFilter?.leverageStep, "Leverage step"),
      tiers: riskRows
        .map((r, index) => ({
          maximumNotional: amount(r.riskLimitValue, "Tier position limit"),
          // Bybit can leave the lowest tier's deduction empty. Its deduction
          // is zero; higher tiers still require an explicit, valid value.
          maintenanceDeduction: amount(
            index === 0 && r.isLowestRisk === 1 && (r.mmDeduction == null || r.mmDeduction === "")
              ? "0" : r.mmDeduction,
            "Bybit maintenance deduction", true,
          ),
          maximumLeverage: amount(r.maxLeverage, "Tier leverage"),
          maintenanceRate: amount(
            r.maintenanceMargin,
            "Maintenance rate",
            true,
          ),
          initialMarginRate: amount(
            r.initialMargin,
            "Initial margin rate",
            true,
          ),
        })),
    },
  };
}

async function okxContext(
  api: ExchangeRequest,
  symbol: string,
): Promise<FuturesContext> {
  const family = symbol.replace(/-SWAP$/, "");
  const [instrument, wallet, settings, fees, limits] = await Promise.all([
    api("GET", "/api/v5/public/instruments", {
      instType: "SWAP",
      instId: symbol,
    }),
    api("GET", "/api/v5/account/balance", { ccy: "USDT" }),
    api("GET", "/api/v5/account/config"),
    api("GET", "/api/v5/account/trade-fee", {
      instType: "SWAP",
      instFamily: family,
    }),
    api("GET", "/api/v5/public/position-tiers", {
      instType: "SWAP",
      tdMode: "isolated",
      instFamily: family,
    }),
  ]);
  const info = instrument.data?.find((r: any) => r.instId === symbol),
    config = settings.data?.[0];
  if (
    !info ||
    info.state !== "live" ||
    info.ctType !== "linear" ||
    info.settleCcy !== "USDT" ||
    info.ctValCcy !== family.split("-")[0]
  )
    throw new TradeRiskError(
      "UNSUPPORTED_INSTRUMENT",
      "OKX requires an active linear USDT swap with a base-asset contract value.",
    );
  if (
    !config ||
    config.posMode !== "net_mode" ||
    !["2", "3"].includes(config.acctLv)
  )
    throw rejectMode();
  const coin = wallet.data?.[0]?.details?.find((c: any) => c.ccy === "USDT");
  if (!coin)
    throw new TradeRiskError(
      "BALANCE_UNAVAILABLE",
      "No available USDT futures balance was returned by OKX.",
    );
  const available = amount(coin.availEq, "OKX available USDT equity", true);
  const contractSize = decimal(info.ctVal, "Contract value").mul(
    decimal(info.ctMult, "Contract multiplier"),
  );
  // OKX fee debits are negative numbers; rebates must never increase the risk budget.
  const taker = new D(fees.data?.[0]?.takerU ?? fees.data?.[0]?.taker);
  if (!taker.isFinite())
    throw new TradeRiskError(
      "FEE_UNAVAILABLE",
      "OKX trading fee information is unavailable.",
    );
  return {
    availableBalance: amount(available, "Available futures balance"),
    accountBalance: amount(coin.eq, "USDT equity", true),
    takerFeeRate: D.max(0, taker.neg()).toFixed(),
    marginMode: "isolated",
    rules: {
      symbol,
      quantityStep: amount(info.lotSz, "Contract step"),
      minimumQuantity: amount(info.minSz, "Minimum contracts"),
      maximumQuantity: D.min(
        decimal(info.maxLmtSz, "Maximum contracts"),
        decimal(info.maxMktSz, "Maximum stop-exit contracts"),
      ).toFixed(),
      minimumNotional: "0",
      priceTickSize: amount(info.tickSz, "Price tick"),
      contractSize: contractSize.toFixed(),
      minimumLeverage: "1",
      maximumLeverage: amount(info.lever, "Maximum leverage"),
      leverageStep: "1",
      tiers: array(limits.data, "OKX margin tiers").map((r) => ({
        minimumOrderQuantity: amount(r.minSz, "Tier minimum contracts", true),
        maximumOrderQuantity: amount(r.maxSz, "Tier contract limit"),
        maximumLeverage: amount(r.maxLever, "Tier leverage"),
        maintenanceRate: amount(r.mmr, "Maintenance rate", true),
        initialMarginRate: amount(r.imr, "Initial margin rate", true),
      })),
    },
  };
}

async function bitgetContext(
  api: ExchangeRequest,
  symbol: string,
): Promise<FuturesContext> {
  const params = { symbol, category: BITGET_CATEGORY };
  const [instrument, settings, wallet, limits, fees, available] = await Promise.all([
    api("GET", "/api/v3/market/instruments", params),
    api("GET", "/api/v3/account/settings"),
    api("GET", "/api/v3/account/assets"),
    api("GET", "/api/v3/market/position-tier", params),
    api("GET", "/api/v3/account/fee-rate", params),
    bitgetAvailableBalance(api, symbol),
  ]);
  const info = bitgetList(instrument.data, "instruments").find(r => r.symbol === symbol && r.category === BITGET_CATEGORY);
  if (!info || info.status !== "online" || info.quoteCoin !== "USDT" || info.type !== "perpetual") {
    throw new TradeRiskError("UNSUPPORTED_INSTRUMENT", "Bitget UTA requires an active USDT perpetual futures instrument.");
  }
  bitgetSymbolSettings(settings.data, symbol);
  const coin = bitgetList(wallet.data?.assets, "assets").find(r => r.coin === "USDT");
  if (!coin) throw new TradeRiskError("BALANCE_UNAVAILABLE", "Bitget UTA did not return a USDT balance.");
  return {
    availableBalance: amount(available, "Bitget available isolated margin"),
    accountBalance: amount(coin.equity, "USDT equity", true),
    takerFeeRate: amount(fees.data?.takerFeeRate, "Bitget UTA account taker fee", true),
    marginMode: "isolated",
    rules: {
      symbol,
      quantityStep: amount(info.quantityMultiplier, "Quantity step"),
      minimumQuantity: amount(info.minOrderQty, "Minimum quantity"),
      maximumQuantity: D.min(decimal(info.maxOrderQty, "Maximum quantity"), decimal(info.maxMarketOrderQty, "Maximum stop-exit quantity")).toFixed(),
      minimumNotional: amount(info.minOrderAmount, "Minimum notional", true),
      priceTickSize: amount(info.priceMultiplier, "Price tick"),
      contractSize: "1",
      minimumLeverage: amount(info.minLeverage, "Minimum leverage"),
      maximumLeverage: amount(info.maxLeverage, "Maximum leverage"),
      leverageStep: "1",
      openingMarginBufferRate: amount(info.openCostUpRatio, "Opening margin allowance", true),
      tiers: bitgetList(limits.data, "margin tiers").map(r => ({
        maximumNotional: amount(r.maxTierValue, "Tier position limit"),
        minimumNotional: amount(r.minTierValue, "Tier start", true),
        maximumLeverage: amount(r.leverage, "Tier leverage"),
        maintenanceRate: amount(r.mmr, "Maintenance rate", true),
      })),
    },
  };
}

export async function getFuturesContext(
  exchange: ExchangeId,
  credentials: RawCredentials,
  pair: string,
  request = exchangeApi(exchange, credentials),
) {
  if (!["bybit", "okx", "bitget"].includes(exchange)) throw new TradeRiskError("UNSUPPORTED_EXCHANGE", "Exchange is not supported for futures planning.");
  const symbol = futuresSymbol(exchange, pair);
  const symbolFree = await assertSymbolFree(exchange, request, symbol);
  return exchange === "bybit"
    ? bybitContext(request, symbol, symbolFree?.positionIndices)
    : exchange === "okx"
      ? okxContext(request, symbol)
      : bitgetContext(request, symbol);
}

export async function configureLeverage(
  exchange: ExchangeId,
  credentials: RawCredentials,
  context: FuturesContext,
  sizing: RiskSnapshot,
  request = exchangeApi(exchange, credentials),
) {
  const symbol = context.rules.symbol,
    leverage = String(sizing.leverage);
  // Recheck before touching leverage so existing symbol exposure is never reconfigured.
  await assertSymbolFree(exchange, request, symbol);
  if (exchange === "bybit") {
    await request(
      "POST",
      "/v5/position/set-leverage",
      {
        category: "linear",
        symbol,
        buyLeverage: leverage,
        sellLeverage: leverage,
      },
      [110043],
    );
    const result = await request("GET", "/v5/position/list", {
      category: "linear",
      symbol,
    });
    if (
      !result.result?.list?.length ||
      result.result.list.some(
        (p: any) =>
          p.positionIdx !== 0 ||
          Number(p.size) !== 0 ||
          !new D(p.leverage).eq(leverage),
      )
    )
      throw new TradeRiskError(
        "LEVERAGE_VERIFICATION_FAILED",
        "Bybit did not confirm the requested one-way leverage.",
      );
  } else if (exchange === "okx") {
    await request("POST", "/api/v5/account/set-leverage", {
      instId: symbol,
      lever: leverage,
      mgnMode: "isolated",
    });
    const result = await request("GET", "/api/v5/account/leverage-info", {
      instId: symbol,
      mgnMode: "isolated",
    });
    if (
      !result.data?.length ||
      result.data.some(
        (p: any) => p.mgnMode !== "isolated" || !new D(p.lever).eq(leverage),
      )
    )
      throw new TradeRiskError(
        "LEVERAGE_VERIFICATION_FAILED",
        "OKX did not confirm isolated leverage for this swap.",
      );
  } else {
    const before = await request("GET", "/api/v3/account/settings");
    bitgetSymbolSettings(before.data, symbol);
    await request("POST", "/api/v3/account/set-leverage", {
      symbol, category: BITGET_CATEGORY, marginMode: "isolated",
      posSide: new D(sizing.stopLossPrice).lt(sizing.entryPrice) ? "long" : "short", leverage,
    });
    const result = await request("GET", "/api/v3/account/settings");
    const config = bitgetSymbolSettings(result.data, symbol);
    if (!decimal(config.leverage, "Bitget UTA leverage").eq(leverage)) {
      throw new TradeRiskError("LEVERAGE_VERIFICATION_FAILED", "Bitget UTA did not confirm the requested isolated leverage.");
    }
  }
}

export async function refreshAvailableFuturesBalance(
  exchange: ExchangeId,
  credentials: RawCredentials,
  context: FuturesContext,
  request = exchangeApi(exchange, credentials),
) {
  if (exchange === "bybit") {
    const result = await request("GET", "/v5/account/wallet-balance", {
      accountType: "UNIFIED",
    });
    const account = result.result?.list?.[0],
      coin = account?.coin?.find((c: any) => c.coin === "USDT");
    if (!coin)
      throw new TradeRiskError(
        "BALANCE_UNAVAILABLE",
        "Bybit did not return an available USDT balance.",
      );
    const available =
      context.marginMode === "isolated"
        ? decimal(coin.walletBalance, "Wallet balance", true)
            .minus(decimal(coin.totalPositionIM, "Position margin", true))
            .minus(decimal(coin.totalOrderIM, "Order margin", true))
            .minus(decimal(coin.locked, "Locked balance", true))
            .minus(coin.bonus ?? "0")
            .minus(coin.spotBorrow ?? "0")
        : D.min(
            decimal(account.totalAvailableBalance, "Available margin", true),
            decimal(coin.walletBalance, "USDT balance", true)
              .minus(coin.spotBorrow ?? "0")
              .minus(coin.bonus ?? "0"),
          );
    return amount(available, "Available futures balance");
  }
  if (exchange === "okx") {
    const result = await request("GET", "/api/v5/account/balance", {
      ccy: "USDT",
    });
    return amount(
      result.data?.[0]?.details?.find((c: any) => c.ccy === "USDT")?.availEq,
      "Available futures balance",
    );
  }
  const settings = await request("GET", "/api/v3/account/settings");
  bitgetSymbolSettings(settings.data, context.rules.symbol);
  return bitgetAvailableBalance(request, context.rules.symbol);
}

const BYBIT_DIAGNOSTIC_AUDIT_ACTION = "Bybit Account Configuration Rejected";
const BYBIT_DIAGNOSTIC_DEDUP_MS = 5 * 60_000;

export async function recordBybitConfigurationDiagnosticAudit(params: {
  userId: mongoose.Types.ObjectId;
  exchangeConnectionId: mongoose.Types.ObjectId | string;
  source: "executeTrade" | "previewTrade";
  error: TradeRiskError;
}): Promise<void> {
  const accountConfiguration = params.error.details?.accountConfiguration;
  if (!accountConfiguration) return;

  try {
    const connectionObjectId = mongoose.isValidObjectId(params.exchangeConnectionId)
      ? new mongoose.Types.ObjectId(String(params.exchangeConnectionId))
      : undefined;
    const recent = connectionObjectId
      ? await AuditLog.findOne({
          userId: params.userId,
          targetId: connectionObjectId,
          action: BYBIT_DIAGNOSTIC_AUDIT_ACTION,
          timestamp: { $gte: new Date(Date.now() - BYBIT_DIAGNOSTIC_DEDUP_MS) },
        })
          .sort({ timestamp: -1 })
          .select("details")
          .lean()
      : null;

    const recentDetails = recent?.details as Record<string, any> | undefined;
    if (
      recentDetails &&
      recentDetails.errorCode === params.error.code &&
      JSON.stringify(recentDetails.accountConfiguration) ===
        JSON.stringify(accountConfiguration)
    ) {
      return;
    }

    await AuditLog.create({
      userId: params.userId,
      action: BYBIT_DIAGNOSTIC_AUDIT_ACTION,
      ...(connectionObjectId
        ? { targetId: connectionObjectId, targetType: "ExchangeConnection" }
        : {}),
      timestamp: new Date(),
      details: {
        exchangeConnectionId: String(params.exchangeConnectionId),
        source: params.source,
        errorCode: params.error.code,
        message: params.error.message,
        accountConfiguration,
      },
    });
  } catch {
    // Non-blocking: diagnostic audit persistence must never alter trade responses.
  }
}
