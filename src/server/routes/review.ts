/**
 * `/api/review` — 组合复盘：月度表、累计口径、收益归因、债务影响、重开比较、
 * 数据与校准（历史估算值/用户参考值/审计）。见 docs/adr/0003 与 issue #14。
 *
 * 页面持续更新的机制（验收 #1/#10）：
 * - 月份由 `reviewMonths(now)` 生成，跨月自动出现新月份，无需改代码；
 * - 每次 GET 把实时快照落盘（同日替换），月末最近的一条自动成为下月期初候选；
 * - 历史一旦结算（月末已过）即冻结：展示用 store 的月末值，手工修正走
 *   PUT 接口并写审计。
 *
 * 重计算（归因/重开模拟/债息窗口）走 5 分钟 TTL 缓存 —— 复盘页的重算成本
 * 与交易面板的实时节奏无关，5 分钟内重复打开读同一份。
 */
import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../app';
import { TTL } from '../cache';
import { CoreError, type ErrorCategory } from '../../core/errors';
import { REVIEW_START_MS, ReviewFile, type ReviewFlowRow, type ReviewMonthInput, type ReviewSnapshot, cnsDayKey } from '../review/store';
import { createReviewReaders, type ReviewReaders } from '../review/read';
import { buildAttribution, realizedNetUsd, STABLE_COINS, type ReviewAttribution } from '../review/attribution';
import { buildMonthlyTable, buildCumulative, type ReviewMonthRow, type ReviewCumulative } from '../review/months';
import { debtInfluenceOf, buildReopenComparison, reopenDebtOutcome, type ReviewReopenComparison } from '../review/reopen';
import type { ReviewDebtRow } from '../review/read';
import { touchOf } from '../../core/estimate/books';
import { checkBookOf } from '../deepBook';
import { configuredRoot, createPairPricer } from './borosPair';

/** 归因/重开/债息窗口的重算节奏：5 分钟。 */
const REVIEW_HEAVY_TTL = TTL.fills;

const parseBodyNum = (v: unknown, name: string): number | null => {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new CoreError(`${name} must be a finite number`, 'validation');
  return n;
};

const REVIEW_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** 重开后每日预计净收益的已实现部分：日均（当月 MTD 满 7 天用当月，否则用累计满 30 天）。 */
function estimateDailyNetUsd(months: ReviewMonthRow[], cumulative: ReviewCumulative, nowMs: number): { usd: number | null; basis: string } {
  const current = months.find((m) => m.isCurrent);
  if (current && current.netPnl !== null) {
    const days = (nowMs - current.startMs) / 86_400_000;
    if (days >= 7) return { usd: current.netPnl / days, basis: `当月 MTD 净赚 ÷ ${Math.floor(days)} 天` };
  }
  if (cumulative.netPnl !== null) {
    const days = (nowMs - cumulative.startMs) / 86_400_000;
    if (days >= 30) return { usd: cumulative.netPnl / days, basis: `累计净赚 ÷ ${Math.floor(days)} 天` };
  }
  return { usd: null, basis: '期间不足（当月 <7 天且累计 <30 天），重开后每日净收益不可估' };
}

/** 窗口内利息实付，分币 USD（稳定币 1:1；其他币保留原币、USD 为 null）。 */
function interestByCoin(rows: Array<{ liabilityCoin?: string; interest?: string }>): { items: Array<{ coin: string; usd: number | null; raw: number }>; usdTotal: number | null } {
  const byCoin = new Map<string, number>();
  for (const r of rows) {
    const coin = (r.liabilityCoin ?? '?').toUpperCase();
    byCoin.set(coin, (byCoin.get(coin) ?? 0) + (Number(r.interest) || 0));
  }
  const items = [...byCoin.entries()].map(([coin, raw]) => ({ coin, raw, usd: STABLE_COINS.has(coin) ? raw : null }));
  return { items, usdTotal: items.every((i) => i.usd !== null) ? items.reduce((s, i) => s + (i.usd ?? 0), 0) : null };
}

