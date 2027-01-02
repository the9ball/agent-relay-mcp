import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker, { RelayDO } from "../src/index.js";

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

export { fakeStorage, KEYS, ADMIN, FIRE_URL, FIRE_URL_DOT, FIRE_URL_MUSE, WAKE_ALL, T0, setup, post, rpc, call, ok, err, modern, exportAll, sendRequest };
