/**
 * 组合复盘的取数层：实时组合快照、窗口内债息、账本归集、资产视图窗口。
 *
 * 数据源（issue「数据来源与材料核对」）：
 * - CrossEx `getCrossexAccount`：`assets[].balance/equity/liability` 与
 *   `marginBalance`。**equity 已是净权益（含借款影响）**——借款本金单独从
 *   `liability` 读取并单独展示，绝不再次从净值扣减（与 rebalance 的
 *   bucketsFrom 同一约定）。
 * - `getCrossexInterestRate`：逐币逐小时的当前借款利率（×24×365 = 年化）。
 * - `listCrossexHistoryMarginInterests`：逐小时实付利息（窗口内分币汇总）。
 * - `listCrossexAccountBook`：账本逐行，按 statementType 归集（未归入已知
 *   类别的类型**单列展示**，不猜、不静默置零）。
 * - Boros 抵押区：`/boros/margin` 同款读取（`borosMarginOf`），equityUsd 入组合。
 * - 钱包：Gate spot 的 USDT/USDC（稳定币 1:1 USD 口径）。
 * - 资产视图（assetView）：持仓、Boros 腿与历史窗口 —— 重开比较与归因复用。
 */
import type { CrossexAccount, CrossexInterestRate } from 'gate-api';
import type { AppDeps } from '../app';
import { TTL } from '../cache';
import { bucketsFrom, type Bucket } from '../../core/rebalance/plan';
import { INTEREST_PAGE_SIZE, INTEREST_MAX_PAGES, type InterestRowLike } from '../interestLedger';
import { fetchBorosMarkets, fetchBorosCollaterals, resolveBorosFetch, resolveCollateralPricesUsd, type BorosMarket, type BorosCollateralZone } from '../../core/boros/client';
import { borosMarginOf, type AssetBorosMarginOut, type AssetGroupOut, type AssetViewOut } from '../routes/assetView';
import type { FetchLike } from '../../core/boros/client';
import { assetViewBuilderFor } from '../routes/assetView';
import { configuredRoot } from '../routes/borosPair';
import { CoreError } from '../../core/errors';

export interface ReviewDebtRow {
  coin: string;
  venue: string;
  borrowUsd: number;
  /** 当前实际借款利率（年化，小数）。null = 利率接口没给出该币。 */
  ratePerYear: number | null;
  /** 按当前余额与利率折算的每天利息。 */
  interestPerDayUsd: number;
}

export interface ReviewLiveSnapshot {
  atMs: number;
  crossexUsd: number | null;
  /** Boros 各抵押账户权益合计；有未定价 collateral 时为 null（不猜）。 */
  borosUsd: number | null;
  /** Gate spot 的 USDT+USDC（稳定币 1:1 USD 口径）。 */
  walletUsd: number | null;
  netUsd: number | null;
  /** Σ assets[].liability（CrossEx 借款本金，单独展示，不重复扣减）。 */
  borrowUsd: number;
  /** CrossEx 持仓占用初始保证金。 */
  marginUsedUsd: number | null;
  /** 策略占用总资金：perp 初始保证金 + Boros 初始保证金。 */
  strategyCapitalUsd: number | null;
  debts: ReviewDebtRow[];
  degraded: string[];
  /** 读取是否含有缓存的陈旧部分（stale 语义与 /api/account 相同）。 */
  stale: boolean;
}

const num = (v: string | number | undefined | null): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export interface ReviewReaders {
  live(fresh: boolean): Promise<ReviewLiveSnapshot>;
  interestWithin(fromMs: number, toMs: number): Promise<{ rows: InterestRowLike[]; capped: boolean }>;
  accountBookWindow(fromMs: number, toMs: number): Promise<{ rows: Array<{ statementType?: string; coin?: string; change?: string; createTime?: string }>; capped: boolean }>;
  assetView(sinceSec: number, fresh: boolean): Promise<AssetViewOut>;
  feeRows(fresh: boolean): Promise<Array<{ exchangeType?: string; futureMakerFee?: string; futureTakerFee?: string; spotMakerFee?: string; spotTakerFee?: string; specialFeeList?: Array<{ symbol: string; makerFeeRate: string; takerFeeRate: string }> }>>;
}

