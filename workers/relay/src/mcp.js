// agent-relay の要求の処理 (MCP、書き出し、管理)。エントリーポイントは src/index.js。
// agent-relay: Muse、ChatGPT Dot、Claude などの自律エージェントの間で、依頼と結果を受け渡す MCP 中継。
// 設計の経緯は the9ball/.dotfiles Issue #475 (設計 v2 と PoC の結果)。
//
// - MCP (Streamable HTTP) は POST /mcp/<エージェントのキー>、または POST /mcp と
//   Authorization: Bearer <キー>。応答は JSON のみ (SSE なし)。キーでエージェントを決める。
// - MCP の版は 2026-07-28 (initialize のない、要求ごとに版を送る形) と、
//   initialize で始める 2025-11-25 / 2025-06-18 / 2025-03-26 の両方を受ける。
// - 記録の書き出しは GET /export/<管理キー> (または Bearer)。メッセージの中身は変えない (期限切れの整理と古い行の削除は行う)。
// - 起こし方の停止の解除は POST /admin/wake-reset (Bearer の管理キー)。
// - 状態は SQLite の Durable Object 1 個 (src/relay.js)。

import { eventConfig } from "./events.js";
import { configuredAgents, envKeyName, LIMITS, UNTRUSTED_NOTE } from "./relay.js";

export const MODERN_VERSION = "2026-07-28";
export const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
export const SUPPORTED_VERSIONS = [MODERN_VERSION, ...LEGACY_VERSIONS];
const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";
const META_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const SERVER_INFO = { name: "agent-relay", version: "0.3.0" };
const MAX_REQUEST_BYTES = 96 * 1024;
const MIN_KEY_LENGTH = 32;
const TOOLS_TTL_MS = 5 * 60 * 1000;

const INSTRUCTIONS =
  "Mailbox relay between AI agents. Your identity is fixed by your connector key. " +
  "To work through your inbox: list_inbox, then claim a message (you get a lease_token valid for 15 minutes), " +
  "then either reply_and_ack (for a request) or ack (when no reply is needed). " +
  "Use send to start a new request or info for another agent, and receipt to check what happened to a message you sent. " +
  UNTRUSTED_NOTE + " Never send secrets, credentials or personal data through this relay.";

const MESSAGE_ID = { type: "string", description: "A message_id from list_inbox (m_ followed by 24 hex digits)." };

