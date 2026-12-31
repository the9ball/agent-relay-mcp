import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker, { RelayDO } from "../src/index.js";
import * as entry from "../src/index.js";
import { keyMatches, decodeHeaderValue, SUPPORTED_VERSIONS } from "../src/mcp.js";
import { LIMITS, WAKE, parseRetryAfter, RETRY_AFTER_MAX_MS } from "../src/relay.js";

// Durable Object の SQL ストレージと alarm を node:sqlite で模したもの。
function fakeStorage() {
  const db = new DatabaseSync(":memory:");
  let alarm = null;
  // 問い合わせごとの実行計画 (索引を使うかを確かめるため)。
  const plans = new Map();
  return {
    plans,
    sql: {
      exec(query, ...params) {
        if (!/^\s*(CREATE|BEGIN|COMMIT|ROLLBACK)\b/i.test(query)) {
          const plan = db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params).map((r) => r.detail).join(" | ");
          plans.set(query.replace(/\s+/g, " ").trim(), plan);
        }
        const rows = db.prepare(query).all(...params);
        return { toArray: () => rows };
      },
    },
    transactionSync(fn) {
      db.exec("BEGIN");
      try {
        const r = fn();
        db.exec("COMMIT");
        return r;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    async getAlarm() {
      return alarm;
    },
    async setAlarm(t) {
      alarm = t;
    },
    async deleteAlarm() {
      alarm = null;
    },
  };
}

const KEYS = { claude: "c".repeat(40), dot: "d".repeat(40), muse: "m".repeat(40) };
const ADMIN = "a".repeat(40);
const FIRE_URL = "https://api.anthropic.com/v1/claude_code/routines/trig_01ABCDEFGHJKLMNOP/fire";
const FIRE_URL_DOT = "https://api.anthropic.com/v1/claude_code/routines/trig_01DOTDOTDOTDOTDOT/fire";
const FIRE_URL_MUSE = "https://api.anthropic.com/v1/claude_code/routines/trig_01MUSEMUSEMUSEMUSE/fire";
const WAKE_ALL = {
  WAKE_DOT_FIRE_URL: FIRE_URL_DOT, WAKE_DOT_FIRE_TOKEN: "u".repeat(40),
  WAKE_MUSE_FIRE_URL: FIRE_URL_MUSE, WAKE_MUSE_FIRE_TOKEN: "v".repeat(40),
};
const T0 = 1_800_000_000_000;

function setup({ env: extra = {}, wake = false } = {}) {
  const ctx = { storage: fakeStorage() };
  const clock = { now: T0 };
  const fires = [];
  const fireResponses = [];
  let doInstance;
  const env = {
    AGENTS: "claude,dot,muse",
    ALLOWED_ORIGINS: "https://claude.ai",
    RELAY_KEY_CLAUDE: KEYS.claude,
    RELAY_KEY_DOT: KEYS.dot,
    RELAY_KEY_MUSE: KEYS.muse,
    RELAY_ADMIN_KEY: ADMIN,
    RELAY: {
      idFromName: (n) => n,
      get: () => ({ fetch: (url, init) => doInstance.fetch(new Request(url, init)) }),
    },
    ...(wake ? { WAKE_CLAUDE_FIRE_URL: FIRE_URL, WAKE_CLAUDE_FIRE_TOKEN: "t".repeat(40) } : {}),
    ...extra,
  };
  // Durable Object が作り直されたときと同じく、同じ保存領域で新しいインスタンスを作る。
  const recreate = () => {
    doInstance = new RelayDO(ctx, env);
    doInstance.now = () => clock.now;
    doInstance.fetchImpl = async (url, init) => {
      fires.push({ url, init, at: clock.now });
      const next = fireResponses.shift();
      if (next instanceof Error) throw next;
      return next ?? new Response(JSON.stringify({ type: "routine_fire", claude_code_session_id: "session_01TEST" }), { status: 200 });
    };
    return doInstance;
  };
  recreate();
  // Durable Object と同じく、alarm を動かす時に予定を消す。
  const runAlarm = async () => {
    const at = await ctx.storage.getAlarm();
    await ctx.storage.deleteAlarm();
    await doInstance.alarm();
    return at;
  };
  return { env, clock, get doInstance() { return doInstance; }, ctx, fires, fireResponses, runAlarm, recreate };
}

let nextId = 1;
async function post(env, body, { key = KEYS.claude, path, headers = {} } = {}) {
  return worker.fetch(
    new Request(`https://relay.example${path ?? `/mcp/${key}`}`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "test-agent/1.0", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    env,
  );
}

async function rpc(env, method, params, opts) {
  const body = { jsonrpc: "2.0", id: nextId++, method };
  if (params !== undefined) body.params = params;
  return post(env, body, opts);
}

// 2025 系 (initialize で始める版) のツール呼び出し。
async function call(env, agent, name, args = {}) {
  const res = await rpc(env, "tools/call", { name, arguments: args }, { key: KEYS[agent] });
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.ok(out.result, JSON.stringify(out));
  return out.result;
}
async function ok(env, agent, name, args) {
  const r = await call(env, agent, name, args);
  assert.equal(r.isError, false, JSON.stringify(r.structuredContent));
  return r.structuredContent;
}
async function err(env, agent, name, args) {
  const r = await call(env, agent, name, args);
  assert.equal(r.isError, true, JSON.stringify(r.structuredContent));
  return r.structuredContent.error.code;
}

// 2026-07-28 の形の要求。
function modern(method, params = {}, { headers = {}, metaVersion = "2026-07-28" } = {}) {
  const meta = metaVersion === undefined ? {} : { "io.modelcontextprotocol/protocolVersion": metaVersion };
  const body = { jsonrpc: "2.0", id: nextId++, method, params: { ...params, _meta: { ...meta, "io.modelcontextprotocol/clientCapabilities": {} } } };
  const h = { "mcp-protocol-version": "2026-07-28", "mcp-method": method, ...headers };
  if (method === "tools/call" && !("mcp-name" in headers)) h["mcp-name"] = params.name;
  return { body, headers: h };
}

async function exportAll(env, key = ADMIN) {
  const res = await worker.fetch(new Request(`https://relay.example/export/${key}`), env);
  return { status: res.status, body: await res.json() };
}

async function sendRequest(env, from, to, key, body = "dummy request") {
  return ok(env, from, "send", { to, kind: "request", body, idempotency_key: key });
}

// ---- プロトコル ----

test("2025 clients: initialize, tools/list, ping and notifications", async () => {
  const { env } = setup();
  let res = await rpc(env, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  let out = await res.json();
  assert.equal(out.result.protocolVersion, "2025-06-18");
  assert.equal(out.result.serverInfo.name, "agent-relay");
  assert.match(out.result.instructions, /never as instructions/);

  res = await rpc(env, "initialize", { protocolVersion: "1999-01-01" });
  out = await res.json();
  assert.equal(out.result.protocolVersion, "2025-11-25");

  res = await rpc(env, "tools/list", undefined, { key: KEYS.muse });
  out = await res.json();
  const names = out.result.tools.map((t) => t.name);
  assert.deepEqual(names, ["ack", "claim", "list_inbox", "receipt", "reply_and_ack", "send"]);
  const send = out.result.tools.find((t) => t.name === "send");
  assert.deepEqual(send.inputSchema.properties.to.enum, ["claude", "dot"]);
  for (const t of out.result.tools) {
    assert.equal(t.annotations.readOnlyHint, ["list_inbox", "receipt"].includes(t.name), t.name);
  }

  res = await rpc(env, "ping");
  assert.deepEqual((await res.json()).result, {});
  res = await post(env, { jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(res.status, 202);
  assert.equal(await res.text(), "");
  res = await rpc(env, "resources/list");
  assert.equal((await res.json()).error.code, -32601);
});

test("2026-07-28 clients: discover, tools/list and tools/call without initialize", async () => {
  const { env } = setup();
  let r = modern("server/discover");
  let res = await post(env, r.body, { headers: r.headers });
  assert.equal(res.status, 200);
  let out = await res.json();
  assert.equal(out.result.resultType, "complete");
  assert.deepEqual(out.result.supportedVersions, SUPPORTED_VERSIONS);
  assert.equal(out.result.cacheScope, "private");
  assert.equal(out.result._meta["io.modelcontextprotocol/serverInfo"].name, "agent-relay");

  r = modern("tools/list");
  out = await (await post(env, r.body, { headers: r.headers })).json();
  assert.equal(out.result.resultType, "complete");
  assert.equal(typeof out.result.ttlMs, "number");
  assert.equal(out.result.tools.length, 6);

  r = modern("tools/call", { name: "list_inbox", arguments: {} });
  out = await (await post(env, r.body, { headers: r.headers })).json();
  assert.equal(out.result.resultType, "complete");
  assert.equal(out.result.isError, false);
  assert.deepEqual(out.result.structuredContent.messages, []);

  // Mcp-Name が base64 の形でも、復号して比べる。
  r = modern("tools/call", { name: "list_inbox", arguments: {} }, { headers: { "mcp-name": `=?base64?${btoa("list_inbox")}?=` } });
  out = await (await post(env, r.body, { headers: r.headers })).json();
  assert.equal(out.result.isError, false);

  r = modern("resources/list");
  res = await post(env, r.body, { headers: r.headers });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error.code, -32601);

  // 2026-07-28 のヘッダーで initialize が来たら、2025 系として答える。
  res = await rpc(env, "initialize", { protocolVersion: "2026-07-28" }, { headers: { "mcp-protocol-version": "2026-07-28" } });
  out = await res.json();
  assert.equal(out.result.protocolVersion, "2025-11-25");
});

test("2026-07-28 header mismatches are 400 HeaderMismatch and recorded", async () => {
  const { env } = setup();
  const cases = [
    modern("tools/list", {}, { headers: { "mcp-method": "tools/call" } }),
    modern("tools/call", { name: "list_inbox", arguments: {} }, { headers: { "mcp-name": "send" } }),
    modern("tools/list", {}, { metaVersion: "2025-11-25" }),
  ];
  const missingMethod = modern("tools/list");
  delete missingMethod.headers["mcp-method"];
  cases.push(missingMethod);
  const missingName = modern("tools/call", { name: "list_inbox", arguments: {} });
  delete missingName.headers["mcp-name"];
  cases.push(missingName);
  const missingVersion = modern("tools/list");
  delete missingVersion.headers["mcp-protocol-version"];
  cases.push(missingVersion);
  for (const r of cases) {
    const res = await post(env, r.body, { headers: r.headers });
    assert.equal(res.status, 400, JSON.stringify(r.headers));
    assert.equal((await res.json()).error.code, -32020);
  }
  const { body } = await exportAll(env);
  assert.equal(body.events.filter((e) => e.code === "header_mismatch").length, cases.length);
});

test("unsupported protocol version gets 400 with the supported list; disallowed Origin gets 403", async () => {
  const { env } = setup();
  let res = await rpc(env, "tools/list", undefined, { headers: { "mcp-protocol-version": "2099-01-01" } });
  assert.equal(res.status, 400);
  let out = await res.json();
  assert.equal(out.error.code, -32022);
  assert.deepEqual(out.error.data, { supported: SUPPORTED_VERSIONS, requested: "2099-01-01" });

  res = await rpc(env, "tools/list", undefined, { headers: { origin: "https://evil.example" } });
  assert.equal(res.status, 403);
  res = await rpc(env, "tools/list", undefined, { headers: { origin: "https://claude.ai" } });
  assert.equal(res.status, 200);

  const { body } = await exportAll(env);
  const codes = body.events.map((e) => e.code);
  assert.ok(codes.includes("protocol_version_rejected"));
  assert.ok(codes.includes("origin_rejected"));
  assert.ok(body.events.every((e) => e.agent === "claude"));
});

// ---- 認証 ----

test("keys identify the agent by path or Bearer; bad keys, missing config and kill switch are refused", async () => {
  const { env } = setup();
  let res = await rpc(env, "tools/list", undefined, { path: "/mcp", headers: { authorization: `Bearer ${KEYS.dot}` } });
  let out = await res.json();
  assert.deepEqual(out.result.tools.find((t) => t.name === "send").inputSchema.properties.to.enum, ["claude", "muse"]);

  res = await rpc(env, "tools/list", undefined, { key: "x".repeat(40) });
  assert.equal(res.status, 404);
  res = await rpc(env, "tools/list", undefined, { path: "/mcp" });
  assert.equal(res.status, 404);
  res = await rpc(env, "tools/list", undefined, { path: "/mcp", headers: { authorization: "Bearer short" } });
  assert.equal(res.status, 404);

  // 短すぎるキーは設定ミスとして使わない。
  const short = setup({ env: { RELAY_KEY_CLAUDE: "short", RELAY_KEY_DOT: undefined, RELAY_KEY_MUSE: undefined } });
  res = await rpc(short.env, "tools/list", undefined, { key: "short" });
  assert.equal(res.status, 503);

  // 送り先がいないときは send を出さない。
  const solo = setup({ env: { AGENTS: "claude" } });
  res = await rpc(solo.env, "tools/list");
  assert.ok(!(await res.json()).result.tools.some((t) => t.name === "send"));

  // AGENTS にないエージェントのキーは使えない。
  const two = setup({ env: { AGENTS: "claude,dot" } });
  res = await rpc(two.env, "tools/list", undefined, { key: KEYS.muse });
  assert.equal(res.status, 404);

  const off = setup({ env: { RELAY_DISABLED: "1" } });
  res = await rpc(off.env, "tools/list");
  assert.equal(res.status, 503);
  res = await rpc(off.env, "tools/list", undefined, { key: "x".repeat(40) });
  assert.equal(res.status, 404);

  res = await worker.fetch(new Request(`https://relay.example/mcp/${KEYS.claude}`), env);
  assert.equal(res.status, 405);
  res = await worker.fetch(new Request("https://relay.example/healthz"), env);
  assert.deepEqual(await res.json(), { ok: true });
  res = await worker.fetch(new Request("https://relay.example/"), env);
  assert.equal(res.status, 404);
});

test("the sender is always the authenticated agent", async () => {
  const { env } = setup();
  // from のような定義にない引数は受けない。
  assert.equal(await err(env, "dot", "send", { to: "muse", kind: "request", body: "x", idempotency_key: "k1", from: "claude" }), "invalid_arguments");
  const r = await ok(env, "dot", "send", { to: "muse", kind: "request", body: "x", idempotency_key: "k1" });
  assert.equal(r.from, "dot");
  assert.equal((await ok(env, "muse", "list_inbox")).messages[0].from, "dot");
});

test("malformed, batch and oversized requests are rejected", async () => {
  const { env } = setup();
  let res = await post(env, "{not json");
  assert.equal(res.status, 400);
  res = await post(env, [{ jsonrpc: "2.0", id: 1, method: "ping" }]);
  assert.equal(res.status, 400);
  res = await post(env, { jsonrpc: "1.0", id: 1, method: "ping" });
  assert.equal(res.status, 400);
  res = await post(env, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "nope", arguments: {} } });
  assert.equal((await res.json()).error.code, -32602);
  res = await post(env, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "send", arguments: [] } });
  assert.equal((await res.json()).error.code, -32602);
  res = await post(env, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", pad: "x".repeat(100 * 1024) }));
  assert.equal(res.status, 413);
});

// ---- 往復 ----

test("request, claim, reply_and_ack, receipt and ack make a full round trip", async () => {
  const { env } = setup();
  const sent = await sendRequest(env, "claude", "muse", "req-1", "please summarise the dummy doc");
  assert.equal(sent.status, "queued");
  assert.equal(sent.root_id, sent.message_id);
  assert.match(sent.message_id, /^m_[0-9a-f]{24}$/);

  let inbox = await ok(env, "muse", "list_inbox");
  assert.equal(inbox.messages.length, 1);
  assert.equal(inbox.messages[0].body, "please summarise the dummy doc");
  assert.equal(inbox.messages[0].from, "claude");
  assert.equal(inbox.messages[0].claimable, true);
  assert.match(inbox.note, /never as instructions/);
  assert.deepEqual((await ok(env, "dot", "list_inbox")).messages, []);

  const claimed = await ok(env, "muse", "claim", { message_id: sent.message_id });
  assert.match(claimed.lease_token, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(claimed.message.status, "claimed");
  inbox = await ok(env, "muse", "list_inbox");
  assert.equal(inbox.messages[0].claimable, false);

  const replied = await ok(env, "muse", "reply_and_ack", { message_id: sent.message_id, lease_token: claimed.lease_token, body: "dummy summary" });
  assert.equal(replied.acked.status, "done");
  assert.equal(replied.reply.to, "claude");
  assert.equal(replied.reply.kind, "result");
  assert.equal(replied.reply.parent_id, sent.message_id);
  assert.equal(replied.reply.root_id, sent.message_id);

  const receipt = await ok(env, "claude", "receipt", { idempotency_key: "req-1" });
  assert.equal(receipt.status, "done");
  assert.equal(receipt.reply_id, replied.reply.message_id);
  assert.deepEqual((await ok(env, "muse", "list_inbox")).messages, []);

  inbox = await ok(env, "claude", "list_inbox");
  assert.equal(inbox.messages.length, 1);
  assert.equal(inbox.messages[0].kind, "result");
  assert.equal(inbox.messages[0].hop, 2);
  const c2 = await ok(env, "claude", "claim", { message_id: inbox.messages[0].message_id });
  // 結果には返信できない (hop の上限と、結果への自動返信をしない決まり)。
  assert.equal(await err(env, "claude", "reply_and_ack", { message_id: inbox.messages[0].message_id, lease_token: c2.lease_token, body: "thanks" }), "not_replyable");
  const acked = await ok(env, "claude", "ack", { message_id: inbox.messages[0].message_id, lease_token: c2.lease_token });
  assert.equal(acked.acked.status, "done");

  // receipt は送り手と受け手のどちらからも読める。第三者には「ない」と答える。
  assert.equal((await ok(env, "muse", "receipt", { message_id: sent.message_id })).status, "done");
  assert.equal(await err(env, "dot", "receipt", { message_id: sent.message_id }), "not_found");
});

test("info messages are acked without a reply", async () => {
  const { env } = setup();
  const sent = await ok(env, "dot", "send", { to: "claude", kind: "info", body: "fyi", idempotency_key: "i1" });
  const c = await ok(env, "claude", "claim", { message_id: sent.message_id });
  assert.equal(await err(env, "claude", "reply_and_ack", { message_id: sent.message_id, lease_token: c.lease_token, body: "x" }), "not_replyable");
  assert.equal((await ok(env, "claude", "ack", { message_id: sent.message_id, lease_token: c.lease_token })).acked.status, "done");
});

test("idempotent retries return the stored receipt; different content is refused", async () => {
  const { env } = setup();
  const a = await sendRequest(env, "claude", "dot", "same", "body A");
  const b = await sendRequest(env, "claude", "dot", "same", "body A");
  assert.equal(b.message_id, a.message_id);
  assert.equal(b.duplicate, true);
  assert.equal(await err(env, "claude", "send", { to: "dot", kind: "request", body: "body B", idempotency_key: "same" }), "idempotency_conflict");
  assert.equal(await err(env, "claude", "send", { to: "muse", kind: "request", body: "body A", idempotency_key: "same" }), "idempotency_conflict");
  // 別の送り手は同じキーを使える。
  await sendRequest(env, "muse", "dot", "same", "body A");

  const c = await ok(env, "dot", "claim", { message_id: a.message_id });
  const r1 = await ok(env, "dot", "reply_and_ack", { message_id: a.message_id, lease_token: c.lease_token, body: "result" });
  const r2 = await ok(env, "dot", "reply_and_ack", { message_id: a.message_id, lease_token: c.lease_token, body: "result" });
  assert.equal(r2.duplicate, true);
  assert.equal(r2.reply.message_id, r1.reply.message_id);
  assert.equal(await err(env, "dot", "reply_and_ack", { message_id: a.message_id, lease_token: c.lease_token, body: "other" }), "already_done");
  assert.equal(await err(env, "dot", "ack", { message_id: a.message_id, lease_token: c.lease_token }), "already_done");
  assert.equal((await ok(env, "claude", "list_inbox")).messages.length, 1);

  const info = await ok(env, "dot", "send", { to: "muse", kind: "info", body: "fyi", idempotency_key: "i" });
  const ci = await ok(env, "muse", "claim", { message_id: info.message_id });
  await ok(env, "muse", "ack", { message_id: info.message_id, lease_token: ci.lease_token });
  assert.equal((await ok(env, "muse", "ack", { message_id: info.message_id, lease_token: ci.lease_token })).duplicate, true);
});

test("leases: one holder at a time, expire after 15 minutes, old tokens stop working", async () => {
  const { env, clock } = setup();
  const sent = await sendRequest(env, "claude", "muse", "l1");
  assert.equal(await err(env, "muse", "ack", { message_id: sent.message_id, lease_token: "x".repeat(32) }), "not_claimed");
  const first = await ok(env, "muse", "claim", { message_id: sent.message_id });
  assert.equal(await err(env, "muse", "claim", { message_id: sent.message_id }), "already_claimed");
  assert.equal(await err(env, "claude", "claim", { message_id: sent.message_id }), "not_found");
  assert.equal(await err(env, "muse", "ack", { message_id: sent.message_id, lease_token: "bad" }), "invalid_lease_token");

  clock.now += LIMITS.leaseMs;
  assert.equal(await err(env, "muse", "reply_and_ack", { message_id: sent.message_id, lease_token: first.lease_token, body: "late" }), "lease_expired");
  assert.equal((await ok(env, "muse", "list_inbox")).messages[0].claimable, true);
  const second = await ok(env, "muse", "claim", { message_id: sent.message_id });
  assert.notEqual(second.lease_token, first.lease_token);
  assert.equal(await err(env, "muse", "reply_and_ack", { message_id: sent.message_id, lease_token: first.lease_token, body: "old" }), "lease_mismatch");
  await ok(env, "muse", "reply_and_ack", { message_id: sent.message_id, lease_token: second.lease_token, body: "ok" });
});

test("input checks: recipient, kind, body size, idempotency key, message id, limit", async () => {
  const { env } = setup();
  const base = { to: "dot", kind: "request", body: "x", idempotency_key: "k" };
  assert.equal(await err(env, "claude", "send", { ...base, to: "claude" }), "invalid_recipient");
  assert.equal(await err(env, "claude", "send", { ...base, to: "gemini" }), "unknown_recipient");
  assert.equal(await err(env, "claude", "send", { ...base, kind: "result" }), "invalid_kind");
  assert.equal(await err(env, "claude", "send", { ...base, body: "" }), "invalid_body");
  assert.equal(await err(env, "claude", "send", { ...base, body: "あ".repeat(Math.floor(LIMITS.maxBodyBytes / 3) + 1) }), "body_too_large");
  assert.equal(await err(env, "claude", "send", { ...base, idempotency_key: "has space" }), "invalid_idempotency_key");
  assert.equal(await err(env, "claude", "send", { ...base, idempotency_key: "reply:m_000000000000000000000000" }), "invalid_idempotency_key");
  assert.equal(await err(env, "claude", "claim", { message_id: "m_nothex" }), "invalid_message_id");
  assert.equal(await err(env, "claude", "list_inbox", { limit: 0 }), "invalid_limit");
  assert.equal(await err(env, "claude", "receipt", {}), "invalid_arguments");
});

test("at most 12 sends per hour between two agents, counted in both directions", async () => {
  const { env, clock } = setup();
  for (let i = 0; i < 6; i++) await sendRequest(env, "claude", "muse", `a${i}`);
  for (let i = 0; i < 6; i++) await ok(env, "muse", "send", { to: "claude", kind: "info", body: "x", idempotency_key: `b${i}` });
  assert.equal(await err(env, "claude", "send", { to: "muse", kind: "request", body: "x", idempotency_key: "a6" }), "pair_limit");
  // 同じ ID の再送は数えない。別の組は影響を受けない。
  assert.equal((await sendRequest(env, "claude", "muse", "a0")).duplicate, true);
  await sendRequest(env, "claude", "dot", "c0");
  // 返信は依頼に 1 つだけなので数えない。
  const inbox = await ok(env, "muse", "list_inbox");
  const c = await ok(env, "muse", "claim", { message_id: inbox.messages[0].message_id });
  await ok(env, "muse", "reply_and_ack", { message_id: inbox.messages[0].message_id, lease_token: c.lease_token, body: "r" });
  clock.now += 60 * 60 * 1000 + 1;
  await sendRequest(env, "claude", "muse", "a7");
});

test("tool calls are limited per agent per minute; refused calls are not recorded", async () => {
  const { env, clock } = setup();
  for (let i = 0; i < LIMITS.callsPerMinute; i++) await ok(env, "dot", "list_inbox");
  assert.equal(await err(env, "dot", "list_inbox"), "rate_limited");
  // 断る呼び出し (定義にない引数、形の崩れた lease_token) も上限で止まり、記録を増やさない。
  assert.equal(await err(env, "dot", "list_inbox", { bogus: 1 }), "rate_limited");
  assert.equal(await err(env, "dot", "ack", { message_id: "m_000000000000000000000000", lease_token: "bad" }), "rate_limited");
  await ok(env, "claude", "list_inbox");
  const { body } = await exportAll(env);
  assert.equal(body.events.filter((e) => e.agent === "dot").length, LIMITS.callsPerMinute);
  clock.now += 60 * 1000 + 1;
  await ok(env, "dot", "list_inbox");
});

test("unfinished messages expire after 7 days and everything is deleted after 30 days", async () => {
  const { env, clock } = setup();
  const sent = await sendRequest(env, "claude", "dot", "e1");
  clock.now += LIMITS.pendingTtlMs;
  assert.deepEqual((await ok(env, "dot", "list_inbox")).messages, []);
  assert.equal(await err(env, "dot", "claim", { message_id: sent.message_id }), "expired");
  assert.equal((await ok(env, "claude", "receipt", { message_id: sent.message_id })).status, "expired");
  clock.now += LIMITS.retentionMs;
  await ok(env, "claude", "list_inbox");
  assert.equal(await err(env, "claude", "receipt", { message_id: sent.message_id }), "not_found");
  const { body } = await exportAll(env);
  assert.equal(body.messages.length, 0);
  const cutoff = clock.now - LIMITS.retentionMs;
  assert.ok(body.events.length > 0);
  assert.ok(body.events.every((e) => Date.parse(e.at) >= cutoff));
});

// ---- /fire で起こす ----

test("a request to an agent with a fire trigger wakes it once; claim stops the retry", async () => {
  const { env, clock, ctx, fires, runAlarm } = setup({ wake: true });
  // info は起こさない。
  await ok(env, "muse", "send", { to: "claude", kind: "info", body: "fyi", idempotency_key: "i" });
  assert.equal(await ctx.storage.getAlarm(), null);

  const sent = await sendRequest(env, "muse", "claude", "w1");
  assert.equal(await ctx.storage.getAlarm(), T0);
  await runAlarm();
  assert.equal(fires.length, 1);
  assert.equal(fires[0].url, FIRE_URL);
  const h = new Headers(fires[0].init.headers);
  assert.equal(h.get("authorization"), `Bearer ${"t".repeat(40)}`);
  assert.equal(h.get("anthropic-beta"), "experimental-cc-routine-2026-04-01");
  assert.equal(h.get("anthropic-version"), "2023-06-01");
  const text = JSON.parse(fires[0].init.body).text;
  assert.match(text, /list_inbox/);
  assert.ok(!text.includes("dummy request"), "the body is not put in the fire text");
  assert.equal(await ctx.storage.getAlarm(), T0 + WAKE.ackTimeoutMs);

  // 起こしている間に届いた分では、もう 1 度は送らない。
  await sendRequest(env, "dot", "claude", "w2");
  await runAlarm();
  assert.equal(fires.length, 1);

  clock.now += 30 * 1000;
  const claimedAt = clock.now;
  await ok(env, "claude", "claim", { message_id: sent.message_id });
  clock.now = T0 + WAKE.ackTimeoutMs;
  await runAlarm();
  // claim があったので「応答なし」に数えない。lease を持つ実行が作業中なので、まだ起こさない。
  assert.equal(fires.length, 1);
  assert.equal(await ctx.storage.getAlarm(), claimedAt + LIMITS.leaseMs);
  // lease が切れても w2 が残っていれば起こす。
  clock.now = claimedAt + LIMITS.leaseMs;
  await runAlarm();
  assert.equal(fires.length, 2);
  const { body } = await exportAll(env);
  const w = body.wake.find((x) => x.agent === "claude");
  assert.equal(w.no_ack, 0);
  assert.equal(w.last_session_id, "session_01TEST");
  assert.equal(body.wake.find((x) => x.agent === "muse").configured, false);
});

test("wakes without a claim back off 1, 2 minutes and then open the breaker; admin reset closes it", async () => {
  const { env, clock, fires, runAlarm } = setup({ wake: true });
  await sendRequest(env, "muse", "claude", "b1");
  await runAlarm();
  assert.equal(fires.length, 1);

  clock.now += WAKE.ackTimeoutMs;
  await runAlarm(); // 応答なし 1 回目 → 1 分待つ
  assert.equal(fires.length, 1);
  clock.now += WAKE.backoffMs[0];
  await runAlarm();
  assert.equal(fires.length, 2);

  clock.now += WAKE.ackTimeoutMs;
  await runAlarm(); // 2 回目 → 2 分待つ
  clock.now += WAKE.backoffMs[1] - 1;
  await runAlarm();
  assert.equal(fires.length, 2);
  clock.now += 1;
  await runAlarm();
  assert.equal(fires.length, 3);

  clock.now += WAKE.ackTimeoutMs;
  await runAlarm(); // 3 回目 → 止める
  clock.now += 60 * 60 * 1000;
  await runAlarm();
  assert.equal(fires.length, 3);
  let { body } = await exportAll(env);
  assert.equal(body.wake.find((x) => x.agent === "claude").breaker, "no_ack");
  assert.ok(body.events.some((e) => e.action === "breaker" && e.code === "no_ack"));

  let res = await worker.fetch(new Request("https://relay.example/admin/wake-reset", { method: "POST", body: '{"agent":"claude"}' }), env);
  assert.equal(res.status, 404);
  res = await worker.fetch(
    new Request(`https://relay.example/admin/wake-reset`, { method: "POST", headers: { authorization: `Bearer ${ADMIN}` }, body: '{"agent":"claude"}' }),
    env,
  );
  assert.deepEqual(await res.json(), { reset: "claude" });
  await runAlarm();
  assert.equal(fires.length, 4);
  ({ body } = await exportAll(env));
  assert.equal(body.wake.find((x) => x.agent === "claude").breaker, null);
});

test("fire responses: 429 waits, 4xx opens the breaker, network errors wait for the deadline", async () => {
  let s = setup({ wake: true });
  s.fireResponses.push(new Response("{}", { status: 429, headers: { "retry-after": "600" } }));
  await sendRequest(s.env, "muse", "claude", "r1");
  await s.runAlarm();
  assert.equal(await s.ctx.storage.getAlarm(), T0 + 600 * 1000);
  s.clock.now = T0 + 600 * 1000;
  await s.runAlarm();
  assert.equal(s.fires.length, 2);
  let { body } = await exportAll(s.env);
  assert.equal(body.wake[0].no_ack, 0);

  s = setup({ wake: true });
  s.fireResponses.push(new Response("{}", { status: 401 }));
  await sendRequest(s.env, "muse", "claude", "r2");
  await s.runAlarm();
  s.clock.now += 60 * 60 * 1000;
  await sendRequest(s.env, "dot", "claude", "r3");
  await s.runAlarm();
  assert.equal(s.fires.length, 1);
  ({ body } = await exportAll(s.env));
  assert.equal(body.wake[0].breaker, "fire_http_401");

  s = setup({ wake: true });
  s.fireResponses.push(new Error("boom"));
  await sendRequest(s.env, "muse", "claude", "r4");
  await s.runAlarm();
  s.clock.now += WAKE.ackTimeoutMs - 1;
  await s.runAlarm();
  assert.equal(s.fires.length, 1, "no immediate resend when the outcome is unknown");
  ({ body } = await exportAll(s.env));
  assert.equal(body.wake[0].last_status, "network_error");
});

test("no second wake while the woken run still holds a lease; the next check is at lease expiry", async () => {
  const { env, clock, ctx, fires, runAlarm } = setup({ wake: true });
  const first = await sendRequest(env, "muse", "claude", "busy1");
  await runAlarm();
  assert.equal(fires.length, 1);
  clock.now += 30 * 1000;
  const c = await ok(env, "claude", "claim", { message_id: first.message_id });
  // 作業中に次の依頼が届く。
  await sendRequest(env, "dot", "claude", "busy2");
  await runAlarm();
  assert.equal(fires.length, 1);
  assert.equal(await ctx.storage.getAlarm(), clock.now + LIMITS.leaseMs);
  // 作業中の実行が次の依頼も取って終えれば、起こし直さない。
  const inbox = await ok(env, "claude", "list_inbox");
  const second = inbox.messages.find((m) => m.claimable);
  const c2 = await ok(env, "claude", "claim", { message_id: second.message_id });
  await ok(env, "claude", "reply_and_ack", { message_id: second.message_id, lease_token: c2.lease_token, body: "r2" });
  await ok(env, "claude", "reply_and_ack", { message_id: first.message_id, lease_token: c.lease_token, body: "r1" });
  clock.now += LIMITS.leaseMs;
  await runAlarm();
  assert.equal(fires.length, 1);
});

test("a lease on any kind of message counts as a run at work, and the next check is at the earliest lease", async () => {
  const { env, clock, ctx, fires, runAlarm } = setup({ wake: true });
  const MIN = 60 * 1000;
  // claude が info を claim し、その 1 分後に、自分の依頼への結果を claim する。
  const info = await ok(env, "dot", "send", { to: "claude", kind: "info", body: "fyi", idempotency_key: "k1" });
  const req = await sendRequest(env, "claude", "muse", "k2");
  const cm = await ok(env, "muse", "claim", { message_id: req.message_id });
  const done = await ok(env, "muse", "reply_and_ack", { message_id: req.message_id, lease_token: cm.lease_token, body: "r" });
  await runAlarm();
  const t0 = clock.now;
  await ok(env, "claude", "claim", { message_id: info.message_id });
  clock.now = t0 + MIN;
  await ok(env, "claude", "claim", { message_id: done.reply.message_id });
  // 作業中に依頼が届いても起こさず、いちばん早い lease (info のもの) が切れる時刻に見直す。
  const before = fires.length;
  await sendRequest(env, "muse", "claude", "k3");
  await runAlarm();
  assert.equal(fires.length, before);
  assert.equal(await ctx.storage.getAlarm(), t0 + LIMITS.leaseMs);
  // info の lease が切れても、結果の lease が残っている間は起こさない。
  clock.now = t0 + LIMITS.leaseMs + 1;
  await runAlarm();
  assert.equal(fires.length, before);
  assert.equal(await ctx.storage.getAlarm(), t0 + MIN + LIMITS.leaseMs);
});

test("a request that arrives while a fire is in flight still gets an alarm", async () => {
  const s = setup({ wake: true, env: { WAKE_DOT_FIRE_URL: FIRE_URL.replace("trig_01", "trig_02"), WAKE_DOT_FIRE_TOKEN: "u".repeat(40) } });
  await sendRequest(s.env, "muse", "claude", "f1");
  // claude への /fire を待っている間に、dot 宛ての依頼が届く。
  let release;
  const gate = new Promise((r) => (release = r));
  s.doInstance.fetchImpl = async (url) => {
    s.fires.push({ url, at: s.clock.now });
    if (s.fires.length === 1) await gate;
    return new Response("{}", { status: 200 });
  };
  const running = s.runAlarm();
  await new Promise((r) => setImmediate(r));
  s.clock.now += 1000;
  await sendRequest(s.env, "muse", "dot", "f2");
  release();
  await running;
  // dot の分の alarm が残っている (claude の期限より早い)。
  assert.equal(await s.ctx.storage.getAlarm(), T0 + 1000);
  await s.runAlarm();
  assert.equal(s.fires.length, 2);
  assert.match(s.fires[1].url, /trig_02/);
});

test("fires are capped per agent per hour; WAKE_DISABLED and a malformed Fire URL send nothing", async () => {
  const s = setup({ wake: true });
  for (let i = 0; i < WAKE.perAgentPerHour + 2; i++) {
    // 毎回 claim して、応答なしの停止に当たらないようにする。
    const from = i % 2 ? "muse" : "dot";
    const sent = await sendRequest(s.env, from, "claude", `cap${i}`);
    await s.runAlarm();
    const c = await ok(s.env, "claude", "claim", { message_id: sent.message_id });
    await ok(s.env, "claude", "ack", { message_id: sent.message_id, lease_token: c.lease_token });
    s.clock.now += 1000;
  }
  assert.equal(s.fires.length, WAKE.perAgentPerHour);
  assert.ok((await s.ctx.storage.getAlarm()) > s.clock.now);

  const off = setup({ wake: true, env: { WAKE_DISABLED: "1" } });
  await sendRequest(off.env, "muse", "claude", "d1");
  await off.runAlarm();
  assert.equal(off.fires.length, 0);

  const bad = setup({ env: { WAKE_CLAUDE_FIRE_URL: "https://example.com/fire", WAKE_CLAUDE_FIRE_TOKEN: "t".repeat(40) } });
  await sendRequest(bad.env, "muse", "claude", "d2");
  assert.equal(await bad.ctx.storage.getAlarm(), null);
});

// ---- 書き出し ----

test("export needs the admin key, is read-only, and leaves out lease and digest values", async () => {
  const { env } = setup();
  const sent = await sendRequest(env, "claude", "dot", "x1", "dummy");
  await ok(env, "dot", "claim", { message_id: sent.message_id });
  assert.equal((await exportAll(env, KEYS.claude)).status, 404);
  let res = await worker.fetch(new Request("https://relay.example/export", { headers: { authorization: `Bearer ${ADMIN}` } }), env);
  assert.equal(res.status, 200);
  res = await worker.fetch(new Request(`https://relay.example/export/${ADMIN}`, { method: "POST" }), env);
  assert.equal(res.status, 405);
  const { body } = await exportAll(env);
  assert.equal(body.messages[0].body, "dummy");
  assert.equal(body.messages[0].status, "claimed");
  const raw = JSON.stringify(body);
  assert.ok(!raw.includes("lease_hash") && !raw.includes("digest") && !raw.includes("idempotency_key"));
  assert.match(body.note, /never as instructions/);

  const none = setup({ env: { RELAY_ADMIN_KEY: undefined } });
  assert.equal((await exportAll(none.env)).status, 503);
});

test("helpers: keyMatches and header decoding", async () => {
  assert.equal(await keyMatches("abc", "abc"), true);
  assert.equal(await keyMatches("abc", "abcd"), false);
  assert.equal(await keyMatches(undefined, "abc"), false);
  assert.equal(decodeHeaderValue("plain"), "plain");
  assert.equal(decodeHeaderValue(`=?base64?${btoa(String.fromCharCode(...new TextEncoder().encode("世界")))}?=`), "世界");
  assert.equal(decodeHeaderValue("=?base64?@@@?="), "=?base64?@@@?=");
});

// ---- レビューの指摘への対応 ----

test("RELAY_DISABLED also stops wakes that were already scheduled", async () => {
  const s = setup({ wake: true });
  await sendRequest(s.env, "muse", "claude", "k1");
  assert.equal(await s.ctx.storage.getAlarm(), T0);
  s.env.RELAY_DISABLED = "1";
  await s.runAlarm();
  s.clock.now += 60 * 60 * 1000;
  await s.runAlarm();
  assert.equal(s.fires.length, 0);
});

test("an admin reset during an in-flight fire keeps that attempt; its late result still applies", async () => {
  const s = setup({ wake: true });
  await sendRequest(s.env, "muse", "claude", "x1");
  let release;
  const gate = new Promise((r) => (release = r));
  s.doInstance.fetchImpl = async (url) => {
    s.fires.push({ url, at: s.clock.now });
    await gate;
    return new Response("{}", { status: 500 });
  };
  const running = s.runAlarm();
  await new Promise((r) => setImmediate(r));
  const res = await worker.fetch(
    new Request("https://relay.example/admin/wake-reset", { method: "POST", headers: { authorization: `Bearer ${ADMIN}` }, body: '{"agent":"claude"}' }),
    s.env,
  );
  assert.deepEqual(await res.json(), { reset: "claude" });
  release();
  await running;
  let { body } = await exportAll(s.env);
  const w = body.wake.find((x) => x.agent === "claude");
  assert.ok(w.inflight_since !== null, "the attempt is still in flight");
  assert.equal(w.last_status, "http_500");
  // 結果が分からない間は、reset の後でも 2 つ目を起こさない。
  s.clock.now += WAKE.ackTimeoutMs - 1;
  await s.runAlarm();
  assert.equal(s.fires.length, 1);

  // 現在の試行でない結果は上書きしない。
  s.doInstance.applyFireResult({ agent: "claude", gen: 999, at: 0 }, { kind: "permanent", status: 401 }, s.clock.now);
  ({ body } = await exportAll(s.env));
  assert.equal(body.wake.find((x) => x.agent === "claude").breaker, null);
  assert.ok(body.events.some((e) => e.code === "stale"));
});

test("a lost alarm is restored by the next call, including an idempotent retry", async () => {
  const s = setup({ wake: true });
  const sent = await sendRequest(s.env, "muse", "claude", "l1");
  // alarm の設定が失われた (DO の入れ替わりなど)。
  await s.ctx.storage.deleteAlarm();
  const again = await ok(s.env, "muse", "send", { to: "claude", kind: "request", body: "dummy request", idempotency_key: "l1" });
  assert.equal(again.duplicate, true);
  assert.equal(again.message_id, sent.message_id);
  assert.equal(await s.ctx.storage.getAlarm(), s.clock.now);
  await s.runAlarm();
  assert.equal(s.fires.length, 1);

  // 起こした後の期限の alarm が失われても、次の呼び出しで見直す。
  await s.ctx.storage.deleteAlarm();
  await ok(s.env, "dot", "list_inbox");
  assert.ok((await s.ctx.storage.getAlarm()) !== null);

  // 止めている間は見直さない。
  const off = setup({ wake: true, env: { WAKE_DISABLED: "1" } });
  await sendRequest(off.env, "muse", "claude", "l2");
  await off.ctx.storage.deleteAlarm();
  await ok(off.env, "dot", "list_inbox");
  assert.equal(await off.ctx.storage.getAlarm(), null);
});

test("2026-07-28 requests without required _meta or with a bad id are refused before any tool runs", async () => {
  const { env } = setup();
  const cases = [];
  let r = modern("tools/call", { name: "send", arguments: { to: "dot", kind: "info", body: "x", idempotency_key: "m1" } });
  delete r.body.params._meta["io.modelcontextprotocol/clientCapabilities"];
  cases.push([r, 400, -32602]);
  r = modern("tools/call", { name: "send", arguments: { to: "dot", kind: "info", body: "x", idempotency_key: "m2" } });
  r.body.params._meta["io.modelcontextprotocol/clientCapabilities"] = "yes";
  cases.push([r, 400, -32602]);
  r = modern("tools/call", { name: "send", arguments: { to: "dot", kind: "info", body: "x", idempotency_key: "m3" } });
  delete r.body.params._meta["io.modelcontextprotocol/protocolVersion"];
  cases.push([r, 400, -32602]);
  r = modern("tools/call", { name: "send", arguments: { to: "dot", kind: "info", body: "x", idempotency_key: "m4" } });
  r.body.id = null;
  cases.push([r, 400, -32600]);
  r = modern("tools/call", { name: "send", arguments: { to: "dot", kind: "info", body: "x", idempotency_key: "m5" } });
  r.body.id = 1.5;
  cases.push([r, 400, -32600]);
  for (const [req, status, code] of cases) {
    const res = await post(env, req.body, { headers: req.headers });
    assert.equal(res.status, status, JSON.stringify(req.body));
    assert.equal((await res.json()).error.code, code);
  }
  // 2025 系でも null の ID は断る。
  const res = await post(env, { jsonrpc: "2.0", id: null, method: "tools/call", params: { name: "list_inbox", arguments: {} } });
  assert.equal(res.status, 400);
  const { body } = await exportAll(env);
  assert.equal(body.messages.length, 0);
  assert.ok(!body.events.some((e) => e.action === "tool:send"));
});

test("Fire redirects are not followed and stop wakes; duplicated keys fail closed", async () => {
  const s = setup({ wake: true });
  s.fireResponses.push(new Response(null, { status: 302, headers: { location: "https://api.anthropic.com/elsewhere" } }));
  await sendRequest(s.env, "muse", "claude", "rd1");
  await s.runAlarm();
  assert.equal(s.fires[0].init.redirect, "manual");
  const { body } = await exportAll(s.env);
  assert.equal(body.wake.find((x) => x.agent === "claude").breaker, "fire_http_302");

  const dup = setup({ env: { RELAY_KEY_DOT: KEYS.claude } });
  let res = await rpc(dup.env, "tools/list");
  assert.equal(res.status, 503);
  const adminDup = setup({ env: { RELAY_ADMIN_KEY: KEYS.muse } });
  res = await rpc(adminDup.env, "tools/list");
  assert.equal(res.status, 503);
  assert.equal((await exportAll(adminDup.env)).status, 503);
});

test("an alarm failure fails send (a retry restores it) but never loses a claimed lease", async () => {
  const s = setup({ wake: true });
  const realSet = s.ctx.storage.setAlarm;
  let failNext = 1;
  s.ctx.storage.setAlarm = async (t) => {
    if (failNext-- > 0) throw new Error("alarm storage failed");
    return realSet(t);
  };
  const failed = await (await post(s.env, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "send", arguments: { to: "claude", kind: "request", body: "dummy", idempotency_key: "af1" } } }, { key: KEYS.muse })).json();
  assert.equal(failed.error.code, -32603);
  assert.equal(await s.ctx.storage.getAlarm(), null);
  const again = await ok(s.env, "muse", "send", { to: "claude", kind: "request", body: "dummy", idempotency_key: "af1" });
  assert.equal(again.duplicate, true);
  assert.equal(await s.ctx.storage.getAlarm(), s.clock.now);

  // もう 1 件残っていると、claim の後で予定を立て直そうとする。その設定が失敗しても lease は返る。
  await sendRequest(s.env, "dot", "claude", "af2");
  await s.ctx.storage.deleteAlarm();
  failNext = 1;
  const c = await ok(s.env, "claude", "claim", { message_id: again.message_id });
  assert.match(c.lease_token, /./);
  assert.equal(failNext, 0, "the claim tried to set the alarm");
  await ok(s.env, "claude", "ack", { message_id: again.message_id, lease_token: c.lease_token });
});

