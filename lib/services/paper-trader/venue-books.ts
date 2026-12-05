/**
 * Paper books on the perp venue's TEST network (the user's direction, 2026-11-14: only paper trading is
 * simulated, and it runs on the Solana test network; nothing else is mocked).
 *
 * A book listed in PAPER_VENUE_BOOKS places real orders on the venue's test network instead of
 * simulating them. What the rows record is what the venue did:
 *   • Each book trades from its own venue subaccount, so positions never net across books. The
 *     subaccount's key is derived from the configured test key and the book's id: one secret, one
 *     account per book. `scripts/_local/paper-money-2026-11-12/12-venue-book-accounts.ts` creates and
 *     funds them.
 *   • A lot's entry and exit are the venue's own fills for our order id (trades/history): size,
 *     volume-weighted price and fee. An accepted order is not a fill; a lot exists only once its fill does.
 *   • A lot's close order id is fixed by the lot, so a retry finds the first attempt's fill instead of
 *     sending a second order; each tick reconciles the venue's position with the rows (reconcileVenueBook).
 *   • A lot's funding is its share of the subaccount's real funding payments while it was open
 *     (payout × lot size ÷ position size at each payment).
 *   • A book's value is read from the venue: its start, plus what it carried from before it moved,
 *     plus the subaccount's equity over the capital it was funded with.
 * Only the test network is ever used: a book is on the venue only when SOLANA_PERPS_NETWORK=testnet.
 */
import * as crypto from 'crypto';
import {
  cancelOrder, clientOrderId, getAccount, getFills, getFundingHistory, getMarket, getMarkPrice, getOrderHistory, getPositions,
  perpNetwork, perpVenueConfigured, priceOnTick, seedFromSecret, signerFromSeed, sizeForNotional, submitLimitOrder, submitMarketOrder,
  type VenueActor, type VenueFill, type VenueOrder,
} from '@/lib/services/venue/perp-venue';
import type { Side, SimulatedCloseResult, SimulatedPosition } from './simulated-executor';

/** Test USDP each book's subaccount is funded with. A book's gain is its equity over this. */
export const VENUE_BOOK_CAPITAL_USD = 12_000;
/** Recorded on each row the venue filled. */
export const VENUE_EXECUTION = 'venue-testnet';
const FILL_WAIT_MS = 30_000;
/**
 * Venue orders one book sends in one tick. Each waits for its fill (a few seconds), and the whole fast tick has
 * 60 s; what is left waits for the next tick, a minute later.
 */
export const VENUE_ORDERS_PER_TICK = 2;
const POLL_MS = 2_000;
const FINISHED = new Set(['filled', 'cancelled', 'canceled', 'rejected', 'expired']);

/** The books that trade on the venue: PAPER_VENUE_BOOKS ("-10,-11,-12"), and only on the test network. */
export function venueBookIds(env: NodeJS.ProcessEnv = process.env): Set<number> {
  if ((env.SOLANA_PERPS_NETWORK || '').trim().toLowerCase() !== 'testnet') return new Set();
  return new Set((env.PAPER_VENUE_BOOKS || '').split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n < 0));
}

export function onVenue(portfolioId: number): boolean {
  return venueBookIds().has(portfolioId) && perpVenueConfigured() && perpNetwork() === 'testnet';
}

/** A book's subaccount, derived from the configured test key and the book's id. */
export function bookActor(portfolioId: number, secret: string = process.env.SOLANA_PERPS_SIGNER_SECRET || ''): VenueActor {
  const main = seedFromSecret(secret.trim());
  const seed = crypto.createHash('sha256').update(`zkward-paper-book:${portfolioId}:`).update(main).digest();
  const signer = signerFromSeed(new Uint8Array(seed));
  return { account: signer.publicKey, signer };
}

/** The close order id of a lot: one per lot, so a retry of the close is the same order. */
export const closeOrderIdOf = (lotOrderId: string): string => `${lotOrderId}:close`;

export interface VenueDeps {
  getOrderHistory: typeof getOrderHistory;
  getFills: typeof getFills;
  sleep: (ms: number) => Promise<void>;
}
const DEPS: VenueDeps = { getOrderHistory, getFills, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

const isRateLimit = (e: unknown) => /HTTP 429/.test(e instanceof Error ? e.message : String(e));

/** A venue read, with a rate limit (HTTP 429) waited out a few times before it counts as a failure. */
async function patiently<T>(read: () => Promise<T>, deps: VenueDeps, tries = 4): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await read();
    } catch (e) {
      if (!isRateLimit(e) || i >= tries) throw e;
      await deps.sleep(POLL_MS * i);
    }
  }
}

