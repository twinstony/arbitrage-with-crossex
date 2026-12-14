/**
 * GET /api/review 与 PUT 校准接口的进程级验证：注入镜像真实 schema 的假
 * readers（CrossEx 账户 / 利息行 / 账本行 / Boros margin / 资产视图），数据
 * 标注——本文件全部是 mock（fixtures 字段名对齐 gate-api SDK 的 camelCase
 * 形态）；真实数据验收由 Deployer 在合并前独立执行。
 */
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { HOST, makeTestApp, TEST_TOKEN } from './helpers/gate-nock';
import type { ReviewReaders } from '../../src/server/review/read';
import { REVIEW_START_MS, ReviewFile } from '../../src/server/review/store';
import type { AssetViewOut } from '../../src/server/routes/assetView';

let app: FastifyInstance;
afterEach(async () => {
  await app?.close();
});

// ---- 假 readers：字段名/类型逐一对齐真实路径返回 ----
const fakeLive = (over: Partial<Awaited<ReturnType<ReviewReaders['live']>>> = {}) => ({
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
  ...over,
});

const emptyAssetView = (): AssetViewOut => ({
  sinceSec: Math.floor(REVIEW_START_MS / 1000),
  nowSec: Math.floor(Date.now() / 1000),
  defaultSinceSec: null,
  assets: [],
  supportedCoins: [],
  earliestSec: null,
  coverage: { settlementsFromSec: 0, perpClosedFromSec: 0, borosTxnsComplete: true, backfilling: false },
  interest: { paidUsd: 0, byCoin: {}, coversFromSec: 0, available: true },
  convertLoss: { lossUsd: 0, count: 0, coversFromSec: 0, available: true },
  perpAvailable: true,
  perpClosedAvailable: true,
  warnings: [],
});

const fakeReaders = (over: Partial<ReviewReaders> = {}): ReviewReaders => ({
  live: async () => fakeLive(),
  interestWithin: async () => ({ rows: [{ interestId: 'i1', liabilityCoin: 'USDT', interest: '-0.11', createTime: String(Date.now()) }], capped: false }),
  accountBookWindow: async () => ({
    rows: [
      { statementType: 'FUNDING_FEE', coin: 'USDT', change: '-1.25', createTime: String(Date.now()) },
      { statementType: 'FEE', coin: 'USDT', change: '-0.30', createTime: String(Date.now()) },
      { statementType: 'MYSTERY_TYPE', coin: 'BTC', change: '0.01', createTime: String(Date.now()) },
    ],
    capped: false,
  }),
  assetView: async () => emptyAssetView(),
  feeRows: async () => [{ exchangeType: 'GATE', futureMakerFee: '0.0002', futureTakerFee: '0.0005' }],
  ...over,
});

type SimulateBoros = NonNullable<Parameters<typeof makeTestApp>[0]>['review'] extends { simulateBoros?: infer S } | undefined ? S : never;

const makeReviewApp = (readers: ReviewReaders, opts: { dataDir?: string; simulateBoros?: SimulateBoros } = {}): FastifyInstance =>
  makeTestApp({
    ...(opts.dataDir ? { dataDir: opts.dataDir } : {}),
    review: { readers, ...(opts.simulateBoros ? { simulateBoros: opts.simulateBoros } : {}) },
  });

const get = async (app: FastifyInstance): Promise<{ status: number; data: Record<string, unknown>; meta: { ts: number } }> => {
  const res = await app.inject({ method: 'GET', url: '/api/review', headers: HOST });
  expect(res.statusCode).toBe(200);
  const body = res.json();
  expect(body.ok).toBe(true);
  return { status: res.statusCode, data: body.data, meta: body.meta };
};

