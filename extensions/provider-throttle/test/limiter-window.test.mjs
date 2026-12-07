const { createJiti } = await import(process.env.PI_JITI_PATH ?? "jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const L = jiti(new URL("../", import.meta.url).pathname + "limiter.ts");
const C = jiti(new URL("../", import.meta.url).pathname + "config.ts");

let fails = 0;
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) { fails++; console.log("FAIL", name, "got", JSON.stringify(got), "want", JSON.stringify(want)); }
  else console.log("ok  ", name, JSON.stringify(got));
};

// --- config resolution
const cfg = { default: { rpm: 60 }, providers: { relay: { rpm: 10 } }, models: { "relay/gpt-4o": { rpm: 3 }, "codex*/*": { rpm: 5 } } };
eq("exact model", C.resolveWindow(cfg, "relay", "gpt-4o").source, "models:relay/gpt-4o");
eq("provider level", C.resolveWindow(cfg, "relay", "other").source, "providers:relay");
eq("fallback default", C.resolveWindow(cfg, "other", "x").source, "default");
eq("wildcard provider/model", C.resolveWindow(cfg, "codex101-gpt", "a").source, "models:codex*/*");
eq("no config", C.resolveWindow(null, "a", "b").source, "none");

// --- validate
const v = C.validateConfig({ default: { rpm: -1 }, providers: { a: {} }, status: true });
console.log("validate problems:", v.problems);

// --- retry-after parsing
eq("retry-after seconds", L.parseRetryAfter({ "retry-after": "12" }), 12000);
eq("retry-after-ms", L.parseRetryAfter({ "retry-after-ms": "2500" }), 2500);
eq("case insensitive", L.parseRetryAfter({ "Retry-After": "3" }), 3000);
eq("duration format", L.parseRetryAfter({ "x-ratelimit-reset-requests": "1m30s" }), 90000);
eq("empty", L.parseRetryAfter(undefined), 0);

// --- sliding window
let now = 1000;
const realNow = Date.now;
Date.now = () => now;
const lim = new L.WindowLimiter("p/m", { rpm: 3, windowMs: 1000 });
lim.record(); lim.record(); lim.record();
eq("used after 3", lim.used(), 3);
eq("delay until 4th", lim.delayUntilSlot(), 1000); // must wait full window
now = 1500;
eq("still waiting", lim.delayUntilSlot(), 500);
now = 2000;
eq("slot free", lim.delayUntilSlot(), 0);
lim.record(); // 4th at t=2000
eq("only the new stamp is in window", lim.used(), 1);
now = 2001;
eq("next is unblocked (1 < rpm 3)", lim.delayUntilSlot(), 0);

// --- cooldown
lim.penalize(5000, "HTTP 429");
eq("cooldown active", lim.cooldownInfo()?.reason, "HTTP 429");
now = 5000; // 2001+5000-... window
eq("cooldown delay", Math.round(lim.cooldownDelay()), Math.round(2001 + 5000 - now));
now = 8000;
lim.clearCooldown();
eq("cooldown cleared", lim.cooldownInfo(), null);

// --- clamp
eq("clamp default", C.clampCooldown({}, 0), 60000);
eq("clamp respects server", C.clampCooldown({}, 5000), 5000);
eq("clamp max", C.clampCooldown({ maxCooldownMs: 10000 }, 600000), 10000);

// --- wildcard match
eq("matchSpec", [L.matchSpec("codex*/*", "codex101-gpt/a"), L.matchSpec("relay", "relay2")], [true, false]);
eq("formatMs", [L.formatMs(90000), L.formatMs(45000), L.formatMs(0)], ["1m30s", "45s", "0s"]);

Date.now = realNow;
console.log(fails === 0 ? "\nALL PASS" : `\n${fails} FAILURES`);
process.exit(fails ? 1 : 0);
