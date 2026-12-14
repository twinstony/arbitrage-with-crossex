/**
 * 月度表与累计口径：历史月末由用户提供/曲线估算（ADR-0003：不自动重建），
 * 当前月份 MTD 自动出现（跨月无需改代码），服务端每日快照在月末自动成为
 * 下月期初候选。
 *
 * 数据质量标识（quality）：
 * - 'real'     两个端点都来自服务端快照（自动读取）；
 * - 'user'     端点含用户录入值；
 * - 'estimate' 端点含曲线读图估算（必须带 precisionUsd/note 展示）；
 * - 'gap'      任一端点缺失 —— 净赚与年化显示"不可计算"，不以 0 代替。
 *
 * 起点：2026-08-31 00:00（UTC+8）= store.months['2026-08'] 的"起点快照"。
 * 用户日历参考（dailyRefs）是**净额**：展示与比对原样使用，绝不再扣
 * 手续费/资金费/债息（避免重复计成本，验收 #5/#6）。
 */
import { modifiedDietz, periodNetPnl, type ReviewCashFlow } from '../../../web/src/lib/reviewMath';
import { REVIEW_START_MS, type ReviewFlowRow, type ReviewSnapshot, type ReviewStoreData, type ReviewValueSource } from './store';

export interface ReviewValuePoint {
  usd: number | null;
  borrowUsd: number | null;
  source: ReviewValueSource | 'GAP' | 'LIVE';
  /** 曲线估算的 ±USD 误差。 */
  precisionUsd?: number | null;
  note?: string;
  atMs?: number;
}

export type ReviewQuality = 'real' | 'user' | 'estimate' | 'gap';

export interface ReviewMonthRow {
  month: string;
  startMs: number;
  endMs: number;
  v0: ReviewValuePoint;
  v1: ReviewValuePoint;
  depositsUsd: number;
  withdrawalsUsd: number;
  internalUsd: number;
  /** 期末 − 期初 − 入金 + 提款（账户间划转不计）。 */
  netPnl: number | null;
  /** 已实现净收益：仅当前窗口（MTD/全期）由账本可算，历史月份为 null。 */
  realizedNetPnl: number | null;
  /** Modified Dietz（自有资金口径）。 */
  dietz: { fraction: number; annualized: number; shortPeriod: boolean } | null;
  /** 策略占用总资金口径年化：仅 MTD/全期（需要占用资金）。 */
  strategyDietz: { annualized: number; capitalUsd: number; shortPeriod: boolean } | null;
  /** 用户日历参考（净额，原样展示）+ 页面与逐日的差异。 */
  ref: { pageUsd: number | null; sumUsd: number | null; diffUsd: number | null } | null;
  quality: ReviewQuality;
  degrade: string[];
  isCurrent: boolean;
}

export interface ReviewCumulative {
  startMs: number;
  v0: ReviewValuePoint;
  v1: ReviewValuePoint;
  depositsUsd: number;
  withdrawalsUsd: number;
  netPnl: number | null;
  dietz: { fraction: number; annualized: number; shortPeriod: boolean } | null;
  strategyDietz: { annualized: number; capitalUsd: number; shortPeriod: boolean } | null;
  quality: ReviewQuality;
  degrade: string[];
}

const MONTH_MS = 30 * 86_400_000; // 仅用于保证排序方向；月份边界按 UTC+8 自然月。

/** month 'YYYY-MM' 的月末 = 下月 1 日 00:00 (UTC+8) 的 ms。 */
export function monthEndMs(month: string): number {
  const [y, m] = month.split('-').map(Number);
  const nextYear = m === 12 ? y + 1 : y;
  const nextMonth = m === 12 ? 1 : m + 1;
  return Date.parse(`${nextYear}-${String(nextMonth).padStart(2, '0')}-01T00:00:00+08:00`);
}

/** 月份列表：2026-09（第一个完整月）→ 当前 UTC+8 月份。 */
export function reviewMonths(nowMs: number): string[] {
  const months: string[] = [];
  const nowCns = new Date(nowMs + 8 * 3_600_000).toISOString().slice(0, 7);
  let m = '2026-09';
  while (m <= nowCns) {
    months.push(m);
    const end = monthEndMs(m);
    const next = new Date(end + 8 * 3_600_000).toISOString().slice(0, 7);
    m = next;
  }
  return months;
}

const isNum = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v);