describe('GET /api/review', () => {
  it('返回月度表、累计、归因、债息窗口、重开比较与实时快照（可独立读取校验）', async () => {
    app = makeReviewApp(fakeReaders());
    const { data } = await get(app);
    // 复盘起点固定。
    expect(data.startMs).toBe(REVIEW_START_MS);
    // 月度表：2026-09 → 当前月自动出现（验收 #1）。
    const months = data.months as Array<Record<string, unknown>>;
    expect(months.length).toBeGreaterThanOrEqual(4);
    expect(months[0].month).toBe('2026-09');
    // 当前月标 LIVE、isCurrent。
    expect(months[months.length - 1].isCurrent).toBe(true);
    // 起点缺口 → 9 月行标 gap、净赚 null（验收 #9：不静默置 0）。
    expect(months[0].quality).toBe('gap');
    expect(months[0].netPnl).toBeNull();
    // 实时净值 = 三账户之和（18,000 + 2,000 + 1,067.51），借款本金单独展示。
    const live = data.live as Record<string, unknown>;
    expect(live.netUsd).toBeCloseTo(21_067.51, 6);
    expect(live.borrowUsd).toBe(3_500);
    // 归因：账本分组，未知 statementType 原样单列（不猜、不混加）。
    const attribution = data.attribution as Record<string, Record<string, unknown>>;
    const full = attribution.full as Record<string, unknown>;
    const groups = full.groups as Array<{ type: string; label: string | null; usd: number | null }>;
    expect(groups.map((g) => g.type)).toContain('MYSTERY_TYPE');
    const mystery = groups.find((g) => g.type === 'MYSTERY_TYPE')!;
    expect(mystery.label).toBeNull();
    expect(mystery.usd).toBeNull(); // BTC 行不折 USD（不猜汇率）。
    // 债息窗口有数（interest 行 −0.11 USDT → USD −0.11）。
    const interest = data.interest as Record<string, { items: Array<{ coin: string; usd: number | null }>; usdTotal: number | null }>;
    expect(interest.last30.usdTotal).toBeCloseTo(-0.11, 9);
    // 债务影响：本金与利率来自同一实时读。
    const debt = data.debt as Record<string, unknown>;
    expect(debt.totalBorrowUsd).toBe(3_500);
    const savings = debt.savings as Array<{ days: number; usd: number | null }>;
    expect(savings.find((s) => s.days === 365)!.usd).toBeCloseTo(3_500 * 0.115, 6);
    // 重开比较：无 Boros 地址与腿 → 腿空、债息节省仍在，一次性成本为 0（无腿可平）。
    const reopen = data.reopen as Record<string, unknown>;
    expect((reopen.legs as unknown[]).length).toBe(0);
    expect(reopen.interestSavings).toBeTruthy();
    // 快照落盘：第一次 GET 记录一条（验收 #10）。
    const snapshots = (await app.inject({ method: 'GET', url: '/api/review/snapshots', headers: HOST })).json().data.snapshots;
    expect(snapshots.length).toBe(1);
    expect(snapshots[0].netUsd).toBeCloseTo(21_067.51, 6);
  });

  it('审计回显在 payload 顶部（最近 50 条倒序）', async () => {
    const dir = makeReviewApp; // 占位：直接通过 PUT 写入后 GET。
    void dir;
    app = makeReviewApp(fakeReaders());
    await app.inject({ method: 'PUT', url: '/api/review/month', headers: HOST, payload: { month: '2026-08', endEquityUsd: 10_000, endBorrowUsd: 2_000, source: 'USER' } });
    const { data } = await get(app);
    const audit = data.audit as Array<{ action: string; before: unknown; after: unknown }>;
    expect(audit[0].action).toBe('month:2026-08');
    expect(audit[0].before).toBeNull();
  });
});

