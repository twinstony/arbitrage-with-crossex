/**
 * 组合复盘 tab（issue #14）。六大区块：总览 / 月度表 / 收益归因 / 债务影响 /
 * 重开比较 / 数据与校准。数字全部来自 `/api/review`（服务端单一实现，
 * web 只做展示变换，遵守 ADR-0001）；数据缺口显示原因与"—"，绝不以 0 伪装。
 */
import { useState, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Scale, TrendingDown } from 'lucide-react';
import { deleteReviewFlow, putReviewFlow, putReviewMonth, putReviewRef, qk, useReview } from '../api/queries';
import type {
  ReviewAttribution,
  ReviewLedgerGroup,
  ReviewMonthRow,
  ReviewQuality,
  ReviewResponse,
  ReviewValuePoint,
} from '../api/types';
import { Chip } from '../components/Chip';
import { QueryError } from '../components/QueryError';
import { TableSkeleton } from '../components/Skeleton';
import { fmtUsd } from '../lib/fmt';

const dash = <span className="text-ink-600">—</span>;
const money = (n: number | null | undefined, dp = 2): ReactNode =>
  typeof n === 'number' && Number.isFinite(n) ? <span className="num text-ink-50">{fmtUsd(n, dp)}</span> : dash;
const signedMoney = (n: number | null | undefined): ReactNode =>
  typeof n === 'number' && Number.isFinite(n) ? (
    <span className={`num ${n > 0 ? 'text-emerald-400' : n < 0 ? 'text-rose-400' : 'text-ink-50'}`}>{n > 0 ? '+' : ''}{fmtUsd(n)}</span>
  ) : dash;
const pctCell = (n: number | null | undefined, short = false): ReactNode =>
  typeof n === 'number' && Number.isFinite(n) ? (
    <span className="num text-ink-50">
      {(n * 100).toFixed(1)}%{short ? <span className="ml-1 text-[10px] text-amber-400">↑短</span> : ''}
    </span>
  ) : dash;

const cell = 'bg-wash/[0.05] px-4 py-2 text-[12px] text-ink-300 group-hover:bg-wash/[0.08]';
const head = 'px-4 pb-2 text-[11px] font-medium uppercase tracking-wide text-ink-500';

function Card({ title, muted, children }: { title: string; muted?: string; children: ReactNode }) {
  return (
    <section className="mt-6 rounded-[8px] border border-ink-700/60 bg-ink-900/40 p-4">
      <h3 className="text-[14px] font-semibold text-ink-50">{title}</h3>
      {muted && <p className="mt-1 text-[12px] text-ink-500">{muted}</p>}
      <div className="mt-3">{children}</div>
    </section>
  );
}

function Tile({ label, value, title }: { label: string; value: ReactNode; title?: string }) {
  return (
    <div className="rounded-[6px] bg-wash/[0.05] px-3 py-2" title={title}>
      <div className="text-[11px] text-ink-500">{label}</div>
      <div className="mt-0.5 text-[14px] font-medium text-ink-50">{value}</div>
    </div>
  );
}

function QualityChip({ quality }: { quality: ReviewQuality }) {
  const { t } = useTranslation();
  const tone = quality === 'real' ? 'info' : quality === 'gap' ? 'red' : 'amber';
  const label = t(`review.quality.${quality}`);
  const title =
    quality === 'real'
      ? t('review.quality.titleReal')
      : quality === 'user'
        ? t('review.quality.titleUser')
        : quality === 'estimate'
          ? t('review.quality.titleEstimate')
          : t('review.quality.titleGap');
  return <Chip sm tone={tone as 'info' | 'red' | 'amber'} title={title}>{label}</Chip>;
}

function SourceTag({ point }: { point: ReviewValuePoint }) {
  const { t } = useTranslation();
  return (
    <span className="inline-flex items-center gap-1">
      {money(point.usd, 2)}
      <Chip sm tone={point.source === 'LIVE' ? 'info' : point.source === 'GAP' ? 'red' : 'amber'} title={point.note ?? ''}>
        {t(`review.source.${point.source}`)}
      </Chip>
    </span>
  );
}

