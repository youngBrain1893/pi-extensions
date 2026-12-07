const { createJiti } = await import(process.env.PI_JITI_PATH ?? "jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const L = jiti(new URL("../", import.meta.url).pathname + "limiter.ts");
let fails = 0;
const eq = (n, g, w) => { const ok = JSON.stringify(g) === JSON.stringify(w); if (!ok) { fails++; console.log("FAIL", n, "got", JSON.stringify(g), "want", JSON.stringify(w)); } else console.log("ok  ", n, JSON.stringify(g)); };

const c = new L.WindowLimiter("r/m", { rpm: 1, windowMs: 60000 });
c.record(1000);
c.penalize(30000, "HTTP 429", 2000);
eq("cooldown info", c.cooldownInfo(2000), { until: 32000, reason: "HTTP 429" });
eq("delay = max(cooldown, window)", c.delayUntilSlot(2000), 59000);
c.penalize(5000, "weaker", 2000);
eq("penalize keeps longest", c.cooldownInfo(2000)?.until, 32000);
c.penalize(99000, "stronger", 2000);
eq("penalize extends", c.cooldownInfo(2000)?.until, 101000);
c.clearCooldown();
eq("cleared", c.cooldownInfo(2000), null);
// 1 分钟的冷却期间 rpm 也已满足
const d = new L.WindowLimiter("s/m", { rpm: 2, windowMs: 60000 });
d.penalize(60000, "HTTP 429", 0);
eq("cooldown without any record", d.delayUntilSlot(0), 60000);
d.clearCooldown();
eq("unlimited after clear", d.delayUntilSlot(0), 0);
console.log(fails ? `${fails} FAILURES` : "ALL PASS");
process.exit(fails ? 1 : 0);