/** One of our orders on the venue, or null if the venue has no such order. A rate limit is waited out. */
async function findOrder(account: string, orderId: string, deps: VenueDeps): Promise<VenueOrder | null> {
  const cid = clientOrderId(orderId);
  return (await patiently(() => deps.getOrderHistory(account, 200), deps)).find((o) => o.clientOrderId === cid) ?? null;
}

/** Size, volume-weighted price and fee of one order's fills; null while the fills do not add up to its filled size. */
async function fillsOf(account: string, orderId: string, filledSize: number, deps: VenueDeps): Promise<{ size: number; price: number; feeUsd: number } | null> {
  const cid = clientOrderId(orderId);
  const fills = (await patiently(() => deps.getFills(account, 200), deps)).filter((f: VenueFill) => f.clientOrderId === cid);
  const size = fills.reduce((s, f) => s + f.size, 0);
  if (!(size > 0) || Math.abs(size - filledSize) > 1e-9 * Math.max(1, size)) return null;
  return { size, price: fills.reduce((s, f) => s + f.size * f.price, 0) / size, feeUsd: fills.reduce((s, f) => s + f.feeUsd, 0) };
}

/** The venue's fills for one of our market orders, once it is finished. Throws if it never shows. */
export async function settledFill(account: string, orderId: string, deps: VenueDeps = DEPS): Promise<{ size: number; price: number; feeUsd: number }> {
  for (let waited = 0; waited <= FILL_WAIT_MS; waited += POLL_MS) {
    try {
      const order = await findOrder(account, orderId, deps);
      if (order && FINISHED.has(order.status)) {
        if (!(order.filledSize > 0)) return { size: 0, price: 0, feeUsd: 0 };
        const fill = await fillsOf(account, orderId, order.filledSize, deps);
        if (fill) return fill;
      }
    } catch (e) {
      if (!isRateLimit(e)) throw e;
    }
    await deps.sleep(POLL_MS);
  }
  throw new Error(`venue: order ${orderId} did not settle within ${FILL_WAIT_MS / 1000}s`);
}

/** How far from the mark an entry may fill. */
const ENTRY_BAND = 0.005;

/**
 * Open one lot with an immediate-or-cancel order bounded at the mark ± ENTRY_BAND; the position is the venue's fill,
 * which may be part of the lot. The venue's own slippage bound on a market order counts from its best price, not
 * the mark: on a thin book a market sell filled at $1,000 with ETH at $1,474 (2026-12-04).
 */
export async function venueOpenLot(portfolioId: number, asset: string, side: Side, notionalUsd: number, orderId: string, now: number): Promise<SimulatedPosition> {
  if (perpNetwork() !== 'testnet') throw new Error('venue: paper books trade the test network only');
  const actor = bookActor(portfolioId);
  const [market, mark] = await Promise.all([getMarket(asset), getMarkPrice(asset)]);
  const size = sizeForNotional(notionalUsd, mark, market.lotSize);
  if (!(size * mark >= market.minOrderUsd)) throw new Error(`venue: ${asset} lot of $${notionalUsd} is under the venue's minimum`);
  const bound = priceOnTick(mark * (side === 'LONG' ? 1 + ENTRY_BAND : 1 - ENTRY_BAND), market.tickSize, side);
  await submitLimitOrder({ symbol: asset, side, size, price: bound, tif: 'IOC', reduceOnly: false, orderId, as: actor });
  const fill = await settledFill(actor.account, orderId);
  if (!(fill.size > 0)) throw new Error(`venue: ${asset} ${side} order ${orderId} did not fill`);
  return {
    asset, side, entryPrice: fill.price, size: fill.size, notionalUsd: fill.size * fill.price, leverage: 1,
    openedAt: now, openFeeUsd: fill.feeUsd, slippageOpenUsd: 0,
  };
}

