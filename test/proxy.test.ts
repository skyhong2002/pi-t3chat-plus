import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readProxyConfig, MIN_KEY_LENGTH } from "../proxy-server.ts";
import {
  createProxyHandler,
  isAuthorized,
  startProxy,
  stopProxy,
  toUpstreamError,
  type ChatFn,
  type ProxyDeps,
} from "../proxy.ts";
import { T3ChatError, type ChatEvent } from "../chat.ts";
import { setNotifier } from "../log.ts";

// Keep proxy logs out of log.ts's buffer and the test output.
setNotifier(() => {});

const KEY = "k".repeat(MIN_KEY_LENGTH);

// ---- proxy-server config ----

test("config: refuses to start without a key", () => {
  assert.throws(() => readProxyConfig({}), /refusing to start without a key/);
  assert.throws(() => readProxyConfig({ PI_T3CHAT_PROXY_KEY: "   " }), /refusing to start without a key/);
});

test("config: requires a key of at least 32 characters, without echoing it", () => {
  const short = "short-secret-value";
  assert.throws(
    () => readProxyConfig({ PI_T3CHAT_PROXY_KEY: short }),
    (e: Error) => /at least 32 characters/.test(e.message) && !e.message.includes(short),
  );
  assert.throws(() => readProxyConfig({ PI_T3CHAT_PROXY_KEY: `${KEY} x` }), /whitespace/);
  assert.equal(readProxyConfig({ PI_T3CHAT_PROXY_KEY: KEY }).key, KEY);
});

test("config: reads the first line of the key file and defaults the port", () => {
  const files: Record<string, string> = { "/keys/t3": `${KEY}\n` };
  const read = (p: string) => {
    if (!(p in files)) throw Object.assign(new Error("nope"), { code: "ENOENT" });
    return files[p];
  };
  const config = readProxyConfig({ PI_T3CHAT_PROXY_KEY_FILE: "/keys/t3", PI_CODING_AGENT_DIR: "/agent" }, read);
  assert.deepEqual(config, { port: 18320, key: KEY, keySource: "/keys/t3", agentDir: "/agent" });

  assert.throws(() => readProxyConfig({ PI_T3CHAT_PROXY_KEY_FILE: "/keys/missing" }, read), /cannot read .*ENOENT/);
  assert.throws(
    () => readProxyConfig({ PI_T3CHAT_PROXY_KEY_FILE: "/keys/t3", PI_T3CHAT_PROXY_KEY: KEY }, read),
    /not both/,
  );
  files["/keys/short"] = "abc\n";
  assert.throws(() => readProxyConfig({ PI_T3CHAT_PROXY_KEY_FILE: "/keys/short" }, read), /at least 32/);
});

test("config: validates the port", () => {
  assert.equal(readProxyConfig({ PI_T3CHAT_PROXY_KEY: KEY, PI_T3CHAT_PROXY_PORT: "18400" }).port, 18400);
  for (const bad of ["0", "65536", "abc", "1.5"]) {
    assert.throws(() => readProxyConfig({ PI_T3CHAT_PROXY_KEY: KEY, PI_T3CHAT_PROXY_PORT: bad }), /PI_T3CHAT_PROXY_PORT/);
  }
});

// ---- auth ----

test("auth: only an exact Bearer secret passes", () => {
  assert.equal(isAuthorized(`Bearer ${KEY}`, KEY), true);
  assert.equal(isAuthorized(undefined, KEY), false);
  assert.equal(isAuthorized(KEY, KEY), false);
  assert.equal(isAuthorized(`Bearer ${KEY}x`, KEY), false);
  assert.equal(isAuthorized(`Bearer ${KEY.slice(1)}`, KEY), false);
  assert.equal(isAuthorized("Bearer ", ""), false);
});

// ---- handler with a stubbed t3.chat ----

const creds = { cookies: "c=1", convexSessionId: "s", issuedAt: "2026-01-01T00:00:00Z" };

function eventsChat(events: ChatEvent[]): ChatFn {
  return async function* () {
    for (const ev of events) yield ev;
  };
}

function throwingChat(error: unknown): ChatFn {
  return async function* () {
    throw error;
  };
}

