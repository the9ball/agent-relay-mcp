import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { EVENT_LIMITS } from "../src/events.js";
import { setup, KEYS, T0, rpc, post, modern, ok, exportAll, sendRequest } from "./helpers.mjs";

const ORIGIN = "https://relay-callback.example";
const URL = ORIGIN + "/callback/private-path?marker=synthetic";
const KEY = "whsec_" + Buffer.alloc(32, 97).toString("base64");
const NEW_KEY = "whsec_" + Buffer.alloc(32, 98).toString("base64");
const EVENT = "message.created";
const SUB = "events/subscribe";
const UNSUB = "events/unsubscribe";
function params(url = URL, secret = KEY, extra = {}) {
  return { name: EVENT, arguments: {}, delivery: { mode: "webhook", url, secret }, cursor: null, ...extra };
}
function unsubscribe(url = URL) {
  return { name: EVENT, arguments: {}, delivery: { mode: "webhook", url } };
}
async function request(s, method, args, key = KEYS.dot, isModern = false) {
  const response = isModern
    ? await post(s.env, modern(method, args).body, { key, headers: { "mcp-protocol-version": "2026-07-28", "mcp-method": method } })
    : await rpc(s.env, method, args, { key });
  return response.json();
}
function verifySignature(call, keys = [KEY]) {
  const headers = new Headers(call.init.headers);
  const message = headers.get("webhook-id") + "." + headers.get("webhook-timestamp") + "." + call.init.body;
  const expected = keys.map((key) => "v1," + createHmac("sha256", Buffer.from(key.slice(6), "base64")).update(message).digest("base64"));
  assert.deepEqual(headers.get("webhook-signature").split(" "), expected);
  assert.equal(headers.has("authorization"), false);
  assert.equal(call.init.redirect, "manual");
  assert.ok(call.init.signal instanceof AbortSignal);
}
function fixture(extra = {}) {
  const s = setup({ env: { EVENTS_ENABLED: "1", EVENTS_CALLBACK_ORIGIN: ORIGIN, ...extra } });
  const calls = [];
  const responses = [];
  const install = () => {
    s.doInstance.fetchImpl = async (url, init) => {
      calls.push({ url, init });
      const answer = responses.shift();
      if (answer instanceof Error) throw answer;
      if (typeof answer === "function") return answer(url, init);
      if (answer) return answer;
      const body = JSON.parse(init.body);
      return Response.json(body.challenge ? { challenge: body.challenge } : {});
    };
  };
  install();
  return { ...s, get doInstance() { return s.doInstance; }, calls, responses, install, restart() { s.recreate(); install(); } };
}
async function subscribe(s, args = params()) {
  const answer = await request(s, SUB, args);
  assert.ok(answer.result, JSON.stringify(answer));
  return answer.result;
}
const rows = (s, table) => s.ctx.storage.sql.exec("SELECT * FROM " + table).toArray();
const outbox = (s) => rows(s, "event_outbox");

test("event discovery and subscription on both authenticated protocols; disabled and other principals do not advertise", async () => {
  const s = fixture();
  const legacy = await request(s, "initialize", { protocolVersion: "2025-11-25" });
  assert.deepEqual(legacy.result.capabilities.events, {});
  const modernDiscovery = await request(s, "server/discover", {}, KEYS.dot, true);
  assert.deepEqual(modernDiscovery.result.capabilities.events, {});
  for (const modernMode of [false, true]) {
    const listed = await request(s, "events/list", {}, KEYS.dot, modernMode);
    assert.equal(listed.result.events.length, 1);
    assert.equal(listed.result.events[0].name, EVENT);
    const denied = await request(s, SUB, params(), KEYS.muse, modernMode);
    assert.equal(denied.error.code, -32601);
  }
  assert.equal((await request(s, "initialize", {}, KEYS.muse)).result.capabilities.events, undefined);
  assert.equal(s.calls.length, 0);
  const modernSub = await request(s, SUB, params(), KEYS.dot, true);
  assert.equal(modernSub.result.resultType, "complete");
  assert.equal(modernSub.result.cursor, null);
  assert.equal(modernSub.result.truncated, false);
  assert.equal(s.calls.length, 1);
  verifySignature(s.calls[0]);
  const disabled = fixture({ EVENTS_ENABLED: "0" });
  assert.equal((await request(disabled, "initialize", {})).result.capabilities.events, undefined);
  assert.ok((await request(disabled, SUB, params())).error);
  assert.equal(disabled.calls.length, 0);
  assert.equal((await rpc(s.env, SUB, params(), { key: "bad-key" })).status, 404);
  const notification = await post(s.env, { jsonrpc: "2.0", method: SUB, params: params(URL + "2") }, { key: KEYS.dot });
  assert.equal(notification.status, 202);
  assert.equal(s.calls.length, 1);
});

