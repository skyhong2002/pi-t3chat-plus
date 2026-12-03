/**
 * OpenAI-compatible HTTP proxy → t3.chat SSE.
 *
 * Binds at 127.0.0.1:42101 (or a fallback port; strict mode fails instead).
 * Accepts standard /v1/chat/completions and /v1/models requests, translates
 * to t3.chat's /api/chat SSE format. Used inside Pi (random per-session
 * secret) and by proxy-server.ts (fixed secret from a key file).
 *
 * Uses wreq-js for TLS impersonation on all t3.chat requests.
 */
import * as crypto from "crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "http";
import { streamChat, T3ChatError, type ChatEvent, type ChatHistoryItem, type ChatRequest } from "./chat.ts";
import { resolveModelName, getDefaultModel, getCanonicalModels, type ResolvedModel } from "./models.ts";
import { loadCredentials, type T3Credentials } from "./auth.ts";
import { getCachedCatalog } from "./catalog.ts";
import {
  type OpenAIToolDef,
  ToolRegistry,
  ToolCallTranslator,
  ToolRefusalDetector,
  ToolCallDeltaAccumulator,
  chatMessagesToApiPayload,
  toolsToSystemPrompt,
  toolsToUserReminder,
  stripToolBlocks,
  normalizeStreamedToolCalls,
  toolCorrectionPrompt,
} from "./tools.ts";
import {
  splitMcpTools,
  mcpWrapperSystemPrompt,
  mcpGroupToolNames,
  handleWrapperCalls,
  wrapperResultsToUserMessage,
  MAX_WRAPPER_ROUNDS,
} from "./mcp.ts";
import { logInfo, logWarn } from "./log.ts";
import { estimateTokens, estimatePromptTokens, buildUsage } from "./tokens.ts";

const T3_PROXY_HOST = "127.0.0.1";
const T3_PROXY_PORT = 42101;

/** Bearer secret clients must present. Random per process unless setProxySecret() replaces it. */
export let PROXY_SECRET: string = crypto.randomBytes(32).toString("hex");

export function setProxySecret(secret: string): void {
  if (typeof secret !== "string" || secret.length === 0) throw new Error("proxy secret must be a non-empty string");
  PROXY_SECRET = secret;
}

export function getProxySecret(): string {
  return PROXY_SECRET;
}

export let proxyCredentials: T3Credentials | null = null;
export function setProxyCredentials(creds: T3Credentials | null): void {
  proxyCredentials = creds;
}

interface ChatCompletionRequest {
  model?: string;
  messages: Array<{
    role: string;
    content: string | Array<{ type: string; text?: string; image_url?: { url: string } }>;
    tool_call_id?: string;
    name?: string;
    tool_calls?: Array<{ id?: string; type?: string; function?: { name?: string; arguments?: string } }>;
    reasoning_content?: string;
  }>;
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
  max_completion_tokens?: number;
  tools?: OpenAIToolDef[];
  providerOptions?: Record<string, unknown>;
  reasoning_effort?: string;
  stream_options?: { include_usage?: boolean };
  store?: boolean;
}

function openAIError(status: number, message: string, code: string | null = null): { status: number; body: string; contentType: string } {
  return {
    status,
    body: JSON.stringify({ error: { message, type: "t3chat_error", param: null, code } }),
    contentType: "application/json",
  };
}

function sendError(res: ServerResponse, status: number, message: string, code: string | null = null): void {
  const err = openAIError(status, message, code);
  res.writeHead(err.status, { "Content-Type": err.contentType });
  res.end(err.body);
}

/** Constant-time check of an Authorization header against the proxy secret. */
export function isAuthorized(header: string | undefined, secret: string): boolean {
  if (!secret || typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const presentedBuf = Buffer.from(header.slice("Bearer ".length), "utf8");
  const secretBuf = Buffer.from(secret, "utf8");
  return presentedBuf.length === secretBuf.length && crypto.timingSafeEqual(presentedBuf, secretBuf);
}

function authorizeRequest(req: IncomingMessage, secret: string): { status: number; body: string; contentType: string } | null {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return { status: 401, body: JSON.stringify({ error: { message: "Unauthorized: missing Authorization header.", type: "t3chat_error" } }), contentType: "application/json" };
  }
  if (isAuthorized(authHeader, secret)) return null;
  return { status: 401, body: JSON.stringify({ error: { message: "Unauthorized: Invalid Bearer token.", type: "t3chat_error" } }), contentType: "application/json" };
}

