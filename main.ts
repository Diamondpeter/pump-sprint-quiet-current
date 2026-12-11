// Quiet Current — a selective momentum bot for the Pump.fun 6h paper sprint.
//
// Idea: most new curves die quietly. The ones worth a paper ticket show
// sustained, broad-based buying: net SOL flow into the curve over a rolling
// window, several distinct buyers, and a price that has climbed without yet
// going vertical. We take small fixed tickets on those, then leave on hard
// rules — a stop, a trailing take-profit, or a maximum hold — never averaging
// down and never chasing a coin twice.
//
// Everything is a pure function of the event stream: no clock, no randomness,
// no state outside this file, so two executions agree byte for byte.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- ticket and risk shape -------------------------------------------------
const STAKE = LAMPORTS_PER_SOL / 10n; // 0.10 SOL momentum ticket
const MIN_TICKET = LAMPORTS_PER_SOL / 50n; // 0.02 SOL floor (bar needs 0.01)
const MAX_SLIPPAGE_BPS = 250;

// ---- entry screen ----------------------------------------------------------
const FLOW_WINDOW_SLOTS = 900; // ~6 minutes of chain time
const MIN_NET_FLOW = LAMPORTS_PER_SOL * 5n; // net buys over the window
const MIN_BUYERS = 9; // distinct buyers in the window
const MIN_REAL_RESERVE = LAMPORTS_PER_SOL * 15n; // curve has real depth
const MAX_REAL_RESERVE = LAMPORTS_PER_SOL * 70n; // not already near migration
const MIN_PRICE_GAIN_BPS = 1500; // +15% across the window: momentum, confirmed
const MAX_PRICE_GAIN_BPS = 6000; // +60%: already vertical, skip the chase
const MIN_AGE_SLOTS = 150; // let the first sniper burst pass
const MAX_AGE_SLOTS = 9000; // stale curves rarely restart

// ---- exit rules ------------------------------------------------------------
const STOP_BPS = -1000; // -10% from entry mark: out
const TRAIL_ARM_BPS = 1200; // trailing stop arms at +12%
const TRAIL_GIVEBACK_BPS = 600; // then exits 6% below the best mark
const TAKE_PROFIT_BPS = 2500; // +25%: bank it outright
const MAX_HOLD_SLOTS = 1200; // ~8 minutes, then rotate the slot

interface FlowMark {
  slot: number;
  net: bigint; // signed SOL flow of this trade (+buy / -sell)
  buyer: string | null;
  priceNum: bigint; // virtual quote reserves (price numerator)
  priceDen: bigint; // virtual token reserves (price denominator)
}

interface CoinWatch {
  createdSlot: number | null;
  flow: FlowMark[];
  traded: boolean; // one ticket per coin, ever
}

interface OpenTrade {
  entrySlot: number;
  entryPriceNum: bigint;
  entryPriceDen: bigint;
  bestBps: number;
  sellSent: boolean;
}

const watch = new Map<string, CoinWatch>();
const open = new Map<string, OpenTrade>();

function watchOf(mint: string): CoinWatch {
  let w = watch.get(mint);
  if (w === undefined) {
    w = { createdSlot: null, flow: [], traded: false };
    watch.set(mint, w);
  }
  return w;
}

