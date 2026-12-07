const { createJiti } = await import(process.env.PI_JITI_PATH ?? "jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const L = jiti(new URL("../", import.meta.url).pathname + "limiter.ts");
let fails = 0;
const eq = (n, g, w) => { const ok = JSON.stringify(g) === JSON.stringify(w); if (!ok) { fails++; console.log("FAIL", n, "got", JSON.stringify(g), "want", JSON.stringify(w)); } else console.log("ok  ", n, JSON.stringify(g)); };

// 60s window, rpm=3: realistic burst within the window
const lim = new L.WindowLimiter("p/m", { rpm: 3, windowMs: 60000 });
lim.record(1000); lim.record(2000); lim.record(3000);
eq("3 used", lim.used(3000), 3);
eq("4th waits until window rolls", lim.delayUntilSlot(3000), 58000);
eq("at t=61000 free (strict window)", lim.delayUntilSlot(61000), 0);
eq("at t=61001 free", lim.delayUntilSlot(61001), 0);
lim.record(61001);
eq("sliding: 3 in window", lim.used(61001), 3);
eq("next waits for oldest remaining", lim.delayUntilSlot(61001), 999);
// after a long idle everything drains
eq("drained after idle", lim.used(200000), 0);
// unlimited
const free = new L.WindowLimiter("q/m", {});
free.record(1);
eq("unlimited delay", free.delayUntilSlot(1000), 0);
// cooldown dominates window
const c = new L.WindowLimiter("r/m", { rpm: 1, windowMs: 60000 });
c.record(1000);
c.penalize(30000, "HTTP 429", 2000);
eq("cooldown wins over window", c.delayUntilSlot(2000), 59000); // window (1000+60000) 更晚
eq("cooldown info", c.cooldownInfo(2000), { until: 32000, reason: "HTTP 429" });
c.penalize(5000, "weaker", 2000);   // 不应缩短已有冷却
eq("penalize keeps longest", c.cooldownInfo(2000)?.until, 32000);
eq("cooldown expires", c.cooldownInfo(32001), null);
// 429 without headers but with rpm
const d = new L.WindowLimiter("s/m", { rpm: 1 });
d.penalize(5000, "x", 0);
eq("cooldown without window", d.delayUntilSlot(0) > 0, true);
console.log(fails ? `${fails} FAILURES` : "ALL PASS");
process.exit(fails ? 1 : 0);
