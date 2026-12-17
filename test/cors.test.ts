import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import cors from "cors";
import {
  buildAllowedOrigins,
  createCorsOptions,
  globalErrorHandler,
} from "../src/middleware/corsConfig.js";

async function withCorsServer(
  env: NodeJS.ProcessEnv,
  fn: (baseUrl: string) => Promise<void>,
) {
  const app = express();
  app.use(cors(createCorsOptions(env)));
  app.post("/api/admin/auth/login", (_req, res) => {
    res.status(200).json({ status: "success" });
  });
  app.use(globalErrorHandler);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
}

test("buildAllowedOrigins normalizes trailing slashes, supports FRONTEND_URLS, and ignores wildcard", () => {
  const origins = buildAllowedOrigins({
    FRONTEND_URL: "https://custom.scopytrade.com///",
    FRONTEND_LOCALHOST: "http://localhost:3001/",
    FRONTEND_URLS:
      " https://preview.scopytrade.com/ , *, https://www.scopytrade.com/ ",
  } as NodeJS.ProcessEnv);

  assert.ok(origins.includes("https://scopy-trade-frontend.vercel.app"));
  assert.ok(origins.includes("https://www.scopytrade.com"));
  assert.ok(origins.includes("https://custom.scopytrade.com"));
  assert.ok(origins.includes("http://localhost:3001"));
  assert.ok(origins.includes("https://preview.scopytrade.com"));
  assert.ok(!origins.includes("*"), "Wildcard origin must never be allowed");
  assert.equal(
    origins.filter((o) => o === "https://www.scopytrade.com").length,
    1,
    "Duplicate origins should be deduplicated",
  );
});

test("CORS allows Vercel, www.scopytrade.com, local dev, FRONTEND_URLS, and no-Origin requests with credentials", async () => {
  const env = {
    FRONTEND_URL: "https://app.scopytrade.com/",
    FRONTEND_LOCALHOST: "http://localhost:3001/",
    FRONTEND_URLS: "https://staging.scopytrade.com/",
  } as NodeJS.ProcessEnv;

  await withCorsServer(env, async (baseUrl) => {
    for (const origin of [
      "https://scopy-trade-frontend.vercel.app",
      "https://www.scopytrade.com",
      "https://app.scopytrade.com",
      "http://localhost:3001",
      "https://staging.scopytrade.com",
    ]) {
      const res = await fetch(`${baseUrl}/api/admin/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: origin,
        },
        body: "{}",
      });
      assert.equal(res.status, 200, `Expected 200 for ${origin}`);
      assert.equal(res.headers.get("access-control-allow-origin"), origin);
      assert.equal(res.headers.get("access-control-allow-credentials"), "true");
    }

    // Request without Origin header
    const noOriginRes = await fetch(`${baseUrl}/api/admin/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(noOriginRes.status, 200);
    assert.equal(noOriginRes.headers.get("access-control-allow-origin"), null);
  });
});

test("CORS rejects unknown origins with HTTP 403 and no internal exception details", async () => {
  await withCorsServer({} as NodeJS.ProcessEnv, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/admin/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example.com",
      },
      body: "{}",
    });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get("access-control-allow-origin"), null);
    const body = (await res.json()) as { status: string; message: string };
    assert.deepEqual(body, {
      status: "fail",
      message: "Origin not allowed",
    });
  });
});
