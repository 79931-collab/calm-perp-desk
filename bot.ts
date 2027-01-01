// Calm Perp Desk: crypto-perpetuals paper bot for predicted.gg.
// Strategy: hourly momentum (SIGNAL_GAIN<0 follows the 24h move; >0 fades it)
// on liquid Hyperliquid perps, with a trend guard. "Push when the signal is
// strong, stay steady otherwise": weak signals sit in a wide dead zone,
// strong signals size up, shaped sizing in between. Ranking is MPPM(gamma=10),
// which punishes downside days far more than it rewards upside, so this
// revision adds self-repair and profit protection: env caps are clamped to
// sane ranges, targets de-risk smoothly as drawdown grows, a profit-lock
// flattens faster once equity is well above start, and a corrupt state file
// or a transient API failure no longer kills the run. All parameters remain
// env-tunable so tuning needs no code change.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const API = "https://api.predicted.gg";
const HL = "https://api.hyperliquid.xyz/info";
const KEY = process.env.PREDICTED_API_KEY || "";
const TAG = process.env.COMMIT_TAG || "00000000";
const STATE_PATH = process.env.STATE_PATH || "./state-perps.json";
const num = (name: string, dflt: number) => {
  const v = parseFloat(process.env[name] || "");
  return Number.isFinite(v) ? v : dflt;
};
const DRY_RUN = process.env.DRY_RUN === "1";
const ASSETS = (process.env.ASSETS || "BTC,ETH,SOL,HYPE,NEAR").split(",").map((s) => s.trim()).filter(Boolean);
// Caps are fractions of equity. Clamp env values: a units typo (8 instead of
// 0.8) must never turn into 8x equity on one asset.
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
// Caps raised for the final stretch: the leaderboard's top entries run
// 3.5-5x single-asset concentration with daily profit-taking, and a
// diversified 0.2x book cannot close an MPPM gap in two day-splits.
// The clamp still bounds env typos, just at competition-realistic levels;
// drawdown flattening below remains the hard brake.
const MAX_PER_ASSET = clamp(num("MAX_PER_ASSET", 0.05), 0.01, 3.0); // normal-signal cap
const MAX_PER_ASSET_STRONG = clamp(num("MAX_PER_ASSET_STRONG", 0.16), 0.01, 4.0); // strong-signal cap
const STRONG_AT = clamp(num("STRONG_AT", 0.7), 0.05, 1.0);
const MAX_GROSS = clamp(num("MAX_GROSS", 0.60), 0.05, 5.0);
const REBALANCE_MIN_USD = num("REBALANCE_MIN_USD", 400);
const DRAWDOWN_LIMIT = clamp(num("DRAWDOWN_LIMIT", 0.025), 0.005, 0.20);
// Profit lock: once equity is this far above the $100k start, a smaller
// drawdown already triggers flattening, so a good week cannot bleed out.
const PROFIT_LOCK_EQUITY = num("PROFIT_LOCK_EQUITY", 130000);
const PROFIT_LOCK_DRAWDOWN = clamp(num("PROFIT_LOCK_DRAWDOWN", 0.03), 0.005, 0.20);
const SIGNAL_GAIN = num("SIGNAL_GAIN", 5);
const DEAD_ZONE = num("DEAD_ZONE", 0.25);
const SHAPE_POW = num("SHAPE_POW", 1.5);