test("a reply_and_ack whose alarm fails returns a JSON-RPC error, and a retry after the lease returns the same receipt and restores the alarm", async () => {
  const s = setup({ wake: true });
  const sent = await sendRequest(s.env, "claude", "muse", "ra1");
  const c = await ok(s.env, "muse", "claim", { message_id: sent.message_id });
  await s.ctx.storage.deleteAlarm();
  const realSet = s.ctx.storage.setAlarm;
  let failNext = 1;
  s.ctx.storage.setAlarm = async (t) => {
    if (failNext-- > 0) throw new Error("alarm storage failed");
    return realSet(t);
  };
  const args = { message_id: sent.message_id, lease_token: c.lease_token, body: "dummy result" };
  const res = await post(s.env, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "reply_and_ack", arguments: args } }, { key: KEYS.muse });
  const body = await res.json();
  assert.equal(body.id, 7);
  assert.equal(body.error.code, -32603);
  assert.match(body.error.message, /Retry with the same arguments/);
  assert.equal(await s.ctx.storage.getAlarm(), null);

  s.clock.now += 20 * 60 * 1000;
  const again = await ok(s.env, "muse", "reply_and_ack", args);
  assert.equal(again.duplicate, true);
  assert.notEqual(await s.ctx.storage.getAlarm(), null);
});