test("callback URL negative controls and invalid configuration fail before fetch", async () => {
  const s = fixture();
  for (const url of [
    ORIGIN + "./path", ORIGIN + ".other/path", "https://sub.relay-callback.example/path",
    "https://user@relay-callback.example/path", "https://@relay-callback.example/path",
    "https://127.0.0.1", "https://2130706433", "https://0x7f000001", "https://0177.0.0.1",
    "https://[::1]", "https://relay-callback.example:444", "http://relay-callback.example",
    "https://%72elay-callback.example", ORIGIN + "#", ORIGIN + "/a\n", ORIGIN + "\\evil.example", ORIGIN + "/%0d",
    "https://elsewhere.example/path",
  ]) {
    assert.ok((await request(s, SUB, params(url))).error, url);
  }
  for (const config of [undefined, "", ORIGIN + "/path", ORIGIN + "?q", ORIGIN + ",https://other.example", "https://127.0.0.1", ORIGIN + ".", "https://user@relay-callback.example"]) {
    const disabled = fixture({ EVENTS_CALLBACK_ORIGIN: config });
    assert.ok((await request(disabled, SUB, params())).error);
    assert.equal(disabled.calls.length, 0);
  }
  assert.equal(s.calls.length, 0);
});

test("schema, secret, and TTL enforce exact rules; deterministic id and finite refresh", async () => {
  const s = fixture();
  for (const args of [
    { name: "other" }, { arguments: { extra: true } }, { arguments: null }, { cursor: "old" },
    { delivery: { mode: "stream", url: URL, secret: KEY } },
    { delivery: { mode: "webhook", url: URL, secret: "whsec_!" } },
    { delivery: { mode: "webhook", url: URL, secret: KEY.replace(/=$/, "") } },
    ...[0, -1, 1, 299999, 300000.5, "300000", false, Number.MAX_SAFE_INTEGER + 1].map((ttlMs) => ({ ttlMs })),
  ]) assert.ok((await request(s, SUB, params(URL, KEY, args))).error);
  assert.equal(s.calls.length, 0);
  const initial = await subscribe(s);
  for (const [ttlMs, expected] of [[null, EVENT_LIMITS.ttl], [300000, 300000], [EVENT_LIMITS.ttl * 2, EVENT_LIMITS.ttl]]) {
    const result = await subscribe(s, params(URL, KEY, { ttlMs }));
    assert.equal(result.id, initial.id);
    assert.equal(Date.parse(result.refreshBefore), T0 + expected);
    assert.equal(result.cursor, null);
    assert.equal(result.truncated, false);
  }
  assert.equal(Date.parse(initial.refreshBefore), T0 + EVENT_LIMITS.ttl);
  assert.equal(s.calls.length, 1, "bounded verification cache for the same URL and secret");
  const other = await subscribe(s, params(URL + "2"));
  assert.notEqual(other.id, initial.id);
  assert.equal(s.calls.length, 2);
});

test("callback verification rejects echo mismatch, huge response, redirect, timeout, and synthetic private-destination 530", async () => {
  for (const [response, reason] of [
    [Response.json({ challenge: "wrong" }), "challenge_failed"],
    [new Response("x".repeat(513)), "challenge_failed"],
    [new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } }), "redirect"],
    [new DOMException("synthetic timeout with private text", "TimeoutError"), "timeout"],
    [new Response("synthetic restricted endpoint", { status: 530 }), "unsafe_destination"],
  ]) {
    const s = fixture({ EVENTS_CALLBACK_ORIGIN: "https://private-resolution.example" });
    const privateUrl = "https://private-resolution.example/callback/synthetic";
    s.responses.push(response);
    const answer = await request(s, SUB, params(privateUrl));
    assert.equal(answer.error.code, -32015);
    assert.equal(answer.error.data.reason, reason);
    assert.equal(s.calls.length, 1);
    assert.equal(rows(s, "event_subscriptions").length, 0);
    assert.equal(rows(s, "event_pending").length, 0);
    const exported = JSON.stringify((await exportAll(s.env)).body);
    assert.ok(!exported.includes(KEY) && !exported.includes(privateUrl) && !exported.includes("private text"));
    if (reason === "unsafe_destination") {
      assert.ok((await request(s, SUB, params(privateUrl))).error);
      assert.equal(s.calls.length, 1);
    }
  }
});