/** 月末取值优先级：用户录入（USER/CURVE_ESTIMATE）→ 期内服务端快照中离月末最近的一条 → 缺口。 */
function valueAtMonthEnd(store: ReviewStoreData, month: string): ReviewValuePoint {
  const input = store.months[month];
  if (input && isNum(input.endEquityUsd)) {
    return {
      usd: input.endEquityUsd,
      borrowUsd: isNum(input.endBorrowUsd) ? input.endBorrowUsd : null,
      source: input.source,
      precisionUsd: input.precisionUsd ?? null,
      note: input.note,
      atMs: monthEndMs(month),
    };
  }
  const end = monthEndMs(month);
  // 月末 ±24h 内的快照候选：标记结算冻结月（end <= now）才采用。
  // 基准直接用真实月末 end（round-1 小项：此前以 end+8h 为基准，窗口漂移为
  // [end−16h, end+32h] 且「距月末」少报 8h）。
  const candidates = store.snapshots.filter((s) => Math.abs(s.atMs - end) <= 24 * 3_600_000 && s.netUsd !== null);
  const best = candidates.sort((a, b) => Math.abs(a.atMs - end) - Math.abs(b.atMs - end))[0];
  if (best) {
    return {
      usd: best.netUsd,
      borrowUsd: best.borrowUsd,
      source: 'SNAPSHOT',
      precisionUsd: null,
      note: `服务端快照，距月末 ${Math.round(Math.abs(best.atMs - end) / 60_000)} 分钟`,
      atMs: best.atMs,
    };
  }
  return { usd: null, borrowUsd: null, source: 'GAP' };
}

/** 复盘起点（2026-08-31 00:00 UTC+8）的净值 = store.months['2026-08']（起点快照）。 */
function valueAtStart(store: ReviewStoreData): ReviewValuePoint {
  const input = store.months['2026-08'];
  if (input && isNum(input.endEquityUsd)) {
    return {
      usd: input.endEquityUsd,
      borrowUsd: isNum(input.endBorrowUsd) ? input.endBorrowUsd : null,
      source: input.source,
      precisionUsd: input.precisionUsd ?? null,
      note: input.note ?? '复盘起点 2026-08-31 00:00 (UTC+8)',
      atMs: REVIEW_START_MS,
    };
  }
  return { usd: null, borrowUsd: null, source: 'GAP', note: '起点快照缺失：请在"数据与校准"录入 2026-08-31 00:00 的组合净资产' };
}

const flowsIn = (flows: readonly ReviewFlowRow[], fromMs: number, toMs: number): ReviewFlowRow[] =>
  flows.filter((f) => f.atMs > fromMs && f.atMs <= toMs);

const externalCashFlows = (rows: readonly ReviewFlowRow[]): ReviewCashFlow[] =>
  rows
    .filter((f) => f.kind === 'DEPOSIT' || f.kind === 'WITHDRAW')
    .map((f) => ({ amountUsd: f.amountUsd, atMs: f.atMs }));

function qualityOf(v0: ReviewValuePoint, v1: ReviewValuePoint): ReviewQuality {
  const sources = [v0.source, v1.source];
  if (sources.includes('GAP')) return 'gap';
  if (sources.includes('CURVE_ESTIMATE')) return 'estimate';
  if (sources.includes('USER')) return 'user';
  return 'real';
}

const degradeOf = (v0: ReviewValuePoint, v1: ReviewValuePoint): string[] => {
  const out: string[] = [];
  if (v0.source === 'GAP') out.push('期初组合净资产缺失');
  if (v1.source === 'GAP') out.push('期末组合净资产缺失');
  return out;
};

/** 策略资金口径年化：同一净赚金额 ÷ 策略占用资金，按实际天数年化。 */
function strategyDietz(
  netPnl: number | null,
  capitalUsd: number | null,
  startMs: number,
  endMs: number,
): { annualized: number; capitalUsd: number; shortPeriod: boolean } | null {
  if (!isNum(netPnl) || !isNum(capitalUsd) || !(capitalUsd > 0)) return null;
  const days = (endMs - startMs) / 86_400_000;
  if (!(days > 0)) return null;
  const annualized = netPnl / capitalUsd * (365 / days);
  if (!Number.isFinite(annualized)) return null;
  return { annualized, capitalUsd, shortPeriod: days < 30 };
}

export interface ReviewMonthInputs {
  store: ReviewStoreData;
  nowMs: number;
  liveNetUsd: number | null;
  liveBorrowUsd: number | null;
  liveStrategyCapitalUsd: number | null;
  /** 仅当前月份与全期有账本归因；历史月份传 null。 */
  realizedByWindow: (fromMs: number, toMs: number) => number | null;
}

