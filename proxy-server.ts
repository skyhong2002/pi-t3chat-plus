/**
 * Standalone t3.chat upstream proxy.
 *
 * Runs proxy.ts outside Pi (e.g. as a launchd agent) so a gateway such as
 * CLIProxyAPI can serve t3.chat models to other machines:
 *
 *   GET  /health               liveness (no auth)
 *   GET  /v1/models            t3.chat catalog ids
 *   POST /v1/chat/completions  OpenAI Chat Completions, streaming or not
 *
 * Every /v1 request needs "Authorization: Bearer <key>". Listens on
 * 127.0.0.1 only and exits if the port is taken.
 *
 * Run: node proxy-server.ts   (Node 22.18+ strips the types)
 *
 * Environment:
 *   PI_T3CHAT_PROXY_PORT      port on 127.0.0.1 (default 18320)
 *   PI_T3CHAT_PROXY_KEY_FILE  file whose first line is the bearer key (preferred)
 *   PI_T3CHAT_PROXY_KEY       the bearer key itself (when no key file is used)
 *   PI_CODING_AGENT_DIR       Pi agent dir holding pi-t3chat-auth/credentials.json
 */
import * as fs from "node:fs";
import { setProxySecret, startProxy, stopProxy } from "./proxy.ts";
import { setNotifier } from "./log.ts";
import { getCredentialsPath, loadCredentials } from "./auth.ts";

const HOST = "127.0.0.1";
const DEFAULT_PORT = 18320;
export const MIN_KEY_LENGTH = 32;
const TAG = "[pi-t3chat-proxy]";

export interface ProxyServerConfig {
  port: number;
  key: string;
  /** Where the key came from, for logs; never the key itself. */
  keySource: string;
  agentDir?: string;
}

type ReadFile = (path: string) => string;

const defaultReadFile: ReadFile = (p) => fs.readFileSync(p, "utf8");

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_PORT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`PI_T3CHAT_PROXY_PORT must be an integer between 1 and 65535, got "${raw}"`);
  }
  return n;
}

/** Reads and validates the server config. Errors name the source but never echo a key. */
export function readProxyConfig(env: NodeJS.ProcessEnv = process.env, readFile: ReadFile = defaultReadFile): ProxyServerConfig {
  const port = parsePort(env.PI_T3CHAT_PROXY_PORT);
  const keyFile = env.PI_T3CHAT_PROXY_KEY_FILE?.trim();
  const inlineKey = env.PI_T3CHAT_PROXY_KEY;

  let key: string;
  let keySource: string;
  if (keyFile) {
    if (inlineKey !== undefined && inlineKey !== "") {
      throw new Error("set PI_T3CHAT_PROXY_KEY_FILE or PI_T3CHAT_PROXY_KEY, not both");
    }
    let raw: string;
    try {
      raw = readFile(keyFile);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "read error";
      throw new Error(`cannot read PI_T3CHAT_PROXY_KEY_FILE ${keyFile} (${code})`);
    }
    key = raw.split(/\r?\n/)[0]?.trim() ?? "";
    keySource = keyFile;
  } else if (inlineKey !== undefined && inlineKey.trim() !== "") {
    key = inlineKey.trim();
    keySource = "PI_T3CHAT_PROXY_KEY";
  } else {
    throw new Error("refusing to start without a key: set PI_T3CHAT_PROXY_KEY_FILE (or PI_T3CHAT_PROXY_KEY)");
  }

  if (key.length < MIN_KEY_LENGTH) {
    throw new Error(`the key from ${keySource} must be at least ${MIN_KEY_LENGTH} characters (got ${key.length})`);
  }
  if (/[\s\x00-\x1f\x7f]/.test(key)) {
    throw new Error(`the key from ${keySource} must not contain whitespace or control characters`);
  }

  return { port, key, keySource, agentDir: env.PI_CODING_AGENT_DIR?.trim() || undefined };
}

function stderrLog(message: string, level: string): void {
  process.stderr.write(`${new Date().toISOString()} ${TAG} ${level}: ${message}\n`);
}

/** A key file anyone else can read defeats the bearer check; say so loudly. */
function warnIfKeyFileIsShared(keySource: string): void {
  if (keySource === "PI_T3CHAT_PROXY_KEY") return;
  try {
    const mode = fs.statSync(keySource).mode & 0o777;
    if (mode & 0o077) stderrLog(`key file ${keySource} has mode ${mode.toString(8)}; chmod 600 it`, "warning");
  } catch {}
}

/** Starts the proxy on 127.0.0.1:<port> with the configured key; rejects if the port is taken. */
export async function startProxyServer(config: ProxyServerConfig): Promise<number> {
  // Route proxy logs to stderr right away so log.ts never buffers them in memory.
  setNotifier(stderrLog);
  setProxySecret(config.key);
  warnIfKeyFileIsShared(config.keySource);
  try {
    if (!loadCredentials()) {
      stderrLog(`no t3.chat login at ${getCredentialsPath()}; chat requests will get 503 until one exists`, "warning");
    }
  } catch (e) {
    stderrLog(`t3.chat login at ${getCredentialsPath()} is unreadable: ${e instanceof Error ? e.message : String(e)}`, "warning");
  }
  // The gateway's HAProxy marks an engine down on any 5xx, so t3.chat failures
  // are answered with 424 (Failed Dependency) rather than 502/503/500.
  const port = await startProxy(config.port, { strict: true, logUpstreamErrors: true, serverErrorStatus: 424 });
  stderrLog(`listening on http://${HOST}:${port}/v1 (key from ${config.keySource})`, "info");
  return port;
}

export { stopProxy as stopProxyServer };

async function main(): Promise<void> {
  let config: ProxyServerConfig;
  try {
    config = readProxyConfig();
  } catch (e) {
    stderrLog(e instanceof Error ? e.message : String(e), "error");
    process.exit(2);
  }
  try {
    await startProxyServer(config);
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    const reason = err.code === "EADDRINUSE" ? `port ${config.port} on ${HOST} is already in use` : err.message;
    stderrLog(`could not start: ${reason}`, "error");
    process.exit(1);
  }
  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    stderrLog(`${signal}: shutting down`, "info");
    // Streams in flight get a few seconds to finish before the process exits anyway.
    setTimeout(() => process.exit(0), 5_000).unref();
    void stopProxy().then(() => process.exit(0));
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
}

if (import.meta.main ?? process.argv[1]?.endsWith("proxy-server.ts")) {
  void main();
}
