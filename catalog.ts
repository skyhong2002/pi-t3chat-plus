/**
 * Model discovery for t3.chat.
 *
 * t3.chat doesn't expose a model list API. Models are embedded in the
 * JavaScript bundles served from the homepage. This module scrapes
 * t3.chat, finds /assets/*.js chunks, and parses model definitions
 * from the JS using regex.
 *
 * Tries wreq-js (TLS impersonation) first, falls back to standard fetch.
 */
import { logError } from "./log.ts";

export interface ModelInfo {
  id: string;
  name: string;
  provider: string;
  developer: string;
  requiresPro: boolean;
  premium: boolean;
  disabled: boolean;
  legacy: boolean;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    fixed: number;
  };
  limits: {
    appMaxInputTokens: number;
    appMaxOutputTokens: number;
    providerMaxInputTokens: number;
    providerMaxOutputTokens: number;
  };
  features: string[];
  creditAmount: number;
  retiredOn?: string;
  succededBy?: string;
}

export interface ModelCatalog {
  byId: Map<string, ModelInfo>;
  fetchedAt: number;
}

const CATALOG_TTL_MS = 10 * 60 * 1000;
const T3_BASE = "https://t3.chat";

let cached: ModelCatalog | null = null;
let inFlight: Promise<ModelCatalog | null> | null = null;

const DEFAULT_HEADERS: Record<string, string> = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
  Referer: "https://t3.chat/",
};

type FetchFn = (url: string, opts?: { method?: string; headers?: Record<string, string> }) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

let _fetchFn: FetchFn | null = null;

async function getFetchFn(): Promise<FetchFn> {
  if (_fetchFn) return _fetchFn;

  try {
    const wreq = await import("wreq-js");
    const wreqFetch = wreq.fetch;
    if (typeof wreqFetch === "function") {
      _fetchFn = async (url, opts) => {
        return wreqFetch(url, {
          method: opts?.method ?? "GET",
          headers: { ...DEFAULT_HEADERS, ...opts?.headers },
          browser: "chrome_142",
        });
      };
      return _fetchFn;
    }
  } catch {}

  _fetchFn = async (url, opts) => {
    return fetch(url, { method: opts?.method ?? "GET", headers: { ...DEFAULT_HEADERS, ...opts?.headers } });
  };
  return _fetchFn;
}

async function fetchPageHtml(): Promise<string> {
  const fn = await getFetchFn();
  const resp = await fn(T3_BASE);
  if (!resp.ok) throw new Error(`Failed to fetch t3.chat homepage: HTTP ${resp.status}`);
  return await resp.text();
}

function extractJsChunks(html: string): string[] {
  const chunks: string[] = [];
  const seen = new Set<string>();
  const linkRe = /<link[^>]*href="(\/assets\/[^"]+\.js[^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(html)) !== null) {
    const path = m[1];
    if (!seen.has(path)) {
      seen.add(path);
      chunks.push(path);
    }
  }
  const scriptRe = /<script[^>]+src="(\/assets\/[^"]+\.js[^"]*)"/g;
  while ((m = scriptRe.exec(html)) !== null) {
    const path = m[1];
    if (!seen.has(path)) {
      seen.add(path);
      chunks.push(path);
    }
  }
  return chunks;
}

async function fetchJsChunk(chunkPath: string): Promise<string> {
  const fn = await getFetchFn();
  const resp = await fn(new URL(chunkPath, T3_BASE).href);
  if (!resp.ok) return "";
  return await resp.text();
}