async function withHandler(deps: Partial<ProxyDeps>, fn: (base: string) => Promise<void>) {
  const handler = createProxyHandler({
    secret: () => KEY,
    loadCredentials: () => creds,
    resolveModel: async (name) => ({ modelId: name, label: name }),
    listModelIds: async () => ["claude-fable-5", "gemini-4-neon"],
    ...deps,
  });
  const server: Server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

function chatRequest(base: string, body: Record<string, unknown>, key = KEY) {
  return fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "claude-fable-5", messages: [{ role: "user", content: "hi" }], ...body }),
  });
}

test("handler: /health is open, everything else needs the key", async () => {
  await withHandler({}, async (base) => {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal((await fetch(`${base}/v1/models`)).status, 401);
    assert.equal((await fetch(`${base}/v1/models`, { headers: { Authorization: "Bearer wrong" } })).status, 401);
    const models = await fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${KEY}` } });
    assert.equal(models.status, 200);
    assert.deepEqual((await models.json()).data.map((m: { id: string }) => m.id), ["claude-fable-5", "gemini-4-neon"]);
    assert.equal((await chatRequest(base, {}, "wrong")).status, 401);
  });
});

test("maps t3.chat failures to HTTP statuses", () => {
  assert.equal(toUpstreamError(new T3ChatError("x", 401)).status, 401);
  assert.equal(toUpstreamError(new T3ChatError("x", 403)).status, 403);
  assert.equal(toUpstreamError(new T3ChatError("x", 429)).status, 429);
  assert.equal(toUpstreamError(new T3ChatError("x", 500)).status, 502);
  assert.equal(toUpstreamError(new T3ChatError("x", 503)).status, 502);
  assert.equal(toUpstreamError(new TypeError("fetch failed")).status, 502);
});

for (const stream of [true, false]) {
  for (const tools of [false, true]) {
    const label = `${stream ? "streaming" : "non-streaming"}${tools ? " with tools" : ""}`;
    const extra = {
      stream,
      ...(tools ? { tools: [{ type: "function", function: { name: "read_file", description: "Read", parameters: { type: "object", properties: { path: { type: "string" } } } } }] } : {}),
    };

    test(`${label}: passes t3.chat 401/403/429 through as real statuses`, async () => {
      for (const status of [401, 403, 429]) {
        await withHandler({ chat: throwingChat(new T3ChatError(`t3.chat HTTP ${status}: nope`, status)) }, async (base) => {
          const res = await chatRequest(base, extra);
          assert.equal(res.status, status);
          assert.match(res.headers.get("content-type") ?? "", /application\/json/);
          const body = await res.json();
          assert.equal(body.error.type, "t3chat_error");
          assert.match(body.error.message, new RegExp(`HTTP ${status}`));
        });
      }
    });

    test(`${label}: t3.chat 5xx, network failures and in-stream errors before output become 502`, async () => {
      const failures: ChatFn[] = [
        throwingChat(new T3ChatError("t3.chat HTTP 500: boom", 500)),
        throwingChat(new TypeError("fetch failed")),
        eventsChat([{ kind: "error", message: "model overloaded" }]),
        eventsChat([{ kind: "finish", reason: "stop", synthetic: true }]),
      ];
      for (const chat of failures) {
        await withHandler({ chat }, async (base) => {
          const res = await chatRequest(base, extra);
          assert.equal(res.status, 502);
          assert.ok((await res.json()).error.message);
        });
      }
    });
  }
}

test("streaming: a mid-stream error ends with an error chunk, not a clean stop", async () => {
  const chat = eventsChat([
    { kind: "text", text: "Hel" },
    { kind: "error", message: "upstream exploded" },
    { kind: "text", text: "never sent" },
  ]);
  await withHandler({ chat }, async (base) => {
    const res = await chatRequest(base, { stream: true });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /"content":"Hel"/);
    assert.match(text, /"error":\{"message":"t3.chat stream error: upstream exploded"/);
    assert.doesNotMatch(text, /never sent/);
    assert.doesNotMatch(text, /"finish_reason":"stop"/);
    assert.match(text, /data: \[DONE\]\n\n$/);
  });
});

test("streaming: a healthy stream still streams text and a stop chunk", async () => {
  const chat = eventsChat([
    { kind: "reasoning", text: "thinking" },
    { kind: "text", text: "Hello" },
    { kind: "finish", reason: "stop" },
  ]);
  await withHandler({ chat }, async (base) => {
    const res = await chatRequest(base, { stream: true });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    const text = await res.text();
    assert.match(text, /"content":"Hello"/);
    assert.match(text, /"finish_reason":"stop"/);
    assert.match(text, /"usage":/);
  });
});

test("non-streaming: a mid-stream error is a 502, not an empty success", async () => {
  const chat = eventsChat([
    { kind: "text", text: "partial" },
    { kind: "error", message: "upstream exploded" },
  ]);
  await withHandler({ chat }, async (base) => {
    const res = await chatRequest(base, { stream: false });
    assert.equal(res.status, 502);
    assert.match((await res.json()).error.message, /upstream exploded/);
  });
});

test("non-streaming: a healthy reply is returned", async () => {
  await withHandler({ chat: eventsChat([{ kind: "text", text: "Hi there" }, { kind: "finish", reason: "stop", synthetic: true }]) }, async (base) => {
    const res = await chatRequest(base, { stream: false });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.choices[0].message.content, "Hi there");
    assert.equal(body.choices[0].finish_reason, "stop");
  });
});

test("no t3.chat login answers 503", async () => {
  await withHandler({ loadCredentials: () => null }, async (base) => {
    assert.equal((await chatRequest(base, {})).status, 503);
  });
});

// ---- strict listen ----

test("strict mode fails on a used port instead of falling back", async () => {
  const blocker = createServer();
  await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  const { port } = blocker.address() as AddressInfo;
  try {
    await assert.rejects(startProxy(port, { strict: true }), (e: NodeJS.ErrnoException) => e.code === "EADDRINUSE");

    const fallback = await startProxy(port);
    assert.notEqual(fallback, port);
    await stopProxy();
  } finally {
    await stopProxy();
    await new Promise((resolve) => blocker.close(resolve));
  }
});

test("sse: t3.chat error events become error events", async () => {
  const { parseSSEData } = await import("../sse.ts");
  assert.deepEqual(parseSSEData('{"type":"error","errorText":"Rate limited"}'), { type: "error", message: "Rate limited" });
  assert.deepEqual(parseSSEData('{"error":{"message":"bad"}}'), { type: "error", message: "bad" });
  assert.deepEqual(parseSSEData('{"error":"plain"}'), { type: "error", message: "plain" });
});

test("gateway status mapping: t3.chat 4xx pass through and no 5xx ever leaves the proxy", async () => {
  const { createProxyHandler } = await import("../proxy.ts");
  const { T3ChatError } = await import("../chat.ts");
  const { createServer } = await import("node:http");
  const failing = (status?: number) => async function* () {
    throw status === undefined ? new Error("socket hang up") : new T3ChatError(`t3.chat ${status}`, status);
  };
  const cases: Array<[number | undefined, number | null, number]> = [
    [400, null, 400], [404, null, 404], [413, 424, 413], [500, null, 502], [500, 424, 424], [undefined, 424, 424],
  ];
  for (const [upstream, mapped, expected] of cases) {
    const handler = createProxyHandler({
      chat: failing(upstream) as never,
      resolveModel: async (name: string) => ({ modelId: name }) as never,
      listModelIds: async () => [],
      loadCredentials: () => ({ cookies: "c", convexSessionId: "s", issuedAt: "" }),
      secret: () => "k".repeat(32),
      ...(mapped !== null ? { serverErrorStatus: mapped } : {}),
    });
    const server = createServer((req, res) => void handler(req, res));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as { port: number };
    for (const stream of [true, false]) {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${"k".repeat(32)}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "m", stream, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(res.status, expected, `upstream=${upstream} mapped=${mapped} stream=${stream}`);
      await res.text();
    }
    await new Promise((r) => server.close(r));
  }
});

test("gateway status mapping covers the no-login 503", async () => {
  const { createProxyHandler } = await import("../proxy.ts");
  const { createServer } = await import("node:http");
  const handler = createProxyHandler({ loadCredentials: () => null, secret: () => "k".repeat(32), serverErrorStatus: 424 });
  const server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${"k".repeat(32)}` },
    body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(res.status, 424);
  await new Promise((r) => server.close(r));
});