/** A t3.chat failure, carrying the HTTP status the proxy answers with. */
export class UpstreamError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "UpstreamError";
    this.status = status;
  }
}

/**
 * A t3.chat 4xx passes through; a t3.chat 5xx or any other status, a network
 * failure, or a stream that fails mid-way becomes 502.
 */
export function toUpstreamError(error: unknown): UpstreamError {
  if (error instanceof UpstreamError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof T3ChatError && error.status !== undefined) {
    const passthrough = error.status >= 400 && error.status < 500;
    return new UpstreamError(passthrough ? error.status : 502, message);
  }
  return new UpstreamError(502, `t3.chat request failed: ${message}`);
}

export type ChatFn = (req: ChatRequest) => AsyncIterable<ChatEvent>;

/** Seams for the network-facing parts, so tests can stub t3.chat. */
export interface ProxyDeps {
  chat: ChatFn;
  resolveModel: (name: string) => Promise<ResolvedModel>;
  listModelIds: () => Promise<string[]>;
  loadCredentials: () => T3Credentials | null;
  secret: () => string;
  /** Called for each failed upstream request (the standalone server logs them; Pi already shows the error). */
  onUpstreamError: (error: UpstreamError) => void;
  /**
   * When set, every 5xx the proxy would answer with is sent with this status
   * instead. Behind an HAProxy that marks a server down on any 5xx, a t3.chat
   * failure must not take the whole engine (and every other model) with it.
   */
  serverErrorStatus?: number;
}

const defaultDeps: ProxyDeps = {
  chat: streamChat,
  resolveModel: resolveModelName,
  listModelIds: async () => {
    const catalog = await getCachedCatalog();
    return catalog ? [...catalog.byId.keys()] : getCanonicalModels();
  },
  loadCredentials,
  secret: getProxySecret,
  onUpstreamError: () => {},
};

/**
 * Wraps a t3.chat event stream: throws on in-stream "error" events and on a
 * stream that ends without producing anything, and calls onStart once the
 * first real event arrives (so callers can hold back response headers).
 */
async function* upstreamEvents(chat: ChatFn, req: ChatRequest, onStart: () => void): AsyncGenerator<ChatEvent> {
  let produced = false;
  let iterator: AsyncIterator<ChatEvent>;
  try {
    iterator = chat(req)[Symbol.asyncIterator]();
  } catch (error) {
    throw toUpstreamError(error);
  }
  try {
    while (true) {
      let step: IteratorResult<ChatEvent>;
      try {
        step = await iterator.next();
      } catch (error) {
        throw toUpstreamError(error);
      }
      if (step.done) return;
      const ev = step.value;
      if (ev.kind === "error") {
        throw new UpstreamError(502, `t3.chat stream error: ${ev.message}`);
      }
      if (ev.kind === "finish" && ev.synthetic && !produced) {
        throw new UpstreamError(502, "t3.chat ended the response without any output");
      }
      produced = true;
      onStart();
      yield ev;
    }
  } finally {
    try { await iterator.return?.(); } catch {}
  }
}

function getBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** Builds the proxy's request handler; omitted deps use the real t3.chat client. */
export function createProxyHandler(overrides: Partial<ProxyDeps> = {}): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const deps: ProxyDeps = { ...defaultDeps, ...overrides };
  const replacement = deps.serverErrorStatus;
  if (replacement === undefined) return (req, res) => handleRequest(deps, req, res);
  return (req, res) => {
    const writeHead = res.writeHead;
    res.writeHead = function (this: ServerResponse, status: number, ...rest: unknown[]) {
      return (writeHead as (...args: unknown[]) => ServerResponse).call(this, status >= 500 ? replacement : status, ...rest);
    } as ServerResponse["writeHead"];
    return handleRequest(deps, req, res);
  };
}

