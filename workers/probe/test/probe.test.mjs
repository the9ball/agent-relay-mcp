import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker, { ProbeDO, TOOLS, LIMITS, keyMatches } from "../src/index.js";

// Durable Object の SQL ストレージを node:sqlite で模したもの。
function fakeStorage() {
  const db = new DatabaseSync(":memory:");
  return {
    sql: {
      exec(query, ...params) {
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
  };
}

const KEY = "k".repeat(40);

function setup({ now = 1_800_000_000_000, env: extra = {} } = {}) {
  const ctx = { storage: fakeStorage() };
  const doInstance = new ProbeDO(ctx, {});
  const clock = { now };
  doInstance.now = () => clock.now;
  const env = {
    PROBE_KEY: KEY,
    PROBE: {
      idFromName: (n) => n,
      get: () => ({ fetch: (url, init) => doInstance.fetch(new Request(url, init)) }),
    },
    ...extra,
  };
  return { env, clock, doInstance };
}

let nextId = 1;
async function rpc(env, method, params, { key = KEY, ua = "test-agent/1.0" } = {}) {
  const body = { jsonrpc: "2.0", id: nextId++, method };
  if (params !== undefined) body.params = params;
  const res = await worker.fetch(
    new Request(`https://probe.example/mcp/${key}`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": ua },
      body: JSON.stringify(body),
    }),
    env,
  );
  return res;
}

async function call(env, name, args, opts) {
  const res = await rpc(env, "tools/call", { name, arguments: args }, opts);
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.ok(out.result, JSON.stringify(out));
  return out.result;
}

async function getLog(env, key = KEY) {
  const res = await worker.fetch(new Request(`https://probe.example/log/${key}`), env);
  return { status: res.status, body: await res.json() };
}

test("initialize negotiates protocol version and lists tools honestly", async () => {
  const { env } = setup();
  let res = await rpc(env, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  let out = await res.json();
  assert.equal(out.result.protocolVersion, "2025-06-18");
  assert.equal(out.result.serverInfo.name, "agent-relay-probe");

  res = await rpc(env, "initialize", { protocolVersion: "1999-01-01" });
  out = await res.json();
  assert.equal(out.result.protocolVersion, "2025-11-25");

  res = await rpc(env, "tools/list");
  out = await res.json();
  const byName = Object.fromEntries(out.result.tools.map((t) => [t.name, t]));
  assert.deepEqual(Object.keys(byName).sort(), ["probe_read", "probe_write"]);
  assert.equal(byName.probe_read.annotations.readOnlyHint, true);
  // 書き込みは承認回避のために read-only と偽らない
  assert.equal(byName.probe_write.annotations.readOnlyHint, false);
  assert.equal(byName.probe_write.annotations.destructiveHint, false);
  assert.deepEqual(TOOLS, out.result.tools);
});

test("notification returns 202 without body; ping works; unknown method errors", async () => {
  const { env } = setup();
  const res = await worker.fetch(
    new Request(`https://probe.example/mcp/${KEY}`, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    }),
    env,
  );
  assert.equal(res.status, 202);
  assert.equal(await res.text(), "");
  assert.deepEqual((await (await rpc(env, "ping")).json()).result, {});
  const err = await (await rpc(env, "resources/list")).json();
  assert.equal(err.error.code, -32601);
});

test("read then write records the round trip with label, latency and user agent", async () => {
  const { env, clock } = setup();
  const r = await call(env, "probe_read", { label: "claude-fire" }, { ua: "Claude-User" });
  assert.equal(r.isError, false);
  const { nonce } = r.structuredContent;
  assert.match(nonce, /^[A-Za-z0-9_-]{16,64}$/);
  assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent);

  clock.now += 4200;
  const w = await call(env, "probe_write", { nonce, label: "claude-fire", note: "dummy" }, { ua: "Claude-User" });
  assert.equal(w.isError, false);
  assert.equal(w.structuredContent.recorded, true);
  assert.equal(w.structuredContent.read_to_write_ms, 4200);

  const log = await getLog(env);
  assert.equal(log.status, 200);
  const [write, read] = log.body.calls;
  assert.equal(write.tool, "probe_write");
  assert.equal(write.ok, true);
  assert.equal(write.label, "claude-fire");
  assert.equal(write.read_to_write_ms, 4200);
  assert.equal(write.note, "dummy");
  assert.equal(write.user_agent, "Claude-User");
  assert.equal(read.tool, "probe_read");
  assert.equal(read.read_to_write_ms, null);
  // nonce は記録に出さない
  assert.ok(!JSON.stringify(log.body).includes(nonce));
});