/** A lot's share of the subaccount's funding payments on its coin while it was open. */
export async function lotFundingUsd(account: string, pos: Pick<SimulatedPosition, 'asset' | 'size' | 'openedAt'>, now: number, deps = { getFundingHistory }): Promise<number> {
  const payments = await patiently(() => deps.getFundingHistory(account, 500), DEPS);
  return payments
    .filter((p) => p.symbol === pos.asset && p.atMs > pos.openedAt && p.atMs <= now && p.positionSize > 0)
    .reduce((s, p) => s + p.payoutUsd * Math.min(1, pos.size / p.positionSize), 0);
}

/** The result of closing a lot at `fill`, with its funding. */
export function closeResult(pos: SimulatedPosition, fill: { size: number; price: number; feeUsd: number }, fundingUsd: number, now: number): SimulatedCloseResult {
  const grossPnlUsd = (fill.price - pos.entryPrice) * fill.size * (pos.side === 'LONG' ? 1 : -1);
  return {
    asset: pos.asset, side: pos.side, entryPrice: pos.entryPrice, exitPrice: fill.price, notionalUsd: pos.notionalUsd, size: fill.size,
    holdSeconds: Math.round(Math.max(0, now - pos.openedAt) / 1000), grossPnlUsd,
    openFeeUsd: pos.openFeeUsd, closeFeeUsd: fill.feeUsd, slippageUsd: 0, fundingUsd,
    realizedPnlUsd: grossPnlUsd - pos.openFeeUsd - fill.feeUsd + fundingUsd,
  };
}

/**
 * Close one lot with a reduce-only market order whose id is fixed by the lot. A close an earlier tick already
 * sent is not sent again: its fill is read instead.
 */
export async function venueCloseLot(portfolioId: number, pos: SimulatedPosition, lotOrderId: string, now: number, deps: VenueDeps = DEPS): Promise<SimulatedCloseResult> {
  const actor = bookActor(portfolioId);
  const closeId = closeOrderIdOf(lotOrderId);
  if (!(await findOrder(actor.account, closeId, deps))) {
    await submitMarketOrder({ symbol: pos.asset, side: pos.side === 'LONG' ? 'SHORT' : 'LONG', size: pos.size, reduceOnly: true, orderId: closeId, as: actor });
  }
  const fill = await settledFill(actor.account, closeId, deps);
  if (!(fill.size > 0)) throw new Error(`venue: close of ${pos.asset} lot ${lotOrderId} did not fill`);
  return closeResult(pos, fill, await lotFundingUsd(actor.account, pos, now), now);
}

export interface VenueLot { orderId: string; position: SimulatedPosition }
/** Close reason of a lot the venue closed without an order of ours. */
export const VENUE_SETTLED = 'venue-settlement';
const signed = (side: Side, size: number) => (side === 'LONG' ? 1 : -1) * size;

/**
 * Hold the rows and the venue to the same position, before a book trades:
 *   • a lot whose close already filled on the venue (a tick that failed after sending it) comes back closed,
 *     with its fill, for the book to settle;
 *   • a lot the venue closed itself (a settlement that deleverages the side in profit, no order of ours) comes
 *     back closed with reason VENUE_SETTLED, oldest lots first, at the venue's own closing fills;
 *   • exposure the venue holds beyond the rows' lots (an open whose fill was never recorded) is flattened
 *     with a reduce-only market order, since no row owns it.
 */
