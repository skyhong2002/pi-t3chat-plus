import { test } from "node:test";
import assert from "node:assert/strict";
import {
  fetchGatewayModelIds,
  gatewayModelsToPiModels,
  readGatewayConfig,
  t3ModelIds,
} from "../gateway.ts";
import type { ModelInfo } from "../catalog.ts";

function info(id: string, overrides: Partial<ModelInfo> = {}): ModelInfo {
  return {
    id,
    name: id,
    provider: "x",
    developer: "x",
    requiresPro: false,
    premium: false,
    disabled: false,
    legacy: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, fixed: 0 },
    limits: { appMaxInputTokens: 0, appMaxOutputTokens: 0, providerMaxInputTokens: 0, providerMaxOutputTokens: 0 },
    features: [],
    creditAmount: 0,
    ...overrides,
  };
}

test("keeps only unique t3- ids from a /v1/models body", () => {
  const body = {
    object: "list",
    data: [
      { id: "t3-claude-fable-5" },
      { id: "gpt-6.1-sol" },
      { id: "t3-gemini-4-neon" },
      { id: "t3-claude-fable-5" },
      { id: "t3-" },
      { id: 42 },
      null,
    ],
  };
  assert.deepEqual(t3ModelIds(body), ["t3-claude-fable-5", "t3-gemini-4-neon"]);
  assert.deepEqual(t3ModelIds({}), []);
  assert.deepEqual(t3ModelIds(null), []);
});

test("enriches gateway models with catalog metadata looked up by the bare id", () => {
  const catalog = new Map<string, ModelInfo>([
    [
      "claude-fable-5",
      info("claude-fable-5", {
        name: "Claude Fable 5",
        premium: true,
        features: ["reasoning", "images"],
        limits: { appMaxInputTokens: 200_000, appMaxOutputTokens: 64_000, providerMaxInputTokens: 0, providerMaxOutputTokens: 0 },
      }),
    ],
  ]);
  const models = gatewayModelsToPiModels(["t3-claude-fable-5", "t3-mystery", "sky-quality"], catalog);
  assert.equal(models.length, 2);

  const [fable, mystery] = models;
  assert.equal(fable.id, "t3-claude-fable-5");
  assert.equal(fable.name, "Claude Fable 5 [Premium] (200K)");
  assert.equal(fable.reasoning, true);
  assert.deepEqual(fable.input, ["text", "image"]);
  assert.equal(fable.contextWindow, 200_000);
  assert.equal(fable.maxTokens, 64_000);

  assert.equal(mystery.id, "t3-mystery");
  assert.equal(mystery.name, "mystery");
  assert.equal(mystery.reasoning, false);
  assert.equal(mystery.contextWindow, 128000);

  assert.equal(gatewayModelsToPiModels(["t3-claude-fable-5"], null)[0].name, "claude-fable-5");
});

test("reads gateway config from the environment", () => {
  assert.equal(readGatewayConfig({}), null);
  const config = readGatewayConfig({ PI_T3CHAT_GATEWAY_URL: "http://127.0.0.1:8317/v1/", PI_T3CHAT_GATEWAY_KEY_FILE: "/k/t3" });
  assert.deepEqual(config, { baseUrl: "http://127.0.0.1:8317/v1", keyFile: "/k/t3" });
  assert.match(readGatewayConfig({ PI_T3CHAT_GATEWAY_URL: "http://x/v1" })!.keyFile, /ai-gateway\/t3-client\.key$/);
  assert.throws(() => readGatewayConfig({ PI_T3CHAT_GATEWAY_URL: "not a url" }), /not a valid URL/);
  assert.throws(() => readGatewayConfig({ PI_T3CHAT_GATEWAY_URL: "file:///etc/passwd" }), /http/);
});

test("fetches /models with the key and surfaces HTTP failures", async () => {
  const seen: Array<{ url: string; auth: string }> = [];
  const ok = async (url: string, init: { headers: Record<string, string> }) => {
    seen.push({ url, auth: init.headers.Authorization });
    return { ok: true, status: 200, json: async () => ({ data: [{ id: "t3-a" }, { id: "b" }] }) };
  };
  const config = { baseUrl: "http://gw/v1", keyFile: "" };
  assert.deepEqual(await fetchGatewayModelIds(config, "secret", { fetchFn: ok }), ["t3-a"]);
  assert.deepEqual(seen, [{ url: "http://gw/v1/models", auth: "Bearer secret" }]);

  const denied = async () => ({ ok: false, status: 401, json: async () => ({}) });
  await assert.rejects(fetchGatewayModelIds(config, "secret", { fetchFn: denied }), /HTTP 401/);
});

test("t3ModelIds ignores gateway account-prefixed ids that merely start with t3-", async () => {
  const { t3ModelIds } = await import("../gateway.ts");
  assert.deepEqual(
    t3ModelIds({ data: [{ id: "t3-gpt-6.2-sol" }, { id: "t3-codex-gwenyth/gpt-6.2-sol" }, { id: "sky-fast" }] }),
    ["t3-gpt-6.2-sol"],
  );
});