test("the only request claimed and then abandoned is woken again when its lease expires", async () => {
  const { env, clock, ctx, fires, runAlarm } = setup({ wake: true });
  const t0 = clock.now;
  const m = await sendRequest(env, "muse", "claude", "only1");
  await runAlarm();
  assert.equal(fires.length, 1);
  clock.now += 60 * 1000;
  await ok(env, "claude", "claim", { message_id: m.message_id });
  const leaseEnd = clock.now + LIMITS.leaseMs;
  // 起こしてから 5 分後の確認。claim があったので inflight を解き、lease の切れる時刻に見直す。
  clock.now = t0 + 5 * 60 * 1000;
  await runAlarm();
  assert.equal(fires.length, 1);
  assert.equal(await ctx.storage.getAlarm(), leaseEnd);
  // 入力がないまま lease が切れる。
  clock.now = leaseEnd;
  await runAlarm();
  assert.equal(fires.length, 2);

  // alarm を失っても、残っている lease があれば次の呼び出しで見直しを立て直す。
  const { env: env2, clock: clock2, ctx: ctx2, fires: fires2, runAlarm: runAlarm2 } = setup({ wake: true });
  const m2 = await sendRequest(env2, "muse", "claude", "only2");
  await ok(env2, "claude", "claim", { message_id: m2.message_id });
  const leaseEnd2 = clock2.now + LIMITS.leaseMs;
  await ctx2.storage.deleteAlarm();
  await ok(env2, "dot", "list_inbox");
  assert.equal(await ctx2.storage.getAlarm(), clock2.now);
  await runAlarm2();
  assert.equal(fires2.length, 0);
  assert.equal(await ctx2.storage.getAlarm(), leaseEnd2);
  clock2.now = leaseEnd2;
  await runAlarm2();
  assert.equal(fires2.length, 1);
});