async function handleRequest(deps: ProxyDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const url = new URL(req.url ?? "/", `http://${T3_PROXY_HOST}`);

    if (url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    const authErr = authorizeRequest(req, deps.secret());
    if (authErr) {
      res.writeHead(authErr.status, { "Content-Type": authErr.contentType });
      res.end(authErr.body);
      return;
    }

    if (url.pathname === "/v1/models" || url.pathname === "/models") {
      const modelIds = await deps.listModelIds();
      const data = modelIds.map((id) => ({ id, object: "model", created: Math.floor(Date.now() / 1000), owned_by: "t3chat" }));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data }));
      return;
    }

    if (url.pathname === "/v1/chat/completions" || url.pathname === "/chat/completions") {
      if (req.method !== "POST") {
        res.writeHead(405, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Method not allowed; use POST." } }));
        return;
      }

      const rawBody = await getBody(req);
      let requestBody: ChatCompletionRequest;
      try {
        requestBody = JSON.parse(rawBody);
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Malformed JSON." } }));
        return;
      }

      if (!requestBody.messages || !Array.isArray(requestBody.messages)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "messages must be an array." } }));
        return;
      }

      const diskCreds = deps.loadCredentials();
      const creds = diskCreds ?? proxyCredentials;
      if (!creds) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Not authenticated. Run /login t3chat first." } }));
        return;
      }

      const requestedModel = requestBody.model || getDefaultModel();
      const resolved = await deps.resolveModel(requestedModel);
      logInfo(`t3chat-proxy: model=${requestedModel} → id=${resolved.modelId}`);

      const toolsRaw: OpenAIToolDef[] | null = (requestBody.tools && requestBody.tools.length > 0) ? requestBody.tools : null;
      const hasTools = toolsRaw !== null;

      let messages: ChatHistoryItem[];
      let mcpGroups: ReturnType<typeof splitMcpTools>["groups"] = new Map();
      let regularToolsRaw: OpenAIToolDef[] | null = null;

      if (hasTools) {
        const { mcpTools, regularTools, groups } = splitMcpTools(toolsRaw);
        mcpGroups = groups;
        regularToolsRaw = regularTools.length > 0 ? regularTools : null;
        const groupedNames = mcpGroupToolNames(groups);
        const nonMcpTools: OpenAIToolDef[] = regularTools;
        const mcpToolCount = mcpTools.length;
        const groupCount = groups.size;

        const { systemPrompt, apiMessages } = chatMessagesToApiPayload(requestBody.messages, true);
        const regularPrompt = regularToolsRaw ? toolsToSystemPrompt(regularToolsRaw) : "";
        const mcpPrompt = mcpWrapperSystemPrompt(groups);
        const fullSystem = [systemPrompt, regularPrompt, mcpPrompt].filter(Boolean).join("\n\n");

        if (apiMessages.length > 0 && apiMessages[apiMessages.length - 1].role === "user") {
          const lastIdx = apiMessages.length - 1;
          if (regularToolsRaw) {
            apiMessages[lastIdx].content = String(apiMessages[lastIdx].content) + toolsToUserReminder(regularToolsRaw);
          }
        }

        messages = [];
        if (fullSystem) messages.push({ role: "system", content: fullSystem });
        for (const m of apiMessages) {
          messages.push({ role: m.role as ChatHistoryItem["role"], content: String(m.content) });
        }
        logInfo(`t3chat-proxy: tools=${toolsRaw!.length} mcp=${mcpToolCount}(${groupCount} groups) regular=${nonMcpTools.length} prompt=${fullSystem.length}ch msgs=${messages.length}`);
      } else {
        messages = requestBody.messages.map((m) => {
          const role = m.role === "developer" ? "system" : m.role;
          const item: ChatHistoryItem = { role: role as ChatHistoryItem["role"], content: m.content as ChatHistoryItem["content"] };
          if (m.role === "tool" && typeof m.tool_call_id === "string") item.tool_call_id = m.tool_call_id;
          if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
            item.tool_calls = m.tool_calls
              .map((tc) => ({
                id: typeof tc.id === "string" ? tc.id : "",
                name: typeof tc.function?.name === "string" ? tc.function.name : "",
                arguments: typeof tc.function?.arguments === "string" ? tc.function.arguments : "",
              }))
              .filter((tc) => tc.id !== "" && tc.name !== "");
          }
          return item;
        });
      }

      const isStreaming = requestBody.stream !== false;

      if (isStreaming) {
        // Headers wait for the first upstream event, so a failure before it can still carry a status.
        const begin = () => {
          if (res.headersSent) return;
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
        };

        const responseId = `chatcmpl-${crypto.randomUUID()}`;
        const abort = new AbortController();
        req.on("close", () => { if (!res.writableEnded) abort.abort(); });

        try {
          if (hasTools) {
            await streamWithTools({
              res, responseId, requestedModel, creds, resolvedModelId: resolved.modelId,
              messages, toolsRaw: regularToolsRaw ?? [], mcpGroups, signal: abort.signal,
              chat: deps.chat, begin,
            });
          } else {
            await streamDirect({
              res, responseId, requestedModel, creds, resolvedModelId: resolved.modelId,
              messages, signal: abort.signal, chat: deps.chat, begin,
            });
          }
        } catch (error) {
          const upstream = toUpstreamError(error);
          if (!abort.signal.aborted) deps.onUpstreamError(upstream);
          try {
            if (!res.headersSent) {
              sendError(res, upstream.status, upstream.message, "upstream_error");
            } else if (!res.writableEnded) {
              res.write(`data: ${JSON.stringify({ error: { message: upstream.message, type: "t3chat_error", code: "upstream_error" } })}\n\n`);
              res.write("data: [DONE]\n\n");
              res.end();
            }
          } catch {}
        }
      } else {
        try {
          if (hasTools) {
            await nonStreamingWithTools({
              res, requestedModel, creds, resolvedModelId: resolved.modelId,
              messages, toolsRaw: regularToolsRaw ?? [], mcpGroups, chat: deps.chat,
            });
          } else {
            await nonStreamingDirect({
              res, requestedModel, creds, resolvedModelId: resolved.modelId,
              messages, chat: deps.chat,
            });
          }
        } catch (error) {
          const upstream = toUpstreamError(error);
          deps.onUpstreamError(upstream);
          if (!res.headersSent) sendError(res, upstream.status, upstream.message, "upstream_error");
          else res.destroy();
        }
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: `Unsupported path: ${url.pathname}` } }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message } }));
      } else {
        res.destroy();
      }
    } catch {}
  }
}