test("only newly saved requests/results to Dot; duplicate send/reply never create duplicate notification", async () => {
  const s = fixture();
  const sub = await subscribe(s);
  const inbound = await sendRequest(s.env, "muse", "dot", "request1", "synthetic body excluded");
  await sendRequest(s.env, "muse", "dot", "request1", "synthetic body excluded");
  await ok(s.env, "muse", "send", { to: "dot", kind: "info", body: "not notified", idempotency_key: "info" });
  const outbound = await sendRequest(s.env, "dot", "muse", "request2");
  const claim = await ok(s.env, "muse", "claim", { message_id: outbound.message_id });
  const replyArgs = { message_id: outbound.message_id, lease_token: claim.lease_token, body: "synthetic reply excluded" };
  const reply = await ok(s.env, "muse", "reply_and_ack", replyArgs);
  await ok(s.env, "muse", "reply_and_ack", replyArgs);
  assert.equal(outbox(s).length, 2);
  assert.equal(s.calls.length, 1);
  await s.runAlarm();
  assert.equal(outbox(s).length, 0);
  const sent = s.calls.slice(1);
  assert.equal(sent.length, 2);
  for (const call of sent) {
    verifySignature(call);
    const body = JSON.parse(call.init.body);
    assert.deepEqual(Object.keys(body.data).sort(), ["created_at", "from", "kind", "message_id"]);
    assert.equal(body.name, EVENT);
    assert.equal(body.cursor, null);
    assert.equal(body.timestamp, new Date(T0).toISOString());
    assert.equal(new Headers(call.init.headers).get("x-mcp-subscription-id"), sub.id);
    assert.equal(new Headers(call.init.headers).get("webhook-id"), body.eventId);
    assert.equal(call.url, URL);
    assert.ok(!call.init.body.includes("synthetic"));
  }
  assert.deepEqual(new Set(sent.map((call) => JSON.parse(call.init.body).data.message_id)), new Set([inbound.message_id, reply.reply.message_id]));
  assert.equal((await ok(s.env, "dot", "list_inbox", {})).messages.length, 3);
  const exported = JSON.stringify((await exportAll(s.env)).body.event_delivery);
  assert.ok(exported.includes("relay-callback.example") && !exported.includes(URL) && !exported.includes(KEY));
});

test("atomic message/outbox rollback for send and reply", async () => {
  const s = fixture();
  await subscribe(s);
  const original = s.ctx.storage.sql.exec;
  s.ctx.storage.sql.exec = (query, ...args) => {
    if (query.startsWith("INSERT INTO event_outbox")) throw new Error("synthetic insert failure");
    return original(query, ...args);
  };
  const failedSend = await request(s, "tools/call", { name: "send", arguments: { to: "dot", kind: "request", body: "x", idempotency_key: "rollback" } }, KEYS.muse);
  assert.equal(failedSend.error.code, -32603);
  assert.equal(rows(s, "messages").length, 0);
  const outbound = await sendRequest(s.env, "dot", "muse", "request2");
  const leased = await ok(s.env, "muse", "claim", { message_id: outbound.message_id });
  const args = { message_id: outbound.message_id, lease_token: leased.lease_token, body: "result" };
  const failedReply = await request(s, "tools/call", { name: "reply_and_ack", arguments: args }, KEYS.muse);
  assert.equal(failedReply.error.code, -32603);
  assert.equal(rows(s, "messages").length, 1);
  assert.equal(rows(s, "messages")[0].status, "claimed");
  s.ctx.storage.sql.exec = original;
  await ok(s.env, "muse", "reply_and_ack", args);
  assert.equal(outbox(s).length, 1);
});

