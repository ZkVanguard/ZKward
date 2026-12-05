'use client';

/**
 * The dashboard's paper tab: the paper result first (every book together, then each book that traded with its
 * money and win rate), then every book in the table. PaperTrader's own detail (its NAV, chart and trades) is on
 * /paper: shown here, one book that opens only proven signals read as the result of them all.
 */
import { useTranslations } from 'next-intl';
import { Beaker } from 'lucide-react';
import { PaperBooksTable, PaperResult } from '@/components/dashboard/PaperBooksTable';

export function PaperPoolPanel() {
  const t = useTranslations('paperBooks');
  return (
    <div className="space-y-4 sm:space-y-6">
      <div className="flex items-start gap-3 p-4 rounded-2xl bg-ios-blue/8 border border-ios-blue/15">
        <Beaker className="w-5 h-5 text-ios-blue flex-shrink-0 mt-0.5" />
        <div>
          <div className="font-semibold text-label-primary text-callout">{t('pageTitle')}</div>
          <div className="text-sm text-label-secondary mt-1">{t('pageSubtitle')}</div>
        </div>
      </div>
      <PaperResult />
      <PaperBooksTable />
      <div className="text-center text-sm">
        <a href="/paper" className="text-ios-blue hover:underline">{t('fullView')}</a>
      </div>
    </div>
  );
}
