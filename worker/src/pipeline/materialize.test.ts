/**
 * 無人值守規則 → 佇列項目(cron 的第一階段,架構 2 / P4,2026-12-08)。
 * 這裡釘的是兩個「寧漏不重」的決定:**決定性 id 的冪等**與**先刪池、後寫佇列**。
 */
import { describe, expect, it } from 'vitest';
import type { Env, KvLike } from '../config';
import { materializeRules } from '../index';
import { addPoolItem, loadQueueItem, loadRule, saveQueueItem, saveRule } from '../store/kv';
import type { PostingRule } from './rule';
import type { QueueItem } from '../queue/due';

/** 可列舉的假 KV,並記下每次操作的順序(驗「先刪池、後寫佇列」)。 */
function kvWithLog(): { kv: KvLike; store: Record<string, string>; log: string[] } {
  const store: Record<string, string> = {};
  const log: string[] = [];
  return {
    store,
    log,
    kv: {
      get: async (k) => store[k] ?? null,
      put: async (k, v) => {
        store[k] = v;
        log.push(`put ${k}`);
      },
      delete: async (k) => {
        delete store[k];
        log.push(`delete ${k}`);
      },
      list: async (opts) => ({
        keys: Object.keys(store)
          .filter((k) => k.startsWith(opts?.prefix ?? ''))
          .sort()
          .map((name) => ({ name })),
        list_complete: true,
      }),
    },
  };
}

function envOf(kv: KvLike): Env {
  return { QUEUE: kv } as Env;
}

const INSTALL = 'install-1';
/** 2026-12-09 10:00(台北)。 */
const NOW = Date.UTC(2026, 11, 9, 2, 0);
const TODAY = '2026-12-09';

function rule(over: Partial<PostingRule> = {}): PostingRule {
  return {
    installId: INSTALL,
    enabled: true,
    platform: 'threads',
    time: '09:00',
    tzOffsetMinutes: -480,
    startDate: '2026-12-08',
    ...over,
  };
}

async function setup(over: Partial<PostingRule> = {}, texts: string[] = ['第一篇', '第二篇']) {
  const { kv, store, log } = kvWithLog();
  await saveRule(kv, rule(over));
  for (let i = 0; i < texts.length; i += 1) {
    await addPoolItem(kv, INSTALL, { id: `p${i}`, text: texts[i], createdAt: i + 1 });
  }
  log.length = 0;
  return { kv, store, log };
}

