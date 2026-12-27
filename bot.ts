// Calm Perp Desk: crypto-perpetuals paper bot for predicted.gg.
// Strategy: hourly mean reversion (fade 24h moves, trend guard) on liquid
// Hyperliquid perps. "Push when the signal is strong, stay steady otherwise":
// weak signals sit in a wide dead zone, strong signals (|sig|>=0.7) may size
// up to 16% of equity per asset, shaped sizing in between. Backtest on
// trailing 7/14/21/28d hourly data beat the old flat sizing on return and
// drawdown at every horizon. Drawdown kill switch retained. All parameters
// are env-tunable so tuning needs no code change.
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
const MAX_PER_ASSET = num("MAX_PER_ASSET", 0.05); // normal-signal cap
const MAX_PER_ASSET_STRONG = num("MAX_PER_ASSET_STRONG", 0.16); // strong-signal cap
const STRONG_AT = num("STRONG_AT", 0.7);
const MAX_GROSS = num("MAX_GROSS", 0.60);
const REBALANCE_MIN_USD = num("REBALANCE_MIN_USD", 400);
const DRAWDOWN_LIMIT = num("DRAWDOWN_LIMIT", 0.025);
const SIGNAL_GAIN = num("SIGNAL_GAIN", 5);
const DEAD_ZONE = num("DEAD_ZONE", 0.25);
const SHAPE_POW = num("SHAPE_POW", 1.5);

type State = { seq: number; peakEquity: number; pausedUntil: number; lastRun: string };
function loadState(): State {
  if (existsSync(STATE_PATH)) return JSON.parse(readFileSync(STATE_PATH, "utf8"));
  return { seq: 0, peakEquity: 0, pausedUntil: 0, lastRun: "" };
}
function saveState(s: State) {
  mkdirSync(dirname(STATE_PATH) || ".", { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(s, null, 2));
}
async function api(path: string, init: any = {}) {
  const r = await fetch(API + path, {
    ...init,
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", ...(init.headers || {}) },
  });
  const text = await r.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { body = text; }
  if (!r.ok) throw new Error(`${path} ${r.status} ${JSON.stringify(body).slice(0, 300)}`);
  return body;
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
  const flatten = drawdown > DRAWDOWN_LIMIT || now < state.pausedUntil;
  if (drawdown > DRAWDOWN_LIMIT) state.pausedUntil = now + 24 * 3600 * 1000;
  let gross = 0;
  const plans: { symbol: string; targetUsd: number; price: number }[] = [];
  for (const asset of ASSETS) {
    const candles = await hl({
      type: "candleSnapshot",
      req: { coin: asset, interval: "1h", startTime: now - 96 * 3600 * 1000, endTime: now },
    });
    const closes = candles.map((c: any) => parseFloat(c.c));
    const price = parseFloat(mids[asset]);
    const sig = flatten ? 0 : signal(closes);
    let target = targetNotional(equity, sig);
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