interface StreamCtx {
  res: ServerResponse;
  responseId: string;
  requestedModel: string;
  creds: T3Credentials;
  resolvedModelId: string;
  messages: ChatHistoryItem[];
  signal: AbortSignal;
  chat: ChatFn;
  /** Sends the 200 SSE headers; idempotent. */
  begin: () => void;
}

function sseChunk(ctx: StreamCtx, chunk: Record<string, unknown>): void {
  ctx.begin();
  ctx.res.write(`data: ${JSON.stringify(chunk)}\n\n`);
}

function sseDone(ctx: StreamCtx): void {
  ctx.begin();
  ctx.res.write("data: [DONE]\n\n");
  ctx.res.end();
}

async function streamDirect(ctx: StreamCtx): Promise<void> {
  let firstChunkSent = false;
  let toolCallIndex = -1;
  let finishReason: "stop" | "tool_calls" | "length" | "content_filter" | null = null;
  let completionText = "";

  for await (const ev of upstreamEvents(ctx.chat, {
    cookies: ctx.creds.cookies,
    convexSessionId: ctx.creds.convexSessionId,
    model: ctx.resolvedModelId,
    messages: ctx.messages,
    signal: ctx.signal,
  }, ctx.begin)) {
    const role = firstChunkSent ? undefined : "assistant";

    if (ev.kind === "text") {
      completionText += ev.text;
      sseChunk(ctx, {
        id: ctx.responseId, object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000), model: ctx.requestedModel,
        choices: [{ index: 0, delta: role ? { role, content: ev.text } : { content: ev.text }, finish_reason: null }],
      });
      firstChunkSent = true;
    } else if (ev.kind === "reasoning") {
      sseChunk(ctx, {
        id: ctx.responseId, object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000), model: ctx.requestedModel,
        choices: [{ index: 0, delta: role ? { role, reasoning: ev.text } : { reasoning: ev.text }, finish_reason: null }],
      });
      firstChunkSent = true;
    } else if (ev.kind === "tool_call_start") {
      toolCallIndex += 1;
      const baseDelta = { tool_calls: [{ index: toolCallIndex, id: ev.id, type: "function", function: { name: ev.name, arguments: "" } }] };
      const delta = firstChunkSent ? baseDelta : { role: "assistant", ...baseDelta };
      sseChunk(ctx, {
        id: ctx.responseId, object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000), model: ctx.requestedModel,
        choices: [{ index: 0, delta, finish_reason: null }],
      });
      firstChunkSent = true;
    } else if (ev.kind === "tool_call_args") {
      if (toolCallIndex < 0) continue;
      sseChunk(ctx, {
        id: ctx.responseId, object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000), model: ctx.requestedModel,
        choices: [{ index: 0, delta: { tool_calls: [{ index: toolCallIndex, function: { arguments: ev.argsDelta } }] }, finish_reason: null }],
      });
    } else if (ev.kind === "finish") {
      finishReason = ev.reason;
    }
  }

  const finalReason = finishReason ?? (toolCallIndex >= 0 ? "tool_calls" : "stop");
  const promptTokens = estimatePromptTokens(ctx.messages);
  const completionTokens = estimateTokens(completionText);
  sseChunk(ctx, {
    id: ctx.responseId, object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000), model: ctx.requestedModel,
    choices: [{ index: 0, delta: {}, finish_reason: finalReason }],
    usage: buildUsage(promptTokens, completionTokens),
  });
  sseDone(ctx);
}