describe('materializeRules', () => {
  it('到點取池裡第一筆寫成 pending 佇列項目(publishAt=規則時間,同一輪就會被發)', async () => {
    const { kv, store } = await setup();
    await materializeRules(envOf(kv), NOW);
    const item = await loadQueueItem(kv, INSTALL, `rule-${TODAY}`);
    expect(item).toMatchObject({
      platform: 'threads',
      text: '第一篇', // FIFO
      status: 'pending',
      attempts: 0,
      publishAt: Date.UTC(2026, 11, 9, 1, 0), // 台北 09:00
    });
    expect(item!.publishAt).toBeLessThanOrEqual(NOW);
    // 取用的那筆已離開池,只剩第二篇
    const pool = Object.keys(store).filter((k) => k.startsWith('pool:'));
    expect(pool).toHaveLength(1);
    expect(JSON.parse(store[pool[0]]).text).toBe('第二篇');
  });

  it('先刪池、後寫佇列——反序時刪除失敗會讓同一篇素材明天再發一次(重複內容)', async () => {
    const { kv, log } = await setup();
    await materializeRules(envOf(kv), NOW);
    const del = log.findIndex((l) => l.startsWith('delete pool:'));
    const put = log.findIndex((l) => l === `put queue:${INSTALL}:rule-${TODAY}`);
    expect(del).toBeGreaterThanOrEqual(0);
    expect(put).toBeGreaterThanOrEqual(0);
    expect(del).toBeLessThan(put);
  });

  it('寫回規則的 lastFiredDate=本機日期', async () => {
    const { kv } = await setup();
    await materializeRules(envOf(kv), NOW);
    const after = await loadRule(kv, INSTALL);
    expect(after?.lastFiredDate).toBe(TODAY);
    expect(after?.lastFiredAt).toBe(NOW);
  });

  it('冪等:同一輪跑兩次只產出一筆,池只被取走一筆', async () => {
    const { kv, store } = await setup();
    await materializeRules(envOf(kv), NOW);
    await materializeRules(envOf(kv), NOW);
    const pool = Object.keys(store).filter((k) => k.startsWith('pool:'));
    expect(pool).toHaveLength(1);
    expect((await loadQueueItem(kv, INSTALL, `rule-${TODAY}`))?.text).toBe('第一篇');
  });

  it('已發佈(done)的當日項目**不會被覆寫回 pending**——那正是重複發文的路徑', async () => {
    const { kv, store } = await setup();
    const done: QueueItem = {
      id: `rule-${TODAY}`,
      installId: INSTALL,
      platform: 'threads',
      text: '第一篇',
      publishAt: Date.UTC(2026, 11, 9, 1, 0),
      status: 'done',
      attempts: 1,
      postId: 'post-1',
    };
    await saveQueueItem(kv, done);
    // 模擬上一輪寫回規則失敗:lastFiredDate 沒記到
    await saveRule(kv, rule({ lastFiredDate: undefined }));
    await materializeRules(envOf(kv), NOW);
    expect(await loadQueueItem(kv, INSTALL, `rule-${TODAY}`)).toEqual(done);
    // 池一筆都沒被取走
    expect(Object.keys(store).filter((k) => k.startsWith('pool:'))).toHaveLength(2);
    // 補記 lastFiredDate 讓之後能快速跳過
    expect((await loadRule(kv, INSTALL))?.lastFiredDate).toBe(TODAY);
  });

  it('池乾了:不產出、也不標記 lastFiredDate(當天補了池,下一個整點仍會發今天這篇)', async () => {
    const { kv } = await setup({}, []);
    await materializeRules(envOf(kv), NOW);
    expect(await loadQueueItem(kv, INSTALL, `rule-${TODAY}`)).toBeNull();
    expect((await loadRule(kv, INSTALL))?.lastFiredDate).toBeUndefined();
  });

  it('未啟用、還沒到時間、啟用當天 → 都不產出', async () => {
    for (const over of [{ enabled: false }, { time: '11:00' }, { startDate: TODAY }]) {
      const { kv } = await setup(over);
      await materializeRules(envOf(kv), NOW);
      expect(await loadQueueItem(kv, INSTALL, `rule-${TODAY}`)).toBeNull();
    }
  });

  it('多個安裝各自獨立,單一安裝的例外不連坐其他安裝', async () => {
    const { kv, store } = kvWithLog();
    await saveRule(kv, rule({ installId: 'install-1' }));
    await saveRule(kv, rule({ installId: 'install-2' }));
    store['rule:install-3'] = 'not json'; // 壞規則:listRules 直接略過
    await addPoolItem(kv, 'install-1', { id: 'a', text: 'A 的貼文', createdAt: 1 });
    await addPoolItem(kv, 'install-2', { id: 'b', text: 'B 的貼文', createdAt: 1 });
    await materializeRules(envOf(kv), NOW);
    expect((await loadQueueItem(kv, 'install-1', `rule-${TODAY}`))?.text).toBe('A 的貼文');
    expect((await loadQueueItem(kv, 'install-2', `rule-${TODAY}`))?.text).toBe('B 的貼文');
  });

  it('沒有任何規則時什麼都不做(不丟錯)', async () => {
    const { kv, log } = kvWithLog();
    await expect(materializeRules(envOf(kv), NOW)).resolves.toBeUndefined();
    expect(log).toEqual([]);
  });

  it('規則列舉失敗不丟錯(不影響同一輪的發佈主流程)', async () => {
    const env = envOf({
      get: async () => null,
      put: async () => undefined,
      delete: async () => undefined,
      list: async () => {
        throw new Error('KV 掛了');
      },
    });
    await expect(materializeRules(env, NOW)).resolves.toBeUndefined();
  });

  it('跨平台防呆:池內文章超過目標平台上限(如 600 字切到 Threads)→ 刪池並直接寫成 failed', async () => {
    const { kv, store } = await setup({ platform: 'threads' }, ['字'.repeat(600), '下一篇正常']);
    await materializeRules(envOf(kv), NOW);
    const item = await loadQueueItem(kv, INSTALL, `rule-${TODAY}`);
    expect(item?.status).toBe('failed');
    expect(item?.attempts).toBe(1);
    expect(item?.lastError).toContain('invalid_text');
    // 已從池移出,不卡死下一篇
    const pool = Object.keys(store).filter((k) => k.startsWith('pool:'));
    expect(pool).toHaveLength(1);
    expect(JSON.parse(store[pool[0]]).text).toBe('下一篇正常');
  });

  it('多平台同時無人值守:同安裝的 Threads/Facebook/LinkedIn 規則與池各自獨立、互不覆寫', async () => {
    const { kv } = kvWithLog();
    await saveRule(kv, rule({ platform: 'threads', time: '09:00' }));
    await saveRule(kv, rule({ platform: 'facebook', time: '09:00' }));
    await saveRule(kv, rule({ platform: 'linkedin', time: '09:00' }));
    await addPoolItem(kv, INSTALL, { id: 't1', text: 'Threads 貼文', createdAt: 1 }, 'threads');
    await addPoolItem(kv, INSTALL, { id: 'f1', text: 'FB 長文'.repeat(100), createdAt: 1 }, 'facebook');
    await addPoolItem(kv, INSTALL, { id: 'l1', text: 'LinkedIn 分享', createdAt: 1 }, 'linkedin');

    await materializeRules(envOf(kv), NOW);

    const th = await loadQueueItem(kv, INSTALL, `rule-${TODAY}`);
    const fb = await loadQueueItem(kv, INSTALL, `rule-facebook-${TODAY}`);
    const li = await loadQueueItem(kv, INSTALL, `rule-linkedin-${TODAY}`);
    expect(th).toMatchObject({ platform: 'threads', text: 'Threads 貼文', status: 'pending' });
    expect(fb).toMatchObject({ platform: 'facebook', status: 'pending' });
    expect(li).toMatchObject({ platform: 'linkedin', text: 'LinkedIn 分享', status: 'pending' });
  });
});