describe('数据与校准 PUT 接口', () => {
  it('PUT month/flow/ref 持久化并在 GET 月度表生效（重启后不丢）', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const dir = mkdtempSync(path.join(tmpdir(), 'review-route-'));
    app = makeReviewApp(fakeReaders(), { dataDir: dir });

    // 起点快照 + 用户日历参考。
    await app.inject({ method: 'PUT', url: '/api/review/month', headers: HOST, payload: { month: '2026-08', endEquityUsd: 10_000, endBorrowUsd: 2_000, source: 'USER', note: '起点快照' } });
    await app.inject({ method: 'PUT', url: '/api/review/month', headers: HOST, payload: { month: '2026-09', endEquityUsd: 10_050, endBorrowUsd: 2_000, source: 'CURVE_ESTIMATE', precisionUsd: 150 } });
    await app.inject({ method: 'PUT', url: '/api/review/ref', headers: HOST, payload: { month: '2026-09', pageUsd: 10.08, sumUsd: -15.34 } });
    // 账户间划转（不计收益）。
    await app.inject({ method: 'PUT', url: '/api/review/flow', headers: HOST, payload: { id: 't1', kind: 'INTERNAL', atMs: REVIEW_START_MS + 86_400_000, amountUsd: 500, note: '钱包 → CrossEx' } });

    await app.close();
    // 重启（新 app 同一 dataDir）—— 快照/校准不丢（验收 #10）。
    app = makeReviewApp(fakeReaders(), { dataDir: dir });
    const { data } = await get(app);
    const months = data.months as Array<Record<string, unknown>>;
    const sep = months.find((m) => m.month === '2026-09')!;
    expect(sep.v0).toMatchObject({ usd: 10_000, source: 'USER' });
    expect(sep.v1).toMatchObject({ usd: 10_050, source: 'CURVE_ESTIMATE', precisionUsd: 150 });
    // 净赚 = 10,050 − 10,000 − 1,000.3144559（种子充值）+ 0；划转 500 不计入。
    expect(sep.depositsUsd).toBeCloseTo(1_000.3144559, 6);
    expect(sep.netPnl).toBeCloseTo(10_050 - 10_000 - 1_000.3144559, 6);
    expect(sep.internalUsd).toBe(500);
    expect(sep.ref).toMatchObject({ pageUsd: 10.08, sumUsd: -15.34, diffUsd: 25.42 });
    // 审计持久化。
    const audit = data.audit as Array<{ action: string }>;
    expect(audit.some((a) => a.action === 'month:2026-08')).toBe(true);
    expect(audit.some((a) => a.action === 'flow:t1')).toBe(true);
    await app.close();
  });

  it('非法请求 4xx：坏月份、坏金额', async () => {
    app = makeReviewApp(fakeReaders());
    const bad1 = await app.inject({ method: 'PUT', url: '/api/review/month', headers: HOST, payload: { month: '2026-13', endEquityUsd: 1 } });
    expect(bad1.statusCode).toBe(400);
    const bad2 = await app.inject({ method: 'PUT', url: '/api/review/flow', headers: HOST, payload: { kind: 'DEPOSIT', atMs: Date.now(), amountUsd: 'x' } });
    expect(bad2.statusCode).toBe(400);
    // 未带 token 的请求 401（auth gate 生效）。
    const raw = await app.inject({ method: 'GET', url: '/api/review', headers: { host: 'localhost:6688' } });
    expect(raw.statusCode).toBe(401);
  });

  it('PUT flow / DELETE flow 生效', async () => {
    app = makeReviewApp(fakeReaders());
    const put = await app.inject({ method: 'PUT', url: '/api/review/flow', headers: HOST, payload: { id: 'w1', kind: 'WITHDRAW', atMs: REVIEW_START_MS + 10_000, amountUsd: -200 } });
    expect(put.statusCode).toBe(200);
    let { data } = await get(app);
    let cum = data.cumulative as Record<string, unknown>;
    // 种子期后入金 17,000.3044559 − 提款 200。
    expect(cum.withdrawalsUsd).toBe(200);
    const del = await app.inject({ method: 'DELETE', url: '/api/review/flow/w1', headers: HOST });
    expect(del.statusCode).toBe(200);
    ({ data } = await get(app));
    cum = data.cumulative as Record<string, unknown>;
    expect(cum.withdrawalsUsd).toBe(0);
  });

  it('快照同日替换：两次 GET 不产生两条今日快照', async () => {
    app = makeReviewApp(fakeReaders());
    await get(app);
    // 10 分钟内的第二次 GET 不追加。
    await get(app);
    const res = await app.inject({ method: 'GET', url: '/api/review/snapshots', headers: { host: 'localhost:6688', 'x-arb-token': TEST_TOKEN } });
    expect(res.json().data.snapshots.length).toBe(1);
  });

  it('interest 窗口读取失败 → HTTP 200 + 该窗口缺口 + 降级原因（不整页报错）', async () => {
    const readers = fakeReaders({
      interestWithin: async () => {
        throw new Error('Gate API error (HTTP 401) [INVALID_KEY]');
      },
    });
    app = makeReviewApp(readers);
    // get() 内部断言 200 —— 此前的 bug 是 interest 读取抛错把整页打成 401/503。
    const { data } = await get(app);
    const interest = data.interest as { last7: { usdTotal: number | null }; last30: { usdTotal: number | null }; sinceStart: { usdTotal: number | null }; degraded: string[] };
    expect(interest.last7.usdTotal).toBeNull();
    expect(interest.last30.usdTotal).toBeNull();
    expect(interest.sinceStart.usdTotal).toBeNull();
    expect(interest.degraded).toHaveLength(3);
    expect(interest.degraded.join()).toContain('INVALID_KEY');
    // 页面其余部分不受影响：live 与快照落盘照常。
    const live = data.live as { netUsd: number | null };
    expect(live.netUsd).toBeCloseTo(21_067.51, 6);
    const snapshots = (await app.inject({ method: 'GET', url: '/api/review/snapshots', headers: HOST })).json().data.snapshots;
    expect(snapshots.length).toBe(1);
  });

  it('assetView 读取失败 → HTTP 200 + 重开比较降级：oneOffCostUsd 为 null（不是 0）、不输出「当前无 Boros 腿」', async () => {
    const readers = fakeReaders({
      assetView: async () => {
        throw new Error('Request failed with status code 429');
      },
    });
    app = makeReviewApp(readers);
    const { data } = await get(app); // get() 内部断言 200。
    const reopen = data.reopen as Record<string, unknown>;
    const degrade = reopen.degrade as string[];
    // 降级写明资产视图不可用 + 原因；不得输出假事实「当前无 Boros 腿」。
    expect(degrade.join()).toContain('资产视图读取失败');
    expect(degrade.join()).toContain('429');
    expect(degrade.join()).not.toContain('当前无 Boros 腿');
    // 不以 0 伪装（验收 #9）：成本与名义本金为 null，UI 显示「—」。
    expect(reopen.oneOffCostUsd).toBeNull();
    expect(reopen.reopenNotionalUsd).toBeNull();
    expect(reopen.recoveryDaysUsd).toBeNull();
    // 页面其余部分不受影响：live 与快照落盘照常。
    const live = data.live as { netUsd: number | null };
    expect(live.netUsd).toBeCloseTo(21_067.51, 6);
  });

  it('assetView 内部降级（部分视图不抛错）：perp 腿缺失 → 200 + degrade 原因 + oneOffCostUsd 为 null（不是 Boros-only 假精确值）+ attribution perp 窗口不静默为 0', async () => {
    // 镜像 Deployer 实测 B 的静默形态：账户（live）完全健康，仅 positions/
    // 平仓历史/债息/换汇读取失败 —— 视图不抛错，只带 warnings 返回。
    const partialView = () => ({
      ...emptyAssetView(),
      perpAvailable: false,
      perpClosedAvailable: false,
      interest: { paidUsd: 0, byCoin: {}, coversFromSec: 0, available: false },
      convertLoss: { lossUsd: 0, count: 0, coversFromSec: 0, available: false },
      warnings: [
        "Couldn't load Gate positions right now (auth) — showing the Boros side only.",
        'Borrow interest unavailable — the total PnL omits it (auth).',
        'Convert loss unavailable — the total PnL omits it (auth).',
      ],
      assets: [
        {
          base: 'BTC',
          supported: true,
          priceUsd: 50_000,
          earliestSec: null,
          perpOpen: [],
          perpClosed: [],
          borosOpen: [
            {
              marketId: 1,
              venue: 'HYPERLIQUID',
              spreadVenues: null,
              maturity: Date.now() / 1000 + 86_400_000 / 1000,
              collateral: 'USDT',
              side: 'SHORT',
              sizeToken: 100,
              notionalUsd: 5_000,
              entryApr: 0.04,
              markApr: 0.039,
              floatingApr: 0.0,
              liquidationApr: null,
              suggestedLiquidationApr: null,
              toSuggestedUsd: null,
              toSuggestedToken: null,
              marginMode: 'cross',
              settleUsd: 0,
              mtmUsd: 5,
              imUsd: 60,
              settleFeeApr: 0.0001,
            },
          ],
          borosHistory: [],
        },
      ],
      borosMargin: [],
    });
    // 模拟器给出 Boros-only 的精确成本 1.4（= 2×(0.5+0.2)）—— 若缺口被丢弃，
    // oneOffCostUsd 会输出这个「数据越少数字越精确」的假值。
    const simulateBoros = async () => ({
      legs: [
        {
          marketId: 1,
          marketName: 'm1',
          venue: 'HYPERLIQUID',
          base: 'BTC',
          direction: 'short' as const,
          execApr: 0.05,
          worstApr: 0.06,
          estFillSize: 100,
          shortfallSize: 0,
          bookStatus: 'OK' as const,
          marginRequired: 10,
          slippageApr: 0.01,
          sizing: { targetSize: 100, deltaSize: -100, limitSize: 100 },
          takerFeeCost: 0.5,
          fillVsMarkCost: 0.2,
        },
      ],
      receiveLeg: null,
      estSpreadApr: 0.031,
      worstSpreadApr: 0.028,
      costToCrossSize: 0.7,
      feeDragApr: 0.001,
      marginRequiredTotal: 10,
      hedgedSize: 100,
      unhedgedSize: 0,
      collateral: 'USDT',
      collateralPriceUsd: 1,
      marginMode: 'cross' as const,
      bands: {},
    });
    const readers = fakeReaders({ assetView: async () => partialView() as never });
    app = makeReviewApp(readers, { simulateBoros: simulateBoros as never });
    const prevAddr = process.env.BOROS_ROOT_ADDRESS;
    process.env.BOROS_ROOT_ADDRESS = '0x1111111111111111111111111111111111111111';
    try {
      const { data } = await get(app); // get() 内部断言 200。
      const reopen = data.reopen as Record<string, unknown>;
      const degrade = reopen.degrade as string[];
      // 重开比较写明缺口：perp 腿缺失 + 视图 warnings 原文透出（不静默丢弃）。
      expect(degrade.join()).toContain('资产视图缺 perp 持仓');
      expect(degrade.join()).toContain("Couldn't load Gate positions");
      expect(degrade.join()).toContain('Borrow interest unavailable');
      // Boros 腿在、模拟器可用 —— 若缺口被丢弃，这里会是 1.4 的假精确值。
      expect(reopen.oneOffCostUsd).toBeNull();
      expect(reopen.recoveryDaysUsd).toBeNull();
      // 归因块：perp 窗口不静默为 0，置 null 并写明原因。
      const attribution = data.attribution as Record<string, Record<string, unknown>>;
      const full = attribution.full as Record<string, unknown>;
      expect(full.perp).toBeNull();
      expect((full.degrade as string[]).join()).toContain('perp 窗口归因不可用');
      // 页面其余部分不受影响：live 与快照落盘照常。
      const live = data.live as { netUsd: number | null };
      expect(live.netUsd).toBeCloseTo(21_067.51, 6);
    } finally {
      if (prevAddr === undefined) delete process.env.BOROS_ROOT_ADDRESS;
      else process.env.BOROS_ROOT_ADDRESS = prevAddr;
    }
  });

  it('live 降级：账户读取失败时 netUsd 为 null 且降级原因可见（不以 0 伪装）', async () => {
    const readers = fakeReaders({ live: async () => fakeLive({ crossexUsd: null, netUsd: null, marginUsedUsd: null, degraded: ['CrossEx 账户读取失败'] }) });
    app = makeReviewApp(readers);
    const { data } = await get(app);
    const live = data.live as Record<string, unknown>;
    expect(live.netUsd).toBeNull();
    expect(live.degraded).toContain('CrossEx 账户读取失败');
    // 累计年化拒绝输出（当前端点缺失）。
    const cum = data.cumulative as Record<string, unknown>;
    expect(cum.dietz).toBeNull();
  });

  it('重开比较：注入模拟器时逐腿列出费用与滑点、回本天数按非正分母拒绝', async () => {
    const simulateBoros = async (_addr: string, intent: 'close' | 'open', _legs: Array<{ marketId: number }>) => ({
      legs: [
        {
          marketId: 1,
          marketName: 'm1',
          venue: 'HYPERLIQUID',
          base: 'BTC',
          direction: 'short' as const,
          execApr: 0.05,
          worstApr: 0.06,
          estFillSize: 100,
          shortfallSize: 0,
          bookStatus: 'OK' as const,
          marginRequired: 10,
          slippageApr: 0.01,
          sizing: { targetSize: 100, deltaSize: -100, limitSize: 100 },
          takerFeeCost: 0.5,
          fillVsMarkCost: 0.2,
        },
      ],
      receiveLeg: null,
      estSpreadApr: 0.031,
      worstSpreadApr: 0.028,
      costToCrossSize: 0.7,
      feeDragApr: 0.001,
      marginRequiredTotal: 10,
      hedgedSize: 100,
      unhedgedSize: 0,
      collateral: 'USDT',
      collateralPriceUsd: 1,
      marginMode: 'cross' as const,
      bands: {},
    });
    const readers = fakeReaders({
      assetView: async () => ({
        ...emptyAssetView(),
        assets: [
          {
            base: 'BTC',
            supported: true,
            priceUsd: 50_000,
            earliestSec: null,
            perpOpen: [],
            perpClosed: [],
            borosOpen: [
              {
                marketId: 1,
                venue: 'HYPERLIQUID',
                spreadVenues: null,
                maturity: Date.now() / 1000 + 86_400_000 / 1000,
                collateral: 'USDT',
                side: 'SHORT',
                sizeToken: 100,
                notionalUsd: 5_000,
                entryApr: 0.04,
                markApr: 0.039,
                floatingApr: 0.0,
                liquidationApr: null,
                suggestedLiquidationApr: null,
                toSuggestedUsd: null,
                toSuggestedToken: null,
                marginMode: 'cross',
                settleUsd: 0,
                mtmUsd: 5,
                imUsd: 60,
                settleFeeApr: 0.0001,
              },
            ],
            borosHistory: [],
          },
        ],
        borosMargin: [],
      }),
    });
    app = makeReviewApp(readers, { simulateBoros: simulateBoros as never });
    const prevAddr = process.env.BOROS_ROOT_ADDRESS;
    process.env.BOROS_ROOT_ADDRESS = '0x1111111111111111111111111111111111111111';
    try {
    const { data } = await get(app);
    const reopen = data.reopen as Record<string, unknown>;
    const legs = reopen.legs as Array<{ kind: string; feeUsd: number | null; slippageUsd: number | null }>;
    expect(legs.filter((l) => l.kind === 'CLOSE')).toHaveLength(1);
    expect(legs.filter((l) => l.kind === 'REOPEN')).toHaveLength(1);
    // close 与 open 各一腿：fee = 0.5 × 1 USD，slippage = 0.2 × 1 USD。
    expect(legs[0].feeUsd).toBeCloseTo(0.5, 9);
    expect(legs[0].slippageUsd).toBeCloseTo(0.2, 9);
    // 一次性成本 = 2×(0.5+0.2) = 1.4；回本天数：分母（30 天 MTD）不足 → null。
    expect(reopen.oneOffCostUsd).toBeCloseTo(1.4, 9);
    expect(reopen.recoveryDaysUsd).toBeNull();
    expect(reopen.reopenSpreadApr).toBeCloseTo(0.031, 9);
    } finally {
      if (prevAddr === undefined) delete process.env.BOROS_ROOT_ADDRESS;
      else process.env.BOROS_ROOT_ADDRESS = prevAddr;
    }
  });
});
