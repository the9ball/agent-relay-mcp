import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// wrangler.toml の最上位 (最初の [表] より前) の設定を、コメントを除いて読む。
// 依存を増やさないよう TOML の解析器は使わず、ここで確かめる 3 つの設定だけを見る。
function topLevel() {
  const text = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  const lines = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (/^\[/.test(line)) break;
    if (line) lines.push(line);
  }
  return lines.join("\n");
}

test("wrangler.toml keeps workers.dev and preview URLs closed and the custom domain route", () => {
  const top = topLevel();
  // workers.dev はゾーンの WAF とレート制限を通らないので閉じたままにする (README の準備の手順 6)。
  assert.match(top, /^workers_dev\s*=\s*false$/m);
  assert.doesNotMatch(top, /^workers_dev\s*=\s*true$/m);
  // Preview も workers.dev の URL を持たない。
  assert.match(top, /^preview_urls\s*=\s*false$/m);
  // 独自ドメインの route を消すと、デプロイが独自ドメインを送らなくなる。
  // route の数、キーの順、引用符の種類は問わず、この route があることだけを確かめる。
  // 同じ route で enabled = false や previews_enabled = true にしていれば、ないものとみなす。
  assert.ok(
    routeTables(top).some(
      (t) =>
        /(^|[{,])\s*pattern\s*=\s*(["'])agent-relay\.the9ball\.net\2\s*(?=[,}])/.test(t) &&
        /(^|[{,])\s*custom_domain\s*=\s*true\s*(?=[,}])/.test(t) &&
        !/(^|[{,])\s*enabled\s*=\s*false\s*(?=[,}])/.test(t) &&
        !/(^|[{,])\s*previews_enabled\s*=\s*true\s*(?=[,}])/.test(t),
    ),
    "routes に agent-relay.the9ball.net の独自ドメインがない",
  );
});

// 最上位の routes = [ ... ] の中にある { ... } を、1 つずつ返す。
function routeTables(top) {
  const m = top.match(/^routes\s*=\s*\[([\s\S]*?)\]/m);
  if (!m) return [];
  return m[1].match(/\{[^{}]*\}/g) ?? [];
}
