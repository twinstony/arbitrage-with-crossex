import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ReviewFile, cnsDayKey, type ReviewMonthInput, type ReviewSnapshot } from '../../src/server/review/store';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-store-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const month: ReviewMonthInput = {
  month: '2026-09',
  endEquityUsd: 21_067.51,
  endBorrowUsd: 3_500,
  source: 'CURVE_ESTIMATE',
  precisionUsd: 150,
};

describe('ReviewFile', () => {
  it('首启播种五笔充值与三个月日历参考', () => {
    const store = new ReviewFile(dir);
    const data = store.read();
    // 五笔合计 20,444.2230419 USD。
    expect(data.flows).toHaveLength(5);
    expect(data.flows.reduce((s, f) => s + f.amountUsd, 0)).toBeCloseTo(20_444.2230419, 6);
    // 期后三笔 17,000.3044559；8 月 26 日两笔属期前，留档但不会被期后资金流计入。
    const after = data.flows.filter((f) => f.atMs >= Date.parse('2026-08-30T16:00:00Z'));
    expect(after.reduce((s, f) => s + f.amountUsd, 0)).toBeCloseTo(17_000.3044559, 6);
    expect(data.dailyRefs['2026-09']).toMatchObject({ pageUsd: 10.08, sumUsd: -15.34 });
  });

  it('putMonth 持久化，重启后读取', () => {
    const store = new ReviewFile(dir);
    store.putMonth(month);
    expect(new ReviewFile(dir).read().months['2026-09']).toMatchObject({ endEquityUsd: 21_067.51, source: 'CURVE_ESTIMATE' });
  });

  it('快照同日替换旧值', () => {
    const store = new ReviewFile(dir);
    const snap: ReviewSnapshot = { atMs: Date.parse('2026-12-14T08:00:00Z'), netUsd: 21_067.51, crossexUsd: 18_000, borosUsd: 2_000, walletUsd: 1_067.51, borrowUsd: 3_500, marginUsedUsd: 900, degraded: [] };
    store.appendSnapshot(snap);
    store.appendSnapshot({ ...snap, atMs: snap.atMs + 3_600_000, netUsd: 21_100 });
    const data = new ReviewFile(dir).read();
    expect(data.snapshots).toHaveLength(1);
    expect(data.snapshots[0].netUsd).toBe(21_100);
  });

  it('每次手工修正留审计记录', () => {
    const store = new ReviewFile(dir);
    store.putMonth(month);
    store.removeFlow('seed-deposit-1002');
    const data = new ReviewFile(dir).read();
    expect(data.audit.map((a) => a.action)).toEqual([`month:2026-09`, 'flow:seed-deposit-1002:remove']);
    expect(data.flows).toHaveLength(4);
  });

  it('坏 JSON 返回播种数据而非抛错', () => {
    fs.writeFileSync(path.join(dir, 'review.json'), '{not json', { mode: 0o600 });
    const data = new ReviewFile(dir).read();
    expect(data.flows).toHaveLength(5);
  });

  it('cnsDayKey 按 UTC+8 分日', () => {
    // 16:00 UTC = 次日 00:00 UTC+8。
    expect(cnsDayKey(Date.parse('2026-12-14T15:59:59Z'))).toBe('2026-12-14');
    expect(cnsDayKey(Date.parse('2026-12-14T16:00:00Z'))).toBe('2026-12-15');
  });
});