function parseModelsFromJs(js: string): ModelInfo[] {
  const models: ModelInfo[] = [];
  const seen = new Set<string>();

  const modelStarts = [...js.matchAll(/\{id:`([^`]+)`,(?:aaIdentifier:`[^`]*`,)?name:`([^`]*)`,provider:`([^`]*)`/g)];

  for (const [index, start] of modelStarts.entries()) {
    const [, id, name, provider] = start;
    if (seen.has(id) || /[/ $]/.test(id)) continue;

    const block = js.slice(start.index, modelStarts[index + 1]?.index);
    const legacy = extractBoolField(block, "legacy");
    const disabled = extractBoolField(block, "disabled");
    if (legacy === undefined || disabled === undefined) continue;

    seen.add(id);

    const developer = extractStringField(block, "developer") ?? provider;
    const requiresPro = extractBoolField(block, "requiresPro") ?? false;
    const premium = extractBoolField(block, "premium") ?? false;
    const creditAmount = extractNumberField(block, "creditAmount") ?? 0;

    const costBlock = /cost:(?:[\w$]+\()?\{([^}]+)\}/.exec(block)?.[1] ?? "";
    const cost = {
      input: readCost(costBlock, "input"),
      output: readCost(costBlock, "output"),
      cacheRead: readCost(costBlock, "cacheRead"),
      cacheWrite: readCost(costBlock, "cacheWrite"),
      fixed: readCost(costBlock, "fixed"),
    };

    const appLimitsMatch = /app:\{maxInputTokens:([\de+.-]+),maxOutputTokens:([\de+.-]+)/.exec(block);
    const providerLimitsMatch = /provider:\{maxInputTokens:([\de+.-]+),maxOutputTokens:([\de+.-]+)/.exec(block);
    const limits = {
      appMaxInputTokens: Number(appLimitsMatch?.[1] ?? 0),
      appMaxOutputTokens: Number(appLimitsMatch?.[2] ?? 0),
      providerMaxInputTokens: Number(providerLimitsMatch?.[1] ?? 0),
      providerMaxOutputTokens: Number(providerLimitsMatch?.[2] ?? 0),
    };

    const features = extractFeaturesArray(block);
    const retiredOn = extractStringField(block, "retiredOn");
    const succededBy = extractStringField(block, "succededBy");

    models.push({
      id, name, provider, developer,
      requiresPro, premium, disabled, legacy,
      cost, limits, features, creditAmount,
      retiredOn, succededBy,
    });
  }

  return models;
}

function extractStringField(block: string, field: string): string | undefined {
  const re = new RegExp(`${field}:\\s*["'\`]([^"'\`]+)["'\`]`);
  const m = re.exec(block);
  return m?.[1];
}

function extractBoolField(block: string, field: string): boolean | undefined {
  const re = new RegExp(`${field}:\\s*(true|false)`);
  const m = re.exec(block);
  return m ? m[1] === "true" : undefined;
}

function extractNumberField(block: string, field: string): number | undefined {
  const re = new RegExp(`${field}:\\s*([0-9.]+)`);
  const m = re.exec(block);
  return m ? parseFloat(m[1]) : undefined;
}

function readCost(block: string, field: string): number {
  const expression = new RegExp(`(?:^|,)${field}:([0-9.e+/-]+)(?:,|$)`).exec(block)?.[1];
  if (!expression) return 0;
  const [value, ...denominators] = expression.split("/").map(Number);
  const cost = denominators.reduce((amount, divisor) => amount / divisor, value);
  return Number.isFinite(cost) ? cost : 0;
}

function extractFeaturesArray(block: string): string[] {
  const features: string[] = [];
  const re = /features:\s*(?:new Set\(\s*)?\[([^\]]+)\]/;
  const m = re.exec(block);
  if (m) {
    const raw = m[1];
    const itemRe = /["'\`]([^"'\`]+)["'\`]/g;
    let im: RegExpExecArray | null;
    while ((im = itemRe.exec(raw)) !== null) {
      features.push(im[1]);
    }
  }
  return features;
}

async function fetchCatalog(): Promise<ModelCatalog | null> {
  try {
    const html = await fetchPageHtml();
    const chunks = extractJsChunks(html);
    if (chunks.length === 0) return null;

    const prioritized = chunks.filter((c) => c.includes("main-") || c.includes("model-selector") || c.includes("model-helpers"));
    const rest = chunks.filter((c) => !prioritized.includes(c));
    const ordered = [...prioritized, ...rest].slice(0, 12);

    const jsContents = await Promise.all(ordered.map(fetchJsChunk));

    const allJs = jsContents.join("\n");
    const models = parseModelsFromJs(allJs);

    const byId = new Map<string, ModelInfo>();
    for (const model of models) {
      const isImageOnly = model.features.length > 0
        && model.features.every((f) => f === "images");
      if (isImageOnly) continue;
      if (model.legacy || model.retiredOn) continue;
      byId.set(model.id, model);
    }

    return { byId, fetchedAt: Date.now() };
  } catch (e) {
    logError(`t3chat: catalog fetch failed: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

export async function getCachedCatalog(): Promise<ModelCatalog | null> {
  if (cached && Date.now() - cached.fetchedAt < CATALOG_TTL_MS) return cached;
  if (inFlight) return await inFlight;

  inFlight = fetchCatalog();
  try {
    const result = await inFlight;
    if (result) cached = result;
    return result;
  } finally {
    inFlight = null;
  }
}

export function clearCachedCatalog(): void {
  cached = null;
  inFlight = null;
}
