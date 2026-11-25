// Crest Rider: a momentum bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: most new pump.fun curves bleed out, but the ones that run show it on the tape
// first — many different wallets buying, net SOL flowing in, price stepping up and
// holding near its recent high. This bot waits for that picture to form, buys small,
// and only adds to a position while the price keeps climbing and the position is in
// profit. Losers are cut by a stop loss and a trailing stop; stale positions are closed
// after a max hold so capital keeps rotating. A tiny probe round trip keeps the run
// above the 20-coin guardrail even when the tape goes quiet.
//
// The bot is deterministic by construction: no clock, no environment, no randomness.
// All iteration is over insertion-ordered maps fed by the batch stream, and every
// decision is a pure function of the events seen so far. Diagnostics go to stderr;
// stdout carries only the harness replies (via the vendored shim).
//
// Tuned with the kit's grade-local (the real harness, process driver) on the dev
// window — never the sim port. Sweep: first draft -0.901 SOL; stricter entries +
// smaller stakes -0.117; strictest/smallest -0.133; bigger stakes -0.152; faster
// entries (40-slot window, 200-slot min age) -0.419. Kept: 60-slot window, 0.03 SOL
// first buy / 0.03 adds / 0.15 cap, loose 0.6 trailing stop so runners can run.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
/** Curve fee charged on a sell (protocol + creator, about 1.25%). */
const SELL_FEE = 0.0125;

// ------------------------------------------------------------------ tuning
const P = {
  /** Entry lookback, in slots. */
  window: 60,
  /** Net buy SOL (buys minus sells) over the window needed to enter. */
  minNetSol: 5,
  /** Buy trades in the window. */
  minBuys: 8,
  /** Distinct buying wallets in the window. */
  minBuyers: 10,
  /** Price rise over the window, lower bound. */
  minRise: 0.12,
  /** Price rise over the window, upper bound (skip curves that already ran away). */
  maxRise: 0.8,
  /** Newer-half net inflow must be at least this multiple of the older half's. */
  accel: 1.5,
  /** Price now must be at least this share of the window high. */
  nearHigh: 0.95,
  /** Largest single wallet's share of the window's buy SOL, at most. */
  maxTopShare: 0.6,
  /** Curve real SOL at entry, bounds. */
  minRealSol: 1,
  maxRealSol: 100,
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: 300,
  /** SOL for the first buy of a position. */
  firstSol: 0.03,
  /** SOL per pyramid add. */
  addSol: 0.03,
  /** Total SOL per position, cap. */
  stakeSol: 0.15,
  /** Smallest buy worth sending. */
  minBuySol: 0.01,
  /** Slippage cap on buys, bps. Sells go out wide open. */
  buySlipBps: 2000,
  /** Exit when the position value falls this far below cost (fraction). */
  stopLoss: 0.2,
  /** Trailing stop below the peak value (fraction). */
  trail: 0.6,
  /** The trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: 0.2,
  /** Exit when net SOL over the fade window falls below -fadeNetSol. */
  fadeWindow: 30,
  fadeNetSol: 1.5,
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: 4,
  /** Exit after this many slots held, unless up at least holdIfUp. */
  maxHold: 5000,
  holdIfUp: 2,
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: 120,
  /** Most entries per curve over the run. */
  maxEntries: 2,
  /** Price must be this much above the last buy's decision price before an add. */
  addStep: 0.03,
  /** Most momentum positions open at once (the rest of the cap is for probes). */
  maxMain: 5,
  /** Guardrail pacing: the run must end with round trips on >= 20 coins. When the
   *  bot's own fills or coins lag targetFills / targetCoins scaled by the share of
   *  paceSecs elapsed (block time since the first batch), it opens tiny probe round
   *  trips (buy probeSol, sell it all as soon as the buy lands) until back on pace. */
  targetCoins: 25,
  targetFills: 200,
  paceSecs: 14_400,
  probeSol: 0.02,
  maxProbes: 1,
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: 1.5,
};

// ------------------------------------------------------------------ per-mint tape
interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
  /** Price at which the last buy was decided. */
  lastAddPrice: number;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
}

function priceOf(vq: bigint, vt: bigint): number {
  const q = Number(vq);
  const t = Number(vt);
  return t > 0 ? q / t : 0;
}

function createBot(): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = P.window + 10;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Entry signal on a curve's tape at slot `now`. */
  const entrySignal = (t: Tape, now: number, realSol: number): boolean => {
    if (realSol < P.minRealSol || realSol > P.maxRealSol) return false;
    if (t.created === null || now - t.created < P.minAge) return false;
    const from = now - P.window;
    const mid = now - P.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < P.minBuys || byUser.size < P.minBuyers) return false;
    if (buySol - sellSol < P.minNetSol) return false;
    if (startPrice <= 0) return false;
    const rise = last / startPrice - 1;
    if (rise < P.minRise || rise > P.maxRise) return false;
    if (last < high * P.nearHigh) return false;
    if (netNew <= 0 || netNew < P.accel * netOld) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > P.maxTopShare * buySol) return false;
    return true;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Mark-to-market value of `tokens` on a curve, in SOL, after sell fees and tx fee. */
  const markValue = (tokens: bigint, vq: bigint, vt: bigint, txSol: number): number => {
    const n = Number(tokens);
    const out = (n * Number(vq)) / (Number(vt) + n) / LAMPORTS;
    return out * (1 - SELL_FEE) - txSol;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          });
          traded.add(e.mint);
          if (!e.is_buy && sol >= P.bigSellSol) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // ---- exits first: stop loss, trailing stop, flow fade, big sell, max hold.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const value = markValue(BigInt(pos.token_amount), vq, vt, tx);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        let exit = h.exiting;
        const t = tapeOf(mint);
        if (!exit && value < cost * (1 - P.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + P.trailArm) && value < h.peakValue * (1 - P.trail)) exit = true;
        if (!exit && flow(t, now, P.fadeWindow) < -P.fadeNetSol) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && now - h.opened > P.maxHold && value < cost * (1 + P.holdIfUp)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // ---- probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // ---- entries and pyramid adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = P.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= P.maxEntries || now - t.lastExit < P.cooldown) continue;
          if (!entrySignal(t, now, realSol)) continue;
          want = Math.min(P.firstSol, P.stakeSol);
        } else {
          // Add only into strength: the position is up, the price stepped up from the
          // last add, and net SOL is still flowing in.
          if (h.exiting || !h.filled || h.invested >= P.stakeSol - P.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + P.addStep)) continue;
          if (h.lastValue < (Number(pos.cost_lamports) / LAMPORTS)) continue;
          if (realSol > P.maxRealSol) continue;
          want = Math.min(P.addSol, P.stakeSol - h.invested);
        }
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, want, P.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < P.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: P.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            peakValue: 0,
            invested: amount,
            exiting: false,
            filled: false,
            lastAddPrice: price,
            lastValue: 0,
          });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // ---- guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < P.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / P.paceSecs);
        const needCoins = myCoins.size < Math.ceil(P.targetCoins * pace);
        const needFills = myFills < Math.ceil(P.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (P.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= P.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < P.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(P.probeSol * LAMPORTS)), max_slippage_bps: P.buySlipBps });
            probes.set(mint, false);
            free -= P.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}

await runBot(createBot());
