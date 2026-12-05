'use client';

/**
 * Every paper book from its rows, for the paper page, the dashboard's paper
 * panel and Platform › Risk: PaperResult leads with the result of all books and
 * each book that traded; PaperBooksTable lists every book, running or off, with
 * its closed trades over 30 days (win rate and average trade, per coin where it
 * traded more than one), open positions at their mark, and the assumed interest
 * kept apart from the trading result.
 */
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { paperBooksQuery } from '@/lib/hooks/paper-status-query';
import { SkeletonBox } from '@/components/dashboard/community-pool/Skeletons';
import type { PaperBookSummary } from '@/lib/types/paper-books';

interface BooksResp {
  windowHours: number;
  books: PaperBookSummary[];
}

// Isolated left to right, so a right-to-left page does not move the sign to the far end ("$4,761−").
const ltr = (s: string) => `⁦${s}⁩`;
// Rounded first, so a loss under 50 cents reads $0, not −$0.
const usd = (n: number) => {
  const r = Math.round(n);
  return ltr(`${r < 0 ? '−' : ''}${Math.abs(r).toLocaleString(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })}`);
};
const bp = (n: number) => {
  const r = Math.round(n);
  return ltr(`${r > 0 ? '+' : r < 0 ? '−' : ''}${Math.abs(r).toLocaleString()} bp`);
};
const tone = (n: number) => (n > 0.5 ? 'text-green-700' : n < -0.5 ? 'text-red-700' : 'text-label-secondary');

/** Trading result: what closed plus what is open at its mark. Interest is never part of it. */
export function tradingResultUsd(b: Pick<PaperBookSummary, 'closed' | 'open'>): number {
  return b.closed.realizedUsd + b.open.openPnlUsd;
}

/**
 * All books together, in money only: a win rate or an average trade across unlike strategies (a floor book's
 * planned lot sales beside a short book's trades) describes none of them.
 */
export function allBooksTotals(books: readonly PaperBookSummary[]) {
  const sum = (f: (b: PaperBookSummary) => number) => books.reduce((s, b) => s + f(b), 0);
  return {
    trades: sum((b) => b.closed.trades),
    bookedUsd: sum((b) => b.closed.realizedUsd),
    openUsd: sum((b) => b.open.openPnlUsd),
    interestUsd: sum((b) => b.interestUsd ?? 0),
    resultUsd: sum(tradingResultUsd),
  };
}

/** The books with a result to show (a closed trade or an open position): running books first, then by result. */
export function booksWithResults(books: readonly PaperBookSummary[]): PaperBookSummary[] {
  return books
    .filter((b) => b.closed.trades > 0 || b.open.positions > 0)
    .sort((a, b) => Number(b.running) - Number(a.running) || tradingResultUsd(b) - tradingResultUsd(a));
}

const plusUsd = (n: number) => (Math.round(n) > 0 ? ltr(`+${usd(n)}`) : usd(n));
const winRate = (c: { trades: number; wins: number }) => `${Math.round((100 * c.wins) / c.trades)}%`;

/**
 * The paper result first: every book's trading result over the window together, then each book that traded with
 * its money and win rate. Stopped books stay listed, after the running ones.
 */