interface ToolStreamCtx extends StreamCtx {
  toolsRaw: OpenAIToolDef[];
  mcpGroups: Map<string, { name: string; tools: Array<{ name: string; clientToolName: string; description: string; parameters: Record<string, unknown> }> }>;
}

async function streamWithTools(ctx: ToolStreamCtx): Promise<void> {
  const registry = new ToolRegistry(ctx.toolsRaw);
  const translator = new ToolCallTranslator(registry);
  const refusalDetector = new ToolRefusalDetector();
  let corrections = 0;
  const maxCorrections = 2;
  let messages = [...ctx.messages];
  let wrapperRounds = 0;
  let completionText = "";

  while (true) {
    let text = "";
    let reasoning = "";
    const accumulator = new ToolCallDeltaAccumulator();

    for await (const ev of upstreamEvents(ctx.chat, {
      cookies: ctx.creds.cookies,
      convexSessionId: ctx.creds.convexSessionId,
      model: ctx.resolvedModelId,
      messages,
      signal: ctx.signal,
    }, ctx.begin)) {
      if (ev.kind === "text") { text += ev.text; completionText += ev.text; }
      else if (ev.kind === "reasoning") reasoning += ev.text;
      else if (ev.kind === "tool_call_start") {
        accumulator.add([{ id: ev.id, name: ev.name, arguments: "" }]);
      } else if (ev.kind === "tool_call_args") {
        accumulator.add([{ arguments: ev.argsDelta }]);
      }
    }

    const wrapperResult = handleWrapperCalls(text, ctx.mcpGroups);
    if (wrapperResult.handled && wrapperRounds < MAX_WRAPPER_ROUNDS) {
      wrapperRounds++;
      const feedbackParts: string[] = [];
      if (wrapperResult.internalResults.length > 0) {
        feedbackParts.push(wrapperResultsToUserMessage(wrapperResult.internalResults));
      }
      if (wrapperResult.translatedCalls.length > 0) {
        const allCalls = [...wrapperResult.translatedCalls];
        const streamedCalls = accumulator.snapshot();
        const parsedCalls = translator.fromTextBlocks(wrapperResult.passthroughText);
        const passthroughCalls = streamedCalls.length > 0 ? streamedCalls : parsedCalls;
        const normalizedToolCalls = normalizeStreamedToolCalls(
          allCalls.concat(passthroughCalls as unknown as typeof allCalls), ctx.toolsRaw,
        );

        if (normalizedToolCalls.length > 0) {
          if (reasoning) {
            sseChunk(ctx, {
              id: ctx.responseId, object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000), model: ctx.requestedModel,
              choices: [{ index: 0, delta: { role: "assistant", reasoning, reasoning_text: reasoning, reasoning_content: reasoning }, finish_reason: null }],
            });
          }
          const cleanedText = stripToolBlocks(wrapperResult.passthroughText);
          if (cleanedText) {
            sseChunk(ctx, {
              id: ctx.responseId, object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000), model: ctx.requestedModel,
              choices: [{ index: 0, delta: { role: "assistant", content: cleanedText }, finish_reason: null }],
            });
          }
          for (let i = 0; i < normalizedToolCalls.length; i++) {
            const tc = normalizedToolCalls[i];
            sseChunk(ctx, {
              id: ctx.responseId, object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000), model: ctx.requestedModel,
              choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments } }] }, finish_reason: null }],
            });
          }
          sseChunk(ctx, {
            id: ctx.responseId, object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000), model: ctx.requestedModel,
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            usage: buildUsage(estimatePromptTokens(ctx.messages), estimateTokens(completionText)),
          });
          sseDone(ctx);
          return;
        }
      }
      if (feedbackParts.length > 0) {
        messages = [...messages, { role: "assistant", content: text }, { role: "user", content: feedbackParts.join("\n\n") }];
        continue;
      }
    }

    const streamedCalls = accumulator.snapshot();
    const parsedCalls = translator.fromTextBlocks(text);
    const toolCalls = streamedCalls.length > 0 ? streamedCalls : parsedCalls;
    const cleanedText = parsedCalls.length > 0 ? stripToolBlocks(text) : text;
    const normalizedToolCalls = normalizeStreamedToolCalls(toolCalls, ctx.toolsRaw);

    if (normalizedToolCalls.length > 0) {
      if (reasoning) {
        sseChunk(ctx, {
          id: ctx.responseId, object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000), model: ctx.requestedModel,
          choices: [{ index: 0, delta: { role: "assistant", reasoning, reasoning_text: reasoning, reasoning_content: reasoning }, finish_reason: null }],
        });
      }
      if (cleanedText) {
        sseChunk(ctx, {
          id: ctx.responseId, object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000), model: ctx.requestedModel,
          choices: [{ index: 0, delta: { role: "assistant", content: cleanedText }, finish_reason: null }],
        });
      }
      for (let i = 0; i < normalizedToolCalls.length; i++) {
        const tc = normalizedToolCalls[i];
        sseChunk(ctx, {
          id: ctx.responseId, object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000), model: ctx.requestedModel,
          choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments } }] }, finish_reason: null }],
        });
      }
      sseChunk(ctx, {
        id: ctx.responseId, object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000), model: ctx.requestedModel,
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        usage: buildUsage(estimatePromptTokens(ctx.messages), estimateTokens(completionText)),
      });
      sseDone(ctx);
      return;
    }

    if (corrections < maxCorrections && refusalDetector.looksLikeFalseRefusal(cleanedText)) {
      corrections++;
      logInfo(`t3chat-proxy: false refusal correction #${corrections}`);
      messages = [...messages, { role: "assistant", content: text }, { role: "user", content: toolCorrectionPrompt(registry) }];
      continue;
    }

    if (reasoning) {
      sseChunk(ctx, {
        id: ctx.responseId, object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000), model: ctx.requestedModel,
        choices: [{ index: 0, delta: { role: "assistant", reasoning, reasoning_text: reasoning, reasoning_content: reasoning }, finish_reason: null }],
      });
    }
    if (cleanedText) {
      sseChunk(ctx, {
        id: ctx.responseId, object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000), model: ctx.requestedModel,
        choices: [{ index: 0, delta: { role: "assistant", content: cleanedText }, finish_reason: null }],
      });
    }
    sseChunk(ctx, {
        id: ctx.responseId, object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000), model: ctx.requestedModel,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: buildUsage(estimatePromptTokens(ctx.messages), estimateTokens(completionText)),
      });
    sseDone(ctx);
    return;
  }
}

