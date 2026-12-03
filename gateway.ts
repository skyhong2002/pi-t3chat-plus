/**
 * Gateway mode: use t3.chat models served by an OpenAI-compatible gateway
 * (e.g. CLIProxyAPI in front of a proxy-server.ts on another machine) instead
 * of a local proxy and a local t3.chat login.
 *
 * The gateway exposes each t3.chat model as "t3-<id>". Pi registers those ids
 * as-is and borrows context window, name and reasoning flags from t3.chat's
 * public model catalog (no cookies needed) by looking up the bare id.
 *
 * Environment:
 *   PI_T3CHAT_GATEWAY_URL       gateway base URL, e.g. http://127.0.0.1:8317/v1 (enables gateway mode)
 *   PI_T3CHAT_GATEWAY_KEY_FILE  file holding the gateway client key (default ~/.config/ai-gateway/t3-client.key)
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ModelInfo } from "./catalog.ts";
import { modelToPiModel } from "./models.ts";

export const GATEWAY_MODEL_PREFIX = "t3-";
export const DEFAULT_GATEWAY_KEY_FILE = path.join(os.homedir(), ".config", "ai-gateway", "t3-client.key");
const MODELS_TIMEOUT_MS = 8_000;

export interface GatewayConfig {
  baseUrl: string;
  keyFile: string;
}

function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** Returns the gateway config, or null when PI_T3CHAT_GATEWAY_URL is unset (local mode). */
export function readGatewayConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig | null {
  const raw = env.PI_T3CHAT_GATEWAY_URL?.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`PI_T3CHAT_GATEWAY_URL is not a valid URL: "${raw}"`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`PI_T3CHAT_GATEWAY_URL must be http(s), got "${url.protocol}"`);
  }
  return {
    baseUrl: raw.replace(/\/+$/, ""),
    keyFile: expandHome(env.PI_T3CHAT_GATEWAY_KEY_FILE?.trim() || DEFAULT_GATEWAY_KEY_FILE),
  };
}

/** Reads the client key (first line, trimmed). Errors never include the file's contents. */
export function readGatewayKey(keyFile: string): string {
  let raw: string;
  try {
    raw = fs.readFileSync(keyFile, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? "read error";
    throw new Error(`cannot read gateway key file ${keyFile} (${code})`);
  }
  const key = raw.split(/\r?\n/)[0]?.trim() ?? "";
  if (!key) throw new Error(`gateway key file ${keyFile} is empty`);
  return key;
}

type FetchLike = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}>;

/** Lists the gateway's model ids that start with "t3-". */
export async function fetchGatewayModelIds(
  config: GatewayConfig,
  key: string,
  options: { timeoutMs?: number; fetchFn?: FetchLike } = {},
): Promise<string[]> {
  const fetchFn: FetchLike = options.fetchFn ?? ((url, init) => fetch(url, init));
  const resp = await fetchFn(`${config.baseUrl}/models`, {
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
    signal: AbortSignal.timeout(options.timeoutMs ?? MODELS_TIMEOUT_MS),
  });
  if (!resp.ok) throw new Error(`gateway /models answered HTTP ${resp.status}`);
  return t3ModelIds(await resp.json());
}

/** Extracts unique "t3-" ids from an OpenAI /v1/models body. */
export function t3ModelIds(body: unknown): string[] {
  const data = (body as { data?: unknown })?.data;
  if (!Array.isArray(data)) return [];
  const ids: string[] = [];
  for (const entry of data) {
    const id = (entry as { id?: unknown })?.id;
    // t3.chat ids never contain "/", while gateway account prefixes do
    // (e.g. "t3-codex-gwenyth/gpt-6.2-sol"), so those are not t3.chat models.
    if (typeof id === "string" && id.startsWith(GATEWAY_MODEL_PREFIX) && id.length > GATEWAY_MODEL_PREFIX.length
        && !id.includes("/") && !ids.includes(id)) {
      ids.push(id);
    }
  }
  return ids;
}

function stubModelInfo(bareId: string): ModelInfo {
  return {
    id: bareId,
    name: bareId,
    provider: "t3chat",
    developer: "t3chat",
    requiresPro: false,
    premium: false,
    disabled: false,
    legacy: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, fixed: 0 },
    limits: { appMaxInputTokens: 0, appMaxOutputTokens: 0, providerMaxInputTokens: 0, providerMaxOutputTokens: 0 },
    features: [],
    creditAmount: 0,
  };
}

/**
 * Maps gateway ids ("t3-claude-fable-5") to Pi models. Metadata comes from the
 * catalog entry of the bare id; ids missing from the catalog get conservative defaults.
 */
export function gatewayModelsToPiModels(ids: string[], catalog: Map<string, ModelInfo> | null | undefined) {
  return t3ModelIds({ data: ids.map((id) => ({ id })) }).map((id) => {
    const bareId = id.slice(GATEWAY_MODEL_PREFIX.length);
    const info = catalog?.get(bareId) ?? stubModelInfo(bareId);
    return { ...modelToPiModel(info), id };
  });
}