export function PaperResult() {
  const t = useTranslations('paperBooks');
  const { data, isLoading, error } = useQuery(paperBooksQuery<BooksResp>());

  if (isLoading && !data) return <SkeletonBox className="h-44 rounded-2xl" />;
  if (!data) {
    return (
      <div className="p-4 rounded-2xl bg-white border border-black/5 text-sm text-red-700">
        {t('error', { error: error instanceof Error ? error.message : 'unknown' })}
      </div>
    );
  }
  const total = allBooksTotals(data.books);
  const books = booksWithResults(data.books);

  return (
    <section className="p-4 sm:p-5 rounded-2xl bg-white border border-black/5" aria-labelledby="paper-result-title">
      <h2 id="paper-result-title" className="text-caption-1 uppercase tracking-wide font-medium text-label-tertiary">{t('resultTitle')}</h2>
      <div className={`mt-1 text-3xl sm:text-4xl font-semibold tabular-nums ${tone(total.resultUsd)}`}>{plusUsd(total.resultUsd)}</div>
      <p className="text-sm text-label-secondary mt-1">
        {t('resultParts', { booked: plusUsd(total.bookedUsd), open: plusUsd(total.openUsd), interest: plusUsd(total.interestUsd) })}
      </p>
      {books.length > 0 && (
        <ul className="mt-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {books.map((b) => (
            <li key={b.portfolioId} className={`p-3 rounded-xl border border-black/5 ${b.running ? 'bg-system-bg-secondary' : 'opacity-75'}`}>
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-medium text-label-primary">{b.name}</span>
                <span className={`font-semibold tabular-nums ${tone(tradingResultUsd(b))}`}>{plusUsd(tradingResultUsd(b))}</span>
              </div>
              <div className="text-xs mt-0.5">
                <span className={b.running ? 'text-green-700 font-medium' : 'text-label-tertiary'}>{b.running ? t('running') : t('off')}</span>
                {b.venue && <span className="text-label-tertiary"> · {t('onVenue')}</span>}
              </div>
              <div className="text-xs text-label-secondary mt-1 tabular-nums">
                {b.closed.trades
                  ? t('bookLine', { won: winRate(b.closed), avg: bp(b.closed.avgBp), trades: b.closed.trades })
                  : t('openOnly', { positions: b.open.positions })}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Trades, win rate, average trade and booked money: the four cells every closed record shows together. */
function ClosedCells({ c }: { c: { trades: number; wins: number; realizedUsd: number; avgBp: number } }) {
  const none = <span className="text-label-tertiary">—</span>;
  return (
    <>
      <td className="py-2 pr-3 text-right whitespace-nowrap">{c.trades}</td>
      <td className="py-2 pr-3 text-right whitespace-nowrap">{c.trades ? winRate(c) : none}</td>
      <td className={`py-2 pr-3 text-right whitespace-nowrap ${c.trades ? tone(c.avgBp) : ''}`}>{c.trades ? bp(c.avgBp) : none}</td>
      <td className={`py-2 pr-3 text-right whitespace-nowrap ${tone(c.realizedUsd)}`}>{c.trades ? usd(c.realizedUsd) : none}</td>
    </>
  );
}

export function PaperBooksTable() {
  const t = useTranslations('paperBooks');
  const { data, isLoading, error } = useQuery(paperBooksQuery<BooksResp>());

  if (isLoading && !data) return <SkeletonBox className="h-72 rounded-2xl" />;
  if (!data) {
    return (
      <div className="p-4 rounded-2xl bg-white border border-black/5 text-sm text-red-700">
        {t('error', { error: error instanceof Error ? error.message : 'unknown' })}
      </div>
    );
  }

  const books = data.books;
  const total = allBooksTotals(books);

  return (
    <section className="p-4 sm:p-5 rounded-2xl bg-white border border-black/5" aria-labelledby="paper-books-title">
      <h2 id="paper-books-title" className="text-callout font-semibold text-label-primary">{t('title')}</h2>
      <p className="text-sm text-label-secondary mt-1">{t('subtitle')}</p>
      <div className="mt-4 overflow-x-auto">
        <table className="w-full min-w-[860px] text-sm tabular-nums">
          <thead>
            <tr className="text-left text-caption-1 uppercase tracking-wide text-label-tertiary">
              <th className="py-2 pr-3 font-medium whitespace-nowrap min-w-[220px]">{t('book')}</th>
              <th className="py-2 pr-3 font-medium whitespace-nowrap">{t('status')}</th>
              <th className="py-2 pr-3 font-medium text-right whitespace-nowrap">{t('trades')}</th>
              <th className="py-2 pr-3 font-medium text-right whitespace-nowrap">{t('won')}</th>
              <th className="py-2 pr-3 font-medium text-right whitespace-nowrap">{t('avgTrade')}</th>
              <th className="py-2 pr-3 font-medium text-right whitespace-nowrap">{t('booked')}</th>
              <th className="py-2 pr-3 font-medium text-right whitespace-nowrap">{t('open')}</th>
              <th className="py-2 pr-3 font-medium text-right whitespace-nowrap">{t('interest')}</th>
              <th className="py-2 font-medium text-right whitespace-nowrap">{t('result')}</th>
            </tr>
          </thead>
          <tbody>
            {books.map((b) => {
              const result = tradingResultUsd(b);
              const reading = `reading.b${-b.portfolioId}`;
              // An answer cached before the per-coin split existed has none.
              const coins = b.closed.byAsset ?? [];
              return [
                <tr key={b.portfolioId} className="border-t border-black/5 align-top">
                  <td className="py-2 pr-3">
                    <div className="font-medium text-label-primary">{b.name}</div>
                    <div className="text-xs text-label-tertiary">{t(`tests.b${-b.portfolioId}`)}</div>
                    {t.has(reading) && <div className="text-xs text-label-secondary mt-1">{t(reading)}</div>}
                  </td>
                  <td className="py-2 pr-3 whitespace-nowrap">
                    <span className={b.running ? 'text-green-700 font-medium' : 'text-label-tertiary'}>{b.running ? t('running') : t('off')}</span>
                    {b.venue && <div className="text-xs text-label-tertiary">{t('onVenue')}</div>}
                  </td>
                  <ClosedCells c={b.closed} />
                  <td className="py-2 pr-3 text-right whitespace-nowrap">
                    {b.open.positions ? (
                      <>
                        <div className={tone(b.open.openPnlUsd)}>{usd(b.open.openPnlUsd)}</div>
                        <div className="text-xs text-label-tertiary">{t('openOn', { notional: usd(b.open.notionalUsd) })}</div>
                      </>
                    ) : (
                      <span className="text-label-tertiary">—</span>
                    )}
                  </td>
                  <td className="py-2 pr-3 text-right whitespace-nowrap text-label-secondary">{b.interestUsd !== undefined ? usd(b.interestUsd) : '—'}</td>
                  <td className={`py-2 text-right whitespace-nowrap font-semibold ${tone(result)}`}>{usd(result)}</td>
                </tr>,
                // A book that traded more than one coin shows each, since one coin can carry the whole result.
                ...(coins.length > 1
                  ? coins.map((c) => (
                      <tr key={`${b.portfolioId}-${c.asset}`} className="text-xs text-label-secondary">
                        <td className="py-2 pe-3 ps-4">{c.asset}</td>
                        <td />
                        <ClosedCells c={c} />
                        <td colSpan={3} />
                      </tr>
                    ))
                  : []),
              ];
            })}
            <tr className="border-t-2 border-black/10 font-semibold">
              <td className="py-2 pr-3 text-label-primary" colSpan={2}>{t('total')}</td>
              <td className="py-2 pr-3 text-right whitespace-nowrap">{total.trades}</td>
              <td colSpan={2} />
              <td className={`py-2 pr-3 text-right whitespace-nowrap ${tone(total.bookedUsd)}`}>{usd(total.bookedUsd)}</td>
              <td className={`py-2 pr-3 text-right whitespace-nowrap ${tone(total.openUsd)}`}>{usd(total.openUsd)}</td>
              <td className="py-2 pr-3 text-right whitespace-nowrap text-label-secondary">{usd(total.interestUsd)}</td>
              <td className={`py-2 text-right whitespace-nowrap ${tone(total.resultUsd)}`}>{usd(total.resultUsd)}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p className="text-xs text-label-secondary mt-3">{t('readNote')}</p>
      <p className="text-xs text-label-tertiary mt-2">{t('note')}</p>
    </section>
  );
}
