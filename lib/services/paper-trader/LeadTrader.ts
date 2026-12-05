/**
 * LeadTrader — paper book that trades one signal source on its own terms
 * (portfolio -7).
 *
 * Why it exists: on the signal ledger the combined vote has no edge, but one
 * source family (Kalshi) led BTC and ETH at its 4-hour horizon by about
 * +18 bp, at 1.65 standard errors over 39 non-overlapping windows. The main
 * books cannot show whether that is real: the source is a small share of
 * their vote, their gates select on agreement, and their exit is a +18 bp
 * target with a 24-hour limit. This book does only what that evidence
 * describes, so the lead is judged alone and with execution costs.
 *
 * Design:
 *   • Enter when the ledger records a fresh reading from the source for a
 *     traded asset, in the reading's direction, with a RESTING order at the
 *     reading's price. It fills only once the mark trades through that price
 *     by the asset's slippage allowance (restingFilled), at the maker fee;
 *     unfilled after the books' usual wait, it is cancelled.
 *   • Hold to the reading's horizon. No target, no stop, no flip.
 *   • Exit at that time as a market order at full cost: a time exit cannot rest.
 *   • One position per asset. Fixed stake at 1x, so the result is about the
 *     signal and not the sizing.
 *   • Rows only: no gates, no learning writes, no messages.
 *   • Same isolation as the other paper books: own portfolio id, own
 *     cron_state keys, simulationMode rows, settle-first close.
 *
 * The scope (source, horizon, assets) is fixed for the length of the test;
 * the review rule is in docs/_ops/TODO_LEAD_BOOK_2026-10-06.md.
 */

import { query } from '@/lib/db/postgres';
import { getCronStateStrict, setCronState } from '@/lib/db/cron-state';
import { createHedge } from '@/lib/db/hedges';
import { logger } from '@/lib/utils/logger';
import { errMsg } from '@/lib/utils/error-handler';
import { simulateOpen, simulateClose, restingFilled, type Side, type SimulatedPosition } from './simulated-executor';
import { PAPER_RESTING_ENTRY_WAIT_MIN } from './config';
import { bookActor, onVenue, reconcileVenueBook, venueCloseLot, venueEntryState, venuePlaceEntry, VENUE_EXECUTION, VENUE_ORDERS_PER_TICK } from './venue-books';

export const LEAD_PORTFOLIO_ID = -7;
// isPaperHedge() recognises this chain, which keeps the rows out of live accounting.
const CHAIN = 'hedera-testnet';

const env = (name: string, fallback: string) => (process.env[name] || '').trim() || fallback;
const LEVERAGE = 1;
// A reading's price is the price when it was recorded. Resting an order at a
// stale price is a different trade, so only readings from the last few
// minutes qualify; after downtime the watermark still moves past the rest.
const MAX_READING_AGE_MS = Number(env('LEAD_TRADER_MAX_READING_AGE_MIN', '5')) * 60_000;

/**
 * What makes one ledger-reading book differ from another: everything else is
 * the same entry, hold and exit. ProvenTrader.ts (-13) runs this code on the
 * combined vote at the judge's horizon.
 */
export interface LeadBook {
  name: string;
  portfolioId: number;
  /** Prefix of its cron_state keys. */
  keyPrefix: string;
  orderPrefix: string;
  /** `signal_outcomes.source` pattern it trades. */
  sourceLike: string;
  holdMin: number;
  assets: readonly string[];
  stakeUsd: number;
  disableFlag: string;
  /** Whether a fresh reading for this asset may be traded now; absent, every reading may. */
  admit?: (asset: string, now: number) => Promise<boolean>;
}

const LEAD: LeadBook = {
  name: 'LeadTrader',
  portfolioId: LEAD_PORTFOLIO_ID,
  keyPrefix: 'lead-trader',
  orderPrefix: 'lead',
  sourceLike: env('LEAD_TRADER_SOURCE_LIKE', '%kalshi%'),
  holdMin: Number(env('LEAD_TRADER_HOLD_MIN', '240')),
  assets: env('LEAD_TRADER_ASSETS', 'BTC,ETH').split(',').map((a) => a.trim().toUpperCase()).filter(Boolean),
  stakeUsd: Number(env('LEAD_TRADER_STAKE_USD', '1000')),
  disableFlag: 'LEAD_TRADER_DISABLE',
};

