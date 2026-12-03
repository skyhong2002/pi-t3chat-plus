/**
 * Standalone t3.chat quota endpoint.
 *
 * Runs outside Pi (e.g. as a launchd agent) so T3 Code, or any local tool, can
 * poll t3.chat limits at a fixed loopback URL:
 *
 *   GET /quota   T3 Code HTTP quota source (HttpQuotaResponse v1)
 *   GET /status  normalized t3.chat usage numbers
 *   GET /healthz liveness
 *
 * Run: node quota-server.ts   (Node 22.18+ strips the types)
 *
 * Environment:
 *   PI_T3CHAT_QUOTA_PORT      port on 127.0.0.1 (default 18318)
 *   PI_T3CHAT_QUOTA_INSTANCE  T3 Code provider instance id to bind, e.g. pi-t3chat
 *   PI_T3CHAT_QUOTA_TOKEN     optional; when set, requests need "Authorization: Bearer <token>"
 *   PI_T3CHAT_QUOTA_TTL       seconds to cache a reading (default 60, minimum 15)
 *   PI_CODING_AGENT_DIR       Pi agent dir holding pi-t3chat-auth/credentials.json
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { loadCredentials } from "./auth.ts";
import { getCustomerData, type CustomerData } from "./usage.ts";
import { isValidProviderInstanceId, toHttpQuotaResponse } from "./quota.ts";

const HOST = "127.0.0.1";
const DEFAULT_PORT = 18318;
/** Serve the last good reading for this long when t3.chat is unreachable. */
const STALE_LIMIT_MS = 15 * 60 * 1000;
/** Answer within T3 Code's 10 s poll timeout even while t3.chat is slow. */
const READ_DEADLINE_MS = 8_000;

function intFromEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}, got "${raw}"`);
  }
  return n;
}

export interface QuotaServerConfig {
  port: number;
  ttlMs: number;
  providerInstanceId?: string;
  token?: string;
}

export function readConfig(): QuotaServerConfig {
  const instance = process.env.PI_T3CHAT_QUOTA_INSTANCE?.trim() || undefined;
  if (instance && !isValidProviderInstanceId(instance)) {
    throw new Error(`PI_T3CHAT_QUOTA_INSTANCE "${instance}" is not a valid T3 Code provider instance id`);
  }
  return {
    port: intFromEnv("PI_T3CHAT_QUOTA_PORT", DEFAULT_PORT, 1, 65535),
    ttlMs: intFromEnv("PI_T3CHAT_QUOTA_TTL", 60, 15, 3600) * 1000,
    providerInstanceId: instance,
    token: process.env.PI_T3CHAT_QUOTA_TOKEN?.trim() || undefined,
  };
}

interface Reading {
  customer: CustomerData;
  fetchedAt: number;
}

type Fetcher = () => Promise<CustomerData>;

const defaultFetcher: Fetcher = async () => {
  const creds = loadCredentials();
  if (!creds) throw new Error("not signed in to t3.chat (run /login t3chat in Pi)");
  return getCustomerData(creds.cookies);
};

/** Caches readings, shares one in-flight request, and falls back to a recent good reading. */
export function makeReader(
  ttlMs: number,
  fetcher: Fetcher = defaultFetcher,
  now: () => number = Date.now,
  deadlineMs: number = READ_DEADLINE_MS,
) {
  let last: Reading | null = null;
  let inflight: Promise<Reading> | null = null;

  return async function read(): Promise<{ reading: Reading; stale: boolean }> {
    if (last && now() - last.fetchedAt < ttlMs) return { reading: last, stale: false };
    if (!inflight) {
      const pending = fetcher()
        .then((customer) => (last = { customer, fetchedAt: now() }))
        .finally(() => {
          inflight = null;
        });
      // A read that outlives every waiting caller must not surface as an unhandled rejection.
      pending.catch(() => {});
      inflight = pending;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("t3.chat did not respond in time")), deadlineMs);
    });
    try {
      return { reading: await Promise.race([inflight, deadline]), stale: false };
    } catch (error) {
      if (last && now() - last.fetchedAt < STALE_LIMIT_MS) return { reading: last, stale: true };
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };
}

function send(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
    ...extra,
  });
  res.end(text);
}

function tokenMatches(header: string | undefined, token: string): boolean {
  const match = /^Bearer\s+(.+)$/i.exec(header ?? "");
  if (!match) return false;
  const given = Buffer.from(match[1].trim());
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Only loopback Host headers are served, so a DNS-rebound web page cannot read the endpoint. */
function isLoopbackHost(host: string | undefined, port: number): boolean {
  if (!host) return false;
  const h = host.toLowerCase();
  // A client omits the port from Host when it is the scheme default.
  return ["127.0.0.1", "localhost", "[::1]"].some((name) => h === `${name}:${port}` || (port === 80 && h === name));
}

export function makeHandler(config: QuotaServerConfig, read: ReturnType<typeof makeReader>) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!isLoopbackHost(req.headers.host, config.port)) {
      send(res, 421, { error: "misdirected request" });
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      send(res, 405, { error: "method not allowed" }, { Allow: "GET, HEAD" });
      return;
    }
    const url = new URL(req.url ?? "/", `http://${HOST}`);
    if (url.pathname === "/healthz") {
      send(res, 200, { ok: true });
      return;
    }
    if (url.pathname !== "/quota" && url.pathname !== "/status") {
      send(res, 404, { error: "not found" });
      return;
    }
    if (config.token && !tokenMatches(req.headers.authorization, config.token)) {
      send(res, 401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" });
      return;
    }

    let result: Awaited<ReturnType<typeof read>>;
    try {
      result = await read();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[pi-t3chat-quota] read failed: ${message}`);
      send(res, 502, { error: message });
      return;
    }

    const { customer, fetchedAt } = result.reading;
    const headers = {
      "X-Quota-Fetched-At": new Date(fetchedAt).toISOString(),
      ...(result.stale ? { "X-Quota-Stale": "true" } : {}),
    };
    if (url.pathname === "/quota") {
      const instance = url.searchParams.get("instance")?.trim() || config.providerInstanceId;
      if (instance && !isValidProviderInstanceId(instance)) {
        send(res, 400, { error: "invalid instance" });
        return;
      }
      send(res, 200, toHttpQuotaResponse(customer, { providerInstanceId: instance }), headers);
      return;
    }
    send(
      res,
      200,
      {
        fetchedAt: new Date(fetchedAt).toISOString(),
        stale: result.stale,
        subTier: customer.subTier ?? null,
        usageBand: customer.usageBand ?? null,
        balance: customer.balance,
        fourHour: {
          usedPercent: customer.usageFourHourPercentage,
          resetsAt: customer.usageFourHourNextResetAt ? new Date(customer.usageFourHourNextResetAt).toISOString() : null,
        },
        month: {
          usedPercent: customer.usageMonthPercentage,
          resetsAt: customer.usageMonthNextResetAt ? new Date(customer.usageMonthNextResetAt).toISOString() : null,
        },
        periodUsedPercent: customer.usagePeriodPercentage,
      },
      headers,
    );
  };
}

export function startQuotaServer(config: QuotaServerConfig = readConfig()) {
  const read = makeReader(config.ttlMs);
  const handler = makeHandler(config, read);
  const server = createServer((req, res) => {
    handler(req, res).catch((error) => {
      console.error(`[pi-t3chat-quota] handler error: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) send(res, 500, { error: "internal error" });
      else res.destroy();
    });
  });
  server.listen(config.port, HOST, () => {
    console.error(`[pi-t3chat-quota] listening on http://${HOST}:${config.port}/quota`);
  });
  return server;
}

if (import.meta.main ?? process.argv[1]?.endsWith("quota-server.ts")) {
  const server = startQuotaServer();
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
