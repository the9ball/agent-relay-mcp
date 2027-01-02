// MCP Events: limited, owner-approved origin PoC; Workers' outbound IP protection is not IP pinning.
const DAY = 86400000;
export const EVENT_LIMITS = { ttl: DAY, minTtl: 300000, verify: 300000, timeout: 10000, subscriptions: 8, queue: 256, attempts: 5, batch: 4, rotation: 60000 };
const encoder = new TextEncoder();
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const only = (value, keys) => object(value) && Object.keys(value).every((key) => keys.includes(key));
export const EVENT_NAME = "message.created";
export const EVENT_DEFINITION = {
  name: EVENT_NAME,
  description: "A new request or result was saved for the authenticated recipient. Read list_inbox to recover missed notifications.",
  delivery: ["webhook"],
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  payloadSchema: {
    type: "object",
    properties: { message_id: { type: "string" }, from: { type: "string" }, kind: { enum: ["request", "result"] }, created_at: { type: "string" } },
    required: ["message_id", "from", "kind", "created_at"],
    additionalProperties: false,
  },
};

export function callbackUrl(value) {
  // Reject ambiguous authority syntax before WHATWG URL normalization, especially disguised IP literals.
  if (typeof value !== "string" || value.length > 4096 || /[\s\\#\x00-\x1f\x7f]/u.test(value) || /%(?:0[0-9a-f]|1[0-9a-f]|7f|5c|(?![0-9a-f]{2}))/i.test(value)) return null;
  const authority = /^https:\/\/([A-Za-z0-9.-]+)(?::443)?(?=\/|\?|$)/i.exec(value);
  if (!authority) return null;
  const host = authority[1].toLowerCase();
  const labels = host.split(".");
  if (host.length > 253 || labels.length < 2 || !/[a-z]/.test(labels.at(-1)) ||
      labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  try {
    const url = new URL(value);
    if (url.hostname !== host || url.protocol !== "https:" || url.port || url.username || url.password ||
        /(?:^|\.)(?:localhost|local|internal|invalid)$/.test(host)) return null;
    return url;
  } catch {
    return null;
  }
}

export function eventConfig(env) {
  if (env.EVENTS_ENABLED !== "1" || env.RELAY_DISABLED === "1" || env.WAKE_DISABLED === "1") return null;
  const origin = callbackUrl(env.EVENTS_CALLBACK_ORIGIN);
  if (!origin || origin.pathname !== "/" || origin.search || env.EVENTS_CALLBACK_ORIGIN.includes("?") ||
      !/^https:\/\/[A-Za-z0-9.-]+(?::443)?\/?$/i.test(env.EVENTS_CALLBACK_ORIGIN)) return null;
  const agents = String(env.AGENTS || "").split(",").map((agent) => agent.trim());
  const key = env.RELAY_KEY_DOT;
  if (!agents.includes("dot") || typeof key !== "string" || key.length < 32) return null;
  const keys = agents.filter((agent) => /^[a-z][a-z0-9-]{0,31}$/.test(agent))
    .map((agent) => env["RELAY_KEY_" + agent.toUpperCase().replace(/-/g, "_")]);
  keys.push(env.RELAY_ADMIN_KEY);
  const configured = keys.filter((entry) => typeof entry === "string" && entry.length >= 32);
  if (new Set(configured).size !== configured.length) return null;
  return { origin: origin.origin, key };
}

export function secretBytes(secret) {
  if (typeof secret !== "string" || !/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret) || secret.length > 94) return null;
  try {
    const raw = atob(secret.slice(6));
    if (raw.length < 24 || raw.length > 64 || btoa(raw) !== secret.slice(6)) return null;
    return Uint8Array.from(raw, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

export function subscriptionParams(params, subscribe) {
  if (!only(params, subscribe ? ["name", "arguments", "delivery", "cursor", "ttlMs", "_meta"] : ["name", "arguments", "delivery", "_meta"]) ||
      params.name !== EVENT_NAME || !only(params.arguments ?? {}, [])) return null;
  if (params.arguments === null || !only(params.delivery, subscribe ? ["mode", "url", "secret"] : ["mode", "url"]) ||
      params.delivery.mode !== "webhook") return null;
  const url = callbackUrl(params.delivery.url);
  if (!url) return null;
  if (!subscribe) return { url: url.href };
  const secret = params.delivery.secret;
  const ttl = params.ttlMs ?? DAY;
  if (!secretBytes(secret) || (params.cursor !== undefined && params.cursor !== null) ||
      !Number.isSafeInteger(ttl) || ttl < EVENT_LIMITS.minTtl) return null;
  return { url: url.href, secret, ttl: Math.min(ttl, DAY) };
}

export function sameTarget(env, url, key) {
  const config = eventConfig(env);
  return config !== null && config.key === key && callbackUrl(url)?.origin === config.origin;
}

export async function signature(secret, id, timestamp, body) {
  const key = await crypto.subtle.importKey("raw", secretBytes(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = await crypto.subtle.sign("HMAC", key, encoder.encode(id + "." + timestamp + "." + body));
  return "v1," + btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

export function classifyResponse(status) {
  if (status >= 200 && status < 300) return "accepted";
  if (status === 530) return "unsafe_destination";
  if (status === 410) return "gone";
  if (status === 413) return "too_large";
  if (status === 429 || status >= 500) return "retry";
  if (status >= 300 && status < 400) return "redirect";
  return "rejected";
}

async function challengeMatches(response, challenge) {
  if (!response.body) return false;
  if (Number(response.headers.get("content-length")) > 512) {
    void response.body.cancel().catch(() => {});
    return false;
  }
  const reader = response.body.getReader();
  const buffer = new Uint8Array(512);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > buffer.length) return false;
      buffer.set(value, size);
      size += value.length;
    }
    const echo = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size))).challenge;
    if (typeof echo !== "string") return false;
    let diff = echo.length ^ challenge.length;
    for (let i = 0; i < challenge.length; i++) diff |= (echo.charCodeAt(i) || 0) ^ challenge.charCodeAt(i);
    return diff === 0;
  } finally {
    void reader.cancel().catch(() => {});
  }
}

// The caller confirms the generation/reservation again after asynchronous signing, immediately before fetch.
export async function postEvent({ url, secret, oldSecret, id, eventId, body, now, fetchImpl, allowed, challenge }) {
  if (encoder.encode(body).length > 256 * 1024) return "too_large";
  const timestamp = String(Math.floor(now / 1000));
  const signatures = [await signature(secret, eventId, timestamp, body)];
  if (oldSecret) signatures.push(await signature(oldSecret, eventId, timestamp, body));
  if (!allowed()) return "stale";
  const signal = AbortSignal.timeout(EVENT_LIMITS.timeout);
  try {
    const response = await fetchImpl(url, {
      method: "POST", redirect: "manual", signal, body,
      headers: { "content-type": "application/json", "webhook-id": eventId, "webhook-timestamp": timestamp,
        "webhook-signature": signatures.join(" "), "X-MCP-Subscription-Id": id },
    });
    const result = classifyResponse(response.status);
    if (challenge && result === "accepted") {
      return await challengeMatches(response, challenge) ? "accepted" : "challenge_failed";
    }
    void response.body?.cancel().catch(() => {});
    return result;
  } catch (error) {
    return signal.aborted || error?.name === "TimeoutError" ? "timeout" : "network_error";
  }
}