export async function reconcileVenueBook(portfolioId: number, lots: readonly VenueLot[], now: number, deps: VenueDeps = DEPS): Promise<{ closed: Array<{ lot: VenueLot; result: SimulatedCloseResult; reason?: string }>; flattened: string[] }> {
  const actor = bookActor(portfolioId);
  const closed: Array<{ lot: VenueLot; result: SimulatedCloseResult; reason?: string }> = [];
  // One funding read for every lot closed here.
  let payments: ReturnType<typeof getFundingHistory> | null = null;
  const funding = { getFundingHistory: (a: string, n?: number) => (payments ??= getFundingHistory(a, n)) };
  // One read of the account's orders for every lot (a read per lot hit the venue's rate limit), and its fills only
  // when a close is found.
  const orders = lots.length ? await patiently(() => deps.getOrderHistory(actor.account, 200), deps) : [];
  const byId = new Map(orders.map((o) => [o.clientOrderId, o]));
  let fills: VenueFill[] | null = null;
  for (const lot of lots) {
    const cid = clientOrderId(closeOrderIdOf(lot.orderId));
    const order = byId.get(cid);
    if (!order || !FINISHED.has(order.status) || !(order.filledSize > 0)) continue;
    fills ??= await patiently(() => deps.getFills(actor.account, 200), deps);
    const mine = fills.filter((f) => f.clientOrderId === cid);
    const size = mine.reduce((s, f) => s + f.size, 0);
    if (!(size > 0) || Math.abs(size - order.filledSize) > 1e-9 * Math.max(1, size)) continue;
    const fill = { size, price: mine.reduce((s, f) => s + f.size * f.price, 0) / size, feeUsd: mine.reduce((s, f) => s + f.feeUsd, 0) };
    closed.push({ lot, result: closeResult(lot.position, fill, await lotFundingUsd(actor.account, lot.position, now, funding), now) });
  }
  const stillOpen = () => lots.filter((l) => !closed.some((c) => c.lot.orderId === l.orderId));
  const positions = await patiently(() => getPositions(actor.account), deps);
  for (const asset of new Set(stillOpen().map((l) => l.position.asset))) {
    const mine = stillOpen().filter((l) => l.position.asset === asset).sort((a, b) => a.position.openedAt - b.position.openedAt);
    const rowsSigned = mine.reduce((s, l) => s + signed(l.position.side, l.position.size), 0);
    const p = positions.find((x) => x.symbol === asset);
    const dir = Math.sign(rowsSigned);
    let missing = Math.abs(rowsSigned) - Math.max(0, dir * (p ? signed(p.side, p.size) : 0));
    if (dir === 0 || missing <= 1e-12) continue; // the usual case: no market read
    const { lotSize } = await getMarket(asset);
    if (missing < lotSize) continue;
    // The venue's closing fills not from an order of ours, newest first: a reconciliation each tick has assigned
    // every older one.
    fills ??= await patiently(() => deps.getFills(actor.account, 200), deps);
    const closing = dir > 0 ? 'close_long' : 'close_short';
    const theirs: VenueFill[] = [];
    for (const f of [...fills].sort((a, b) => b.atMs - a.atMs)) {
      if (theirs.reduce((s, x) => s + x.size, 0) >= missing - lotSize / 2) break;
      if (!f.clientOrderId && f.symbol === asset && f.side === closing) theirs.push(f);
    }
    const size = theirs.reduce((s, f) => s + f.size, 0);
    // ponytail: no such fill in the newest 200 (only if ticks stopped for that long) closes at the mark; the book's
    // value is the venue's equity either way, only the rows' split of it is then approximate.
    const at = size > 0 ? Math.max(...theirs.map((f) => f.atMs)) : now;
    const price = size > 0 ? theirs.reduce((s, f) => s + f.size * f.price, 0) / size : await getMarkPrice(asset);
    const feePerUnit = size > 0 ? theirs.reduce((s, f) => s + f.feeUsd, 0) / size : 0;
    for (const lot of mine) {
      if (missing < lotSize / 2) break;
      if (signed(lot.position.side, 1) !== dir) continue;
      missing -= lot.position.size;
      const fill = { size: lot.position.size, price, feeUsd: feePerUnit * lot.position.size };
      closed.push({ lot, result: closeResult(lot.position, fill, await lotFundingUsd(actor.account, lot.position, at, funding), at), reason: VENUE_SETTLED });
    }
  }
  const open = stillOpen();
  const flattened: string[] = [];
  for (const p of positions) {
    const rows = open.filter((l) => l.position.asset === p.symbol);
    const rowsSigned = rows.reduce((s, l) => s + signed(l.position.side, l.position.size), 0);
    const venueSigned = signed(p.side, p.size);
    const excess = venueSigned - rowsSigned;
    const market = await getMarket(p.symbol);
    // Only exposure in the same direction as the venue's, beyond the rows', is unowned.
    if (Math.sign(excess) !== Math.sign(venueSigned) || Math.abs(excess) < market.lotSize) continue;
    const size = Number(Math.min(Math.abs(excess), p.size).toFixed(Math.max(0, Math.ceil(-Math.log10(market.lotSize)))));
    await submitMarketOrder({ symbol: p.symbol, side: p.side === 'LONG' ? 'SHORT' : 'LONG', size, reduceOnly: true, orderId: `reconcile_${portfolioId}_${p.symbol}_${Math.floor(now / 1000)}`, as: actor });
    flattened.push(`${p.symbol} ${p.side} ${size}`);
  }
  return { closed, flattened };
}