test("old generation cannot activate after unsubscribe; origin and key changes invalidate persisted subscriptions", async () => {
  const s = fixture();
  let resolve;
  let called;
  const started = new Promise((done) => { called = done; });
  s.responses.push((url, init) => new Promise((done) => { resolve = () => done(Response.json({ challenge: JSON.parse(init.body).challenge })); called(); }));
  const pending = request(s, SUB, params());
  await started;
  assert.deepEqual((await request(s, UNSUB, unsubscribe())).result, {});
  resolve();
  assert.equal((await pending).error.data.reason, "stale");
  assert.equal(rows(s, "event_subscriptions").length, 0);
  await subscribe(s);
  await sendRequest(s.env, "muse", "dot", "beforechange");
  s.env.EVENTS_CALLBACK_ORIGIN = "https://new.example";
  await s.runAlarm();
  assert.equal(s.calls.length, 2);
  assert.equal(rows(s, "event_subscriptions").length, 0);
  s.env.EVENTS_CALLBACK_ORIGIN = ORIGIN;
  assert.ok((await request(s, SUB, params())).error);
  assert.equal(s.calls.length, 2);
  s.env.EVENTS_ENABLED = "0";
  await request(s, UNSUB, unsubscribe());
  s.env.EVENTS_ENABLED = "1";
  await subscribe(s);
  s.env.RELAY_KEY_DOT = "z".repeat(40);
  await s.runAlarm();
  assert.equal(rows(s, "event_subscriptions").length, 0);
  assert.ok((await request(s, SUB, params(), s.env.RELAY_KEY_DOT)).error);
});

test("stop and expiry suppress delivery; unsubscribe while stopped is idempotent and old row cannot revive", async () => {
  for (const stop of ["WAKE_DISABLED", "RELAY_DISABLED", "EVENTS_ENABLED", "expiry"]) {
    const s = fixture();
    await subscribe(s, params(URL, KEY, { ttlMs: 300000 }));
    await sendRequest(s.env, "muse", "dot", stop);
    if (stop === "expiry") s.clock.now += 300000;
    else s.env[stop] = stop === "EVENTS_ENABLED" ? "0" : "1";
    await s.runAlarm();
    assert.equal(s.calls.length, 1);
    if (stop !== "RELAY_DISABLED") assert.deepEqual((await request(s, UNSUB, unsubscribe())).result, {});
    if (stop !== "expiry") s.env[stop] = stop === "EVENTS_ENABLED" ? "1" : "0";
    await s.runAlarm();
    assert.equal(s.calls.length, 1);
    assert.equal(rows(s, "event_subscriptions").length, 0);
  }
});

test("retry preserves ID and payload, refresh rotation signs with both keys, 410 drops subscription", async () => {
  const s = fixture();
  await subscribe(s);
  await sendRequest(s.env, "muse", "dot", "retry1");
  s.responses.push(new Response(null, { status: 429 }));
  await s.runAlarm();
  const first = s.calls.at(-1);
  assert.equal(outbox(s).length, 1);
  s.clock.now += 60000;
  await subscribe(s, params(URL, NEW_KEY));
  verifySignature(s.calls.at(-1), [NEW_KEY]);
  s.responses.push(new Response(null, { status: 410 }));
  await s.runAlarm();
  const second = s.calls.at(-1);
  verifySignature(second, [NEW_KEY, KEY]);
  assert.equal(second.init.body, first.init.body);
  assert.notEqual(new Headers(first.init.headers).get("webhook-timestamp"), new Headers(second.init.headers).get("webhook-timestamp"));
  assert.equal(rows(s, "event_subscriptions").length, 0);
  assert.equal(outbox(s).length, 0);
});

test("delivery 530 is a safety stop and never retries; 413 terminal without invalidating subscription", async () => {
  for (const status of [530, 413]) {
    const s = fixture();
    await subscribe(s);
    await sendRequest(s.env, "muse", "dot", "response");
    s.responses.push(new Response(null, { status }));
    await s.runAlarm();
    assert.equal(outbox(s).length, 0);
    assert.equal(rows(s, "event_subscriptions").length, status === 530 ? 0 : 1);
    s.clock.now += 60000;
    await s.runAlarm();
    assert.equal(s.calls.length, 2);
  }
});