/** Price change in bps between two reserve snapshots, integer maths only. */
function gainBps(
  fromNum: bigint,
  fromDen: bigint,
  toNum: bigint,
  toDen: bigint,
): number {
  if (fromNum === 0n || fromDen === 0n || toDen === 0n) return 0;
  // (to/from - 1) * 10000, scaled to stay in bigint until the final divide.
  const scaled = (toNum * fromDen * 10000n) / (toDen * fromNum);
  return Number(scaled - 10000n);
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const slot = batch.slot;

    // Fold this batch's events into the per-coin flow windows.
    for (const e of batch.events) {
      const w = watchOf(e.mint);
      if (e.event === 'CreateEvent') {
        w.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const amount = BigInt(e.quote_amount);
        w.flow.push({
          slot: e.slot,
          net: e.is_buy ? amount : -amount,
          buyer: e.is_buy ? e.user : null,
          priceNum: BigInt(e.virtual_quote_reserves),
          priceDen: BigInt(e.virtual_token_reserves),
        });
      }
    }

    // ---- exits first: free the slot before considering new tickets --------
    for (const [mint, trade] of open) {
      const holding = state.positions.get(mint);
      if (holding === undefined) {
        // Fill may still be in flight, or the curve closed the position.
        const pendingBuy = [...state.pending.values()].some(
          (p) => p.order.side === 'buy' && p.order.mint === mint,
        );
        if (!pendingBuy) open.delete(mint);
        continue;
      }
      if (trade.sellSent) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const nowBps = gainBps(
        trade.entryPriceNum,
        trade.entryPriceDen,
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      );
      if (nowBps > trade.bestBps) trade.bestBps = nowBps;
      const held = slot - trade.entrySlot;
      const trailing =
        trade.bestBps >= TRAIL_ARM_BPS &&
        nowBps <= trade.bestBps - TRAIL_GIVEBACK_BPS;
      if (
        nowBps <= STOP_BPS ||
        nowBps >= TAKE_PROFIT_BPS ||
        trailing ||
        held >= MAX_HOLD_SLOTS
      ) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: 10000,
        });
        trade.sellSent = true;
      }
    }

    // ---- entries: rank the screened coins by net flow, strongest first ----
    const caps = state.hello.caps;
    let slotsFree =
      caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();

    interface Candidate {
      mint: string;
      netFlow: bigint;
      priceNum: bigint;
      priceDen: bigint;
      stake: bigint;
      rank: bigint;
    }
    const candidates: Candidate[] = [];

    for (const [mint, w] of watch) {
      if (w.traded || open.has(mint)) continue;
      // Trim the window; drop watches that have gone quiet and stale.
      while (w.flow.length > 0 && slot - w.flow[0].slot > FLOW_WINDOW_SLOTS) {
        w.flow.shift();
      }
      if (w.flow.length === 0) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.real_quote_reserves > MAX_REAL_RESERVE) continue;
      const age =
        w.createdSlot === null ? MAX_AGE_SLOTS : slot - w.createdSlot;
      if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;

      let netFlow = 0n;
      const buyers = new Set<string>();
      for (const f of w.flow) {
        netFlow += f.net;
        if (f.buyer !== null) buyers.add(f.buyer);
      }

      const first = w.flow[0];
      const gain = gainBps(
        first.priceNum,
        first.priceDen,
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      );

      // Sleeve one, momentum: broad sustained buying, price confirming.
      const momentum =
        curve.real_quote_reserves >= MIN_REAL_RESERVE &&
        netFlow >= MIN_NET_FLOW &&
        buyers.size >= MIN_BUYERS &&
        gain >= MIN_PRICE_GAIN_BPS &&
        gain <= MAX_PRICE_GAIN_BPS;
      // Sleeve two, dip: a deep pullback on a curve with real depth where
      // selling has slowed to a trickle; smaller ticket, same hard exits.
      const dip =
        curve.real_quote_reserves >= LAMPORTS_PER_SOL * 8n &&
        netFlow >= -LAMPORTS_PER_SOL &&
        buyers.size >= 4 &&
        gain >= -3000 &&
        gain <= -500;
      if (!momentum && !dip) continue;

      candidates.push({
        mint,
        netFlow,
        priceNum: curve.virtual_quote_reserves,
        priceDen: curve.virtual_token_reserves,
        stake: momentum ? STAKE : LAMPORTS_PER_SOL / 20n,
        rank: momentum ? netFlow : netFlow / 4n,
      });
    }

    candidates.sort((a, b) =>
      a.rank === b.rank ? (a.mint < b.mint ? -1 : 1) : a.rank > b.rank ? -1 : 1,
    );

    for (const c of candidates) {
      if (slotsFree <= 0) break;
      if (orders.length >= caps.max_orders_per_batch) break;
      const cap = state.maxBuyLamports(c.mint);
      const amount = cap < c.stake ? cap : c.stake;
      if (amount < MIN_TICKET) continue;
      if (free < amount + tx) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: amount,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      const w = watchOf(c.mint);
      w.traded = true;
      open.set(c.mint, {
        entrySlot: slot,
        entryPriceNum: c.priceNum,
        entryPriceDen: c.priceDen,
        bestBps: 0,
        sellSent: false,
      });
      free -= amount + tx;
      slotsFree -= 1;
    }

    return orders;
  },
});
