import { describe, expect, it } from 'vitest';
import type { DiaryEntry, Note } from '../../types';
import {
  hasUnbackedChange,
  localSummary,
  overwriteRisk,
  payloadSummary,
  type LibrarySideSummary,
} from './compare';

const side = (p: Partial<LibrarySideSummary>): LibrarySideSummary => ({
  savedAt: 0,
  diaryCount: 0,
  diaryNewest: null,
  noteCount: 0,
  ...p,
});

const entry = (date: string): DiaryEntry => ({
  id: `d-${date}`,
  date,
  title: '',
  body: 'x'.repeat(100),
  createdAt: Date.parse(`${date}T00:00:00.000Z`),
  updatedAt: Date.parse(`${date}T00:00:00.000Z`),
});

const note = (id: string): Note => ({
  id,
  kind: 'note',
  title: '',
  body: 'n',
  tags: [],
  createdAt: 1764547200000,
  updatedAt: 1764547200000,
});

describe('overwriteRisk', () => {
  it('兩側一樣 = 沒有風險', () => {
    const s = side({ diaryCount: 3, diaryNewest: '2026-12-10', noteCount: 2 });
    expect(overwriteRisk(s, s)).toEqual({
      risky: false,
      diaryLoss: 0,
      noteLoss: 0,
      diaryNewer: false,
    });
  });

  it('被覆蓋側日記較多 → 算出會少掉幾篇', () => {
    const r = overwriteRisk(
      side({ diaryCount: 3, diaryNewest: '2026-12-10' }),
      side({ diaryCount: 7, diaryNewest: '2026-12-10' }),
    );
    expect(r.risky).toBe(true);
    expect(r.diaryLoss).toBe(4);
    expect(r.diaryNewer).toBe(false);
  });

  it('被覆蓋側便條較多 → 同樣算風險', () => {
    const r = overwriteRisk(side({ noteCount: 1 }), side({ noteCount: 5 }));
    expect(r.risky).toBe(true);
    expect(r.noteLoss).toBe(4);
  });

  it('篇數一樣但被覆蓋側的日記更新 → 仍算風險(較新的那幾天會不見)', () => {
    const r = overwriteRisk(
      side({ diaryCount: 5, diaryNewest: '2026-12-01' }),
      side({ diaryCount: 5, diaryNewest: '2026-12-11' }),
    );
    expect(r).toEqual({ risky: true, diaryLoss: 0, noteLoss: 0, diaryNewer: true });
  });

  it('保留側較新 → 覆蓋過去不會弄掉東西', () => {
    const r = overwriteRisk(
      side({ diaryCount: 5, diaryNewest: '2026-12-11' }),
      side({ diaryCount: 5, diaryNewest: '2026-12-01' }),
    );
    expect(r.risky).toBe(false);
  });

  it('被覆蓋側沒有該欄位(舊備份)= 沒東西可以弄掉', () => {
    const r = overwriteRisk(
      side({ diaryCount: 2, diaryNewest: '2026-12-10', noteCount: 2 }),
      side({ diaryCount: null, diaryNewest: null, noteCount: null }),
    );
    expect(r).toEqual({ risky: false, diaryLoss: 0, noteLoss: 0, diaryNewer: false });
  });

  it('保留側沒有該欄位(舊備份還原)= 本機那類資料不動,不算損失', () => {
    const r = overwriteRisk(
      side({ diaryCount: null, diaryNewest: null, noteCount: null }),
      side({ diaryCount: 9, diaryNewest: '2026-12-11', noteCount: 9 }),
    );
    expect(r).toEqual({ risky: false, diaryLoss: 0, noteLoss: 0, diaryNewer: false });
  });

  it('保留側有日記欄位但一篇都沒有,被覆蓋側有 → 警告', () => {
    const r = overwriteRisk(
      side({ diaryCount: 0, diaryNewest: null }),
      side({ diaryCount: 1, diaryNewest: '2026-12-11' }),
    );
    expect(r.risky).toBe(true);
    expect(r.diaryLoss).toBe(1);
    expect(r.diaryNewer).toBe(true);
  });
});

describe('localSummary / payloadSummary', () => {
  it('本機側:count 不會是 null,最新日期取最大值(不依賴陣列順序)', () => {
    const s = localSummary(
      [entry('2026-12-01'), entry('2026-12-11'), entry('2026-12-05')],
      [note('n1')],
      1764000000000,
    );
    expect(s).toEqual({
      savedAt: 1764000000000,
      diaryCount: 3,
      diaryNewest: '2026-12-11',
      noteCount: 1,
    });
  });

  it('本機側沒有日記 → diaryNewest = null 但 count = 0(不是 null)', () => {
    expect(localSummary([], [], 0)).toEqual({
      savedAt: 0,
      diaryCount: 0,
      diaryNewest: null,
      noteCount: 0,
    });
  });

  it('壞形狀的單筆(date 非字串)忽略,不連坐整份摘要', () => {
    const bad = { id: 'x', date: 123, body: 'b' } as unknown as DiaryEntry;
    expect(localSummary([entry('2026-12-02'), bad], [], 0).diaryNewest).toBe('2026-12-02');
  });

  it('備份 payload:選用欄位缺席 → null', () => {
    expect(payloadSummary({ savedAt: 5 })).toEqual({
      savedAt: 5,
      diaryCount: null,
      diaryNewest: null,
      noteCount: null,
    });
  });

  it('備份 payload:空陣列 → 0 而非 null(「有欄位但沒內容」與「沒有欄位」不同)', () => {
    expect(payloadSummary({ savedAt: 5, diary: [], notes: [] })).toEqual({
      savedAt: 5,
      diaryCount: 0,
      diaryNewest: null,
      noteCount: 0,
    });
  });

  it('備份 payload:有日記時算篇數與最新日期', () => {
    const s = payloadSummary({
      savedAt: 7,
      diary: [entry('2026-11-30'), entry('2026-12-09')],
      notes: [note('a'), note('b')],
    });
    expect(s).toEqual({ savedAt: 7, diaryCount: 2, diaryNewest: '2026-12-09', noteCount: 2 });
  });
});

describe('hasUnbackedChange', () => {
  const at = (updatedAt: number) => ({ updatedAt });

  it('沒有內容 = 沒有待備份(新使用者不該看到待備份)', () => {
    expect(hasUnbackedChange([], 0)).toBe(false);
    expect(hasUnbackedChange([], 1000)).toBe(false);
  });

  it('有內容但從未備份成功過 → 待備份', () => {
    expect(hasUnbackedChange([at(500)], 0)).toBe(true);
  });

  it('最後一次修改晚於上次備份 → 待備份', () => {
    expect(hasUnbackedChange([at(100), at(900)], 500)).toBe(true);
  });

  it('全部修改都早於上次備份 → 已備份', () => {
    expect(hasUnbackedChange([at(100), at(200)], 500)).toBe(false);
  });

  it('同一毫秒不算更新(備份自己蓋的時間戳不該立刻又變待備份)', () => {
    expect(hasUnbackedChange([at(500)], 500)).toBe(false);
  });

  it('壞形狀的 updatedAt 忽略,不會誤判成待備份', () => {
    expect(hasUnbackedChange([{ updatedAt: 'x' }, { updatedAt: undefined }], 500)).toBe(false);
  });

  it('壞掉的備份時間戳(NaN/負數)當成沒備份過', () => {
    expect(hasUnbackedChange([at(100)], Number.NaN)).toBe(true);
    expect(hasUnbackedChange([at(100)], -1)).toBe(true);
  });
});