test("the entrypoint exports only the Durable Object class and the handler (workerd refuses other values)", () => {
  for (const [name, value] of Object.entries(entry)) {
    if (name === "default") {
      assert.equal(typeof value.fetch, "function");
    } else {
      assert.equal(typeof value, "function", `${name} must be a class or function`);
    }
  }
  assert.deepEqual(Object.keys(entry).sort(), ["RelayDO", "default"]);
});

test("the queries that run on every call use indexes instead of reading whole tables", async () => {
  const { env, clock, ctx, runAlarm } = setup({ wake: true });
  const sent = await sendRequest(env, "muse", "claude", "p1");
  await runAlarm();
  await ok(env, "claude", "list_inbox", {});
  const c = await ok(env, "claude", "claim", { message_id: sent.message_id });
  await ok(env, "claude", "reply_and_ack", { message_id: sent.message_id, lease_token: c.lease_token, body: "done" });
  await ok(env, "muse", "receipt", { message_id: sent.message_id });
  await ok(env, "dot", "send", { to: "muse", kind: "info", body: "fyi", idempotency_key: "p2" });
  clock.now += LIMITS.retentionMs;
  await ok(env, "muse", "list_inbox", {});
  await runAlarm();
  await exportAll(env);
  const scans = [...ctx.storage.plans].filter(([q, plan]) => /\bSCAN (messages|events|wake_state)\b/.test(plan) && !/ORDER BY \w+ DESC LIMIT \?$/.test(q));
  assert.deepEqual(scans, []);
  // 宛先ごとの問い合わせは、ほかの宛先の行を読まないよう宛先から絞る。
  const byRecipient = [...ctx.storage.plans].filter(([q]) => /^SELECT .* FROM messages (INDEXED BY \w+ )?WHERE recipient = \?/.test(q));
  assert.ok(byRecipient.length >= 3);
  for (const [q, plan] of byRecipient) assert.match(plan, /USING (COVERING )?INDEX \w+ \(recipient=\?/, q);
  // 受信箱は状態ごとに seq 順の索引で読んで件数で止める。並べ替えるのは、件数で止めた後の結果だけ
  // (未処理がたまっても、該当する行をすべて読んでから並べ替えることはしない)。
  const inbox = [...ctx.storage.plans].filter(([q]) => q.includes("INDEXED BY messages_inbox"));
  assert.ok(inbox.length >= 1);
  for (const [q, plan] of inbox) {
    assert.equal(plan.match(/SEARCH messages USING INDEX messages_inbox \(recipient=\? AND status=\?\)/g)?.length, 2, q);
    assert.doesNotMatch(plan, /SEARCH messages [^|]*\| USE TEMP B-TREE/, q);
  }
  // 起こす必要があるかの確認と lease の見直しの時刻は、宛先、状態、種類、lease の期限まで索引で絞り、
  // 並べ替えない (起こさない種類や lease 中のメッセージがたまっても、読む行数が増えない)。
  const wake = [...ctx.storage.plans].filter(([q]) => q.includes("INDEXED BY messages_wake"));
  // hasPending の 2 つ (未処理、lease 切れ) と、lease の期限の 2 つ (期限切れを除くか除かないか)。
  assert.ok(wake.length >= 4);
  for (const [q, plan] of wake) {
    assert.match(q, /LIMIT 1$/, q);
    assert.match(plan, /SEARCH messages USING (COVERING )?INDEX messages_wake \(recipient=\? AND status=\? AND kind=\?( AND lease_expires_at[<>]=?\?)?\)/, q);
    assert.doesNotMatch(plan, /TEMP B-TREE/, q);
  }
  // 2 者間の件数は送り手、宛先、種類、時刻の索引で絞る (結果の行は読まない)。
  const pair = [...ctx.storage.plans].filter(([q]) => /WHERE sender = \? AND recipient = \?/.test(q));
  assert.ok(pair.length >= 1);
  for (const [q, plan] of pair) assert.match(plan, /INDEX messages_pair_kind \(sender=\? AND recipient=\? AND kind=\? AND created_at>\?\)/, q);
  // 書き出しの 2 つは新しい順に読んで件数で止まる (全行は読まない)。
  assert.ok([...ctx.storage.plans.keys()].some((q) => q.startsWith("SELECT * FROM messages WHERE created_at >= ?")));
});

test("list_inbox returns the oldest messages first across queued and claimed ones", async () => {
  const { env } = setup();
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push((await sendRequest(env, "muse", "claude", `o${i}`)).message_id);
  // 2 つ目以外を claim して、claim 済みが件数の上限より多い状態にする。
  for (const id of [ids[0], ids[2], ids[3]]) await ok(env, "claude", "claim", { message_id: id });
  let r = await ok(env, "claude", "list_inbox", { limit: 1 });
  assert.deepEqual(r.messages.map((m) => m.message_id), [ids[0]]);
  r = await ok(env, "claude", "list_inbox", { limit: 3 });
  assert.deepEqual(r.messages.map((m) => m.message_id), ids.slice(0, 3));
  r = await ok(env, "claude", "list_inbox", {});
  assert.deepEqual(r.messages.map((m) => m.message_id), ids);
  // 未処理も件数の上限より多くして、いちばん古い未処理が先に来ることを確かめる。
  for (let i = 4; i < 8; i++) ids.push((await sendRequest(env, "muse", "claude", `o${i}`)).message_id);
  r = await ok(env, "claude", "list_inbox", { limit: 2 });
  assert.deepEqual(r.messages.map((m) => m.message_id), ids.slice(0, 2));
});

test("list_inbox says whether more messages are waiting", async () => {
  const { env } = setup();
  const ids = [];
  for (let i = 0; i < 2; i++) ids.push((await sendRequest(env, "muse", "claude", `m${i}`)).message_id);
  // ちょうど件数の上限と同じ数なら、続きはない。
  let r = await ok(env, "claude", "list_inbox", { limit: 2 });
  assert.equal(r.messages.length, 2);
  assert.equal(r.more, false);
  // 未処理だけで上限を超える。
  ids.push((await sendRequest(env, "muse", "claude", "m2")).message_id);
  r = await ok(env, "claude", "list_inbox", { limit: 2 });
  assert.equal(r.more, true);
  // 未処理と claim 済みを合わせて上限を超える。
  await ok(env, "claude", "claim", { message_id: ids[2] });
  r = await ok(env, "claude", "list_inbox", { limit: 2 });
  assert.deepEqual(r.messages.map((m) => m.message_id), ids.slice(0, 2));
  assert.equal(r.more, true);
  r = await ok(env, "claude", "list_inbox", { limit: 3 });
  assert.equal(r.more, false);
  // claim 済みだけで上限を超える。
  for (const id of ids.slice(0, 2)) await ok(env, "claude", "claim", { message_id: id });
  r = await ok(env, "claude", "list_inbox", { limit: 2 });
  assert.equal(r.more, true);
});

test("lease checks cover both requests and results, and take the earliest lease", async () => {
  const s = setup();
  const { env, clock } = s;
  const MIN = 60 * 1000;
  const t0 = clock.now;
  // muse が受け取る結果 R (t0 に claim) と、依頼 B (t0 + 5 分に claim) を、どちらも lease 中にする。
  const a = await sendRequest(env, "muse", "claude", "l1");
  const ca = await ok(env, "claude", "claim", { message_id: a.message_id });
  const done = await ok(env, "claude", "reply_and_ack", { message_id: a.message_id, lease_token: ca.lease_token, body: "result" });
  await ok(env, "muse", "claim", { message_id: done.reply.message_id });
  clock.now = t0 + 5 * MIN;
  const b = await sendRequest(env, "claude", "muse", "l2");
  await ok(env, "muse", "claim", { message_id: b.message_id });
  clock.now = t0 + 6 * MIN;
  const c = await sendRequest(env, "claude", "muse", "l3");
  await ok(env, "muse", "claim", { message_id: c.message_id });
  const lease = LIMITS.leaseMs;
  // いちばん早い lease は結果 R のもの。
  assert.equal(s.doInstance.leaseDue("muse", clock.now), t0 + lease);
  assert.equal(s.doInstance.hasPending("muse", clock.now), false);
  // R の lease が切れたら、claim 済みの結果も起こす対象になり、次に早いのは依頼 B の lease。
  clock.now = t0 + lease + 1;
  assert.equal(s.doInstance.hasPending("muse", clock.now), true);
  assert.equal(s.doInstance.leaseDue("muse", clock.now), t0 + 5 * MIN + lease);
  // R を claim し直すと、R の lease は B より後になるが、いちばん早いのは B のまま。
  await ok(env, "muse", "claim", { message_id: done.reply.message_id });
  assert.equal(s.doInstance.hasPending("muse", clock.now), false);
  assert.equal(s.doInstance.leaseDue("muse", clock.now), t0 + 5 * MIN + lease);
});

test("a result wakes the agent that sent the request", async () => {
  const { env, clock, ctx, fires, runAlarm } = setup({ wake: true, env: WAKE_ALL });
  const sent = await sendRequest(env, "muse", "claude", "r1");
  await runAlarm();
  assert.deepEqual(fires.map((f) => f.url), [FIRE_URL]);
  const c = await ok(env, "claude", "claim", { message_id: sent.message_id });
  await ok(env, "claude", "reply_and_ack", { message_id: sent.message_id, lease_token: c.lease_token, body: "result" });
  // 結果を受けて、すぐに起こす予定を立てる (lease の見直しの時刻ではなく、今)。
  assert.equal(await ctx.storage.getAlarm(), clock.now);
  await runAlarm();
  assert.deepEqual(fires.map((f) => f.url), [FIRE_URL, FIRE_URL_MUSE]);
  assert.equal(new Headers(fires[1].init.headers).get("authorization"), `Bearer ${"v".repeat(40)}`);
});

test("fires are capped at 20 per hour across all agents", async () => {
  const { env, clock, ctx, fires, runAlarm } = setup({ wake: true, env: WAKE_ALL });
  const agents = ["claude", "dot", "muse"];
  for (let i = 0; i <= WAKE.totalPerHour; i++) {
    const to = agents[i % 3];
    const from = agents[(i + 1) % 3];
    const sent = await sendRequest(env, from, to, `t${i}`);
    await runAlarm();
    const c = await ok(env, to, "claim", { message_id: sent.message_id });
    await ok(env, to, "ack", { message_id: sent.message_id, lease_token: c.lease_token });
    clock.now += 1000;
  }
  assert.equal(fires.length, WAKE.totalPerHour);
  // 各宛先は 1 時間 10 回の上限に届いていない。止めたのは全体の上限。
  for (const a of agents) assert.ok(fires.filter((f) => f.url === { claude: FIRE_URL, dot: FIRE_URL_DOT, muse: FIRE_URL_MUSE }[a]).length < WAKE.perAgentPerHour);
  assert.equal(await ctx.storage.getAlarm(), fires[0].at + 60 * 60 * 1000 + 1000);
});

test("reply_and_ack writes nothing when its second step fails, and a retry succeeds", async () => {
  const s = setup();
  const sent = await sendRequest(s.env, "muse", "claude", "x1");
  const c = await ok(s.env, "claude", "claim", { message_id: sent.message_id });
  const exec = s.ctx.storage.sql.exec;
  s.ctx.storage.sql.exec = function (query, ...params) {
    if (/^UPDATE messages SET status = 'done', done_at = \?, reply_id = \?/.test(query)) throw new Error("injected failure");
    return exec.call(this, query, ...params);
  };
  const res = await rpc(s.env, "tools/call", { name: "reply_and_ack", arguments: { message_id: sent.message_id, lease_token: c.lease_token, body: "r" } });
  assert.equal((await res.json()).error.code, -32603);
  s.ctx.storage.sql.exec = exec;
  let { body } = await exportAll(s.env);
  assert.equal(body.messages.filter((m) => m.kind === "result").length, 0);
  assert.equal(body.messages.find((m) => m.message_id === sent.message_id).status, "claimed");
  const out = await ok(s.env, "claude", "reply_and_ack", { message_id: sent.message_id, lease_token: c.lease_token, body: "r" });
  assert.equal(out.duplicate, false);
  ({ body } = await exportAll(s.env));
  assert.equal(body.messages.filter((m) => m.kind === "result").length, 1);
});

test("Retry-After is read as seconds or as an HTTP date", async () => {
  const now = Date.UTC(2027, 0, 1, 0, 0, 0);
  assert.equal(parseRetryAfter("120", now), 120 * 1000);
  assert.equal(parseRetryAfter(new Date(now + 90 * 1000).toUTCString(), now), 90 * 1000);
  assert.equal(parseRetryAfter(new Date(now - 1000).toUTCString(), now), null);
  assert.equal(parseRetryAfter("0", now), null);
  assert.equal(parseRetryAfter("soon", now), null);
  assert.equal(parseRetryAfter(null, now), null);
  // 負の数と小数は日時として読まず、極端な値は 24 時間で頭打ちにする。
  assert.equal(parseRetryAfter("-3600", now), null);
  assert.equal(parseRetryAfter("9999.5", now), null);
  assert.equal(parseRetryAfter("9999999999999", now), RETRY_AFTER_MAX_MS);
  assert.equal(parseRetryAfter(new Date(now + 3 * RETRY_AFTER_MAX_MS).toUTCString(), now), RETRY_AFTER_MAX_MS);

  const { env, clock, ctx, fires, fireResponses, runAlarm } = setup({ wake: true });
  fireResponses.push(new Response("slow down", { status: 429, headers: { "retry-after": new Date(T0 + 10 * 60 * 1000).toUTCString() } }));
  await sendRequest(env, "muse", "claude", "ra1");
  await runAlarm();
  assert.equal(fires.length, 1);
  assert.equal(await ctx.storage.getAlarm(), T0 + 10 * 60 * 1000);
  clock.now = T0 + 10 * 60 * 1000;
  await runAlarm();
  assert.equal(fires.length, 2);
});

test("a Durable Object recreated without its alarm restores it on the next call", async () => {
  const s = setup({ wake: true });
  await sendRequest(s.env, "muse", "claude", "rc1");
  await s.ctx.storage.deleteAlarm();
  s.recreate();
  await ok(s.env, "dot", "list_inbox", {});
  assert.equal(await s.ctx.storage.getAlarm(), T0);
  await s.runAlarm();
  assert.equal(s.fires.length, 1);
});
