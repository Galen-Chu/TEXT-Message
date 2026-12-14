import { describe, expect, it, vi } from 'vitest';
import type { Env, KvLike } from './config';
import {
  loadLinkedInToken,
  loadThreadsToken,
  saveLinkedInToken,
  saveThreadsToken,
} from './store/kv';
import {
  refreshExpiringTokens,
  resolveLinkedInToken,
  resolveThreadsToken,
  TokenExpiredError,
} from './tokens';

const KEY = 'cd'.repeat(32);
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = 1_750_000_000_000;

function memKv(): { kv: KvLike; store: Record<string, string> } {
  const store: Record<string, string> = {};
  return {
    store,
    kv: {
      get: async (k) => store[k] ?? null,
      put: async (k, v) => {
        store[k] = v;
      },
      delete: async (k) => {
        delete store[k];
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

function makeEnv(kv: KvLike): Env {
  return {
    QUEUE: kv,
    TOKEN_ENCRYPTION_KEY: KEY,
    FRONTEND_URL: 'https://galen-chu.github.io/TEXT-Message/',
    THREADS_CLIENT_ID: 'th-id',
    THREADS_CLIENT_SECRET: 'th-sec',
    FACEBOOK_CLIENT_ID: 'fb-id',
    FACEBOOK_CLIENT_SECRET: 'fb-sec',
    LINKEDIN_CLIENT_ID: 'li-id',
    LINKEDIN_CLIENT_SECRET: 'li-sec',
  };
}

describe('resolveThreadsToken(統一續約與降級)', () => {
  it('未連線回 null', async () => {
    const { kv } = memKv();
    expect(await resolveThreadsToken(makeEnv(kv), 'install-1', NOW)).toBeNull();
  });

  it('距離到期 > 7 天不刷新、直接回原 token', async () => {
    const { kv } = memKv();
    await saveThreadsToken(kv, 'install-1', { accessToken: 'old', userId: 'u1', expiresAt: NOW + 30 * DAY_MS }, KEY);
    const refreshThreads = vi.fn();
    const t = await resolveThreadsToken(makeEnv(kv), 'install-1', NOW, { refreshThreads });
    expect(t?.accessToken).toBe('old');
    expect(refreshThreads).not.toHaveBeenCalled();
  });

  it('到期前 7 天內自動刷新並寫回 KV', async () => {
    const { kv } = memKv();
    await saveThreadsToken(kv, 'install-1', { accessToken: 'old', userId: 'u1', expiresAt: NOW + 2 * DAY_MS }, KEY);
    const refreshThreads = vi.fn(async () => ({ accessToken: 'fresh', expiresIn: 5_184_000 }));
    const t = await resolveThreadsToken(makeEnv(kv), 'install-1', NOW, { refreshThreads });
    expect(t?.accessToken).toBe('fresh');
    expect(t?.expiresAt).toBe(NOW + 5_184_000 * 1000);
    expect((await loadThreadsToken(kv, 'install-1', KEY))?.accessToken).toBe('fresh');
  });

  it('刷新暫時失敗但原 token 尚未過期 → 降級沿用原 token(不中斷發佈)', async () => {
    const { kv } = memKv();
    await saveThreadsToken(kv, 'install-1', { accessToken: 'still-ok', userId: 'u1', expiresAt: NOW + 2 * DAY_MS }, KEY);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const refreshThreads = vi.fn(async () => {
      throw new Error('503 temporary');
    });
    const t = await resolveThreadsToken(makeEnv(kv), 'install-1', NOW, { refreshThreads });
    expect(t?.accessToken).toBe('still-ok');
    errSpy.mockRestore();
  });

  it('已過期且刷新失敗 → 拋 TokenExpiredError', async () => {
    const { kv } = memKv();
    await saveThreadsToken(kv, 'install-1', { accessToken: 'dead', userId: 'u1', expiresAt: NOW - 1000 }, KEY);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const refreshThreads = vi.fn(async () => {
      throw new Error('invalid token');
    });
    await expect(
      resolveThreadsToken(makeEnv(kv), 'install-1', NOW, { refreshThreads }),
    ).rejects.toBeInstanceOf(TokenExpiredError);
    errSpy.mockRestore();
  });
});

describe('resolveLinkedInToken(統一續約含 client_id/client_secret)', () => {
  it('有 refreshToken 且即將到期 → 帶 clientId/clientSecret 刷新並寫回 KV', async () => {
    const { kv } = memKv();
    await saveLinkedInToken(
      kv,
      'install-1',
      {
        accessToken: 'li-old',
        memberId: 'm1',
        memberName: 'Galen',
        refreshToken: 'li-rt',
        expiresAt: NOW + 2 * DAY_MS,
        refreshExpiresAt: NOW + 300 * DAY_MS,
      },
      KEY,
    );
    const refreshLinkedIn = vi.fn(async () => ({
      accessToken: 'li-new',
      refreshToken: 'li-rt-2',
      expiresIn: 5_184_000,
      refreshExpiresIn: 31_536_000,
    }));
    const t = await resolveLinkedInToken(makeEnv(kv), 'install-1', NOW, { refreshLinkedIn });
    expect(refreshLinkedIn).toHaveBeenCalledWith(
      { refreshToken: 'li-rt', clientId: 'li-id', clientSecret: 'li-sec' },
      undefined,
    );
    expect(t?.accessToken).toBe('li-new');
    expect((await loadLinkedInToken(kv, 'install-1', KEY))?.accessToken).toBe('li-new');
  });

  it('無 refreshToken 且尚未過期 → 沿用原 token;已過期 → 拋 TokenExpiredError', async () => {
    const { kv } = memKv();
    await saveLinkedInToken(
      kv,
      'install-ok',
      { accessToken: 'li-ok', memberId: 'm1', memberName: 'A', refreshToken: '', expiresAt: NOW + DAY_MS, refreshExpiresAt: 0 },
      KEY,
    );
    await saveLinkedInToken(
      kv,
      'install-exp',
      { accessToken: 'li-exp', memberId: 'm2', memberName: 'B', refreshToken: '', expiresAt: NOW - 1000, refreshExpiresAt: 0 },
      KEY,
    );
    expect((await resolveLinkedInToken(makeEnv(kv), 'install-ok', NOW))?.accessToken).toBe('li-ok');
    await expect(resolveLinkedInToken(makeEnv(kv), 'install-exp', NOW)).rejects.toBeInstanceOf(TokenExpiredError);
  });
});

describe('refreshExpiringTokens(每日主動巡檢續約)', () => {
  it('只續約即將到期的安裝,單一安裝失敗不影響其餘安裝', async () => {
    const { kv } = memKv();
    await saveThreadsToken(kv, 'ins-fresh', { accessToken: 'keep', userId: 'u1', expiresAt: NOW + 40 * DAY_MS }, KEY);
    await saveThreadsToken(kv, 'ins-due', { accessToken: 'old-1', userId: 'u2', expiresAt: NOW + 2 * DAY_MS }, KEY);
    await saveThreadsToken(kv, 'ins-broken', { accessToken: 'dead', userId: 'u3', expiresAt: NOW - 1000 }, KEY);
    await saveLinkedInToken(
      kv,
      'ins-li',
      { accessToken: 'li-old', memberId: 'm1', memberName: 'G', refreshToken: 'rt', expiresAt: NOW + DAY_MS, refreshExpiresAt: 0 },
      KEY,
    );

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const refreshThreads = vi.fn(async ({ accessToken }: { accessToken: string }) => {
      if (accessToken === 'dead') throw new Error('expired');
      return { accessToken: 'refreshed-1', expiresIn: 5_184_000 };
    });
    const refreshLinkedIn = vi.fn(async () => ({
      accessToken: 'li-refreshed',
      refreshToken: 'rt2',
      expiresIn: 5_184_000,
      refreshExpiresIn: 31_536_000,
    }));

    const stats = await refreshExpiringTokens(makeEnv(kv), NOW, { refreshThreads, refreshLinkedIn });
    expect(stats).toEqual({ threadsChecked: 3, linkedinChecked: 1 });
    expect((await loadThreadsToken(kv, 'ins-fresh', KEY))?.accessToken).toBe('keep');
    expect((await loadThreadsToken(kv, 'ins-due', KEY))?.accessToken).toBe('refreshed-1');
    expect((await loadLinkedInToken(kv, 'ins-li', KEY))?.accessToken).toBe('li-refreshed');
    errSpy.mockRestore();
  });
});
