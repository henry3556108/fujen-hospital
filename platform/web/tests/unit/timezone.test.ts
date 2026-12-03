import { afterEach, describe, expect, it } from 'vitest';
import { formatDay, formatMinute, formatTime, taipeiInputToIso } from '../../src/components/format';
import { formatTime as fhirFormatTime } from '../../src/pages/fhir/types';
import { fmtDate, fmtDateTime } from '../../src/pages/llm/parts';

// 審查 3.8：全站時間一律台灣時間（Asia/Taipei），不受瀏覽器或主機時區影響。
const original = process.env.TZ;
// zh-TW 的日期與時間之間是窄空白（U+2009），比對前統一成一般空白
const plain = (s: string) => s.replace(/\s/g, ' ');
afterEach(() => {
  process.env.TZ = original;
});

describe.each(['UTC', 'America/New_York', 'Asia/Taipei'])('瀏覽器時區 %s', (tz) => {
  it('API 的 UTC 時間顯示成台灣時間', () => {
    process.env.TZ = tz;
    expect(plain(formatTime('2026-12-03T17:04:05Z'))).toBe('2026/12/4 01:04:05');
    expect(plain(formatTime('2026-12-03T17:04:05'))).toBe('2026/12/4 01:04:05'); // 不帶時區＝UTC
    expect(plain(fhirFormatTime('2026-12-03T17:04:05+00:00'))).toBe('2026/12/4 01:04:05');
    expect(formatDay('2026-12-03T17:04:05Z')).toBe('2026-12-04');
    expect(formatMinute('2026-12-03T17:04:05Z')).toBe('2026-12-04 01:04');
    expect(fmtDate('2026-12-03T17:04:05Z')).toBe('2026/12/04');
    expect(fmtDateTime('2026-12-03T17:04:05Z')).toBe('2026/12/04 01:04');
  });

  it('篩選欄位輸入的時間視為台灣時間', () => {
    process.env.TZ = tz;
    expect(taipeiInputToIso('2026-12-04T01:04')).toBe('2026-12-03T17:04:00.000Z');
  });
});

it('沒有時間顯示「—」，無法解析的原樣顯示', () => {
  expect(formatTime(null)).toBe('—');
  expect(formatTime('不是時間')).toBe('不是時間');
});
