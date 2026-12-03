/**
 * t3.chat Provider for Pi
 *
 * Enables t3.chat models via cookie-based auth with TLS impersonation.
 * Models are fetched dynamically by scraping t3.chat's JS bundles.
 *
 * Usage: /login t3chat → /model t3chat/<id>
 *
 * Gateway mode (PI_T3CHAT_GATEWAY_URL set): no local proxy or login; models
 * come from an OpenAI-compatible gateway as "t3-<id>". See gateway.ts.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai";
import { startProxy, stopProxy, getProxySecret, setProxyCredentials } from "./proxy.ts";
import { loadCredentials, saveCredentials, deleteCredentials, validateCredentials, type T3Credentials } from "./auth.ts";
import { getCachedCatalog, clearCachedCatalog } from "./catalog.ts";
import { modelToPiModel } from "./models.ts";
import { getCustomerData, getSubscriptionData } from "./usage.ts";
import { setNotifier, logInfo, logWarn, logError } from "./log.ts";
import {
  readGatewayConfig,
  readGatewayKey,
  fetchGatewayModelIds,
  gatewayModelsToPiModels,
  type GatewayConfig,
} from "./gateway.ts";

let _pi: ExtensionAPI | null = null;

async function fetchDynamicModels(): Promise<ReturnType<typeof modelToPiModel>[]> {
  try {
    const catalog = await getCachedCatalog();
    if (catalog && catalog.byId.size > 0) {
      const models = [...catalog.byId.values()]
        .map(modelToPiModel);
      logInfo(`t3chat: loaded ${models.length} models from catalog`);
      return models;
    }
    if (catalog && catalog.byId.size === 0) {
      logWarn("t3chat: catalog fetched but found 0 models — JS parsing may have failed");
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logError(`t3chat: catalog fetch failed: ${msg}`);
    _catalogError = msg;
  }
  return [];
}

let _catalogError: string | null = null;

async function loginT3Chat(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
  const cookies = await callbacks.onPrompt({
    message: "Paste your full Cookie header from t3.chat (DevTools > Application > Cookies):\n\nPaste:",
  });
  const convexSessionId = await callbacks.onPrompt({
    message: "Paste your convex-session-id from t3.chat (found in cookies or URL):\n\nPaste:",
  });

  const trimmedCookies = cookies.trim();
  const trimmedSessionId = convexSessionId.trim();

  if (!trimmedCookies || !trimmedSessionId) {
    throw new Error("Both cookies and convex-session-id are required.");
  }

  const creds: T3Credentials = {
    cookies: trimmedCookies,
    convexSessionId: trimmedSessionId,
    issuedAt: new Date().toISOString(),
  };

  const result = await validateCredentials(creds);
  if (!result.ok) {
    logWarn(`t3chat: credential validation failed: ${result.error ?? "unknown error"}`);
    logWarn("t3chat: saving credentials anyway — chat may still work");
  }

  saveCredentials(creds);
  setProxyCredentials(creds);
  clearCachedCatalog();

  return {
    refresh: trimmedCookies,
    access: trimmedCookies,
    expires: Date.now() + 365 * 24 * 60 * 60 * 1000,
  };
}

async function refreshT3Token(c: OAuthCredentials): Promise<OAuthCredentials> {
  return c;
}

type Notify = (message: string, level: "info" | "warning" | "error") => void;

async function notifyStatus(c: T3Credentials, notify: Notify): Promise<void> {
  try {
    const [customer, subscription] = await Promise.all([
      getCustomerData(c.cookies),
      getSubscriptionData(c.cookies),
    ]);
    const parts: string[] = [];
    parts.push(`Balance: ${customer.balance.toFixed(2)} credits`);
    parts.push(`Tier: ${subscription.subTier}`);
    if (subscription.isPaid) parts.push("Paid");
    const resetIn = (ms: number | undefined) => {
      if (!ms) return "";
      const mins = Math.max(0, Math.round((ms - Date.now()) / 60000));
      return mins >= 1440 ? `, resets in ${Math.round(mins / 1440)}d` : `, resets in ${Math.floor(mins / 60)}h${mins % 60}m`;
    };
    parts.push(`4h base: ${customer.usageFourHourPercentage.toFixed(1)}% used${resetIn(customer.usageFourHourNextResetAt)}`);
    parts.push(`Monthly: ${customer.usageMonthPercentage.toFixed(1)}% used${resetIn(customer.usageMonthNextResetAt)}`);
    notify(`t3.chat: ${parts.join(" | ")}`, "info");
  } catch (e) {
    notify(`t3.chat: authenticated but status fetch failed: ${e instanceof Error ? e.message : String(e)}`, "warning");
  }
}

export default async function (pi: ExtensionAPI) {
  _pi = pi;

  if (process.env.PI_T3CHAT_GATEWAY_URL?.trim()) {
    let gateway: GatewayConfig | null = null;
    let configError: string | null = null;
    try {
      gateway = readGatewayConfig();
    } catch (e) {
      configError = describeError(e);
    }
    await registerGatewayMode(pi, gateway, configError);
    return;
  }

  const proxyPort = await startProxy();
  const baseUrl = `http://127.0.0.1:${proxyPort}/v1`;

  let hasCreds = false;
  try {
    const stored = loadCredentials();
    if (stored) {
      setProxyCredentials(stored);
      hasCreds = true;
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logError(`t3chat: credential load failed: ${msg}`);
    _catalogError = `credential load: ${msg}`;
  }

  const models = hasCreds ? await fetchDynamicModels() : [];

  pi.registerProvider("t3chat", {
    name: "t3.chat",
    baseUrl,
    apiKey: getProxySecret(),
    api: "openai-completions",
    authHeader: true,
    models,
    oauth: {
      name: "t3.chat",
      login: loginT3Chat,
      refreshToken: refreshT3Token,
      getApiKey: () => getProxySecret(),
    },
  });

  logInfo(hasCreds ? `t3chat: connected — ${models.length} models` : `t3chat: /login t3chat to connect`);

  setNotifier(null);

  pi.on("session_start", async (_event, ctx) => {
    setNotifier((message, level) => {
      ctx.ui.notify(message, level);
    });

    if (_catalogError) {
      ctx.ui.notify(`t3chat: model catalog failed — ${_catalogError}`, "error");
    } else if (hasCreds && models.length === 0) {
      ctx.ui.notify("t3chat: logged in but 0 models loaded — run t3chat-refresh", "warning");
    }
  });

  pi.registerCommand("t3chat-status", {
    description: "Show t3.chat auth status, credits, and subscription",
    handler: async (_args, ctx) => {
      const c = loadCredentials();
      if (!c) {
        ctx.ui.notify("t3.chat: not signed in. /login t3chat", "warning");
        return;
      }
      await notifyStatus(c, ctx.ui.notify.bind(ctx.ui));
    },
  });

  pi.registerCommand("t3chat-logout", {
    description: "Sign out of t3.chat",
    handler: async (_args, ctx) => {
      const ok = deleteCredentials();
      setProxyCredentials(null);
      clearCachedCatalog();
      ctx.ui.notify(ok ? "t3.chat: signed out." : "Already signed out.", "info");
    },
  });

  pi.registerCommand("t3chat-refresh", {
    description: "Refresh t3.chat model catalog",
    handler: async (_args, ctx) => {
      const c = loadCredentials();
      if (!c) {
        ctx.ui.notify("t3.chat: not signed in. /login t3chat", "warning");
        return;
      }
      clearCachedCatalog();
      try {
        const catalog = await getCachedCatalog();
        if (catalog) {
          ctx.ui.notify(`t3.chat: refreshed ${catalog.byId.size} models. Restart Pi to apply.`, "info");
        } else {
          ctx.ui.notify("t3.chat: refresh failed. Check connection.", "warning");
        }
      } catch (e) {
        ctx.ui.notify(`t3.chat: refresh error - ${e instanceof Error ? e.message : String(e)}`, "error");
      }
    },
  });

  pi.on("session_shutdown", async () => {
    _pi = null;
    setNotifier(null);
    stopProxy();
  });
}

function describeError(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function loadGatewayModels(gateway: GatewayConfig, key: string | null) {
  if (!key) return { models: [] as ReturnType<typeof gatewayModelsToPiModels>, error: "no gateway key" };
  let ids: string[];
  try {
    ids = await fetchGatewayModelIds(gateway, key);
  } catch (e) {
    return { models: [] as ReturnType<typeof gatewayModelsToPiModels>, error: `gateway ${gateway.baseUrl} unreachable: ${describeError(e)}` };
  }
  let catalog = null;
  try {
    catalog = await getCachedCatalog();
  } catch (e) {
    logWarn(`t3chat: catalog fetch failed, using default model metadata: ${describeError(e)}`);
  }
  return { models: gatewayModelsToPiModels(ids, catalog?.byId), error: null as string | null };
}

async function registerGatewayMode(pi: ExtensionAPI, configured: GatewayConfig | null, configError: string | null): Promise<void> {
  // An unusable PI_T3CHAT_GATEWAY_URL still means gateway mode: no local proxy, no provider, just the error.
  const gateway: GatewayConfig = configured ?? { baseUrl: process.env.PI_T3CHAT_GATEWAY_URL?.trim() ?? "", keyFile: "" };
  let key: string | null = null;
  let keyError: string | null = configError;
  if (keyError) {
    logError(`t3chat: ${keyError}`);
  } else {
    try {
      key = readGatewayKey(gateway.keyFile);
    } catch (e) {
      keyError = describeError(e);
      logError(`t3chat: ${keyError}`);
    }
  }

  let gatewayError: string | null = keyError;
  const register = (models: ReturnType<typeof gatewayModelsToPiModels>) => {
    pi.registerProvider("t3chat", {
      name: "t3.chat (gateway)",
      baseUrl: gateway.baseUrl,
      apiKey: key ?? "",
      api: "openai-completions",
      authHeader: true,
      models,
      // A stored /login t3chat credential would otherwise own the provider; map it to the gateway key.
      oauth: {
        name: "t3.chat (gateway)",
        login: async () => {
          throw new Error("t3chat is in gateway mode (PI_T3CHAT_GATEWAY_URL is set); no login is needed.");
        },
        refreshToken: refreshT3Token,
        getApiKey: () => key ?? "",
      },
    });
  };

  const initial = await loadGatewayModels(gateway, key);
  if (initial.error && !keyError) {
    gatewayError = initial.error;
    logWarn(`t3chat: ${initial.error} — registered with 0 models; run t3chat-refresh once it is up`);
  }
  if (configured) register(initial.models);
  if (!gatewayError) logInfo(`t3chat: gateway mode — ${initial.models.length} models from ${gateway.baseUrl}`);

  setNotifier(null);

  pi.on("session_start", async (_event, ctx) => {
    setNotifier((message, level) => {
      ctx.ui.notify(message, level);
    });
    // Startup errors were logged above and are flushed by setNotifier.
    if (!gatewayError && initial.models.length === 0) {
      ctx.ui.notify(`t3chat: gateway ${gateway.baseUrl} lists no t3- models`, "warning");
    }
  });

  pi.registerCommand("t3chat-status", {
    description: "Show t3.chat gateway status (quota lives on the gateway host)",
    handler: async (_args, ctx) => {
      let c: T3Credentials | null = null;
      try {
        c = loadCredentials();
      } catch {}
      if (!c) {
        ctx.ui.notify(`t3.chat: gateway mode via ${gateway.baseUrl}; credits and quota live on the gateway host.`, "info");
        return;
      }
      await notifyStatus(c, ctx.ui.notify.bind(ctx.ui));
    },
  });

  pi.registerCommand("t3chat-logout", {
    description: "Remove a local t3.chat login (gateway mode does not use it)",
    handler: async (_args, ctx) => {
      const ok = deleteCredentials();
      ctx.ui.notify(ok ? "t3.chat: local login removed." : "No local t3.chat login.", "info");
    },
  });

  pi.registerCommand("t3chat-refresh", {
    description: "Reload t3- models from the gateway",
    handler: async (_args, ctx) => {
      if (configError) {
        ctx.ui.notify(`t3.chat: ${configError}`, "error");
        return;
      }
      try {
        key = readGatewayKey(gateway.keyFile);
      } catch (e) {
        gatewayError = describeError(e);
        ctx.ui.notify(`t3.chat: ${gatewayError}`, "error");
        return;
      }
      clearCachedCatalog();
      const result = await loadGatewayModels(gateway, key);
      if (result.error) {
        gatewayError = result.error;
        ctx.ui.notify(`t3.chat: ${result.error}`, "warning");
        return;
      }
      gatewayError = null;
      register(result.models);
      ctx.ui.notify(`t3.chat: ${result.models.length} models from the gateway.`, "info");
    },
  });

  pi.on("session_shutdown", async () => {
    _pi = null;
    setNotifier(null);
  });
}
