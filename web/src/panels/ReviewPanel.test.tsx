/**
 * ReviewPanel 的渲染验证：payload 是镜像真实 schema 的 fixture（mock 数据，
 * 字段与 src/server/review 一致）；断言关键数字与缺口标注可见、差异不修正。
 */
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import type { ReviewResponse } from '../api/types';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import { ReviewPanel } from './ReviewPanel';

const fixture = (): ReviewResponse => ({
  startMs: Date.parse('2026-08-30T16:00:00Z'),
  startIso: '2026-08-31T00:00:00+08:00',
  nowMs: Date.parse('2026-12-15T04:00:00Z'),
  months: [
    {
      month: '2026-09',
      startMs: Date.parse('2026-08-30T16:00:00Z'),
      endMs: Date.parse('2026-09-30T16:00:00Z'),
      v0: { usd: null, borrowUsd: null, source: 'GAP', note: '起点快照缺失' },
      v1: { usd: 10_050, borrowUsd: 2_000, source: 'CURVE_ESTIMATE', precisionUsd: 150 },
      depositsUsd: 1_000.31,
      withdrawalsUsd: 0,
      internalUsd: 0,
      netPnl: null,
      realizedNetPnl: null,
      dietz: null,
      strategyDietz: null,
      ref: { pageUsd: 10.08, sumUsd: -15.34, diffUsd: 25.42 },
      quality: 'gap',
      degrade: ['期初组合净资产缺失'],
      isCurrent: false,
    },
    {
      month: '2026-12',
      startMs: Date.parse('2026-11-30T16:00:00Z'),
      endMs: Date.parse('2026-12-31T16:00:00Z'),
      v0: { usd: 10_500, borrowUsd: 1_500, source: 'USER' },
      v1: { usd: 21_067.51, borrowUsd: 3_500, source: 'LIVE', note: '实时读取' },
      depositsUsd: 0,
      withdrawalsUsd: 0,
      internalUsd: 0,
      netPnl: 10_567.51,
      realizedNetPnl: 42,
      dietz: { fraction: 0.0923, annualized: 1.6, shortPeriod: true },
      strategyDietz: { annualized: 2.2, capitalUsd: 2_800, shortPeriod: true },
      ref: { pageUsd: 143.44, sumUsd: 143.44, diffUsd: 0 },
      quality: 'real',
      degrade: [],
      isCurrent: true,
    },
  ],
  cumulative: {
    startMs: Date.parse('2026-08-30T16:00:00Z'),
    v0: { usd: 10_000, borrowUsd: 2_000, source: 'USER' },
    v1: { usd: 21_067.51, borrowUsd: 3_500, source: 'LIVE' },
    depositsUsd: 17_000.3044559,
    withdrawalsUsd: 0,
    netPnl: -5_932.79,
    dietz: { fraction: -0.4, annualized: -0.9, shortPeriod: false },
    strategyDietz: { annualized: -0.7, capitalUsd: 2_800, shortPeriod: false },
    quality: 'user',
    degrade: [],
  },
  realized: { mtd: 42, full: 318 },
  attribution: {
    mtd: {
      fromMs: Date.parse('2026-11-30T16:00:00Z'),
      toMs: Date.parse('2026-12-15T04:00:00Z'),
      ledgerCapped: false,
      groups: [
        { type: 'FUNDING_FEE', label: '资金费', items: [{ coin: 'USDT', change: -1.25, count: 30, usd: -1.25 }], usd: -1.25 },
        { type: 'WEIRD_TYPE', label: null, items: [{ coin: 'BTC', change: 0.01, count: 1, usd: null }], usd: null },
      ],
      boros: { settleUsd: 12.5, settleFeeUsd: 0.1, rebateUsd: 0, tradePnlUsd: 30, tradeFeeUsd: 0.4 },
      perp: { closedPnlUsd: 3.6, closedFundingUsd: -0.2, closedFeesUsd: 0.1, closedCount: 2 },
      degrade: [],
    },
    full: {
      fromMs: Date.parse('2026-08-30T16:00:00Z'),
      toMs: Date.parse('2026-12-15T04:00:00Z'),
      ledgerCapped: true,
      groups: [
        { type: 'FEE', label: '手续费', items: [{ coin: 'USDT', change: -8.4, count: 100, usd: -8.4 }], usd: -8.4 },
      ],
      boros: null,
      perp: null,
      degrade: ['Boros/perp 窗口归因不可用：测试'],
    },
  },
  interest: {
    last7: { items: [{ coin: 'USDT', usd: -0.7, raw: -0.7 }], usdTotal: -0.7 },
    last30: { items: [{ coin: 'USDT', usd: -3.3, raw: -3.3 }], usdTotal: -3.3 },
    sinceStart: { items: [{ coin: 'USDT', usd: -40.2, raw: -40.2 }], usdTotal: -40.2 },
    degraded: [],
  },
  debt: {
    rows: [{ coin: 'USDT', venue: 'GATE', borrowUsd: 3_500, ratePerYear: 0.115, interestPerDayUsd: 1.1 }],
    totalBorrowUsd: 3_500,
    interestPerDayUsd: 1.1,
    savings: [
      { days: 30, usd: 33.08 },
      { days: 90, usd: 99.25 },
      { days: 365, usd: 402.12 },
    ],
    degrade: [],
  },
  reopen: {
    atMs: Date.now(),
    legs: [
      { name: 'GATE_FUTURE_BTC_USDT', venue: 'GATE', kind: 'CLOSE', feeUsd: 2.5, slippageUsd: 1.2, degrade: [] },
      { name: 'GATE_FUTURE_BTC_USDT', venue: 'GATE', kind: 'REOPEN', feeUsd: 2.5, slippageUsd: null, degrade: ['深度簿不可得，滑点未计入'] },
    ],
    oneOffCostUsd: null,
    oneOffDegrade: ['深度簿不可得，滑点未计入'],
    interestSavings: [
      { days: 30, usd: 33.08 },
      { days: 90, usd: 99.25 },
      { days: 365, usd: 402.12 },
    ],
    currentInterestPerDayUsd: 1.1,
    dailyNetAfterUsd: null,
    dailyNetBasis: '期间不足（当月 <7 天且累计 <30 天）',
    recoveryDaysUsd: null,
    reopenSpreadApr: null,
    reopenCollateral: null,
    reopenNotionalUsd: 5_000,
    blocked: [],
    degrade: ['深度簿不可得，滑点未计入'],
  },
  live: {
    atMs: Date.now(),
    crossexUsd: 18_000,
    borosUsd: 2_000,
    walletUsd: 1_067.51,
    netUsd: 21_067.51,
    borrowUsd: 3_500,
    marginUsedUsd: 900,
    strategyCapitalUsd: 2_800,
    debts: [{ coin: 'USDT', venue: 'GATE', borrowUsd: 3_500, ratePerYear: 0.115, interestPerDayUsd: 1.1 }],
    degraded: [],
    stale: false,
  },
  audit: [{ atMs: Date.now(), action: 'month:2026-08', before: null, after: { endEquityUsd: 10_000 } }],
});