function DegradeList({ items }: { items: string[] }) {
  if (items.length === 0) return null;
  return (
    <ul className="mt-2 space-y-1 text-[12px] text-amber-400/90">
      {items.map((d, i) => (
        <li key={i}>⚠ {d}</li>
      ))}
    </ul>
  );
}

/** 月度表的一行。 */
function MonthRow({ row }: { row: ReviewMonthRow }) {
  return (
    <tr className="group">
      <td className={cell}>
        <span className="num text-ink-50">{row.month}</span>
        {row.isCurrent && <Chip sm tone="info" className="ml-2">MTD</Chip>}
      </td>
      <td className={cell}><SourceTag point={row.v0} /></td>
      <td className={cell}><SourceTag point={row.v1} /></td>
      <td className={`${cell} text-right`}>{money(row.depositsUsd)}</td>
      <td className={`${cell} text-right`}>{money(row.withdrawalsUsd)}</td>
      <td className={`${cell} text-right`}>{money(row.internalUsd)}</td>
      <td className={`${cell} text-right`}>{signedMoney(row.netPnl)}</td>
      <td className={`${cell} text-right`}>{signedMoney(row.realizedNetPnl)}</td>
      <td className={`${cell} text-right`}>{pctCell(row.dietz?.annualized, row.dietz?.shortPeriod)}</td>
      <td className={`${cell} text-right`}>{pctCell(row.strategyDietz?.annualized, row.strategyDietz?.shortPeriod)}</td>
      <td className={`${cell} text-right`}>
        {row.ref ? (
          <span className="inline-flex flex-col items-end text-[11px] leading-tight">
            <span className="num">{signedMoney(row.ref.pageUsd)}</span>
            <span className="num">{signedMoney(row.ref.sumUsd)}</span>
            <span className="num text-amber-400/90">{signedMoney(row.ref.diffUsd)}</span>
          </span>
        ) : dash}
      </td>
      <td className={cell}><QualityChip quality={row.quality} /></td>
    </tr>
  );
}

/** 归因窗口的账本分组行。 */
function LedgerGroupRows({ groups }: { groups: ReviewLedgerGroup[] }) {
  const { t } = useTranslation();
  return (
    <>
      {groups.map((g) => (
        <div key={g.type} className="mt-2 rounded-[6px] bg-wash/[0.04] px-3 py-2">
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-[12px] text-ink-100">
              {g.label ?? t('review.attribution.unattributed')}
              {/* 认不出的 statementType 原样可见（不猜）。 */}
              <span className="num ml-2 text-[11px] text-ink-500">{g.type}</span>
            </span>
            <span className="num text-[12px] text-ink-50">{g.usd === null ? '—' : fmtUsd(g.usd)}</span>
          </div>
          <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-ink-500">
            {g.items.map((item) => (
              <span key={item.coin} className="num">
                {item.coin}: {item.change.toFixed(6)} ×{item.count}
                {item.usd !== null ? ` (${fmtUsd(item.usd)})` : ''}
              </span>
            ))}
          </div>
        </div>
      ))}
    </>
  );
}

