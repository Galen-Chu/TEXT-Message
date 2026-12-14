import { describe, expect, it } from 'vitest';
import { QUEUE_TERMINAL_TTL_SECONDS, type KvLike } from '../config';
import { aesEncrypt } from './crypto';
import {
  addPoolItem,
  deleteFacebookToken,
  deleteLinkedInToken,
  deletePoolKey,
  deleteThreadsToken,
  listPoolEntries,
  listRules,
  listTokenInstallIds,
  loadFacebookToken,
  loadLinkedInToken,
  loadQueueItem,
  loadRule,
  loadThreadsToken,
  saveFacebookToken,
  saveLinkedInToken,
  saveQueueItem,
  saveRule,
  saveThreadsToken,
} from './kv';
import type { QueueItem, QueueStatus } from '../queue/due';
import type { PostingRule } from '../pipeline/rule';

const KEY = 'ab'.repeat(32);

/** 記憶體假 KV(僅覆蓋本模組用到的介面)。 */
function memKv(initial: Record<string, string> = {}): KvLike {
  return {
    get: async (k) => initial[k] ?? null,
    put: async (k, v) => {
      initial[k] = v;
    },
    delete: async (k) => {
      delete initial[k];
    },
    list: async () => ({ keys: [], list_complete: true }),
  };
}

describe('threads token KV 讀寫', () => {
  it('加密 round-trip:存後讀回一致', async () => {
    const kv = memKv();
    const token = { accessToken: 't', userId: 'u1', expiresAt: 123 };
    await saveThreadsToken(kv, 'install-12345678', token, KEY);
    expect(await loadThreadsToken(kv, 'install-12345678', KEY)).toEqual(token);
  });

  it('容錯:舊格式數字型 userId 讀取時轉字串', async () => {
    const legacy = await aesEncrypt(
      JSON.stringify({ accessToken: 't', userId: 123456789012, expiresAt: 0 }),
      KEY,
    );
    const kv = memKv({ 'token:threads:install-12345678': legacy });
    expect(await loadThreadsToken(kv, 'install-12345678', KEY)).toEqual({
      accessToken: 't',
      userId: '123456789012',
      expiresAt: 0,
    });
  });

  it('無資料或無法解密的 payload 回 null', async () => {
    const kv = memKv();
    expect(await loadThreadsToken(kv, 'install-12345678', KEY)).toBeNull();
    const bad = memKv({ 'token:threads:install-12345678': 'v1.not-a-valid-payload' });
    expect(await loadThreadsToken(bad, 'install-12345678', KEY)).toBeNull();
  });

  it('delete*Token 清除各平台 token;listTokenInstallIds 依平台列舉(含分頁)', async () => {
    const { kv } = listableKv({}, 1);
    await saveThreadsToken(kv, 'ins-a', { accessToken: 't1', userId: 'u1', expiresAt: 1 }, KEY);
    await saveThreadsToken(kv, 'ins-b', { accessToken: 't2', userId: 'u2', expiresAt: 2 }, KEY);
    await saveFacebookToken(kv, 'ins-a', { pageId: 'p1', pageName: 'P', accessToken: 'fb1' }, KEY);
    await saveLinkedInToken(
      kv,
      'ins-c',
      { accessToken: 'li1', memberId: 'm1', memberName: 'M', refreshToken: '', expiresAt: 1, refreshExpiresAt: 0 },
      KEY,
    );
    expect(await listTokenInstallIds(kv, 'threads')).toEqual(['ins-a', 'ins-b']);
    expect(await listTokenInstallIds(kv, 'linkedin')).toEqual(['ins-c']);

    await deleteThreadsToken(kv, 'ins-a');
    await deleteFacebookToken(kv, 'ins-a');
    await deleteLinkedInToken(kv, 'ins-c');
    expect(await loadThreadsToken(kv, 'ins-a', KEY)).toBeNull();
    expect(await loadFacebookToken(kv, 'ins-a', KEY)).toBeNull();
    expect(await loadLinkedInToken(kv, 'ins-c', KEY)).toBeNull();
    expect(await listTokenInstallIds(kv, 'threads')).toEqual(['ins-b']);
    expect(await listTokenInstallIds(kv, 'linkedin')).toEqual([]);
  });
});

