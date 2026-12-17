import type { CorsOptions } from "cors";
import type { NextFunction, Request, Response } from "express";

const DEFAULT_ALLOWED_ORIGINS = [
  "https://scopy-trade-frontend.vercel.app",
  "https://www.scopytrade.com",
];

export class CorsOriginError extends Error {
  readonly status = 403;

  constructor() {
    super("CORS origin denied");
    this.name = "CorsOriginError";
  }
}

export function normalizeOrigin(origin: string): string {
  const trimmed = origin.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed === "*") return "";
  return trimmed;
}

export function buildAllowedOrigins(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const configured = [
    ...DEFAULT_ALLOWED_ORIGINS,
    env.FRONTEND_URL ?? "",
    env.FRONTEND_LOCALHOST ?? "",
    ...(env.FRONTEND_URLS ?? "").split(","),
  ];

  return Array.from(
    new Set(configured.map(normalizeOrigin).filter(Boolean)),
  );
}

export function createCorsOptions(
  env: NodeJS.ProcessEnv = process.env,
): CorsOptions {
  const allowedOrigins = new Set(buildAllowedOrigins(env));

  return {
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      const normalized = normalizeOrigin(origin);
      if (normalized && allowedOrigins.has(normalized)) {
        return callback(null, true);
      }
      return callback(new CorsOriginError());
    },
    credentials: true,
    methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "X-CSRF-Token", "Idempotency-Key"],
  };
}

export function globalErrorHandler(
  err: any,
  req: Request,
  res: Response,
  _next: NextFunction,
) {
  if (err instanceof CorsOriginError) {
    return res.status(403).json({
      status: "fail",
      message: "Origin not allowed",
    });
  }

  console.error("Unhandled request error", {
    method: req.method,
    path: req.originalUrl,
    name: err?.name,
  });
  const status = err?.type === "entity.too.large" ? 413 : 500;
  return res.status(status).json({
    status: "error",
    message: status === 413 ? "Request body is too large" : "Internal Server Error",
  });
}