/** The book's trading value from the venue: start + carried + (subaccount equity − its capital). */
export async function venueBookValueUsd(portfolioId: number, startUsd: number, carriedUsd: number): Promise<number> {
  const { equityUsd } = await getAccount(bookActor(portfolioId).account);
  if (!(equityUsd > 0)) throw new Error(`venue: book ${portfolioId}'s subaccount holds nothing; fund it first`);
  return startUsd + carriedUsd + (equityUsd - VENUE_BOOK_CAPITAL_USD);
}

// ── Resting entries (the lead and proven books) ──────────────────────

/** Rest a post-only limit order at `price` for `notionalUsd`; the venue refuses it rather than let it take. */
export async function venuePlaceEntry(portfolioId: number, asset: string, side: Side, notionalUsd: number, price: number, orderId: string): Promise<void> {
  if (perpNetwork() !== 'testnet') throw new Error('venue: paper books trade the test network only');
  const market = await getMarket(asset);
  const size = sizeForNotional(notionalUsd, price, market.lotSize);
  if (!(size * price >= market.minOrderUsd)) throw new Error(`venue: ${asset} entry of $${notionalUsd} is under the venue's minimum`);
  await submitLimitOrder({ symbol: asset, side, size, price: priceOnTick(price, market.tickSize, side), tif: 'ALO', reduceOnly: false, orderId, as: bookActor(portfolioId) });
}

/**
 * A resting entry's state on the venue. Once it has expired, the rest is cancelled and what filled (if anything)
 * comes back as the position.
 */
export async function venueEntryState(
  portfolioId: number, asset: string, side: Side, orderId: string, expired: boolean, now: number, deps: VenueDeps = DEPS,
): Promise<{ state: 'resting' } | { state: 'gone' } | { state: 'filled'; position: SimulatedPosition }> {
  const actor = bookActor(portfolioId);
  let order = await findOrder(actor.account, orderId, deps);
  if (!order) return { state: expired ? 'gone' : 'resting' };
  if (!FINISHED.has(order.status) && !expired) return { state: 'resting' };
  if (!FINISHED.has(order.status)) {
    await cancelOrder({ symbol: asset, orderId, as: actor }).catch(() => undefined);
    order = (await findOrder(actor.account, orderId, deps)) ?? order;
  }
  if (!(order.filledSize > 0)) return { state: 'gone' };
  const fill = await fillsOf(actor.account, orderId, order.filledSize, deps);
  if (!fill) return { state: 'resting' };
  return {
    state: 'filled',
    position: { asset, side, entryPrice: fill.price, size: fill.size, notionalUsd: fill.size * fill.price, leverage: 1, openedAt: now, openFeeUsd: fill.feeUsd, slippageOpenUsd: 0 },
  };
}

// ── The signal books (PaperTrader -3, PaperGated -4) ─────────────────

/**
 * Open on the venue when the book trades there, else simulate: the position has the same shape either way.
 * The signal books decide when exactly as before (their resting entry and target fire on their trade-through
 * rule); on the venue the order then goes out as a real market order, at the venue's fill and taker fee.
 */
export async function openOnVenueOrSimulate(
  portfolioId: number, args: { asset: string; side: Side; notionalUsd: number; orderId: string; now: number }, simulate: () => SimulatedPosition,
): Promise<SimulatedPosition> {
  if (!onVenue(portfolioId)) return simulate();
  return { ...(await venueOpenLot(portfolioId, args.asset, args.side, args.notionalUsd, args.orderId, args.now)), venue: true };
}

/** Close a venue position with a venue order (under its own close id), a simulated one by simulation. */
export async function closeOnVenueOrSimulate(
  portfolioId: number, pos: SimulatedPosition, orderId: string | undefined, now: number, simulate: () => SimulatedCloseResult,
): Promise<SimulatedCloseResult> {
  if (!pos.venue) return simulate();
  if (!orderId) throw new Error('venue: a venue position needs its order id to close');
  return venueCloseLot(portfolioId, pos, orderId, now);
}

/** Flatten venue exposure no held position owns (an open whose fill was never recorded). */
export async function flattenVenueOrphans(portfolioId: number, held: readonly VenueLot[], now: number): Promise<string[]> {
  if (!onVenue(portfolioId)) return [];
  return (await reconcileVenueBook(portfolioId, held, now)).flattened;
}