/** 記下每次 put 的 opts(TTL 斷言用)。 */
function recordingKv(): { kv: KvLike; puts: Array<{ key: string; opts?: { expirationTtl?: number } }> } {
  const store: Record<string, string> = {};
  const puts: Array<{ key: string; opts?: { expirationTtl?: number } }> = [];
  return {
    puts,
    kv: {
      get: async (k) => store[k] ?? null,
      put: async (k, v, opts) => {
        store[k] = v;
        puts.push({ key: k, opts });
      },
      delete: async (k) => {
        delete store[k];
      },
      list: async () => ({ keys: [], list_complete: true }),
    },
  };
}

function queueItem(status: QueueStatus): QueueItem {
  return {
    id: 'item-1',
    installId: 'install-1',
    platform: 'threads',
    text: '貼文',
    publishAt: 1_700_000_000_000,
    status,
    attempts: 0,
  };
}

describe('佇列項目 KV 寫入的保留期(風險 8,2026-12-07)', () => {
  it('pending 不帶 TTL——排到很久以後的項目不能被 KV 清掉', async () => {
    const { kv, puts } = recordingKv();
    await saveQueueItem(kv, queueItem('pending'));
    expect(puts).toHaveLength(1);
    expect(puts[0].key).toBe('queue:install-1:item-1');
    expect(puts[0].opts?.expirationTtl).toBeUndefined();
  });

  it('done/failed/cancelled 一律帶 30 天 TTL', async () => {
    for (const status of ['done', 'failed', 'cancelled'] as const) {
      const { kv, puts } = recordingKv();
      await saveQueueItem(kv, queueItem(status));
      expect(puts[0].opts?.expirationTtl).toBe(QUEUE_TERMINAL_TTL_SECONDS);
      expect(QUEUE_TERMINAL_TTL_SECONDS).toBe(30 * 24 * 60 * 60);
    }
  });

  it('TTL 不影響讀回的內容', async () => {
    const { kv } = recordingKv();
    const done = { ...queueItem('done'), postId: 'post-9' };
    await saveQueueItem(kv, done);
    expect(await loadQueueItem(kv, 'install-1', 'item-1')).toEqual(done);
  });
});

/**
 * 可列舉的假 KV(架構 2 / P4):`list` 依前綴過濾並**按金鑰字典序**回傳(與 Workers KV 同),
 * `pageSize` 強制分頁以驗證 cursor 迴圈。
 */
function listableKv(
  initial: Record<string, string> = {},
  pageSize = 100,
): { kv: KvLike; store: Record<string, string>; puts: Array<{ key: string; opts?: { expirationTtl?: number } }> } {
  const store = initial;
  const puts: Array<{ key: string; opts?: { expirationTtl?: number } }> = [];
  return {
    store,
    puts,
    kv: {
      get: async (k) => store[k] ?? null,
      put: async (k, v, opts) => {
        store[k] = v;
        puts.push({ key: k, opts });
      },
      delete: async (k) => {
        delete store[k];
      },
      list: async (opts) => {
        const all = Object.keys(store)
          .filter((k) => k.startsWith(opts?.prefix ?? ''))
          .sort();
        const start = opts?.cursor ? Number(opts.cursor) : 0;
        const slice = all.slice(start, start + pageSize);
        const next = start + pageSize;
        return {
          keys: slice.map((name) => ({ name })),
          list_complete: next >= all.length,
          cursor: next >= all.length ? undefined : String(next),
        };
      },
    },
  };
}

function postingRule(over: Partial<PostingRule> = {}): PostingRule {
  return {
    installId: 'install-1',
    enabled: true,
    platform: 'threads',
    time: '09:00',
    tzOffsetMinutes: -480,
    startDate: '2026-12-08',
    ...over,
  };
}