export function buildMonthlyTable(inputs: ReviewMonthInputs): ReviewMonthRow[] {
  const { store, nowMs, liveNetUsd, liveBorrowUsd, liveStrategyCapitalUsd, realizedByWindow } = inputs;
  const months = reviewMonths(nowMs);
  return months.map((month, i) => {
    const startMs = i === 0 ? REVIEW_START_MS : monthEndMs(months[i - 1]);
    const endMs = monthEndMs(month);
    const isCurrent = endMs > nowMs;
    const v0 = i === 0 ? valueAtStart(store) : valueAtMonthEnd(store, months[i - 1]);
    const v1 = isCurrent
      ? { usd: liveNetUsd, borrowUsd: liveBorrowUsd, source: 'LIVE' as const, note: '实时读取', atMs: nowMs }
      : valueAtMonthEnd(store, month);
    const rows = flowsIn(store.flows, startMs, endMs);
    const deposits = rows.filter((f) => f.kind === 'DEPOSIT').reduce((s, f) => s + f.amountUsd, 0);
    const withdrawals = rows.filter((f) => f.kind === 'WITHDRAW').reduce((s, f) => s + Math.abs(f.amountUsd), 0);
    const internal = rows.filter((f) => f.kind === 'INTERNAL').reduce((s, f) => s + f.amountUsd, 0);
    const netPnl = periodNetPnl(v0.usd, v1.usd, externalCashFlows(rows), startMs, Math.min(endMs, nowMs));
    const ref = store.dailyRefs[month];
    const dietz = modifiedDietz(v0.usd, v1.usd, externalCashFlows(rows), startMs, Math.min(endMs, nowMs));
    const realized = isCurrent ? realizedByWindow(startMs, nowMs) : null;
    const degrade = degradeOf(v0, v1);
    if (isCurrent && liveNetUsd === null) degrade.push('当前组合净值读取失败');
    return {
      month,
      startMs,
      endMs,
      v0,
      v1,
      depositsUsd: deposits,
      withdrawalsUsd: withdrawals,
      internalUsd: internal,
      netPnl,
      realizedNetPnl: realized,
      dietz,
      strategyDietz: strategyDietz(netPnl, isCurrent ? liveStrategyCapitalUsd : null, startMs, Math.min(endMs, nowMs)),
      ref: ref
        ? {
            pageUsd: ref.pageUsd,
            sumUsd: ref.sumUsd,
            // 差异原样展示（9 月 +10.08 vs −15.34 → +25.42），不静默修正。
            diffUsd: isNum(ref.pageUsd) && isNum(ref.sumUsd) ? ref.pageUsd - ref.sumUsd : null,
          }
        : null,
      quality: qualityOf(v0, v1),
      degrade,
      isCurrent,
    };
  });
}

export function buildCumulative(inputs: Omit<ReviewMonthInputs, 'realizedByWindow'>): ReviewCumulative {
  const { store, nowMs, liveNetUsd, liveBorrowUsd, liveStrategyCapitalUsd } = inputs;
  const v0 = valueAtStart(store);
  const v1: ReviewValuePoint = { usd: liveNetUsd, borrowUsd: liveBorrowUsd, source: 'LIVE', note: '实时读取', atMs: nowMs };
  const rows = flowsIn(store.flows, REVIEW_START_MS, nowMs);
  const deposits = rows.filter((f) => f.kind === 'DEPOSIT').reduce((s, f) => s + f.amountUsd, 0);
  const withdrawals = rows.filter((f) => f.kind === 'WITHDRAW').reduce((s, f) => s + Math.abs(f.amountUsd), 0);
  const netPnl = periodNetPnl(v0.usd, v1.usd, externalCashFlows(rows), REVIEW_START_MS, nowMs);
  const degrade = degradeOf(v0, v1);
  if (liveNetUsd === null) degrade.push('当前组合净值读取失败');
  return {
    startMs: REVIEW_START_MS,
    v0,
    v1,
    depositsUsd: deposits,
    withdrawalsUsd: withdrawals,
    netPnl,
    dietz: modifiedDietz(v0.usd, v1.usd, externalCashFlows(rows), REVIEW_START_MS, nowMs),
    strategyDietz: strategyDietz(netPnl, liveStrategyCapitalUsd, REVIEW_START_MS, nowMs),
    quality: qualityOf(v0, v1),
    degrade,
  };
}

export type { ReviewSnapshot };