/** 组装全部取数入口；route 与测试共用（测试可整体替换）。 */
export function createReviewReaders(deps: AppDeps): ReviewReaders {
  const fetchImpl: FetchLike = resolveBorosFetch(deps.borosFetch);
  const crossEx = () => deps.getClients().crossEx;

  const borosPieces = async (fresh: boolean): Promise<{ zones: BorosCollateralZone[]; markets: BorosMarket[] }> => {
    const markets = (await deps.cache.get('boros:markets', TTL.boros, () => fetchBorosMarkets(fetchImpl), { fresh })).value;
    const address = configuredRoot();
    if (!address) return { zones: [], markets };
    const zones = (
      await deps.cache.get(`boros:collaterals:${address}`, TTL.boros, () => fetchBorosCollaterals(fetchImpl, address, markets), { fresh })
    ).value;
    return { zones, markets };
  };

  return {
    live: async (fresh) => {
      const degraded: string[] = [];
      let stale = false;

      const accountQ = await deps.cache
        .get('account', TTL.live, async () => (await crossEx().getCrossexAccount()).body, { fresh })
        .catch(() => null);
      if (accountQ === null) degraded.push('CrossEx 账户读取失败');
      else stale = stale || accountQ.stale;
      const account = accountQ?.value as CrossexAccount | undefined;

      const ratesQ = await deps.cache
        .get('interest:rate', TTL.static, async () => (await crossEx().getCrossexInterestRate()).body)
        .catch(() => null);
      const rates = (ratesQ?.value ?? []) as CrossexInterestRate[];

      const walletQ = await deps.cache
        .get('review:wallet', TTL.live, async () => (await deps.getClients().spot.listSpotAccounts()).body ?? [])
        .catch(() => null);
      if (walletQ === null) degraded.push('钱包（Gate spot）读取失败');
      else stale = stale || walletQ.stale;

      let borosRows: AssetBorosMarginOut[] = [];
      let borosDegraded = false;
      const address = configuredRoot();
      if (!address) {
        degraded.push('未配置 BOROS_ROOT_ADDRESS，Boros 权益未计入');
        borosDegraded = true;
      } else {
        try {
          const { zones, markets } = await borosPieces(fresh);
          borosRows = borosMarginOf(zones, markets);
        } catch {
          degraded.push('Boros 抵押区读取失败');
          borosDegraded = true;
        }
      }

      // Boros margin 的桶列出全部；未定价（无 collateral 价格）的桶不能入 USD 合计。
      const unpricedBoros = borosRows.filter((b) => b.equityUsd === null);
      if (unpricedBoros.length > 0) {
        degraded.push(`Boros 抵押 ${unpricedBoros.map((b) => b.collateral).join('/')} 无 USD 价格，未计入合计`);
        borosDegraded = true;
      }

      const borosUsd = borosDegraded
        ? null
        : borosRows.reduce((s, b) => s + (b.equityUsd ?? 0), 0);
      const walletUsd = walletQ
        ? ['USDT', 'USDC'].reduce((s, coin) => {
            const row = (walletQ.value as Array<{ currency?: string; available?: string; locked?: string }>).find((r) => r.currency === coin);
            return s + (num(row?.available) + num(row?.locked));
          }, 0)
        : null;
      const crossexUsd = account
        ? (account.assets ?? []).reduce((s, a) => s + num(a.equity), 0)
        : null;
      const borrowRows: ReviewDebtRow[] = account
        ? (account.assets ?? []).flatMap((a) => {
            const borrow = Math.abs(num(a.liability));
            if (borrow <= 0) return [];
            const rate = rates.find((r) => r.coin === a.coin && r.exchangeType === a.exchangeType);
            const hourly = rate ? num(rate.hourInterestRate) : 0;
            return [{
              coin: a.coin ?? '?',
              venue: a.exchangeType ?? '?',
              borrowUsd: borrow,
              ratePerYear: rate ? hourly * 24 * 365 : null,
              interestPerDayUsd: borrow * hourly * 24,
            }];
          })
        : [];
      const parts = [crossexUsd, borosUsd, walletUsd];
      const netUsd = parts.some((p) => p === null) ? null : (parts as number[]).reduce((s, p) => s + p, 0);

      const perpImUsd = await deps.cache
        .get('review:perp-im', TTL.live, async () => {
          const view = await assetViewBuilderFor(deps)({ address: address ?? '', requestedSinceSec: null, legSince: new Map(), fresh: false, freshLive: false });
          return view.assets.flatMap((g) => g.perpOpen).reduce((s, p) => s + p.imUsd, 0);
        })
        .then(({ value }) => value)
        .catch(() => null);
      if (perpImUsd === null) degraded.push('perp 初始保证金读取失败');
      const borosImUsd = borosRows.reduce((s, b) => {
        // equity − available = 已提交的初始保证金。
        const committed = b.availableUsd === null ? null : (b.equityUsd ?? 0) - b.availableUsd;
        return s + (committed === null || !Number.isFinite(committed) || committed < 0 ? 0 : committed);
      }, 0);
      const strategyCapitalUsd = perpImUsd === null ? null : perpImUsd + borosImUsd;

      return {
        atMs: Date.now(),
        crossexUsd,
        borosUsd,
        walletUsd,
        netUsd,
        borrowUsd: (account ? (account.assets ?? []).reduce((s, a) => s + Math.abs(num(a.liability)), 0) : 0),
        marginUsedUsd: account ? num(account.initialMargin) : null,
        strategyCapitalUsd,
        debts: borrowRows,
        degraded,
        stale,
      };
    },

    interestWithin: async (fromMs, toMs) => {
      const rows: InterestRowLike[] = [];
      let capped = false;
      for (let page = 1; ; page += 1) {
        if (page > INTEREST_MAX_PAGES) {
          capped = true;
          break;
        }
        const batch = (await crossEx().listCrossexHistoryMarginInterests({ from: fromMs, to: toMs, page, limit: INTEREST_PAGE_SIZE })).body ?? [];
        rows.push(...batch);
        if (batch.length < INTEREST_PAGE_SIZE) break;
      }
      return { rows, capped };
    },

    accountBookWindow: async (fromMs, toMs) => {
      const rows: Array<{ statementType?: string; coin?: string; change?: string; createTime?: string; businessId?: string; exchangeType?: string }> = [];
      let capped = false;
      for (let page = 1; ; page += 1) {
        if (page > INTEREST_MAX_PAGES) {
          capped = true;
          break;
        }
        const batch = (await crossEx().listCrossexAccountBook({ from: fromMs, to: toMs, page, limit: INTEREST_PAGE_SIZE })).body ?? [];
        rows.push(...batch);
        if (batch.length < INTEREST_PAGE_SIZE) break;
      }
      return { rows, capped };
    },

    assetView: async (sinceSec, fresh) => {
      const address = configuredRoot();
      if (!address) throw new CoreError('未配置 BOROS_ROOT_ADDRESS，资产视图不可用', 'not-configured');
      return assetViewBuilderFor(deps)({ address, requestedSinceSec: sinceSec, legSince: new Map(), fresh, freshLive: false });
    },

    feeRows: async (fresh) =>
      (
        await deps.cache.get('fees', TTL.static, async () => (await crossEx().getCrossexFee()).body, { fresh })
      ).value as Awaited<ReturnType<ReviewReaders['feeRows']>>,
  };
}

/** 复盘口径的账本桶（与 bucketsFrom 同一约定，供 route 层复用）。 */
export type ReviewBucket = Bucket;
export const reviewBuckets = bucketsFrom;