function AttributionView({ attr, windowLabel }: { attr: ReviewAttribution; windowLabel: string }) {
  const { t } = useTranslation();
  return (
    <div>
      <div className="flex items-baseline justify-between">
        <span className="text-[12px] font-medium text-ink-200">{windowLabel}</span>
        <span className="text-[11px] text-ink-500">
          {new Date(attr.fromMs).toISOString().slice(0, 10)} → {new Date(attr.toMs).toISOString().slice(0, 10)}
        </span>
      </div>
      {attr.ledgerCapped && <p className="mt-1 text-[12px] text-amber-400/90">⚠ {t('review.attribution.ledgerCapped')}</p>}
      <p className="mt-1 text-[11px] text-ink-500">{t('review.attribution.notMixable')}</p>
      <LedgerGroupRows groups={attr.groups} />
      {attr.boros && (
        <div className="mt-2 rounded-[6px] bg-wash/[0.04] px-3 py-2 text-[12px]">
          <span className="text-ink-100">{t('review.attribution.boros')}</span>
          <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-ink-500">
            <span className="num">{t('review.attribution.settleUsd')}: <span className="text-ink-100">{fmtUsd(attr.boros.settleUsd)}</span>{t('review.attribution.settleFeeUsd')} {fmtUsd(attr.boros.settleFeeUsd)}</span>
            <span className="num">{t('review.attribution.tradePnlUsd')}: <span className="text-ink-100">{fmtUsd(attr.boros.tradePnlUsd)}</span>{t('review.attribution.tradeFeeUsd')} {fmtUsd(attr.boros.tradeFeeUsd)}</span>
            {attr.boros.rebateUsd !== 0 && <span className="num">{t('review.attribution.rebateUsd')}: +{fmtUsd(attr.boros.rebateUsd)}</span>}
          </div>
        </div>
      )}
      {attr.perp && attr.perp.closedCount > 0 && (
        <div className="mt-2 rounded-[6px] bg-wash/[0.04] px-3 py-2 text-[12px]">
          <span className="text-ink-100">{t('review.attribution.perp')} ×{attr.perp.closedCount}</span>
          <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-ink-500">
            <span className="num">{t('review.attribution.closedPnlUsd')}: <span className="text-ink-100">{fmtUsd(attr.perp.closedPnlUsd)}</span></span>
            <span className="num">{t('review.attribution.closedFundingUsd')}: {fmtUsd(attr.perp.closedFundingUsd)}</span>
            <span className="num">{t('review.attribution.closedFeesUsd')}: {fmtUsd(attr.perp.closedFeesUsd)}</span>
          </div>
        </div>
      )}
      <DegradeList items={attr.degrade} />
    </div>
  );
}