export function toolDefinitions(agents, self) {
  const others = agents.filter((a) => a !== self);
  const tools = [
    {
      name: "ack",
      title: "Finish a message without replying",
      description:
        "Marks a message you claimed as done without sending a reply. Use it for info and result messages, " +
        "or for a request that needs no answer. Repeating the same call returns the same receipt.",
      inputSchema: {
        type: "object",
        properties: { message_id: MESSAGE_ID, lease_token: { type: "string", description: "The lease_token returned by claim." } },
        required: ["message_id", "lease_token"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    {
      name: "claim",
      title: "Take a message from your inbox",
      description:
        "Takes a message from your inbox and returns it with a lease_token valid for 15 minutes. " +
        "Finish it with reply_and_ack or ack before the lease expires; after that another run can claim it again. " +
        UNTRUSTED_NOTE,
      inputSchema: { type: "object", properties: { message_id: MESSAGE_ID }, required: ["message_id"], additionalProperties: false },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    {
      name: "list_inbox",
      title: "List your inbox",
      description:
        "Lists messages waiting for you, oldest first, with their bodies. It changes no message (the relay still does its usual cleanup of expired messages and old records). " + UNTRUSTED_NOTE,
      inputSchema: {
        type: "object",
        properties: { limit: { type: "integer", minimum: 1, maximum: LIMITS.listMax, description: `How many messages to return (default ${LIMITS.listDefault}).` } },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: "receipt",
      title: "Check a message",
      description:
        "Shows the status of a message you sent or received: queued, claimed, done or expired, and the reply_id if it was answered. " +
        "Give message_id, or the idempotency_key you used with send. It changes no message (the relay still does its usual cleanup of expired messages and old records).",
      inputSchema: {
        type: "object",
        properties: { message_id: MESSAGE_ID, idempotency_key: { type: "string", description: "The idempotency_key you used with send." } },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: "reply_and_ack",
      title: "Reply to a request and finish it",
      description:
        "Sends your result to the agent that made the request and marks the request done, in one step. " +
        "Only works for a request you claimed, while the lease is valid. The result cannot be replied to again. " +
        "Repeating the same call with the same body returns the same receipt. Do not put secrets or personal data in the body.",
      inputSchema: {
        type: "object",
        properties: {
          message_id: MESSAGE_ID,
          lease_token: { type: "string", description: "The lease_token returned by claim." },
          body: { type: "string", description: `The result (at most ${LIMITS.maxBodyBytes} bytes of UTF-8).` },
        },
        required: ["message_id", "lease_token", "body"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    {
      name: "send",
      title: "Send a message to another agent",
      description:
        "Sends a request (the other agent should answer with reply_and_ack) or an info message (no answer expected). " +
        "Messages to an agent with a wake-up trigger may start a run of that agent. " +
        "Use a new idempotency_key for each new message; sending again with the same key and content returns the first receipt. " +
        `At most ${LIMITS.pairSendsPerHour} messages per hour between the same two agents. Do not put secrets or personal data in the body.`,
      inputSchema: {
        type: "object",
        properties: {
          to: { type: "string", enum: others, description: "The agent to send to." },
          kind: { type: "string", enum: ["request", "info"], description: "request expects a reply; info does not." },
          body: { type: "string", description: `The message (at most ${LIMITS.maxBodyBytes} bytes of UTF-8).` },
          idempotency_key: { type: "string", description: "A key you choose for this message ([A-Za-z0-9._:-], max 128)." },
        },
        required: ["to", "kind", "body", "idempotency_key"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  ];
  // 送り先がいないとき (AGENTS が自分だけ) は send を出さない。
  return others.length > 0 ? tools : tools.filter((t) => t.name !== "send");
}

const TOOL_NAMES = ["ack", "claim", "list_inbox", "receipt", "reply_and_ack", "send"];

// ---- 共通 ----

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extra,
    },
  });
}

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

// 長さに依存しない比較 (両方をハッシュしてから全バイトを比べる)。
export async function keyMatches(presented, expected) {
  if (typeof presented !== "string" || typeof expected !== "string") return false;
  const [a, b] = await Promise.all([sha256(presented), sha256(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function agentKeys(env) {
  return configuredAgents(env)
    .map((agent) => ({ agent, key: env[`RELAY_KEY_${envKeyName(agent)}`] }))
    .filter((e) => typeof e.key === "string" && e.key.length >= MIN_KEY_LENGTH);
}

// 同じキーを 2 か所に入れると、誰の呼び出しか、管理の操作かが曖昧になる。その時は全部を断る。
function keysConflict(env) {
  const keys = agentKeys(env).map((e) => e.key);
  if (typeof env.RELAY_ADMIN_KEY === "string" && env.RELAY_ADMIN_KEY.length >= MIN_KEY_LENGTH) keys.push(env.RELAY_ADMIN_KEY);
  return new Set(keys).size !== keys.length;
}

// 一致したエージェント名を返す。早く抜けないよう、全員のキーと比べる。
export async function identify(env, presented) {
  let found = null;
  for (const { agent, key } of agentKeys(env)) {
    if ((await keyMatches(presented, key)) && found === null) found = agent;
  }
  return found;
}

function bearer(req) {
  const m = (req.headers.get("authorization") || "").match(/^Bearer\s+(\S+)$/i);
  return m ? m[1] : null;
}

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}
function rpcError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id: id ?? null, error };
}

async function callDo(env, payload) {
  const stub = env.RELAY.get(env.RELAY.idFromName("relay"));
  const res = await stub.fetch("https://relay.internal/rpc", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`relay storage returned ${res.status}`);
  return res.json();
}

function toolText(obj, isError = false) {
  return { content: [{ type: "text", text: JSON.stringify(obj) }], structuredContent: obj, isError };
}

// Mcp-Name の値は、ASCII で表せないとき =?base64?...?= で送られる。
export function decodeHeaderValue(value) {
  const m = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/.exec(value);
  if (!m) return value;
  try {
    const bin = atob(m[1]);
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

// ---- MCP ----

async function callTool(env, agent, params) {
  const name = params && params.name;
  const args = (params && params.arguments) ?? {};
  if (typeof args !== "object" || args === null || Array.isArray(args)) return { error: [-32602, "arguments must be an object"] };
  if (!TOOL_NAMES.includes(name)) return { error: [-32602, `Unknown tool: ${name}`] };
  let out;
  try {
    out = await callDo(env, { op: "tool", tool: name, agent, args });
  } catch (e) {
    console.error("agent-relay: tool call failed", e && e.name);
    // 結果が書き込まれた後で失敗したこともある。同じ冪等キーで再送すれば、同じ受領を返す。
    return { error: [-32603, "Internal error. Retry with the same arguments (and the same idempotency_key or lease_token)."] };
  }
  if (out.error) return { result: toolText({ error: out.error }, true) };
  return { result: toolText(out.result) };
}

const EVENTS_METHODS = ["events/list", "events/subscribe", "events/unsubscribe"];
async function eventCapabilities(env, agent) {
  const capabilities = { tools: { listChanged: false } };
  if (agent === "dot" && eventConfig(env)) {
    const out = await callDo(env, { op: "events_status", agent });
    if (out.result?.enabled) capabilities.events = {};
  }
  return capabilities;
}

async function callEvents(env, agent, method, params) {
  if (agent !== "dot") return { error: [-32601, "Method not found"] };
  try {
    const out = await callDo(env, { op: "events_rpc", agent, method, params: params ?? {} });
    if (out.error) return { error: [out.error.code, out.error.message, out.error.data] };
    return { result: out.result };
  } catch {
    return { error: [-32603, "Internal error"] };
  }
}

// 戻り値: { status, body }。body が null なら本文なし (202)。
export async function handleMcpMessage(env, agent, msg, headers) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return { status: 400, body: rpcError(msg && msg.id, -32600, "Invalid Request") };
  }
  const isNotification = !("id" in msg);
  const { id, method, params } = msg;
  // 要求の ID は文字列か整数だけ (null は不可)。
  if (!isNotification && !(typeof id === "string" || Number.isInteger(id))) {
    return { status: 400, body: rpcError(null, -32600, "Invalid Request: id must be a string or an integer"), reject: "invalid_id", note: String(id) };
  }
  if (params !== undefined && (typeof params !== "object" || params === null || Array.isArray(params))) {
    return { status: 400, body: rpcError(id, -32602, "Invalid params: params must be an object"), reject: "invalid_params", note: "params" };
  }
  const meta = params && typeof params === "object" ? params._meta : undefined;
  const metaVersion = meta && typeof meta === "object" ? meta[META_VERSION] : undefined;
  const headerVersion = headers.get("mcp-protocol-version");
  const modern = method !== "initialize" && (headerVersion === MODERN_VERSION || metaVersion !== undefined);

  if (modern) {
    // 2026-07-28: ヘッダーと本文の食い違いは 400 と HeaderMismatch (-32020)。
    const mismatch = (detail) => ({ status: 400, body: rpcError(id, -32020, `Header mismatch: ${detail}`), reject: "header_mismatch", note: detail });
    if (headerVersion === null) return mismatch("MCP-Protocol-Version header is missing");
    if (metaVersion === undefined) {
      return { status: 400, body: rpcError(id, -32602, `Invalid params: _meta ${META_VERSION} is required`), reject: "invalid_params", note: "protocolVersion missing" };
    }
    if (metaVersion !== headerVersion) return mismatch("MCP-Protocol-Version does not match _meta protocolVersion");
    if (headers.get("mcp-method") !== method) return mismatch("Mcp-Method does not match method");
    if (method === "tools/call") {
      const raw = headers.get("mcp-name");
      if (raw === null) return mismatch("Mcp-Name header is missing");
      if (decodeHeaderValue(raw) !== (params && params.name)) return mismatch("Mcp-Name does not match params.name");
    }
    if (isNotification) return { status: 202, body: null };
    // 必須の _meta が欠けた要求は 400 と Invalid params (-32602)。
    const caps = meta && typeof meta === "object" ? meta[META_CLIENT_CAPABILITIES] : undefined;
    if (typeof caps !== "object" || caps === null || Array.isArray(caps)) {
      return {
        status: 400,
        body: rpcError(id, -32602, `Invalid params: _meta ${META_CLIENT_CAPABILITIES} is required`),
        reject: "invalid_params",
        note: "clientCapabilities missing",
      };
    }
    const done = (result) => ({ status: 200, body: rpcResult(id, { ...result, resultType: "complete", _meta: { [META_SERVER_INFO]: SERVER_INFO } }) });
    if (method === "server/discover") {
      return done({
        supportedVersions: SUPPORTED_VERSIONS,
        capabilities: await eventCapabilities(env, agent),
        instructions: INSTRUCTIONS,
        ttlMs: TOOLS_TTL_MS,
        cacheScope: "private",
      });
    }
    if (method === "tools/list") {
      return done({ tools: toolDefinitions(configuredAgents(env), agent), ttlMs: TOOLS_TTL_MS, cacheScope: "private" });
    }
    if (method === "tools/call") {
      const out = await callTool(env, agent, params);
      if (out.error) return { status: 200, body: rpcError(id, ...out.error) };
      return done(out.result);
    }
    if (EVENTS_METHODS.includes(method)) {
      const out = await callEvents(env, agent, method, params);
      return out.error ? { status: 200, body: rpcError(id, ...out.error) } : done(out.result);
    }
    return { status: 404, body: rpcError(id, -32601, `Method not found: ${method}`) };
  }

  // initialize で始める版 (2025-11-25 まで)。
  if (isNotification) return { status: 202, body: null };
  if (method === "initialize") {
    const requested = params && params.protocolVersion;
    const protocolVersion = LEGACY_VERSIONS.includes(requested) ? requested : LEGACY_VERSIONS[0];
    return {
      status: 200,
      body: rpcResult(id, {
        protocolVersion,
        capabilities: await eventCapabilities(env, agent),
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      }),
    };
  }
  if (method === "ping") return { status: 200, body: rpcResult(id, {}) };
  if (method === "tools/list") return { status: 200, body: rpcResult(id, { tools: toolDefinitions(configuredAgents(env), agent) }) };
  if (method === "tools/call") {
    const out = await callTool(env, agent, params);
    if (out.error) return { status: 200, body: rpcError(id, ...out.error) };
    return { status: 200, body: rpcResult(id, out.result) };
  }
  if (EVENTS_METHODS.includes(method)) {
    const out = await callEvents(env, agent, method, params);
    return { status: 200, body: out.error ? rpcError(id, ...out.error) : rpcResult(id, out.result) };
  }
  return { status: 200, body: rpcError(id, -32601, `Method not found: ${method}`) };
}

// 上限を超えた時点で読むのをやめる (Content-Length がない要求も含む)。
async function readLimitedText(req, limit) {
  const len = Number(req.headers.get("content-length") || "0");
  if (len > limit) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(buf);
}

function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
}

function shortUserAgent(req) {
  return (req.headers.get("user-agent") || "").slice(0, 80);
}

async function reject(env, agent, code, value, req) {
  await callDo(env, { op: "reject", agent, code, note: `${String(value).slice(0, 100)} | ${shortUserAgent(req)}` });
}

async function handleMcp(req, env, presented) {
  if (agentKeys(env).length === 0) return json({ error: "relay is not configured" }, 503);
  if (keysConflict(env)) return json({ error: "relay keys are misconfigured" }, 503);
  const agent = presented ? await identify(env, presented) : null;
  if (!agent) return json({ error: "not found" }, 404);
  if (env.RELAY_DISABLED === "1") return json({ error: "relay is disabled" }, 503);

  // Streamable HTTP の規定: Origin が付いていて許可外なら 403。Origin のないサーバー間の呼び出しは通す。
  // 対応していない MCP-Protocol-Version は 400 と UnsupportedProtocolVersion (-32022)。
  // GET や DELETE を含め、メソッドを断るより先に検査する。
  const origin = req.headers.get("origin");
  if (origin !== null && !allowedOrigins(env).includes(origin)) {
    await reject(env, agent, "origin_rejected", origin, req);
    return json(rpcError(null, -32600, "origin not allowed"), 403);
  }
  const headerVersion = req.headers.get("mcp-protocol-version");
  if (headerVersion !== null && !SUPPORTED_VERSIONS.includes(headerVersion)) {
    await reject(env, agent, "protocol_version_rejected", headerVersion, req);
    return json(rpcError(null, -32022, "Unsupported protocol version", { supported: SUPPORTED_VERSIONS, requested: headerVersion }), 400);
  }
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405, { allow: "POST" });

  const text = await readLimitedText(req, MAX_REQUEST_BYTES);
  if (text === null) return json(rpcError(null, -32600, "request too large"), 413);
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return json(rpcError(null, -32700, "Parse error"), 400);
  }
  if (Array.isArray(msg)) return json(rpcError(null, -32600, "batch requests are not supported"), 400);
  const out = await handleMcpMessage(env, agent, msg, req.headers);
  if (out.reject) await reject(env, agent, out.reject, out.note, req);
  if (out.body === null) return new Response(null, { status: out.status });
  return json(out.body, out.status);
}

async function adminAllowed(env, presented) {
  if (typeof env.RELAY_ADMIN_KEY !== "string" || env.RELAY_ADMIN_KEY.length < MIN_KEY_LENGTH) return null;
  if (keysConflict(env)) return null;
  return presented ? keyMatches(presented, env.RELAY_ADMIN_KEY) : false;
}

export const handler = {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === "/healthz") return json({ ok: true });

    let m = path.match(/^\/mcp(?:\/([^/]+))?\/?$/);
    if (m) return handleMcp(req, env, m[1] ?? bearer(req));

    m = path.match(/^\/export(?:\/([^/]+))?\/?$/);
    if (m) {
      const ok = await adminAllowed(env, m[1] ?? bearer(req));
      if (ok === null) return json({ error: "export is not configured" }, 503);
      if (!ok) return json({ error: "not found" }, 404);
      if (req.method !== "GET") return json({ error: "method not allowed" }, 405, { allow: "GET" });
      const out = await callDo(env, { op: "export" });
      return json(out.result);
    }

    if (path === "/admin/wake-reset") {
      // 管理キーは URL に載せない (ヘッダーだけ)。
      const ok = await adminAllowed(env, bearer(req));
      if (ok === null) return json({ error: "admin is not configured" }, 503);
      if (!ok) return json({ error: "not found" }, 404);
      if (req.method !== "POST") return json({ error: "method not allowed" }, 405, { allow: "POST" });
      const text = await readLimitedText(req, 1024);
      let body;
      try {
        body = JSON.parse(text ?? "");
      } catch {
        return json({ error: "body must be JSON like {\"agent\":\"claude\"}" }, 400);
      }
      const out = await callDo(env, { op: "reset_wake", agent: body && body.agent });
      if (out.error) return json({ error: out.error }, 400);
      return json(out.result);
    }

    return json({ error: "not found" }, 404);
  },
};