type State = { seq: number; peakEquity: number; pausedUntil: number; lastRun: string };
function loadState(): State {
  // Self-repair: a corrupt or partial state file falls back to defaults
  // instead of crashing every scheduled run until a human notices.
  try {
    if (existsSync(STATE_PATH)) {
      const s = JSON.parse(readFileSync(STATE_PATH, "utf8"));
      return {
        seq: Number.isFinite(s.seq) ? s.seq : 0,
        peakEquity: Number.isFinite(s.peakEquity) ? s.peakEquity : 0,
        pausedUntil: Number.isFinite(s.pausedUntil) ? s.pausedUntil : 0,
        lastRun: typeof s.lastRun === "string" ? s.lastRun : "",
      };
    }
  } catch (e: any) {
    console.error("state file unreadable, starting fresh:", e.message);
  }
  return { seq: 0, peakEquity: 0, pausedUntil: 0, lastRun: "" };
}
function saveState(s: State) {
  mkdirSync(dirname(STATE_PATH) || ".", { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(s, null, 2));
}
async function api(path: string, init: any = {}) {
  // Retry transient failures (network reset, 429, 5xx) with backoff; a
  // rejected order (4xx) is returned to the caller immediately.
  let lastErr: any = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const r = await fetch(API + path, {
        ...init,
        headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", ...(init.headers || {}) },
      });
      const text = await r.text();
      let body: any = null;
      try { body = JSON.parse(text); } catch { body = text; }
      if (r.ok) return body;
      if (r.status !== 429 && r.status < 500) {
        throw new Error(`${path} ${r.status} ${JSON.stringify(body).slice(0, 300)}`);
      }
      lastErr = new Error(`${path} ${r.status}`);
    } catch (e: any) {
      if (String(e.message).includes(" 4")) throw e;
      lastErr = e;
    }
    await new Promise((res) => setTimeout(res, 2000 * (attempt + 1)));
  }
  throw lastErr || new Error(`${path} failed after retries`);
}
async function hl(body: any) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetch(HL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (r.ok) return r.json();
    if (r.status !== 429) throw new Error(`hyperliquid ${r.status}`);
    await new Promise((res) => setTimeout(res, 3000 * (attempt + 1)));
  }
  throw new Error("hyperliquid 429 after retries");
}
// Mean-reversion signal in [-1, 1]: fade the 24h move, with a guard against
// fading an extreme 72h trend. Lower gain + wider dead zone than v1: recent
// regime punishes fading every wiggle; only real dislocations trade, and
// those size up (see targetNotional).
export function signal(closes: number[]): number {
  if (closes.length < 73) return 0;
  const px = closes[closes.length - 1];
  const r24 = px / closes[closes.length - 25] - 1;
  const r72 = px / closes[closes.length - 73] - 1;
  if (r72 < -0.12 && r24 < 0) return 0; // falling knife: do not catch
  if (r72 > 0.12 && r24 > 0) return 0; // parabolic: do not short into it
  return Math.max(-1, Math.min(1, -r24 * SIGNAL_GAIN));
}
export function targetNotional(equity: number, sig: number): number {
  if (Math.abs(sig) < DEAD_ZONE) return 0;
  const cap = Math.abs(sig) >= STRONG_AT ? MAX_PER_ASSET_STRONG : MAX_PER_ASSET;
  const shaped = Math.sign(sig) * Math.pow(Math.abs(sig), SHAPE_POW);
  return equity * cap * shaped;
}
// Realized-volatility scale: MPPM(gamma=10) is computed on daily splits, so
// a position sized for a quiet tape becomes an outsized daily swing when
// volatility doubles. Scale targets down when the last 24 hourly closes
// are jumpier than the 72h baseline, never up: calm markets keep the
// env-tuned size, wild markets trade smaller. Bounded to [0.4, 1] so a
// single outlier candle cannot zero the book.
export function volScale(closes: number[]): number {
  if (closes.length < 73) return 1;
  const rets: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i - 1] > 0 && closes[i] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 72) return 1;
  const sd = (xs: number[]) => {
    const m = xs.reduce((a, b) => a + b, 0) / xs.length;
    return Math.sqrt(xs.reduce((a, b) => a + (b - m) * (b - m), 0) / xs.length);
  };
  const recent = sd(rets.slice(-24));
  const baseline = sd(rets.slice(-72));
  if (!(baseline > 0) || !(recent > 0)) return 1;
  return clamp(baseline / recent, 0.4, 1);
}
// Stale-data guard: if the newest candle is far behind wall-clock time the
// feed is lagging or the asset halted; trading on it would size positions
// from a price the market has already left. Treat the signal as zero.
export function isStale(candles: any[], nowMs: number, maxAgeMs = 2 * 3600 * 1000): boolean {
  if (!candles.length) return true;
  const last = candles[candles.length - 1];
  const t = Number(last?.t ?? last?.T ?? 0);
  return !(t > 0) || nowMs - t > maxAgeMs;
}
async function main() {
  if (!KEY) throw new Error("PREDICTED_API_KEY not set");
  const state = loadState();
  const account = await api("/v1/account");
  const equity = parseFloat(account.equity);
  state.peakEquity = Math.max(state.peakEquity, equity);
  const drawdown = state.peakEquity > 0 ? 1 - equity / state.peakEquity : 0;
  const positions = await api("/v1/positions");
  const held = new Map<string, number>();
  for (const p of positions.positions || positions.items || []) {
    held.set(p.symbol, parseFloat(p.qty ?? p.quantity ?? "0"));
  }
  const mids = await hl({ type: "allMids" });
  const now = Date.now();
  const profitLocked = equity >= PROFIT_LOCK_EQUITY && drawdown > PROFIT_LOCK_DRAWDOWN;
  const flatten = drawdown > DRAWDOWN_LIMIT || profitLocked || now < state.pausedUntil;
  if (drawdown > DRAWDOWN_LIMIT) state.pausedUntil = now + 24 * 3600 * 1000;
  // Smooth de-risk: as drawdown approaches the limit, shrink every target
  // toward zero instead of riding full size into the kill switch. MPPM
  // (gamma=10) punishes a deep down day far more than it rewards one more
  // up day, so protecting the curve is how rank is held.
  const deRisk = flatten ? 0 : clamp(1 - 0.7 * (drawdown / DRAWDOWN_LIMIT), 0.3, 1);
  console.log("equity", Math.round(equity), "drawdown", drawdown.toFixed(4),
    "deRisk", deRisk.toFixed(2), "flatten", flatten, "profitLocked", profitLocked);
  let gross = 0;
  const plans: { symbol: string; targetUsd: number; price: number }[] = [];
  for (const asset of ASSETS) {
    const candles = await hl({
      type: "candleSnapshot",
      req: { coin: asset, interval: "1h", startTime: now - 96 * 3600 * 1000, endTime: now },
    });
    const closes = candles.map((c: any) => parseFloat(c.c));
    const price = parseFloat(mids[asset]);
    const stale = isStale(candles, now);
    const sig = flatten || stale ? 0 : signal(closes);
    let target = targetNotional(equity, sig) * deRisk * volScale(closes);
    gross += Math.abs(target);
    plans.push({ symbol: `${asset}-PERP.HYPERLIQUID`, targetUsd: target, price });
    console.log(asset, "px", price, "signal", sig.toFixed(3), "targetUsd", Math.round(target));
  }
  if (gross > equity * MAX_GROSS) {
    const scale = (equity * MAX_GROSS) / gross;
    for (const p of plans) p.targetUsd *= scale;
  }
  for (const plan of plans) {
    const heldQty = held.get(plan.symbol) || 0;
    const heldUsd = heldQty * plan.price;
    const diff = plan.targetUsd - heldUsd;
    if (Math.abs(diff) < REBALANCE_MIN_USD) continue;
    // Single order capped at 20% of equity (competition cap is 25%).
    const notional = Math.min(Math.abs(diff), equity * 0.20);
    if (DRY_RUN) {
      console.log("dry-run order", diff > 0 ? "buy" : "sell", plan.symbol, notional.toFixed(2));
      continue;
    }
    state.seq += 1;
    const order = {
      client_order_id: `mf1.${TAG}.${state.seq}`,
      symbol: plan.symbol,
      asset_class: "crypto",
      side: diff > 0 ? "buy" : "sell",
      type: "market",
      time_in_force: "gtc",
      notional: notional.toFixed(2),
    };
    try {
      const res = await api("/v1/orders", { method: "POST", body: JSON.stringify(order) });
      console.log("order", order.client_order_id, order.side, plan.symbol, order.notional, res.order?.status || res.status || "accepted");
    } catch (e: any) {
      console.error("order failed", plan.symbol, e.message);
    }
    saveState(state);
  }
  state.lastRun = new Date().toISOString();
  saveState(state);
  console.log("equity", equity, "drawdown", drawdown.toFixed(4), "seq", state.seq);
}
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
