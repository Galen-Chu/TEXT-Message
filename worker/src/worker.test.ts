import { describe, expect, it } from 'vitest';
import { facebookSystemUserMode, type Env, type KvLike } from './config';
import worker, { checkApiKey, hasMatchingOrigin, isAllowedInSystemMode } from './index';
import { aesDecrypt, aesEncrypt, hmacHex, timingSafeEqualStr } from './store/crypto';
import {
  loadFacebookToken,
  loadLinkedInToken,
  loadThreadsToken,
  saveFacebookToken,
  saveLinkedInToken,
  saveThreadsToken,
} from './store/kv';

describe('FB 系統工作人員模式判定(2026-10-01)', () => {
  it('兩個 secret 齊備才啟用;缺一即回 OAuth 模式', () => {
    const base = { FACEBOOK_PAGE_TOKEN: 'tok', FACEBOOK_PAGE_ID: '61595163560239' } as Env;
    expect(facebookSystemUserMode(base)).toBe(true);
    expect(facebookSystemUserMode({ ...base, FACEBOOK_PAGE_TOKEN: '' })).toBe(false);
    expect(facebookSystemUserMode({ ...base, FACEBOOK_PAGE_ID: '' })).toBe(false);
    expect(facebookSystemUserMode({} as Env)).toBe(false);
  });
});

const KEY = 'a'.repeat(64); // 32 bytes hex

describe('AES-GCM 加解密', () => {
  it('roundtrip:加密後可解回原文,且每次 IV 不同(密文不同)', async () => {
    const plain = '{"accessToken":"tok","userId":"123"}';
    const c1 = await aesEncrypt(plain, KEY);
    const c2 = await aesEncrypt(plain, KEY);
    expect(await aesDecrypt(c1, KEY)).toBe(plain);
    expect(c1).not.toBe(c2);
    expect(c1.startsWith('v1.')).toBe(true);
  });

  it('金鑰錯誤時解密失敗(丟錯而非回原文)', async () => {
    const c = await aesEncrypt('secret', KEY);
    await expect(aesDecrypt(c, 'b'.repeat(64))).rejects.toThrow();
  });

  it('金鑰格式錯誤直接拒絕', async () => {
    await expect(aesEncrypt('x', 'not-hex')).rejects.toThrow();
    await expect(aesEncrypt('x', 'abc')).rejects.toThrow();
  });
});

describe('HMAC state 簽章與常數時間比較', () => {
  it('同一訊息同一金鑰簽章一致(hex 64 字)', async () => {
    const a = await hmacHex('install-1', KEY);
    const b = await hmacHex('install-1', KEY);
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await hmacHex('install-2', KEY)).not.toBe(a);
  });

  it('timingSafeEqualStr 精確比對相同/不同/長度不同字串', () => {
    expect(timingSafeEqualStr('secret-123', 'secret-123')).toBe(true);
    expect(timingSafeEqualStr('secret-123', 'secret-124')).toBe(false);
    expect(timingSafeEqualStr('short', 'shorter')).toBe(false);
    expect(timingSafeEqualStr('', '')).toBe(true);
  });
});

function createMemKv(): KvLike {
  const store: Record<string, string> = {};
  return {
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
  };
}

function makeEnv(over: Partial<Env> = {}): Env {
  return {
    QUEUE: createMemKv(),
    TOKEN_ENCRYPTION_KEY: KEY,
    FRONTEND_URL: 'https://galen-chu.github.io/TEXT-Message/',
    THREADS_CLIENT_ID: 'th-id',
    THREADS_CLIENT_SECRET: 'th-sec',
    FACEBOOK_CLIENT_ID: 'fb-id',
    FACEBOOK_CLIENT_SECRET: 'fb-sec',
    LINKEDIN_CLIENT_ID: 'li-id',
    LINKEDIN_CLIENT_SECRET: 'li-sec',
    ...over,
  };
}

