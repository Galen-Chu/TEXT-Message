import { describe, expect, it } from 'vitest';
import { backfillFromQueue, backfillPostId, queuePlatformKey } from './publishedBackfill';
import type { ThreadsQueueItemView } from './client';
import type { SocialPost } from '../../types';

/** 本機時區的 epoch（測試不依賴機器時區：用本機建構再斷言本機格式） */
function at(y: number, m: number, d: number, hh: number, mm: number): number {
  return new Date(y, m - 1, d, hh, mm, 0, 0).getTime();
}

function qItem(overrides: Partial<ThreadsQueueItemView> = {}): ThreadsQueueItemView {
  return {
    id: 'item-1',
    text: '今天的貼文\n第二行',
    publishAt: at(2026, 12, 1, 9, 0),
    status: 'done',
    attempts: 1,
    postId: 'post-1',
    ...overrides,
  };
}

describe('queuePlatformKey', () => {
  it('worker 的 facebook 對映前端 fb;threads/linkedin 同名', () => {
    expect(queuePlatformKey('facebook')).toBe('fb');
    expect(queuePlatformKey('threads')).toBe('threads');
    expect(queuePlatformKey('linkedin')).toBe('linkedin');
  });

  it('舊資料無 platform 欄位 = threads;不認識的字樣回 null(不猜)', () => {
    expect(queuePlatformKey(undefined)).toBe('threads');
    expect(queuePlatformKey('mastodon')).toBeNull();
  });
});

describe('backfillFromQueue(風險 9:cron 代發的貼文補進發文趨勢)', () => {
  it('只回填 done:pending/failed/cancelled 一律忽略', () => {
    const items: ThreadsQueueItemView[] = [
      qItem({ id: 'a', status: 'done' }),
      qItem({ id: 'b', status: 'pending' }),
      qItem({ id: 'c', status: 'failed' }),
      qItem({ id: 'd', status: 'cancelled' }),
    ];
    const out = backfillFromQueue([], items);
    expect(out.map((p) => p.id)).toEqual([backfillPostId('a')]);
  });

  it('標題取第一個非空行、內容為全文、日期時間取 publishAt 的本機時間', () => {
    const [post] = backfillFromQueue([], [qItem({ text: '\n  標題行  \n內文' , publishAt: at(2026, 12, 5, 21, 30) })]);
    expect(post.title).toBe('標題行');
    expect(post.content).toBe('標題行  \n內文');
    expect(post.date).toBe('2026-12-05');
    expect(post.time).toBe('21:30');
    expect(post.platform).toBe('threads');
  });

  it('冪等:同一個佇列項目重複讀取不會記第二筆(id 決定性)', () => {
    const items = [qItem({ id: 'x' })];
    const first = backfillFromQueue([], items);
    expect(first).toHaveLength(1);
    // 把第一輪的結果當成現有歷史再跑一次 = 開站重讀佇列的實際情形
    expect(backfillFromQueue(first, items)).toEqual([]);
  });

  it('同一批次內的重複 id 只記一次', () => {
    const out = backfillFromQueue([], [qItem({ id: 'x' }), qItem({ id: 'x' })]);
    expect(out).toHaveLength(1);
  });

  it('人工「標記已發佈」記過的同一篇不重複(同平台+同日+內文逐字相同)', () => {
    const manual: SocialPost[] = [
      {
        id: 'hp-manual',
        platform: 'threads',
        title: '今天的貼文',
        content: '今天的貼文\n第二行',
        date: '2026-12-01',
        time: '09:05', // 人工標記的時間與 publishAt 不同 → 不能拿時間當比對維度
      },
    ];
    expect(backfillFromQueue(manual, [qItem()])).toEqual([]);
  });

  it('同內容但不同天 = 不同篇,照記(真的每天發同一段文字時不能被吃掉)', () => {
    const existing = backfillFromQueue([], [qItem({ id: 'd1', publishAt: at(2026, 12, 1, 9, 0) })]);
    const out = backfillFromQueue(existing, [qItem({ id: 'd2', publishAt: at(2026, 12, 2, 9, 0) })]);
    expect(out).toHaveLength(1);
    expect(out[0].date).toBe('2026-12-02');
  });

  it('FB 佇列項目回填成平台 fb;不認識的平台整筆跳過', () => {
    const out = backfillFromQueue([], [
      qItem({ id: 'f', platform: 'facebook' }),
      qItem({ id: 'z', platform: 'mastodon' }),
    ]);
    expect(out.map((p) => p.platform)).toEqual(['fb']);
  });

  it('回傳依日期新→舊排序(直接 prepend 到歷史前面即保持新→舊)', () => {
    const out = backfillFromQueue([], [
      qItem({ id: '1', publishAt: at(2026, 11, 30, 9, 0) }),
      qItem({ id: '2', publishAt: at(2026, 12, 2, 9, 0) }),
      qItem({ id: '3', publishAt: at(2026, 12, 1, 9, 0) }),
    ]);
    expect(out.map((p) => p.date)).toEqual(['2026-12-02', '2026-12-01', '2026-11-30']);
  });

  it('空白內容與壞 publishAt 不記(防禦)', () => {
    expect(backfillFromQueue([], [qItem({ text: '   \n  ' })])).toEqual([]);
    expect(backfillFromQueue([], [qItem({ publishAt: Number.NaN })])).toEqual([]);
  });
});
