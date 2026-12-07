import { describe, expect, it } from 'vitest';
import { QUEUE_TERMINAL_TTL_SECONDS, type KvLike } from '../config';
import { aesEncrypt } from './crypto';
import { loadQueueItem, loadThreadsToken, saveQueueItem, saveThreadsToken } from './kv';
import type { QueueItem, QueueStatus } from '../queue/due';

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