describe('Worker API 存取加固與撤銷端點(2026-12-13)', () => {
  it('WORKER_API_KEY 未設時放行;設定後必須帶正確 Authorization: Bearer', async () => {
    const envOpen = makeEnv();
    const reqNoAuth = new Request('https://worker.test/api/threads/status?install=ins-12345678');
    expect(checkApiKey(reqNoAuth, envOpen)).toBe(true);

    const envLocked = makeEnv({ WORKER_API_KEY: 'my-secret-key' });
    expect(checkApiKey(reqNoAuth, envLocked)).toBe(false);
    const r401 = await worker.fetch(reqNoAuth, envLocked);
    expect(r401.status).toBe(401);
    expect(await r401.json()).toEqual({ error: 'unauthorized' });

    const reqWrong = new Request('https://worker.test/api/threads/status?install=ins-12345678', {
      headers: { Authorization: 'Bearer wrong-key' },
    });
    expect((await worker.fetch(reqWrong, envLocked)).status).toBe(401);

    const reqOk = new Request('https://worker.test/api/threads/status?install=ins-12345678', {
      headers: { Authorization: 'Bearer my-secret-key' },
    });
    const r200 = await worker.fetch(reqOk, envLocked);
    expect(r200.status).toBe(200);
    expect(await r200.json()).toEqual({ connected: false });
  });

  it('FB 系統工作人員模式未設 WORKER_API_KEY 時,禁止無 Origin 請求代發/排程/診斷', async () => {
    const envSys = makeEnv({
      FACEBOOK_PAGE_ID: '1234567890',
      FACEBOOK_PAGE_TOKEN: 'sys-tok',
    });
    const curlDiag = new Request('https://worker.test/api/facebook/diag?install=ins-12345678');
    expect(hasMatchingOrigin(curlDiag, envSys)).toBe(false);
    expect(isAllowedInSystemMode(curlDiag, envSys)).toBe(false);
    expect((await worker.fetch(curlDiag, envSys)).status).toBe(403);

    const curlPub = new Request('https://worker.test/api/facebook/publish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ installId: 'ins-12345678', text: 'hijack' }),
    });
    expect((await worker.fetch(curlPub, envSys)).status).toBe(403);

    const curlSched = new Request('https://worker.test/api/schedule', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        installId: 'ins-12345678',
        platform: 'facebook',
        text: 'hijack',
        publishAt: Date.now() + 3600_000,
      }),
    });
    expect((await worker.fetch(curlSched, envSys)).status).toBe(403);

    const curlRule = new Request('https://worker.test/api/rule', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        installId: 'ins-12345678',
        enabled: true,
        platform: 'facebook',
        time: '09:00',
        tzOffsetMinutes: -480,
      }),
    });
    expect((await worker.fetch(curlRule, envSys)).status).toBe(403);

    // 帶正確 Origin 的前端請求仍放行
    const browserSched = new Request('https://worker.test/api/schedule', {
      method: 'POST',
      headers: {
        Origin: 'https://galen-chu.github.io',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        installId: 'ins-12345678',
        platform: 'facebook',
        text: '正常排程',
        publishAt: Date.now() + 3600_000,
      }),
    });
    expect((await worker.fetch(browserSched, envSys)).status).toBe(201);
  });

  it('POST /api/{threads,facebook,linkedin}/disconnect 清除 KV token;FB 系統模式回 409', async () => {
    const env = makeEnv();
    const id = 'ins-12345678';
    await saveThreadsToken(env.QUEUE, id, { accessToken: 'th', userId: 'u1', expiresAt: 0 }, KEY);
    await saveFacebookToken(env.QUEUE, id, { pageId: 'p1', pageName: 'P', accessToken: 'fb' }, KEY);
    await saveLinkedInToken(
      env.QUEUE,
      id,
      { accessToken: 'li', memberId: 'm1', memberName: 'M', refreshToken: '', expiresAt: 0, refreshExpiresAt: 0 },
      KEY,
    );

    for (const p of ['threads', 'facebook', 'linkedin'] as const) {
      const resp = await worker.fetch(
        new Request(`https://worker.test/api/${p}/disconnect`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ installId: id }),
        }),
        env,
      );
      expect(resp.status).toBe(200);
      expect(await resp.json()).toEqual({ ok: true });
    }
    expect(await loadThreadsToken(env.QUEUE, id, KEY)).toBeNull();
    expect(await loadFacebookToken(env.QUEUE, id, KEY)).toBeNull();
    expect(await loadLinkedInToken(env.QUEUE, id, KEY)).toBeNull();

    const envSys = makeEnv({ FACEBOOK_PAGE_ID: '123', FACEBOOK_PAGE_TOKEN: 'sys' });
    const sysDisc = await worker.fetch(
      new Request('https://worker.test/api/facebook/disconnect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ installId: id }),
      }),
      envSys,
    );
    expect(sysDisc.status).toBe(409);
    expect(await sysDisc.json()).toEqual({ error: 'system_mode_readonly' });
  });

  it('支援 X-Install-Id header(不放進 URL query 也能讀狀態)', async () => {
    const env = makeEnv();
    await saveThreadsToken(env.QUEUE, 'ins-header99', { accessToken: 'th', userId: 'u1', expiresAt: 0 }, KEY);
    const resp = await worker.fetch(
      new Request('https://worker.test/api/threads/status', {
        headers: { 'X-Install-Id': 'ins-header99' },
      }),
      env,
    );
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ connected: true });
  });

  it('多平台規則與內容池 API(P4b):Threads 與 Facebook/LinkedIn 各自獨立、不互蓋', async () => {
    const env = makeEnv();
    const id = 'ins-multi001';
    const post = (path: string, body: Record<string, unknown>) =>
      worker.fetch(
        new Request(`https://worker.test${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
        env,
      );

    expect(
      (await post('/api/rule', { installId: id, enabled: true, platform: 'threads', time: '09:00', tzOffsetMinutes: -480 }))
        .status,
    ).toBe(200);
    expect(
      (await post('/api/rule', { installId: id, enabled: true, platform: 'facebook', time: '12:00', tzOffsetMinutes: -480 }))
        .status,
    ).toBe(200);

    const rTh = await (await worker.fetch(new Request(`https://worker.test/api/rule?install=${id}`), env)).json() as {
      rule: { platform: string; time: string } | null;
    };
    const rFb = await (
      await worker.fetch(new Request(`https://worker.test/api/rule?install=${id}&platform=facebook`), env)
    ).json() as { rule: { platform: string; time: string } | null };
    expect(rTh.rule).toMatchObject({ platform: 'threads', time: '09:00' });
    expect(rFb.rule).toMatchObject({ platform: 'facebook', time: '12:00' });

    await post('/api/pool/add', { installId: id, platform: 'threads', texts: ['TH 一'] });
    await post('/api/pool/add', { installId: id, platform: 'facebook', texts: ['FB 一', 'FB 二'] });

    const pTh = await (await worker.fetch(new Request(`https://worker.test/api/pool?install=${id}`), env)).json() as {
      size: number;
    };
    const pFb = await (
      await worker.fetch(new Request(`https://worker.test/api/pool?install=${id}&platform=facebook`), env)
    ).json() as { size: number };
    expect(pTh.size).toBe(1);
    expect(pFb.size).toBe(2);

    // 清空 Facebook 池不影響 Threads 池
    await post('/api/pool/remove', { installId: id, platform: 'facebook', all: true });
    const pThAfter = await (await worker.fetch(new Request(`https://worker.test/api/pool?install=${id}`), env)).json() as {
      size: number;
    };
    expect(pThAfter.size).toBe(1);
  });
});