const keysOf = (book: LeadBook) => ({
  positions: `${book.keyPrefix}:active-positions`,
  resting: `${book.keyPrefix}:resting-entries`,
  watermark: `${book.keyPrefix}:reading-watermark`,
  stats: `${book.keyPrefix}:stats`,
});

interface LeadPosition {
  orderId: string;
  position: SimulatedPosition;
  closeAtMs: number;
  source: string;
  /** Filled on the venue's test network: its close is a venue order too. */
  venue?: boolean;
}

interface RestingLeadEntry {
  asset: string;
  side: Side;
  limitPrice: number;
  /** When the reading was taken; the hold is measured from here, as on the ledger. */
  readingAtMs: number;
  expiresAtMs: number;
  source: string;
  /** Our id of the post-only limit order resting on the venue, when the book trades there. */
  venueOrderId?: string;
}

interface LeadStats {
  trades: number;
  wins: number;
  cumRealizedUsd: number;
  placed: number;
  filled: number;
}

export interface LeadReading {
  source: string;
  asset: string;
  direction: string;
  entry_price: number;
  /** Epoch ms the reading was taken: window_end_time - horizon. Never observed_at, which is local wall clock. */
  reading_at_ms: number;
}

/**
 * Pure selection — exported for tests. Newest usable reading per asset, for
 * assets the book trades and is not already in (open or resting).
 */
export function selectLeadEntries(
  readings: LeadReading[],
  now: number,
  busyAssets: Set<string>,
  assets: readonly string[] = LEAD.assets,
): Array<{ reading: LeadReading; side: Side }> {
  const byAsset = new Map<string, { reading: LeadReading; side: Side }>();
  for (const reading of readings) {
    const asset = (reading.asset || '').toUpperCase();
    if (!assets.includes(asset) || busyAssets.has(asset)) continue;
    const side: Side | null = reading.direction === 'UP' ? 'LONG' : reading.direction === 'DOWN' ? 'SHORT' : null;
    if (!side) continue;
    if (!Number.isFinite(reading.entry_price) || reading.entry_price <= 0) continue;
    const age = now - reading.reading_at_ms;
    if (!Number.isFinite(age) || age < 0 || age > MAX_READING_AGE_MS) continue;
    const held = byAsset.get(asset);
    if (!held || reading.reading_at_ms > held.reading.reading_at_ms) byAsset.set(asset, { reading: { ...reading, asset }, side });
  }
  return [...byAsset.values()];
}

export interface LeadTickSummary {
  placed: number;
  filled: number;
  cancelled: number;
  closed: number;
  active: number;
  resting: number;
}

async function markPrice(asset: string): Promise<number | null> {
  const { getMultiSourceValidatedPrice } = await import('@/lib/services/market-data/unified-price-provider');
  const v = await getMultiSourceValidatedPrice(asset, { minSources: 2, maxDeviationPercent: 2, timeout: 8000 });
  return v.price && v.price > 0 ? v.price : null;
}

const emptyStats = (): LeadStats => ({ trades: 0, wins: 0, cumRealizedUsd: 0, placed: 0, filled: 0 });

