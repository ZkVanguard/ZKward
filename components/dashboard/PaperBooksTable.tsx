'use client';

/**
 * Every paper book in one table, from its rows: running or off, closed trades
 * over 30 days with their win rate and average trade (per coin where a book
 * traded more than one), open positions at their mark, and the assumed
 * interest kept apart from the trading result. Shown on the paper page and the
 * dashboard's paper panel, so the books that hold money are visible, not only
 * the signal book.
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

/** Closed trades of several books (or coins) as one record: the average trade weighted by trades. */
export function combinedClosed(xs: ReadonlyArray<{ trades: number; wins: number; realizedUsd: number; avgBp: number }>) {
  const trades = xs.reduce((s, x) => s + x.trades, 0);
  return {
    trades,
    wins: xs.reduce((s, x) => s + x.wins, 0),
    realizedUsd: xs.reduce((s, x) => s + x.realizedUsd, 0),
    avgBp: trades ? xs.reduce((s, x) => s + x.avgBp * x.trades, 0) / trades : 0,
  };
}

/** Trades, win rate, average trade and booked money: the four cells every closed record shows together. */
function ClosedCells({ c }: { c: { trades: number; wins: number; realizedUsd: number; avgBp: number } }) {
  const none = <span className="text-label-tertiary">—</span>;
  return (
    <>
      <td className="py-2 pr-3 text-right whitespace-nowrap">{c.trades}</td>
      <td className="py-2 pr-3 text-right whitespace-nowrap">{c.trades ? `${Math.round((100 * c.wins) / c.trades)}%` : none}</td>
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
  const tradingTotal = books.reduce((s, b) => s + tradingResultUsd(b), 0);
  const interestTotal = books.reduce((s, b) => s + (b.interestUsd ?? 0), 0);
  const openTotal = books.reduce((s, b) => s + b.open.openPnlUsd, 0);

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
              <ClosedCells c={combinedClosed(books.map((b) => b.closed))} />
              <td className={`py-2 pr-3 text-right whitespace-nowrap ${tone(openTotal)}`}>{usd(openTotal)}</td>
              <td className="py-2 pr-3 text-right whitespace-nowrap text-label-secondary">{usd(interestTotal)}</td>
              <td className={`py-2 text-right whitespace-nowrap ${tone(tradingTotal)}`}>{usd(tradingTotal)}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p className="text-xs text-label-secondary mt-3">{t('readNote')}</p>
      <p className="text-xs text-label-tertiary mt-2">{t('note')}</p>
    </section>
  );
}