test("write rejects reused, unknown, expired and label-mismatched nonces and records the failures", async () => {
  const { env, clock } = setup();
  const { nonce } = (await call(env, "probe_read", { label: "a" })).structuredContent;
  assert.equal((await call(env, "probe_write", { nonce, label: "b" })).structuredContent.error.code, "label_mismatch");
  assert.equal((await call(env, "probe_write", { nonce, label: "a" })).isError, false);
  const again = await call(env, "probe_write", { nonce, label: "a" });
  assert.equal(again.isError, true);
  assert.equal(again.structuredContent.error.code, "nonce_used");

  const unknown = await call(env, "probe_write", { nonce: "x".repeat(32), label: "a" });
  assert.equal(unknown.structuredContent.error.code, "unknown_nonce");
  assert.equal((await call(env, "probe_write", { nonce: "bad nonce!", label: "a" })).structuredContent.error.code, "invalid_nonce");
  assert.equal((await call(env, "probe_write", { nonce, label: "has space" })).structuredContent.error.code, "invalid_label");

  const { nonce: n2 } = (await call(env, "probe_read", { label: "a" })).structuredContent;
  clock.now += LIMITS.nonceTtlMs;
  assert.equal((await call(env, "probe_write", { nonce: n2, label: "a" })).structuredContent.error.code, "nonce_expired");

  const { nonce: n3 } = (await call(env, "probe_read", { label: "a" })).structuredContent;
  const long = await call(env, "probe_write", { nonce: n3, label: "a", note: "x".repeat(LIMITS.maxNoteChars + 1) });
  assert.equal(long.structuredContent.error.code, "note_too_long");
  // 失敗しても nonce は消費されない
  assert.equal((await call(env, "probe_write", { nonce: n3, label: "a" })).isError, false);

  const codes = (await getLog(env)).body.calls.filter((c) => !c.ok).map((c) => c.code);
  for (const code of ["label_mismatch", "nonce_used", "unknown_nonce", "invalid_nonce", "invalid_label", "nonce_expired", "note_too_long"]) {
    assert.ok(codes.includes(code), `failure ${code} recorded`);
  }
});

test("read requires a valid label", async () => {
  const { env } = setup();
  const r = await call(env, "probe_read", {});
  assert.equal(r.isError, true);
  assert.equal(r.structuredContent.error.code, "invalid_label");
});

test("unknown tool and non-object arguments are protocol errors", async () => {
  const { env } = setup();
  let out = await (await rpc(env, "tools/call", { name: "send", arguments: {} })).json();
  assert.equal(out.error.code, -32602);
  out = await (await rpc(env, "tools/call", { name: "probe_read", arguments: ["x"] })).json();
  assert.equal(out.error.code, -32602);
});

test("wrong or missing key, missing secret, kill switch and wrong methods are refused", async () => {
  const { env } = setup();
  assert.equal((await rpc(env, "ping", undefined, { key: "z".repeat(40) })).status, 404);
  assert.equal((await getLog(env, "z".repeat(40))).status, 404);
  assert.equal((await worker.fetch(new Request("https://probe.example/mcp"), env)).status, 404);
  assert.equal((await worker.fetch(new Request("https://probe.example/"), env)).status, 404);

  const short = setup({ env: { PROBE_KEY: "short" } }).env;
  assert.equal((await rpc(short, "ping", undefined, { key: "short" })).status, 503);
  const unset = setup({ env: { PROBE_KEY: undefined } }).env;
  assert.equal((await rpc(unset, "ping")).status, 503);

  const disabled = setup({ env: { PROBE_DISABLED: "1" } }).env;
  assert.equal((await rpc(disabled, "ping")).status, 503);

  const get = await worker.fetch(new Request(`https://probe.example/mcp/${KEY}`), env);
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST");
  const postLog = await worker.fetch(new Request(`https://probe.example/log/${KEY}`, { method: "POST", body: "{}" }), env);
  assert.equal(postLog.status, 405);
});

test("malformed, batch and oversized requests are rejected", async () => {
  const { env } = setup();
  const post = (body) => worker.fetch(new Request(`https://probe.example/mcp/${KEY}`, { method: "POST", body }), env);
  let res = await post("{not json");
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, -32700);
  res = await post(JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }]));
  assert.equal(res.status, 400);
  res = await post(JSON.stringify({ id: 1, method: "ping" }));
  assert.equal((await res.json()).error.code, -32600);
  res = await post(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", pad: "x".repeat(LIMITS.maxRequestBytes) }));
  assert.equal(res.status, 413);
});

test("responses are JSON and not cacheable", async () => {
  const { env } = setup();
  const res = await rpc(env, "ping");
  assert.match(res.headers.get("content-type"), /^application\/json/);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
});

test("old rows are pruned by age and count", async () => {
  const { env, clock, doInstance } = setup();
  await call(env, "probe_read", { label: "old" });
  clock.now += LIMITS.retentionMs + 1;
  await call(env, "probe_read", { label: "new" });
  let calls = (await getLog(env)).body.calls;
  assert.deepEqual(calls.map((c) => c.label), ["new"]);
  const nonces = doInstance.sql.exec("SELECT label FROM nonces").toArray().map((r) => r.label);
  assert.deepEqual(nonces, ["new"]);

  const saved = LIMITS.maxRows;
  LIMITS.maxRows = 3;
  try {
    for (let i = 0; i < 5; i++) await call(env, "probe_read", { label: `n${i}` });
    calls = (await getLog(env)).body.calls;
    assert.equal(calls.length, 3);
    assert.deepEqual(calls.map((c) => c.label), ["n4", "n3", "n2"]);
  } finally {
    LIMITS.maxRows = saved;
  }
});

test("keyMatches compares regardless of length", async () => {
  assert.equal(await keyMatches(KEY, KEY), true);
  assert.equal(await keyMatches(KEY.slice(1), KEY), false);
  assert.equal(await keyMatches(undefined, KEY), false);
});