test("lost alarm restores persisted outbox on success after restart", async () => {
  const s = fixture();
  await subscribe(s);
  await sendRequest(s.env, "muse", "dot", "lost-alarm");
  await s.ctx.storage.deleteAlarm();
  s.restart();
  await ok(s.env, "dot", "list_inbox", {});
  assert.equal(await s.ctx.storage.getAlarm(), T0);
  await s.runAlarm();
  assert.equal(s.calls.length, 2);
  assert.equal(outbox(s).length, 0);
});

test("delivery redirect is terminal, timeout is retryable without success accounting", async () => {
  for (const response of [
    new Response(null, { status: 302, headers: { location: "https://other.example/" } }),
    new DOMException("synthetic private-destination timeout", "TimeoutError"),
  ]) {
    const s = fixture({ EVENTS_CALLBACK_ORIGIN: "https://private-resolution.example" });
    await subscribe(s, params("https://private-resolution.example/callback/synthetic"));
    await sendRequest(s.env, "muse", "dot", "delivery-negative");
    s.responses.push(response);
    await s.runAlarm();
    assert.equal(s.calls.length, 2);
    assert.equal(outbox(s).length, response instanceof Error ? 1 : 0);
    const event = rows(s, "events").find((row) => row.action === "event_delivery");
    assert.equal(event.ok, 0);
    assert.equal(event.code, response instanceof Error ? "timeout" : "redirect");
    assert.ok(!JSON.stringify(event).includes("private-resolution.example"));
  }
});

test("expired pending challenge is not activated after a restart", async () => {
  const s = fixture();
  let answer;
  let called;
  const started = new Promise((done) => { called = done; });
  s.responses.push((url, init) => new Promise((done) => {
    answer = () => done(Response.json({ challenge: JSON.parse(init.body).challenge }));
    called();
  }));
  const pending = request(s, SUB, params());
  await started;
  s.clock.now += EVENT_LIMITS.timeout + 15001;
  s.restart();
  await s.runAlarm();
  answer();
  assert.equal((await pending).error.data.reason, "stale");
  assert.equal(rows(s, "event_subscriptions").length, 0);
});

test("subscription boundary allows eight distinct subscriptions and rejects the ninth as busy", async () => {
  const s = fixture();
  for (let i = 0; i < 8; i++) await subscribe(s, params(URL + i));
  assert.equal(rows(s, "event_subscriptions").length, 8);
  assert.equal(s.calls.length, 8);
  const rejected = await request(s, SUB, params(URL + "overflow"));
  assert.equal(rejected.error.code, -32015);
  assert.equal(rejected.error.data.reason, "busy");
  assert.equal(rows(s, "event_subscriptions").length, 8);
  assert.equal(rows(s, "event_pending").length, 0);
  assert.equal(s.calls.length, 8);
});

test("outbox boundary keeps exactly 256 entries and saves the next message with queue_full", async () => {
  const s = fixture();
  for (let i = 0; i < 8; i++) await subscribe(s, params(URL + i));
  // Advance only the synthetic clock to stay below the existing pair send limit.
  for (let i = 0; i < 32; i++) {
    if (i > 0 && i % 11 === 0) s.clock.now += 60 * 60 * 1000;
    await sendRequest(s.env, "muse", "dot", "boundary-" + i);
  }
  assert.equal(outbox(s).length, 256);
  assert.equal(rows(s, "events").filter((row) => row.code === "queue_full").length, 0);
  const overflow = await sendRequest(s.env, "muse", "dot", "boundary-overflow");
  assert.equal(outbox(s).length, 256);
  assert.equal(rows(s, "messages").length, 33);
  assert.ok(rows(s, "messages").some((row) => row.id === overflow.message_id && row.status === "queued"));
  const inbox = await ok(s.env, "dot", "list_inbox", { limit: 50 });
  assert.ok(inbox.messages.some((message) => message.message_id === overflow.message_id));
  const suppressed = rows(s, "events").filter((row) => row.action === "event_enqueue" && row.code === "queue_full");
  assert.equal(suppressed.length, 8);
  assert.ok(suppressed.every((row) => row.ok === 0));
  // Only the eight fake challenge calls occurred; the alarm never performed delivery.
  assert.equal(s.calls.length, 8);
});