/** 数据与校准：月末快照 / 资金流 / 日历参考 / 审计。 */
function Calibration({ data }: { data: ReviewResponse }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [monthForm, setMonthForm] = useState({ month: '', endEquityUsd: '', endBorrowUsd: '', precisionUsd: '', note: '' });
  const [flowForm, setFlowForm] = useState({ kind: 'DEPOSIT', at: '', amountUsd: '', note: '' });
  const [refForm, setRefForm] = useState({ month: '', pageUsd: '', sumUsd: '' });
  const [saved, setSaved] = useState('');

  const invalidate = () => void qc.invalidateQueries({ queryKey: qk.review });
  const saveMonth = useMutation({
    mutationFn: () =>
      putReviewMonth({
        month: monthForm.month,
        endEquityUsd: monthForm.endEquityUsd === '' ? null : Number(monthForm.endEquityUsd),
        endBorrowUsd: monthForm.endBorrowUsd === '' ? null : Number(monthForm.endBorrowUsd),
        source: 'USER',
        precisionUsd: monthForm.precisionUsd === '' ? null : Number(monthForm.precisionUsd),
        note: monthForm.note === '' ? undefined : monthForm.note,
      }),
    onSuccess: () => {
      setSaved('month');
      invalidate();
    },
  });
  const saveFlow = useMutation({
    mutationFn: () =>
      putReviewFlow({
        kind: flowForm.kind as 'DEPOSIT' | 'WITHDRAW' | 'INTERNAL',
        atMs: Date.parse(flowForm.at),
        amountUsd: Number(flowForm.amountUsd),
        note: flowForm.note === '' ? undefined : flowForm.note,
      }),
    onSuccess: () => {
      setSaved('flow');
      invalidate();
    },
  });
  const removeFlow = useMutation({ mutationFn: (id: string) => deleteReviewFlow(id), onSuccess: invalidate });
  void removeFlow;
  const saveRef = useMutation({
    mutationFn: () =>
      putReviewRef({
        month: refForm.month,
        pageUsd: refForm.pageUsd === '' ? null : Number(refForm.pageUsd),
        sumUsd: refForm.sumUsd === '' ? null : Number(refForm.sumUsd),
      }),
    onSuccess: () => {
      setSaved('ref');
      invalidate();
    },
  });

  const input = 'w-28 rounded-[4px] border border-ink-700 bg-ink-950 px-2 py-1 text-[12px] text-ink-50';
  const label = 'text-[11px] text-ink-500';
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <div>
        <h4 className="text-[12px] font-medium text-ink-200">{t('review.calibration.monthForm')}</h4>
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <label className={label}>{t('review.calibration.monthPlaceholder')}
            <input className={`${input} block w-24`} placeholder="2026-12" value={monthForm.month} onChange={(e) => setMonthForm({ ...monthForm, month: e.target.value })} />
          </label>
          <label className={label}>{t('review.calibration.endEquity')}
            <input className={`${input} block`} inputMode="decimal" value={monthForm.endEquityUsd} onChange={(e) => setMonthForm({ ...monthForm, endEquityUsd: e.target.value })} />
          </label>
          <label className={label}>{t('review.calibration.endBorrow')}
            <input className={`${input} block`} inputMode="decimal" value={monthForm.endBorrowUsd} onChange={(e) => setMonthForm({ ...monthForm, endBorrowUsd: e.target.value })} />
          </label>
          <label className={label}>{t('review.calibration.precision')}
            <input className={`${input} block w-20`} inputMode="decimal" value={monthForm.precisionUsd} onChange={(e) => setMonthForm({ ...monthForm, precisionUsd: e.target.value })} />
          </label>
          <label className={label}>{t('review.calibration.noteLabel')}
            <input className={`${input} block w-40`} value={monthForm.note} onChange={(e) => setMonthForm({ ...monthForm, note: e.target.value })} />
          </label>
          <button type="button" className="rounded-[4px] bg-info px-3 py-1 text-[12px] font-semibold text-white" onClick={() => saveMonth.mutate()}>
            {t('review.calibration.save')}
          </button>
          {saved === 'month' && <span className="text-[11px] text-emerald-400">{t('review.calibration.saved')}</span>}
        </div>

        <h4 className="mt-4 text-[12px] font-medium text-ink-200">{t('review.calibration.refTitle')}</h4>
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <label className={label}>{t('review.calibration.monthPlaceholder')}
            <input className={`${input} block w-24`} placeholder="2026-12" value={refForm.month} onChange={(e) => setRefForm({ ...refForm, month: e.target.value })} />
          </label>
          <label className={label}>{t('review.months.refPage')}
            <input className={`${input} block`} inputMode="decimal" value={refForm.pageUsd} onChange={(e) => setRefForm({ ...refForm, pageUsd: e.target.value })} />
          </label>
          <label className={label}>{t('review.months.refSum')}
            <input className={`${input} block`} inputMode="decimal" value={refForm.sumUsd} onChange={(e) => setRefForm({ ...refForm, sumUsd: e.target.value })} />
          </label>
          <button type="button" className="rounded-[4px] bg-info px-3 py-1 text-[12px] font-semibold text-white" onClick={() => saveRef.mutate()}>
            {t('review.calibration.save')}
          </button>
          {saved === 'ref' && <span className="text-[11px] text-emerald-400">{t('review.calibration.saved')}</span>}
        </div>
      </div>

      <div>
        <h4 className="text-[12px] font-medium text-ink-200">{t('review.calibration.flowForm')}</h4>
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <label className={label}>{t('review.calibration.flowKind')}
            <select className={`${input} block w-32`} value={flowForm.kind} onChange={(e) => setFlowForm({ ...flowForm, kind: e.target.value })}>
              <option value="DEPOSIT">{t('review.calibration.kindDeposit')}</option>
              <option value="WITHDRAW">{t('review.calibration.kindWithdraw')}</option>
              <option value="INTERNAL">{t('review.calibration.kindInternal')}</option>
            </select>
          </label>
          <label className={label}>{t('review.calibration.flowAt')}
            <input type="date" className={`${input} block w-36`} value={flowForm.at} onChange={(e) => setFlowForm({ ...flowForm, at: e.target.value })} />
          </label>
          <label className={label}>{t('review.calibration.flowAmount')}
            <input className={`${input} block`} inputMode="decimal" value={flowForm.amountUsd} onChange={(e) => setFlowForm({ ...flowForm, amountUsd: e.target.value })} />
          </label>
          <label className={label}>{t('review.calibration.flowNote')}
            <input className={`${input} block w-40`} value={flowForm.note} onChange={(e) => setFlowForm({ ...flowForm, note: e.target.value })} />
          </label>
          <button type="button" className="rounded-[4px] bg-info px-3 py-1 text-[12px] font-semibold text-white" onClick={() => saveFlow.mutate()}>
            {t('review.calibration.addFlow')}
          </button>
          {saved === 'flow' && <span className="text-[11px] text-emerald-400">{t('review.calibration.saved')}</span>}
        </div>

        <h4 className="mt-4 text-[12px] font-medium text-ink-200">{t('review.calibration.auditTitle')}</h4>
        {data.audit.length === 0 ? (
          <p className="mt-1 text-[12px] text-ink-500">{t('review.calibration.auditEmpty')}</p>
        ) : (
          <ul className="mt-1 max-h-40 space-y-1 overflow-y-auto text-[11px] text-ink-500">
            {data.audit.map((a, i) => (
              <li key={i} className="num">
                {new Date(a.atMs).toLocaleString()} · {a.action}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

export function ReviewPanel() {
  const { t } = useTranslation();
  const { data, isPending, isError, error } = useReview();
  const [window, setWindow] = useState<'mtd' | 'full'>('full');

  if (isPending) return <TableSkeleton rows={10} cols={7} />;
  if (isError && !data) return <QueryError title={t('review.heading')} error={error} />;

  const { months, cumulative, live, debt, reopen, interest, attribution, realized } = data!;
  const reopenLegs = reopen.legs;

  return (
    <section aria-label={t('review.aria')}>
      <h2 className="text-[16px] font-semibold leading-5 text-ink-50">
        {t('review.heading')}
        <span className="ml-3 text-[12px] font-normal normal-case text-ink-500">
          {t('review.headingMuted', { startIso: data!.startIso })}
        </span>
      </h2>

      {/* 1. 总览 */}
      <Card title={t('review.overview.title')}>
        <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
          <Tile label={t('review.overview.netUsd')} value={money(live.netUsd)} />
          <Tile label={t('review.overview.crossexUsd')} value={money(live.crossexUsd)} />
          <Tile label={t('review.overview.borosUsd')} value={money(live.borosUsd)} />
          <Tile label={t('review.overview.walletUsd')} value={money(live.walletUsd)} />
          <Tile label={t('review.overview.borrowUsd')} title={t('review.overview.borrowTitle')} value={money(live.borrowUsd)} />
          <Tile label={t('review.overview.marginUsedUsd')} value={money(live.marginUsedUsd)} />
          <Tile label={t('review.overview.strategyCapitalUsd')} value={money(live.strategyCapitalUsd)} />
          <Tile label={t('review.overview.cumNetUsd')} value={signedMoney(cumulative.netPnl)} />
          <Tile
            label={t('review.overview.cumAnnualized')}
            value={pctCell(cumulative.dietz?.annualized, cumulative.dietz?.shortPeriod)}
          />
          <Tile label={t('review.overview.cumStrategyAnnualized')} value={pctCell(cumulative.strategyDietz?.annualized, cumulative.strategyDietz?.shortPeriod)} />
        </div>
        {live.stale && <p className="mt-2 text-[12px] text-amber-400/90">⚠ {t('review.overview.stale')}</p>}
        <DegradeList items={[...cumulative.degrade, ...live.degraded].filter((d, i, a) => a.indexOf(d) === i)} />
      </Card>

      {/* 2. 月度表 */}
      <Card title={t('review.months.title')} muted={t('review.months.note')}>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[1100px] table-fixed border-separate border-spacing-y-2 text-[13px]">
            <thead>
              <tr className="text-left">
                <th className={head}>{t('review.months.month')}</th>
                <th className={head}>{t('review.months.v0')}</th>
                <th className={head}>{t('review.months.v1')}</th>
                <th className={`${head} text-right`}>{t('review.months.deposits')}</th>
                <th className={`${head} text-right`}>{t('review.months.withdrawals')}</th>
                <th className={`${head} text-right`}>{t('review.months.internal')}</th>
                <th className={`${head} text-right`}>{t('review.months.netPnl')}</th>
                <th className={`${head} text-right`}>{t('review.months.realized')}</th>
                <th className={`${head} text-right`}>{t('review.months.dietz')}</th>
                <th className={`${head} text-right`}>{t('review.months.strategyDietz')}</th>
                <th className={`${head} text-right`}>{t('review.months.refPage')} / {t('review.months.refSum')} / {t('review.months.refDiff')}</th>
                <th className={head}>{t('review.months.quality')}</th>
              </tr>
            </thead>
            <tbody>
              {months.map((row) => (
                <MonthRow key={row.month} row={row} />
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-[11px] text-ink-500">{t('review.months.refNote')}</p>
      </Card>

      {/* 3. 收益归因 */}
      <Card title={t('review.attribution.title')}>
        <div className="flex gap-2">
          {(['mtd', 'full'] as const).map((w) => (
            <button
              key={w}
              type="button"
              onClick={() => setWindow(w)}
              className={`rounded-[4px] px-3 py-1 text-[12px] ${window === w ? 'bg-info font-semibold text-white' : 'bg-wash/[0.08] text-ink-300'}`}
            >
              {t(`review.attribution.window${w === 'mtd' ? 'Mtd' : 'Full'}`)}
            </button>
          ))}
          <span className="ml-auto text-[11px] text-ink-500">
            {t('review.months.realized')}: {signedMoney(window === 'mtd' ? realized.mtd : realized.full)}
          </span>
        </div>
        <div className="mt-2">
          <AttributionView attr={attribution[window]} windowLabel={t(`review.attribution.window${window === 'mtd' ? 'Mtd' : 'Full'}`)} />
        </div>
      </Card>

      {/* 4. 债务影响 */}
      <Card title={t('review.debt.title')}>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[520px] table-fixed border-separate border-spacing-y-1 text-[13px]">
            <thead>
              <tr className="text-left">
                <th className={head}>{t('review.debt.coin')}</th>
                <th className={`${head} text-right`}>{t('review.debt.borrow')}</th>
                <th className={`${head} text-right`}>{t('review.debt.rate')}</th>
                <th className={`${head} text-right`}>{t('review.debt.perDay')}</th>
              </tr>
            </thead>
            <tbody>
              {debt.rows.map((d) => (
                <tr key={`${d.coin}/${d.venue}`} className="group">
                  <td className={cell}><span className="num text-ink-50">{d.coin}</span> · {d.venue}</td>
                  <td className={`${cell} text-right`}>{money(d.borrowUsd)}</td>
                  <td className={`${cell} text-right`}>{pctCell(d.ratePerYear)}</td>
                  <td className={`${cell} text-right`}>{money(d.interestPerDayUsd, 3)}</td>
                </tr>
              ))}
              <tr>
                <td className={cell}>{t('review.debt.total')}</td>
                <td className={`${cell} text-right`}>{money(debt.totalBorrowUsd)}</td>
                <td className={cell} />
                <td className={`${cell} text-right`}>{money(debt.interestPerDayUsd, 3)} <span className="text-[11px] text-ink-500">{t('review.debt.estMonth')} {money(debt.interestPerDayUsd * 30)}</span></td>
              </tr>
            </tbody>
          </table>
        </div>
        <div className="mt-3 flex flex-wrap gap-3 text-[12px]">
          {debt.savings.map((s) => (
            <span key={s.days} className="rounded-[6px] bg-wash/[0.05] px-3 py-2">
              {t(`review.debt.days${s.days === 30 ? 30 : s.days === 90 ? 90 : 365}`)}: <span className="num text-emerald-400">{s.usd === null ? '—' : money(s.usd)}</span>
            </span>
          ))}
        </div>
        <div className="mt-2 flex flex-wrap gap-3 text-[11px] text-ink-500">
          <span className="num">{t('review.debt.last7')}: {interest.last7.usdTotal === null ? '—' : fmtUsd(interest.last7.usdTotal)}</span>
          <span className="num">{t('review.debt.last30')}: {interest.last30.usdTotal === null ? '—' : fmtUsd(interest.last30.usdTotal)}</span>
          <span className="num">{t('review.debt.sinceStart')}: {interest.sinceStart.usdTotal === null ? '—' : fmtUsd(interest.sinceStart.usdTotal)}</span>
        </div>
        <DegradeList items={interest.degraded} />
        <DegradeList items={debt.degrade} />
      </Card>

      {/* 5. 重开比较 */}
      <Card title={t('review.reopen.title')} muted={t('review.reopen.note')}>
        <div className="grid gap-3 md:grid-cols-2">
          <div className="rounded-[6px] bg-wash/[0.05] px-3 py-2">
            <div className="flex items-center gap-2 text-[13px] font-medium text-ink-50">
              <TrendingDown size={14} aria-hidden /> {t('review.reopen.keep')}
            </div>
            <div className="mt-2 space-y-1 text-[12px] text-ink-300">
              <div>{t('review.debt.total')}: <span className="num">{money(debt.totalBorrowUsd)}</span></div>
              {reopen.interestSavings.map((s) => (
                <div key={s.days}>
                  {t(`review.reopen.savings${s.days === 30 ? 30 : s.days === 90 ? 90 : 365}`)}: <span className="num text-emerald-400">{s.usd === null ? '—' : money(s.usd)}</span>
                </div>
              ))}
              <div className="text-[11px] text-ink-500">{t('review.debt.savings')}</div>
            </div>
          </div>
          <div className="rounded-[6px] bg-wash/[0.05] px-3 py-2">
            <div className="flex items-center gap-2 text-[13px] font-medium text-ink-50">
              <Scale size={14} aria-hidden /> {t('review.reopen.reopen')}
            </div>
            <div className="mt-2 space-y-1 text-[12px] text-ink-300">
              <div>{t('review.reopen.oneOff')}: <span className="num">{money(reopen.oneOffCostUsd)}</span></div>
              <div>{t('review.reopen.dailyNetAfter')}: <span className="num">{money(reopen.dailyNetAfterUsd, 3)}</span>{reopen.dailyNetBasis && <span className="ml-1 text-[11px] text-ink-500">({reopen.dailyNetBasis})</span>}</div>
              <div>
                {t('review.reopen.recoveryDays')}: <span className="num">{reopen.recoveryDaysUsd === null ? '—' : reopen.recoveryDaysUsd.toFixed(1)} {reopen.recoveryDaysUsd !== null && t('review.reopen.recoveryDaysUnit')}</span>
                {reopen.recoveryDaysUsd === null && <span className="ml-1 text-[11px] text-ink-500">({t('review.reopen.noRecovery')})</span>}
              </div>
              <div>{t('review.reopen.reopenSpread')}: <span className="num">{pctCell(reopen.reopenSpreadApr)}</span></div>
              <div>{t('review.reopen.reopenNotional')}: <span className="num">{money(reopen.reopenNotionalUsd)}</span></div>
            </div>
          </div>
        </div>
        {reopenLegs.length > 0 && (
          <div className="mt-3">
            <h4 className="text-[12px] font-medium text-ink-200">{t('review.reopen.legs')}</h4>
            <table className="mt-2 w-full border-separate border-spacing-y-1 text-[12px]">
              <thead>
                <tr className="text-left">
                  <th className={head}>{t('review.reopen.legs')}</th>
                  <th className={head}>{t('review.reopen.kindClose')}/{t('review.reopen.kindReopen')}</th>
                  <th className={`${head} text-right`}>{t('review.reopen.fee')}</th>
                  <th className={`${head} text-right`}>{t('review.reopen.slippage')}</th>
                </tr>
              </thead>
              <tbody>
                {reopenLegs.map((l, i) => (
                  <tr key={i} className="group">
                    <td className={cell}>{l.name} · {l.venue}</td>
                    <td className={cell}>{t(l.kind === 'CLOSE' ? 'review.reopen.kindClose' : 'review.reopen.kindReopen')}</td>
                    <td className={`${cell} text-right`}>{money(l.feeUsd)}</td>
                    <td className={`${cell} text-right`}>{money(l.slippageUsd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {reopen.blocked.length > 0 && (
          <ul className="mt-2 space-y-1 text-[12px] text-rose-400">
            {reopen.blocked.map((b, i) => (
              <li key={i}>⛔ {t('review.reopen.blocked')}: {b}</li>
            ))}
          </ul>
        )}
        <DegradeList items={reopen.degrade} />
      </Card>

      {/* 6. 数据与校准 */}
      <Card title={t('review.calibration.title')} muted={t('review.calibration.note')}>
        <Calibration data={data!} />
      </Card>
    </section>
  );
}
