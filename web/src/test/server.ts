import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import type { ApiMeta, RebalanceView, ReviewResponse } from '../api/types';

/** Shared msw server — tests add handlers per-case with server.use(...). */
export const server = setupServer(
  http.get('/api/boros/agent', () =>
    HttpResponse.json(
      env({
        configured: false,
        root: null,
        rootMasked: null,
        accountId: null,
        expiry: null,
        expired: false,
        canProvision: true,
      }),
    ),
  ),
  // Default: no rebate. A rebated-account case overrides this with server.use.
  http.get('/api/boros/rebate', () => HttpResponse.json(env(null))),
  http.get('/api/asset-prefs/:book', () => HttpResponse.json(env({ sinceByAsset: {}, exclusions: {}, legSince: {} }))),
  http.get('/api/rebalance', async () => {
    const { makeRebalanceView } = await import('./fixtures');
    return HttpResponse.json(env<RebalanceView>(makeRebalanceView()));
  }),
  // Default: no TWAP. A case with one serves it with twapHandler.
  http.get('/api/twap', () => HttpResponse.json(env({ jobs: [] }))),
  http.post('/api/asset-prefs/import', () => HttpResponse.json(env({}))),
  // Default: an empty portfolio-review book. App-level tests mount every tab,
  // so the review tab polls /api/review and needs a handler here. A case with
  // content serves its own fixture with server.use(...).
  http.get('/api/review', () =>
    HttpResponse.json(
      env<ReviewResponse>({
        startMs: 0,
        startIso: '1970-01-01T08:00:00+08:00',
        nowMs: 0,
        months: [],
        cumulative: {
          startMs: 0,
          v0: { usd: null, borrowUsd: null, source: 'GAP' },
          v1: { usd: null, borrowUsd: null, source: 'GAP' },
          depositsUsd: 0,
          withdrawalsUsd: 0,
          netPnl: null,
          dietz: null,
          strategyDietz: null,
          quality: 'gap',
          degrade: [],
        },
        realized: { mtd: null, full: null },
        attribution: {
          mtd: emptyAttribution(),
          full: emptyAttribution(),
        },
        interest: { last7: { items: [], usdTotal: null }, last30: { items: [], usdTotal: null }, sinceStart: { items: [], usdTotal: null }, degraded: [] },
        debt: { rows: [], totalBorrowUsd: 0, interestPerDayUsd: 0, savings: [], degrade: [] },
        reopen: {
          atMs: 0,
          legs: [],
          oneOffCostUsd: null,
          oneOffDegrade: [],
          interestSavings: [],
          currentInterestPerDayUsd: 0,
          dailyNetAfterUsd: null,
          recoveryDaysUsd: null,
          reopenSpreadApr: null,
          reopenCollateral: null,
          reopenNotionalUsd: null,
          blocked: [],
          degrade: [],
        },
        live: {
          atMs: 0,
          crossexUsd: null,
          borosUsd: null,
          walletUsd: null,
          netUsd: null,
          borrowUsd: 0,
          marginUsedUsd: null,
          strategyCapitalUsd: null,
          debts: [],
          degraded: [],
          stale: false,
        },
        audit: [],
      }),
    ),
  ),
  // Default: data sharing off, nothing locking it, already answered (no one-time card).
  http.get('/api/sharing', () => HttpResponse.json(env({ on: false, saved: false, locked: null, asked: true, lastSentAt: null, lastError: null }))),
);

/** Wrap data in the backend's success envelope. */
export function env<T>(data: T, meta: Partial<ApiMeta> = {}): { ok: true; data: T; meta: ApiMeta } {
  return { ok: true, data, meta: { ts: Date.now(), ...meta } };
}

function emptyAttribution(): ReviewResponse['attribution']['mtd'] {
  return { fromMs: 0, toMs: 0, ledgerCapped: false, groups: [], boros: null, perp: null, degrade: [] };
}