describe('無人值守規則 KV 讀寫(架構 2 / P4,2026-12-08)', () => {
  it('存後讀回一致,且規則**不帶 TTL**(設定不該被 KV 清掉)', async () => {
    const { kv, puts } = listableKv();
    const rule = postingRule();
    await saveRule(kv, rule);
    expect(puts[0].key).toBe('rule:install-1');
    expect(puts[0].opts?.expirationTtl).toBeUndefined();
    expect(await loadRule(kv, 'install-1')).toEqual(rule);
  });

  it('listRules 列出所有安裝;形狀壞的單筆略過不連坐', async () => {
    const { kv, store } = listableKv();
    await saveRule(kv, postingRule({ installId: 'install-1' }));
    await saveRule(kv, postingRule({ installId: 'install-2', time: '21:30' }));
    store['rule:install-3'] = '{"installId":"install-3"}'; // 缺必填欄位
    store['rule:install-4'] = 'not json';
    const rules = await listRules(kv);
    expect(rules.map((r) => r.installId).sort()).toEqual(['install-1', 'install-2']);
  });

  it('listRules 跨分頁取完(cursor 迴圈)', async () => {
    const { kv } = listableKv({}, 1);
    for (const id of ['install-a', 'install-b', 'install-c']) {
      await saveRule(kv, postingRule({ installId: id }));
    }
    expect(await listRules(kv)).toHaveLength(3);
  });

  it('沒有規則時 loadRule 回 null、listRules 回空陣列', async () => {
    const { kv } = listableKv();
    expect(await loadRule(kv, 'install-1')).toBeNull();
    expect(await listRules(kv)).toEqual([]);
  });
});

describe('內容池 KV 讀寫(架構 2 / P4,2026-12-08)', () => {
  it('列池為 FIFO(先補的先發),且**不帶 TTL**——不靜默刪掉使用者以為還在的貼文', async () => {
    const { kv, puts } = listableKv();
    await addPoolItem(kv, 'install-1', { id: 'c', text: '第三', createdAt: 300 });
    await addPoolItem(kv, 'install-1', { id: 'a', text: '第一', createdAt: 100 });
    await addPoolItem(kv, 'install-1', { id: 'b', text: '第二', createdAt: 200 });
    expect(puts.every((p) => p.opts?.expirationTtl === undefined)).toBe(true);
    const entries = await listPoolEntries(kv, 'install-1');
    expect(entries.map((e) => e.item.text)).toEqual(['第一', '第二', '第三']);
  });

  it('只列自己安裝的池', async () => {
    const { kv } = listableKv();
    await addPoolItem(kv, 'install-1', { id: 'a', text: '我的', createdAt: 1 });
    await addPoolItem(kv, 'install-2', { id: 'b', text: '別人的', createdAt: 2 });
    const entries = await listPoolEntries(kv, 'install-1');
    expect(entries).toHaveLength(1);
    expect(entries[0].item.text).toBe('我的');
  });

  it('回傳帶 KV 金鑰供 cron 取用後刪除;刪掉即不再列出', async () => {
    const { kv } = listableKv();
    await addPoolItem(kv, 'install-1', { id: 'a', text: '第一', createdAt: 1 });
    await addPoolItem(kv, 'install-1', { id: 'b', text: '第二', createdAt: 2 });
    const [first] = await listPoolEntries(kv, 'install-1');
    expect(first.key).toBe('pool:install-1:00000000000001:a');
    await deletePoolKey(kv, first.key);
    expect((await listPoolEntries(kv, 'install-1')).map((e) => e.item.id)).toEqual(['b']);
  });

  it('壞掉的單筆略過,不連坐整個池', async () => {
    const { kv, store } = listableKv();
    await addPoolItem(kv, 'install-1', { id: 'a', text: '好的', createdAt: 1 });
    store['pool:install-1:00000000000002:bad'] = 'not json';
    expect((await listPoolEntries(kv, 'install-1')).map((e) => e.item.id)).toEqual(['a']);
  });

  it('跨分頁取完(cursor 迴圈)', async () => {
    const { kv } = listableKv({}, 2);
    for (let i = 1; i <= 5; i += 1) {
      await addPoolItem(kv, 'install-1', { id: `i${i}`, text: `第 ${i}`, createdAt: i });
    }
    expect((await listPoolEntries(kv, 'install-1')).map((e) => e.item.id)).toEqual([
      'i1',
      'i2',
      'i3',
      'i4',
      'i5',
    ]);
  });
});