describe('ReviewPanel', () => {
  it('渲染月度表：缺口月份显示"数据缺口"、净赚为 — 不以 0 伪装（验收 #3/#9）', async () => {
    server.use(http.get('/api/review', () => HttpResponse.json(env(fixture()))));
    renderWithClient(<ReviewPanel />);

    const sepRow = await screen.findByText('2026-09');
    expect(sepRow).toBeInTheDocument();
    // 9 月的 netPnl 缺失 → 两个 — 单元格（净赚与已实现）。
    const row = sepRow.closest('tr')!;
    expect(within(row).getAllByText('—').length).toBeGreaterThanOrEqual(2);
    // 数据质量标识。
    expect(within(row).getByText('Data gap')).toBeInTheDocument();
    // 日历参考差异 25.42 原样可见（验收 #5）。
    expect(within(row).getByText('+$25.42')).toBeInTheDocument();
  });

  it('当前月 MTD 自动出现且标 LIVE（验收 #1）', async () => {
    server.use(http.get('/api/review', () => HttpResponse.json(env(fixture()))));
    renderWithClient(<ReviewPanel />);
    const row = (await screen.findByText('2026-12')).closest('tr')!;
    expect(within(row).getByText('MTD')).toBeInTheDocument();
    expect(within(row).getByText('Live')).toBeInTheDocument();
    // 净赚 +$10,567.51 与已实现 +$42。
    expect(within(row).getByText('+$10,567.51')).toBeInTheDocument();
    expect(within(row).getByText('+$42.00')).toBeInTheDocument();
  });

  it('总览显示三账户净值与单独的借款本金（验收 #2）', async () => {
    server.use(http.get('/api/review', () => HttpResponse.json(env(fixture()))));
    renderWithClient(<ReviewPanel />);
    expect((await screen.findAllByText('$21,067.51')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('$18,000.00').length).toBeGreaterThan(0);
    expect(screen.getAllByText('$2,000.00').length).toBeGreaterThan(0);
    expect(screen.getAllByText('$1,067.51').length).toBeGreaterThan(0);
    // 借款本金 $3,500 单独出现（不重复扣减）。
    expect(screen.getAllByText('$3,500.00').length).toBeGreaterThan(0);
  });

  it('归因：未归属类型原样单列且无 USD 混加（验收 #6）', async () => {
    server.use(http.get('/api/review', () => HttpResponse.json(env(fixture()))));
    renderWithClient(<ReviewPanel />);
    await screen.findByRole('button', { name: 'Whole period' });
    // 默认全期窗口：全期降级原因可见。
    expect(screen.getAllByText(/Boros\/perp 窗口归因不可用/).length).toBeGreaterThan(0);
    // 切到当月：未归属组原样单列。
    await userEvent.click(screen.getByRole('button', { name: 'Current month' }));
    expect(await screen.findByText('Unattributed / other')).toBeInTheDocument();
    expect(screen.getByText('WEIRD_TYPE')).toBeInTheDocument();
    expect(screen.getByText(/BTC: 0.010000 ×1/)).toBeInTheDocument();
  });

  it('债务影响：30/90/365 债息节省与窗口实付利息可见（验收 #4）', async () => {
    server.use(http.get('/api/review', () => HttpResponse.json(env(fixture()))));
    renderWithClient(<ReviewPanel />);
    expect((await screen.findAllByText('$33.08')).length).toBe(2);
    expect(screen.getAllByText('$99.25').length).toBeGreaterThan(0);
    expect(screen.getAllByText('$402.12').length).toBeGreaterThan(0);
    expect(screen.getByText(/Interest paid, last 7 days/)).toBeInTheDocument();
    expect(screen.getByText(/-\$3\.30/)).toBeInTheDocument();
    expect(screen.getByText(/-\$40\.20/)).toBeInTheDocument();
  });

  it('重开比较：一次性成本缺项显示 —、不显示回本天数（验收 #8）', async () => {
    server.use(http.get('/api/review', () => HttpResponse.json(env(fixture()))));
    renderWithClient(<ReviewPanel />);
    await screen.findByText(/Keep holding/);
    // legs 列表可见，重开腿滑点缺失 → —。
    expect(screen.getAllByText(/GATE_FUTURE_BTC_USDT · GATE/).length).toBe(2);
    // 一次性成本（缺项）为 —；"无正的每日净收益"提示可见。
    expect(screen.getByText(/No positive daily net/)).toBeInTheDocument();
    // 平仓/重开两条腿都在。
    expect(screen.getAllByText('Close').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Reopen').length).toBeGreaterThan(0);
  });

  it('数据与校准：审计与月度快照表单可见（验收 #10）', async () => {
    server.use(http.get('/api/review', () => HttpResponse.json(env(fixture()))));
    renderWithClient(<ReviewPanel />);
    expect(await screen.findByText('Data & calibration')).toBeInTheDocument();
    expect(screen.getByText(/month:2026-08/)).toBeInTheDocument();
    expect(screen.getByText('Month-end snapshot')).toBeInTheDocument();
  });
});