interface NonStreamCtx {
  res: ServerResponse;
  requestedModel: string;
  creds: T3Credentials;
  resolvedModelId: string;
  messages: ChatHistoryItem[];
  chat: ChatFn;
}

const noop = () => {};

async function nonStreamingDirect(ctx: NonStreamCtx): Promise<void> {
  let collected = "";
  let finishReason: "stop" | "tool_calls" | "length" | "content_filter" = "stop";
  type TC = { id: string; name: string; args: string };
  const collectedToolCalls: TC[] = [];
  let currentTC: TC | null = null;

  for await (const ev of upstreamEvents(ctx.chat, {
    cookies: ctx.creds.cookies,
    convexSessionId: ctx.creds.convexSessionId,
    model: ctx.resolvedModelId,
    messages: ctx.messages,
  }, noop)) {
    if (ev.kind === "text") collected += ev.text;
    else if (ev.kind === "tool_call_start") {
      currentTC = { id: ev.id, name: ev.name, args: "" };
      collectedToolCalls.push(currentTC);
    } else if (ev.kind === "tool_call_args") {
      if (currentTC) currentTC.args += ev.argsDelta;
    } else if (ev.kind === "finish") {
      finishReason = ev.reason;
    }
  }

  if (collectedToolCalls.length > 0 && finishReason === "stop") finishReason = "tool_calls";

  const assistantMessage = collectedToolCalls.length > 0
    ? { role: "assistant" as const, content: collected, tool_calls: collectedToolCalls.map((tc) => ({ id: tc.id, type: "function" as const, function: { name: tc.name, arguments: tc.args } })) }
    : { role: "assistant" as const, content: collected };

  ctx.res.writeHead(200, { "Content-Type": "application/json" });
  ctx.res.end(JSON.stringify({
    id: `chatcmpl-${crypto.randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: ctx.requestedModel,
    choices: [{ index: 0, message: assistantMessage, finish_reason: finishReason }],
    usage: buildUsage(estimatePromptTokens(ctx.messages), estimateTokens(collected)),
  }));
}

interface NonStreamToolCtx extends NonStreamCtx {
  toolsRaw: OpenAIToolDef[];
  mcpGroups: Map<string, { name: string; tools: Array<{ name: string; clientToolName: string; description: string; parameters: Record<string, unknown> }> }>;
}

async function nonStreamingWithTools(ctx: NonStreamToolCtx): Promise<void> {
  const registry = new ToolRegistry(ctx.toolsRaw);
  const translator = new ToolCallTranslator(registry);
  const refusalDetector = new ToolRefusalDetector();
  let corrections = 0;
  const maxCorrections = 2;
  let messages = [...ctx.messages];
  let wrapperRounds = 0;
  let completionText = "";

  while (true) {
    let text = "";
    let reasoning = "";
    const accumulator = new ToolCallDeltaAccumulator();

    for await (const ev of upstreamEvents(ctx.chat, {
      cookies: ctx.creds.cookies,
      convexSessionId: ctx.creds.convexSessionId,
      model: ctx.resolvedModelId,
      messages,
    }, noop)) {
      if (ev.kind === "text") { text += ev.text; completionText += ev.text; }
      else if (ev.kind === "reasoning") reasoning += ev.text;
      else if (ev.kind === "tool_call_start") {
        accumulator.add([{ id: ev.id, name: ev.name, arguments: "" }]);
      } else if (ev.kind === "tool_call_args") {
        accumulator.add([{ arguments: ev.argsDelta }]);
      }
    }

    const wrapperResult = handleWrapperCalls(text, ctx.mcpGroups);
    if (wrapperResult.handled && wrapperRounds < MAX_WRAPPER_ROUNDS) {
      wrapperRounds++;
      const feedbackParts: string[] = [];
      if (wrapperResult.internalResults.length > 0) {
        feedbackParts.push(wrapperResultsToUserMessage(wrapperResult.internalResults));
      }
      if (wrapperResult.translatedCalls.length > 0) {
        const allCalls = [...wrapperResult.translatedCalls];
        const streamedCalls = accumulator.snapshot();
        const parsedCalls = translator.fromTextBlocks(wrapperResult.passthroughText);
        const passthroughCalls = streamedCalls.length > 0 ? streamedCalls : parsedCalls;
        const normalizedToolCalls = normalizeStreamedToolCalls(
          allCalls.concat(passthroughCalls as unknown as typeof allCalls), ctx.toolsRaw,
        );

        if (normalizedToolCalls.length > 0) {
          const assistantMessage: Record<string, unknown> = {
            role: "assistant",
            content: stripToolBlocks(wrapperResult.passthroughText),
            tool_calls: normalizedToolCalls.map((tc) => ({
              id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments },
            })),
          };
          if (reasoning) {
            assistantMessage.reasoning = reasoning;
            assistantMessage.reasoning_text = reasoning;
            assistantMessage.reasoning_content = reasoning;
          }
          ctx.res.writeHead(200, { "Content-Type": "application/json" });
          ctx.res.end(JSON.stringify({
            id: `chatcmpl-${crypto.randomUUID()}`,
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model: ctx.requestedModel,
            choices: [{ index: 0, message: assistantMessage, finish_reason: "tool_calls" }],
            usage: buildUsage(estimatePromptTokens(ctx.messages), estimateTokens(completionText)),
          }));
          return;
        }
      }
      if (feedbackParts.length > 0) {
        messages = [...messages, { role: "assistant", content: text }, { role: "user", content: feedbackParts.join("\n\n") }];
        continue;
      }
    }

    const streamedCalls = accumulator.snapshot();
    const parsedCalls = translator.fromTextBlocks(text);
    const toolCalls = streamedCalls.length > 0 ? streamedCalls : parsedCalls;
    const cleanedText = parsedCalls.length > 0 ? stripToolBlocks(text) : text;
    const normalizedToolCalls = normalizeStreamedToolCalls(toolCalls, ctx.toolsRaw);

    if (normalizedToolCalls.length > 0) {
      const assistantMessage: Record<string, unknown> = {
        role: "assistant",
        content: cleanedText,
        tool_calls: normalizedToolCalls.map((tc) => ({
          id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments },
        })),
      };
      if (reasoning) {
        assistantMessage.reasoning = reasoning;
        assistantMessage.reasoning_text = reasoning;
        assistantMessage.reasoning_content = reasoning;
      }
      ctx.res.writeHead(200, { "Content-Type": "application/json" });
      ctx.res.end(JSON.stringify({
        id: `chatcmpl-${crypto.randomUUID()}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: ctx.requestedModel,
        choices: [{ index: 0, message: assistantMessage, finish_reason: "tool_calls" }],
        usage: buildUsage(estimatePromptTokens(ctx.messages), estimateTokens(completionText)),
      }));
      return;
    }

    if (corrections < maxCorrections && refusalDetector.looksLikeFalseRefusal(cleanedText)) {
      corrections++;
      logInfo(`t3chat-proxy: false refusal correction #${corrections}`);
      messages = [...messages, { role: "assistant", content: text }, { role: "user", content: toolCorrectionPrompt(registry) }];
      continue;
    }

    const assistantMessage: Record<string, unknown> = { role: "assistant", content: cleanedText };
    if (reasoning) {
      assistantMessage.reasoning = reasoning;
      assistantMessage.reasoning_text = reasoning;
      assistantMessage.reasoning_content = reasoning;
    }
    ctx.res.writeHead(200, { "Content-Type": "application/json" });
    ctx.res.end(JSON.stringify({
      id: `chatcmpl-${crypto.randomUUID()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: ctx.requestedModel,
      choices: [{ index: 0, message: assistantMessage, finish_reason: "stop" }],
      usage: buildUsage(estimatePromptTokens(ctx.messages), estimateTokens(completionText)),
    }));
    return;
  }
}

let serverInstance: ReturnType<typeof createServer> | null = null;

export interface StartProxyOptions {
  /** Fail on EADDRINUSE instead of falling back to a random port. */
  strict?: boolean;
  /** Log failed upstream requests through log.ts (off inside Pi, which shows the error itself). */
  logUpstreamErrors?: boolean;
  /** Answer with this status instead of any 5xx (see ProxyDeps.serverErrorStatus). */
  serverErrorStatus?: number;
}

export function startProxy(port: number = T3_PROXY_PORT, options: StartProxyOptions = {}): Promise<number> {
  if (serverInstance) return Promise.resolve((serverInstance.address() as { port: number }).port);

  return new Promise((resolve, reject) => {
    const handler = createProxyHandler({
      ...(options.logUpstreamErrors
        ? { onUpstreamError: (e: UpstreamError) => logWarn(`t3chat-proxy: upstream ${e.status}: ${e.message}`) }
        : {}),
      ...(options.serverErrorStatus !== undefined ? { serverErrorStatus: options.serverErrorStatus } : {}),
    });
    const srv = createServer((req, res) => void handler(req, res));
    srv.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE" && !options.strict && !srv.listening) {
        srv.listen(0, T3_PROXY_HOST, () => {
          const addr = srv.address() as { port: number };
          serverInstance = srv;
          resolve(addr.port);
        });
        return;
      }
      reject(err);
    });
    srv.listen(port, T3_PROXY_HOST, () => {
      serverInstance = srv;
      const addr = srv.address() as { port: number };
      resolve(addr.port);
    });
  });
}

/** Stops the proxy; the promise settles once the listener is closed. */
export function stopProxy(): Promise<void> {
  const srv = serverInstance;
  serverInstance = null;
  if (!srv) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      srv.close(() => resolve());
      srv.closeIdleConnections();
    } catch {
      resolve();
    }
  });
}
