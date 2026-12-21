// Paper-trading bot for make.fun's pumpfun-replay bounty.
//
// What the dev window taught (24h, 1,123 coins, latency modelled and then
// confirmed by a local grade): buying the first spike loses about 17% a
// trade, because the fill lands two slots after the spike that triggered it
// and the dump has already started. Every simple rule has a negative mean
// after the 1.25%-a-side curve fees; the house pilots lose whole SOL by
// churning hundreds of trades. So this bot does the opposite of churning:
//
//   - few bets: at most 24 buys, just over the 20-coin round-trip guardrail,
//     because with a negative mean, more trades only lock in the loss;
//   - selective bets: a coin must first attract 12 SOL of real reserve and
//     still hold it 60 seconds later (a sustained bid, not one spike), and
//     be at most 30 minutes old;
//   - sized bets: 0.12 SOL each (the 1%-of-reserve cap allows it at 12 SOL),
//     so the fixed transaction fee is a rounding error, not 1.75% a trip;
//   - asymmetric exits: sell at +60%, at -20%, or after 10 minutes. The
//     median trade scratches near zero; the right tail pays for the rest.
//
// Bankroll is 10 SOL and at most 5 positions are open, so even a total wipe
// of every bet is a few percent of drawdown, far under the 50% guardrail.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const STAKE_LAMPORTS = 120_000_000n; // 0.12 SOL
const MIN_REAL_RESERVE = 12_000_000_000n; // 12 SOL of real reserve to qualify
const CONFIRM_SECONDS = 60; // reserve must still be there a minute later
const MAX_AGE_SECONDS = 1_800;
const MAX_HOLD_SECONDS = 600;
const MAX_BUYS = 24;
const TAKE_PROFIT_MULT = 1.6; // sell at +60%
const STOP_LOSS_MULT = 0.8; // sell at -20%
const BUY_SLIPPAGE_BPS = 3_000;
const SELL_SLIPPAGE_BPS = 10_000; // exits must fill, whatever the price does in latency

const birth = new Map<string, number>(); // mint -> first seen timestamp (seconds)
const candidateSince = new Map<string, number>(); // mint -> when reserve first qualified
const traded = new Set<string>(); // mints already bought (one bet per coin)
const enteredAt = new Map<string, number>(); // mint -> buy decision timestamp
let buys = 0;
let lastTs = 0;

await runBot({
  onBatch(state, batch) {
    for (const e of batch.events) {
      const ts = Number(e.timestamp);
      if (ts > lastTs) lastTs = ts;
      if (!birth.has(e.mint)) birth.set(e.mint, ts);
      if (e.event === 'TradeEvent' && !traded.has(e.mint) && !candidateSince.has(e.mint)
          && BigInt(e.real_quote_reserves) >= MIN_REAL_RESERVE
          && ts - (birth.get(e.mint) ?? ts) <= MAX_AGE_SECONDS) {
        candidateSince.set(e.mint, ts);
      }
    }
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;

    // Exits first, so a freed slot can be reused in the same reply.
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const entryPrice = Number(holding.cost_lamports) / Number(holding.token_amount);
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const heldFor = lastTs - (enteredAt.get(mint) ?? lastTs);
      if (price >= entryPrice * TAKE_PROFIT_MULT || price <= entryPrice * STOP_LOSS_MULT || heldFor >= MAX_HOLD_SECONDS) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }

    // Entries: confirmed candidates, oldest first, until the buy cap.
    let slots = caps.max_open_positions - state.committedPositionCount();
    if (buys < MAX_BUYS && slots > 0) {
      const due = [...candidateSince.entries()]
        .filter(([mint, since]) => !traded.has(mint) && lastTs - since >= CONFIRM_SECONDS)
        .sort((a, b) => a[1] - b[1]);
      for (const [mint] of due) {
        if (slots <= 0 || buys >= MAX_BUYS || orders.length >= caps.max_orders_per_batch) break;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) { candidateSince.delete(mint); continue; }
        if (curve.real_quote_reserves < MIN_REAL_RESERVE) { candidateSince.delete(mint); continue; }
        if (state.maxBuyLamports(mint) < STAKE_LAMPORTS) continue;
        if (state.freeCashLamports() < STAKE_LAMPORTS + state.txFeeLamports()) break;
        traded.add(mint);
        candidateSince.delete(mint);
        enteredAt.set(mint, lastTs);
        buys += 1;
        orders.push({ side: 'buy', mint, quote_lamports: STAKE_LAMPORTS, max_slippage_bps: BUY_SLIPPAGE_BPS });
        slots -= 1;
      }
    }
    return orders;
  },
});