/** One tick of a ledger-reading book. */
export async function runLeadBook(book: LeadBook, now: number = Date.now()): Promise<LeadTickSummary> {
  const KEY = keysOf(book);
  const summary: LeadTickSummary = { placed: 0, filled: 0, cancelled: 0, closed: 0, active: 0, resting: 0 };
  const stopped = /^(1|true|yes|on)$/i.test(env(book.disableFlag, ''));

  let positions = ((await getCronStateStrict<LeadPosition[]>(KEY.positions)) ?? []).filter(Boolean);
  let resting = ((await getCronStateStrict<RestingLeadEntry[]>(KEY.resting)) ?? []).filter(Boolean);
  // A stopped book closes what it holds at market, cancels what rests and places nothing; then it rests.
  // A skipped tick would leave positions open with no exit.
  if (stopped && positions.length + resting.length === 0) return summary;
  const stats = { ...emptyStats(), ...((await getCronStateStrict<LeadStats>(KEY.stats)) ?? {}) };
  let statsChanged = false;
  const venue = onVenue(book.portfolioId);
  const { settleHedgeRow } = await import('./close-pipeline');
  const count = (realizedPnlUsd: number) => {
    stats.trades += 1;
    if (realizedPnlUsd > 0) stats.wins += 1;
    stats.cumRealizedUsd += realizedPnlUsd;
    statsChanged = true;
    summary.closed += 1;
  };

  // On the venue, the rows and the venue hold the same position before anything trades.
  if (venue) {
    const rec = await reconcileVenueBook(book.portfolioId, positions.filter((p) => p.venue), now);
    for (const { lot, result, reason } of rec.closed) {
      const settled = await settleHedgeRow({ orderId: lot.orderId, pos: lot.position, result, reason: reason ?? 'horizon-expiry', analytics: false, extraMeta: { holdMin: book.holdMin, execution: VENUE_EXECUTION } });
      positions = positions.filter((p) => p.orderId !== lot.orderId);
      if (settled !== false) count(result.realizedPnlUsd);
    }
    if (rec.flattened.length) logger.warn(`[${book.name}] venue exposure no row owned was flattened`, { flattened: rec.flattened });
  }

  // ── Close: horizon reached → market order (a venue order when the position is on the venue) ──
  let venueCloses = 0;
  for (const pos of positions.filter((p) => stopped || now >= p.closeAtMs)) {
    if (pos.venue && venueCloses >= VENUE_ORDERS_PER_TICK) break;
    if (pos.venue) venueCloses += 1;
    try {
      const price = pos.venue ? null : await markPrice(pos.position.asset);
      if (!pos.venue && !price) continue; // no trustworthy price this tick: try again next tick
      const result = pos.venue ? await venueCloseLot(book.portfolioId, pos.position, pos.orderId, now) : simulateClose(pos.position, price!, now);
      const settled = await settleHedgeRow({
        orderId: pos.orderId,
        pos: pos.position,
        result,
        reason: stopped ? 'book-stopped' : 'horizon-expiry',
        analytics: false,
        extraMeta: { source: pos.source, holdMin: book.holdMin, execution: pos.venue ? VENUE_EXECUTION : 'resting-entry' },
      });
      positions = positions.filter((p) => p.orderId !== pos.orderId);
      if (settled === false) continue; // another tick already closed it: count nothing
      count(result.realizedPnlUsd);
    } catch (e) {
      logger.warn(`[${book.name}] close failed (retry next tick)`, { orderId: pos.orderId, error: errMsg(e) });
    }
  }

  // ── Resting entries: filled, still waiting, or lapsed ──
  const stillResting: RestingLeadEntry[] = [];
  for (const entry of resting) {
    if (entry.venueOrderId) {
      // A post-only order resting on the venue: filled is a position at its real fill; lapsed is cancelled there.
      try {
        const st = await venueEntryState(book.portfolioId, entry.asset, entry.side, entry.venueOrderId, stopped || now >= entry.expiresAtMs, now);
        if (st.state === 'resting') { stillResting.push(entry); continue; }
        if (st.state === 'gone') { summary.cancelled += 1; continue; }
        await createHedge({
          orderId: entry.venueOrderId, portfolioId: book.portfolioId, asset: entry.asset, market: `${entry.asset}-PERP`, side: entry.side,
          size: st.position.size, notionalValue: st.position.notionalUsd, leverage: LEVERAGE, entryPrice: st.position.entryPrice, simulationMode: true,
          reason: `${book.orderPrefix}: ${entry.source.slice(0, 60)} | hold ${book.holdMin}min | resting entry | venue test network`,
          predictionMarket: 'signal-ledger', chain: CHAIN,
          metadata: { execution: VENUE_EXECUTION, venueAccount: bookActor(book.portfolioId).account, venueOpenFeeUsd: st.position.openFeeUsd },
        });
        positions.push({ orderId: entry.venueOrderId, position: st.position, closeAtMs: entry.readingAtMs + book.holdMin * 60_000, source: entry.source, venue: true });
        stats.filled += 1;
        statsChanged = true;
        summary.filled += 1;
      } catch (e) {
        // Kept: the next tick reads the order again; reconciliation catches a fill no row recorded.
        stillResting.push(entry);
        logger.warn(`[${book.name}] venue entry check failed (retry next tick)`, { orderId: entry.venueOrderId, error: errMsg(e) });
      }
      continue;
    }
    if (stopped || now >= entry.expiresAtMs) {
      summary.cancelled += 1;
      continue;
    }
    let mark: number | null = null;
    try {
      mark = await markPrice(entry.asset);
    } catch {
      mark = null;
    }
    if (!mark || !restingFilled(entry.side === 'LONG' ? 'buy' : 'sell', entry.limitPrice, mark, entry.asset)) {
      stillResting.push(entry);
      continue;
    }
    const position = simulateOpen(
      { asset: entry.asset, side: entry.side, notionalUsd: book.stakeUsd * LEVERAGE, leverage: LEVERAGE, entryPrice: entry.limitPrice, resting: true },
      now,
    );
    const orderId = `${book.orderPrefix}_${entry.asset}_${Math.floor(entry.readingAtMs / 1000)}`;
    try {
      await createHedge({
        orderId,
        portfolioId: book.portfolioId,
        asset: entry.asset,
        market: `${entry.asset}-PERP`,
        side: entry.side,
        size: position.size,
        notionalValue: position.notionalUsd,
        leverage: LEVERAGE,
        entryPrice: entry.limitPrice,
        simulationMode: true,
        reason: `${book.orderPrefix}: ${entry.source.slice(0, 60)} | hold ${book.holdMin}min | resting entry`,
        predictionMarket: 'signal-ledger',
        chain: CHAIN,
      });
      positions.push({ orderId, position, closeAtMs: entry.readingAtMs + book.holdMin * 60_000, source: entry.source });
      stats.filled += 1;
      statsChanged = true;
      summary.filled += 1;
    } catch (e) {
      // The order is gone either way: a row that could not be written must not become an untracked position.
      logger.warn(`[${book.name}] open failed (entry dropped)`, { orderId, error: errMsg(e) });
    }
  }
  resting = stillResting;

  // ── New readings since the watermark ──
  try {
    const watermark = Number((await getCronStateStrict<number>(KEY.watermark)) ?? 0) || now - MAX_READING_AGE_MS;
    const rows = stopped ? [] : await query<LeadReading>(
      `SELECT source, asset, direction, entry_price::float8 AS entry_price,
              (window_end_time - horizon_min * 60000)::float8 AS reading_at_ms
       FROM signal_outcomes
       WHERE source LIKE $1 AND horizon_min = $2
         AND (window_end_time - horizon_min * 60000) > $3
       ORDER BY window_end_time ASC
       LIMIT 50`,
      [book.sourceLike, book.holdMin, watermark],
    );
    if (rows.length > 0) {
      // The watermark moves over everything scanned, used or not, so the scan stays small.
      await setCronState(KEY.watermark, Math.max(...rows.map((r) => Number(r.reading_at_ms))));
      const busy = new Set<string>([...positions.map((p) => p.position.asset), ...resting.map((r) => r.asset)]);
      for (const { reading, side } of selectLeadEntries(rows, now, busy, book.assets)) {
        if (book.admit && !(await book.admit(reading.asset, now))) continue;
        let venueOrderId: string | undefined;
        if (venue) {
          // The resting order is a real post-only limit at the reading's price; the venue refuses one that would take.
          venueOrderId = `${book.orderPrefix}_${reading.asset}_${Math.floor(reading.reading_at_ms / 1000)}`;
          try {
            await venuePlaceEntry(book.portfolioId, reading.asset, side, book.stakeUsd * LEVERAGE, reading.entry_price, venueOrderId);
          } catch (e) {
            logger.warn(`[${book.name}] venue entry refused`, { orderId: venueOrderId, error: errMsg(e) });
            continue;
          }
        }
        resting.push({
          asset: reading.asset,
          side,
          limitPrice: reading.entry_price,
          readingAtMs: reading.reading_at_ms,
          expiresAtMs: now + PAPER_RESTING_ENTRY_WAIT_MIN * 60_000,
          source: reading.source,
          ...(venueOrderId ? { venueOrderId } : {}),
        });
        stats.placed += 1;
        statsChanged = true;
        summary.placed += 1;
      }
    }
  } catch (e) {
    logger.warn(`[${book.name}] reading scan failed (non-fatal)`, { error: errMsg(e) });
  }

  await setCronState(KEY.positions, positions);
  await setCronState(KEY.resting, resting);
  if (statsChanged) await setCronState(KEY.stats, stats);

  summary.active = positions.length;
  summary.resting = resting.length;
  if (summary.placed + summary.filled + summary.cancelled + summary.closed > 0) {
    logger.info(`[${book.name}] tick`, { ...summary });
  }
  return summary;
}

export class LeadTrader {
  static runTick(now: number = Date.now()): Promise<LeadTickSummary> {
    return runLeadBook(LEAD, now);
  }
}