export function reviewRoutes(deps: AppDeps) {
  // Test seam：review 测试注入假 readers / 假 Boros 模拟器（镜像真实 schema）。
  const readers: ReviewReaders = deps.review?.readers ?? createReviewReaders(deps);
  const simulateOverride = deps.review?.simulateBoros;
  const review = new ReviewFile(deps.dataDir);
  const pricer = createPairPricer(deps);

  return async function plugin(app: FastifyInstance): Promise<void> {
    app.get('/review', async (req, reply) => {
      const fresh = (req.query as { fresh?: string }).fresh === '1';
      const nowMs = Date.now();
      const store = review.read();

      // 1. 实时快照（2s TTL；fresh 时强制重读）。
      const live = await readers.live(fresh);

      // 2. 快照落盘：距上一条 10 分钟以上才追加（同日替换），V2 可观测。
      const last = store.snapshots[store.snapshots.length - 1];
      if (!last || nowMs - last.atMs > 600_000) {
        review.appendSnapshot({
          atMs: nowMs,
          netUsd: live.netUsd,
          crossexUsd: live.crossexUsd,
          borosUsd: live.borosUsd,
          walletUsd: live.walletUsd,
          borrowUsd: live.borrowUsd,
          marginUsedUsd: live.marginUsedUsd,
          degraded: live.degraded,
        });
      }

      // 3. 归因（两个窗口，5 分钟 TTL）。
      const currentMonth = new Date(nowMs + 8 * 3_600_000).toISOString().slice(0, 7);
      const mtdStartMs = Date.parse(`${currentMonth}-01T00:00:00+08:00`);
      const attribution = {
        mtd: (
          await deps.cache.get('review:attr:mtd', REVIEW_HEAVY_TTL, () => buildAttribution(readers, deps, Math.max(mtdStartMs, REVIEW_START_MS), nowMs))
        ).value,
        full: (
          await deps.cache.get('review:attr:full', REVIEW_HEAVY_TTL, () => buildAttribution(readers, deps, REVIEW_START_MS, nowMs))
        ).value,
      };
      const realized = { mtd: realizedNetUsd(attribution.mtd), full: realizedNetUsd(attribution.full) };

      // 4. 月度表 + 累计。
      const months = buildMonthlyTable({
        store,
        nowMs,
        liveNetUsd: live.netUsd,
        liveBorrowUsd: live.borrowUsd,
        liveStrategyCapitalUsd: live.strategyCapitalUsd,
        realizedByWindow: () => realized.mtd,
      });
      const cumulative = buildCumulative({ store, nowMs, liveNetUsd: live.netUsd, liveBorrowUsd: live.borrowUsd, liveStrategyCapitalUsd: live.strategyCapitalUsd });

      // 5. 债务影响：逐币实时 + 7/30 天与起点以来实付利息（5 分钟 TTL）。
      // 单个窗口读取失败只降级该窗口（缺口 + 原因），不把整个 /api/review
      // 打成 4xx/5xx（round-1 阻断项 2）。
      const interestDegrade: string[] = [];
      const interestWindow = async (key: string, label: string, fromMs: number) => {
        try {
          return (
            await deps.cache.get(key, REVIEW_HEAVY_TTL, async () => {
              const { rows } = await readers.interestWithin(fromMs, nowMs);
              return interestByCoin(rows);
            })
          ).value;
        } catch (err) {
          interestDegrade.push(`债息窗口（${label}）读取失败：${err instanceof Error ? err.message : String(err)}；该窗口按缺口展示`);
          return { items: [], usdTotal: null };
        }
      };
      const interest = {
        last7: await interestWindow('review:interest:7', '近 7 天', nowMs - 7 * 86_400_000),
        last30: await interestWindow('review:interest:30', '近 30 天', nowMs - 30 * 86_400_000),
        sinceStart: await interestWindow('review:interest:start', '起点以来', REVIEW_START_MS),
        degraded: interestDegrade,
      };

      const debt = debtInfluenceOf(live);

      // 6. 重开比较（5 分钟 TTL；逐腿用实时盘口与 pair 模拟器）。
      // 已实现日均先算好：缓存命中时也要用它做债息侧的同源覆盖。
      const daily = estimateDailyNetUsd(months, cumulative, nowMs);
      const comparison = (
        await deps.cache.get('review:reopen', REVIEW_HEAVY_TTL, async () => {
          // 重开比较需要的当前腿来自全期资产视图（perpOpen/borosOpen 都是当前持仓）。
          // 读取失败必须与「真的没有持仓」区分（round-2 阻断项）：把失败原因传给
          // buildReopenComparison，整个重开比较降级（成本/名义 → null，不落 0），
          // 绝不输出「当前无 Boros 腿」的假事实；原因随缓存值一起存活（TTL 内同降级）。
          const state: { error: string | null } = { error: null };
          const assetView = await readers.assetView(Math.floor(REVIEW_START_MS / 1000), false).catch((err) => {
            state.error = err instanceof Error ? err.message : String(err);
            return null;
          });
          const perpLegs = (assetView?.assets.flatMap((g) => g.perpOpen) ?? []).map((p) => ({
            symbol: p.symbol,
            venue: p.venue,
            side: p.side,
            notionalUsd: p.notionalUsd,
          }));
          const borosLegs = (assetView?.assets.flatMap((g) => g.borosOpen) ?? []).map((b) => ({
            marketId: b.marketId,
            venue: b.venue,
            side: b.side,
            sizeToken: b.sizeToken,
            collateral: b.collateral,
            notionalUsd: b.notionalUsd,
          }));
          // 资产视图内部降级（round-3 阻断项）：部分视图不抛错、只带
          // perpAvailable=false + warnings 返回 —— positions 读取失败时 perp 腿
          // 静默消失、剩余 Boros-only 成本是假精确值。把结构化缺口与视图
          // warnings 一起透传给 buildReopenComparison（原因进 degrade、成本置
          // null），绝不静默丢弃。
          const assetViewDegrade: string[] = [];
          if (assetView) {
            if (!assetView.perpAvailable) {
              assetViewDegrade.push('资产视图缺 perp 持仓（Gate 持仓读取失败或未配置 Gate），重开比较仅含已读到的腿');
            }
            if (!assetView.interest.available) assetViewDegrade.push('资产视图债息读取不可用，相关合计缺债息');
            if (!assetView.convertLoss.available) assetViewDegrade.push('资产视图换汇损失读取不可用，相关合计缺换汇损失');
            assetViewDegrade.push(...assetView.warnings);
          }
          const symbols = [...new Set(perpLegs.map((p) => p.symbol))];
          const books = new Map<string, Awaited<ReturnType<typeof checkBookOf>>>();
          for (const symbol of symbols) books.set(symbol, await checkBookOf(deps, symbol));
          const address = configuredRoot();
          const inner = await buildReopenComparison(deps, readers, {
            live,
            perpLegs,
            borosLegs,
            books,
            borosAddress: address && /^0x[0-9a-fA-F]{40}$/.test(address) ? address.toLowerCase() : null,
            realizedDailyNetUsd: daily.usd,
            assetViewError: state.error,
            perpLegsAvailable: assetView ? assetView.perpAvailable : false,
            assetViewDegrade,
            simulateBoros: simulateOverride ?? (async (addr, intent, legs) => {
              try {
                const { simulation } = await pricer.priceRequest({ address: addr, intent, legs }, false);
                return simulation;
              } catch {
                return null;
              }
            }),
          });
          return { ...inner, dailyNetBasis: daily.basis };
        })
      ).value;
      // 同源覆盖（round-1 交付提醒）：债息节省/每日净收益/回本天数用本次请求
      // 的即时 debt 与 daily 重算 —— 缓存窗口（5 分钟）内 borrowUsd、利率、净值
      // 变化时，「债务影响」与「重开比较」两处仍取同一来源。
      const reopen = { ...comparison, ...reopenDebtOutcome(debt, daily.usd, comparison.oneOffCostUsd) };
      // basis 同步同源覆盖（round-2 非阻断备注）：daily 在本次请求里用新鲜
      // months/cumulative 重算，缓存命中时 comparison.dailyNetBasis 可能滞后，
      // 与 dailyNetAfterUsd 的重算一起取本次请求的值。
      reopen.dailyNetBasis = daily.basis;

      return reply.ok({
        startMs: REVIEW_START_MS,
        startIso: '2026-08-31T00:00:00+08:00',
        nowMs,
        months,
        cumulative,
        realized,
        attribution,
        interest,
        debt,
        reopen,
        live,
        audit: store.audit.slice(-50).reverse(),
      });
    });

    // ---- 数据与校准：手工录入（每次修正写审计，验收 #10）----
    app.put('/review/month', async (req, reply) => {
      const body = req.body as Partial<ReviewMonthInput>;
      if (typeof body.month !== 'string' || !REVIEW_MONTH_RE.test(body.month)) {
        throw new CoreError('month must be YYYY-MM', 'validation');
      }
      const input: ReviewMonthInput = {
        month: body.month,
        endEquityUsd: parseBodyNum(body.endEquityUsd, 'endEquityUsd'),
        endBorrowUsd: parseBodyNum(body.endBorrowUsd, 'endBorrowUsd'),
        source: body.source === 'CURVE_ESTIMATE' ? 'CURVE_ESTIMATE' : 'USER',
        precisionUsd: parseBodyNum(body.precisionUsd, 'precisionUsd'),
        note: typeof body.note === 'string' ? body.note : undefined,
      };
      const next = review.putMonth(input);
      return reply.ok(next.months[body.month]);
    });

    app.put('/review/flow', async (req, reply) => {
      const body = req.body as Partial<ReviewFlowRow>;
      const kind = body.kind;
      if (kind !== 'DEPOSIT' && kind !== 'WITHDRAW' && kind !== 'INTERNAL') {
        throw new CoreError('kind must be DEPOSIT | WITHDRAW | INTERNAL', 'validation');
      }
      if (typeof body.atMs !== 'number' || !Number.isFinite(body.atMs)) throw new CoreError('atMs must be a unix ms', 'validation');
      const amount = parseBodyNum(body.amountUsd, 'amountUsd');
      if (amount === null) throw new CoreError('amountUsd is required', 'validation');
      const id = typeof body.id === 'string' && body.id.length > 0 ? body.id : `flow-${Date.now()}`;
      const row: ReviewFlowRow = { id, kind, atMs: body.atMs, amountUsd: amount, note: typeof body.note === 'string' ? body.note : undefined };
      review.putFlow(row);
      return reply.ok(row);
    });

    app.delete('/review/flow/:id', async (req, reply) => {
      const id = (req.params as { id: string }).id;
      review.removeFlow(id);
      return reply.ok({ id });
    });

    app.put('/review/ref', async (req, reply) => {
      const body = req.body as { month?: string; pageUsd?: number | null; sumUsd?: number | null; note?: string };
      if (typeof body.month !== 'string' || !REVIEW_MONTH_RE.test(body.month)) {
        throw new CoreError('month must be YYYY-MM', 'validation');
      }
      const row = {
        month: body.month,
        pageUsd: parseBodyNum(body.pageUsd, 'pageUsd'),
        sumUsd: parseBodyNum(body.sumUsd, 'sumUsd'),
        note: typeof body.note === 'string' ? body.note : undefined,
      };
      review.putRef(row);
      return reply.ok(row);
    });

    app.get('/review/snapshots', async (_req, reply) => {
      const store = review.read();
      return reply.ok({ snapshots: store.snapshots, todayKey: cnsDayKey(Date.now()) });
    });
  };
}

export type { ReviewMonthRow, ReviewCumulative, ReviewAttribution, ReviewReopenComparison, ReviewDebtRow, ReviewSnapshot };
