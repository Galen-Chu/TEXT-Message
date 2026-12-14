import { describe, expect, it } from 'vitest';
import {
  addPoolItems,
  cancelThreadsQueueItem,
  checkThreadsStatus,
  disconnectFacebook,
  disconnectLinkedIn,
  disconnectThreads,
  fetchThreadsQuota,
  getPostingRule,
  listPool,
  listThreadsQueue,
  publishThreadsNow,
  removePoolItems,
  savePostingRule,
  scheduleThreadsPost,
  threadsAuthStartUrl,
  type Fetcher,
} from './client';

const BASE = 'https://worker.example';
const INSTALL = 'ins-abc123def456';

function okFetcher(data: unknown): Fetcher {
  return async () => new Response(JSON.stringify(data), { status: 200 });
}

describe('threadsAuthStartUrl', () => {
  it('組出 install 參數編碼的授權起始 URL', () => {
    expect(threadsAuthStartUrl(BASE, INSTALL)).toBe(
      `${BASE}/auth/threads/start?install=${encodeURIComponent(INSTALL)}`,
    );
  });
});

describe('requestJson(經各 API 驗證)', () => {
  it('status:成功解析 connected;404 not_connected 對應錯誤碼', async () => {
    expect(
      await checkThreadsStatus({ base: BASE, installId: INSTALL, fetcher: okFetcher({ connected: true }) }),
    ).toEqual({ ok: true, data: { connected: true } });

    const notConnected: Fetcher = async () =>
      new Response(JSON.stringify({ error: 'not_connected' }), { status: 404 });
    const r = await checkThreadsStatus({ base: BASE, installId: INSTALL, fetcher: notConnected });
    expect(r).toEqual({ ok: false, code: 'not_connected' });
  });

  it('publish:POST 帶正確 body;5xx → unknown;網路錯誤 → network', async () => {
    let captured = { url: '', body: '' };
    const fetcher: Fetcher = async (url, init) => {
      captured = { url: String(url), body: String(init?.body ?? '') };
      return new Response(JSON.stringify({ id: 'post-1' }), { status: 200 });
    };
    const r = await publishThreadsNow({ base: BASE, installId: INSTALL, text: '貼文', fetcher });
    expect(r).toEqual({ ok: true, data: { id: 'post-1' } });
    expect(captured.url).toBe(`${BASE}/api/threads/publish`);
    expect(JSON.parse(captured.body)).toEqual({ installId: INSTALL, text: '貼文' });

    const serverErr: Fetcher = async () => new Response('boom', { status: 502 });
    expect(
      await publishThreadsNow({ base: BASE, installId: INSTALL, text: 'x', fetcher: serverErr }),
    ).toEqual({ ok: false, code: 'unknown' });

    const netErr: Fetcher = async () => {
      throw new TypeError('offline');
    };
    expect(
      await publishThreadsNow({ base: BASE, installId: INSTALL, text: 'x', fetcher: netErr }),
    ).toEqual({ ok: false, code: 'network' });
  });

  it('schedule:publishAt(ms)正確傳遞', async () => {
    let body = '';
    const fetcher: Fetcher = async (_url, init) => {
      body = String(init?.body ?? '');
      return new Response(JSON.stringify({ itemId: 'q1' }), { status: 201 });
    };
    const r = await scheduleThreadsPost({
      base: BASE,
      installId: INSTALL,
      text: '預約',
      publishAt: 1893456000000,
      fetcher,
    });
    expect(r).toEqual({ ok: true, data: { itemId: 'q1' } });
    expect(JSON.parse(body)).toEqual({ installId: INSTALL, text: '預約', publishAt: 1893456000000 });
  });

  it('queue:清單解析與取消', async () => {
    const items = [
      { id: 'q1', text: 'a', publishAt: 1, status: 'pending', attempts: 0 },
    ];
    expect(
      await listThreadsQueue({ base: BASE, installId: INSTALL, fetcher: okFetcher({ items }) }),
    ).toEqual({ ok: true, data: { items } });
    expect(
      await cancelThreadsQueueItem({ base: BASE, installId: INSTALL, itemId: 'q1', fetcher: okFetcher({ ok: true }) }),
    ).toEqual({ ok: true, data: { ok: true } });
  });

  it('非 JSON 錯誤回應不爆,對應 unknown;結構化 502(publish_failed/read_failed)與 401(token_expired/unauthorized)如實傳回', async () => {
    const bad: Fetcher = async () => new Response('<html>', { status: 500 });
    expect(
      await listThreadsQueue({ base: BASE, installId: INSTALL, fetcher: bad }),
    ).toEqual({ ok: false, code: 'unknown' });

    const pubFail: Fetcher = async () =>
      new Response(JSON.stringify({ error: 'publish_failed', detail: 'meta 500' }), { status: 502 });
    expect(
      await publishThreadsNow({ base: BASE, installId: INSTALL, text: 'hi', fetcher: pubFail }),
    ).toEqual({ ok: false, code: 'publish_failed' });

    const expired: Fetcher = async () =>
      new Response(JSON.stringify({ error: 'token_expired' }), { status: 401 });
    expect(
      await publishThreadsNow({ base: BASE, installId: INSTALL, text: 'hi', fetcher: expired }),
    ).toEqual({ ok: false, code: 'token_expired' });

    const unauth: Fetcher = async () =>
      new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
    expect(
      await checkThreadsStatus({ base: BASE, installId: INSTALL, fetcher: unauth }),
    ).toEqual({ ok: false, code: 'unauthorized' });
  });

  it('disconnect 與選配 apiKey Bearer header 請求形狀', async () => {
    const calls: Array<{ url: string; method: string; auth: string; body: string }> = [];
    const fetcher: Fetcher = async (url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({
        url: String(url),
        method: String(init?.method ?? ''),
        auth: headers.Authorization ?? '',
        body: String(init?.body ?? ''),
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    await disconnectThreads({ base: BASE, installId: INSTALL, apiKey: 'k-1', fetcher });
    await disconnectFacebook({ base: BASE, installId: INSTALL, apiKey: 'k-1', fetcher });
    await disconnectLinkedIn({ base: BASE, installId: INSTALL, apiKey: 'k-1', fetcher });
    expect(calls).toEqual([
      {
        url: `${BASE}/api/threads/disconnect`,
        method: 'POST',
        auth: 'Bearer k-1',
        body: JSON.stringify({ installId: INSTALL }),
      },
      {
        url: `${BASE}/api/facebook/disconnect`,
        method: 'POST',
        auth: 'Bearer k-1',
        body: JSON.stringify({ installId: INSTALL }),
      },
      {
        url: `${BASE}/api/linkedin/disconnect`,
        method: 'POST',
        auth: 'Bearer k-1',
        body: JSON.stringify({ installId: INSTALL }),
      },
    ]);
  });
});

describe('無人值守規則與內容池(架構 2 / P4,2026-12-08)', () => {
  /** 記下完整請求形狀(URL、method、每個欄位名)——串接紀律。 */
  function capture(data: unknown, status = 200) {
    const seen = { url: '', method: '', body: '' };
    const fetcher: Fetcher = async (url, init) => {
      seen.url = String(url);
      seen.method = String(init?.method ?? '');
      seen.body = String(init?.body ?? '');
      return new Response(JSON.stringify(data), { status });
    };
    return { seen, fetcher };
  }

  it('GET /api/rule:帶 install 參數;沒有規則時 rule=null', async () => {
    const { seen, fetcher } = capture({ rule: null });
    expect(await getPostingRule({ base: BASE, installId: INSTALL, fetcher })).toEqual({
      ok: true,
      data: { rule: null },
    });
    expect(seen.url).toBe(`${BASE}/api/rule?install=${encodeURIComponent(INSTALL)}`);
    expect(seen.method).toBe('GET');
  });

  it('POST /api/rule:body 含 tzOffsetMinutes(worker 不自己換算時區)', async () => {
    const rule = {
      enabled: true,
      platform: 'threads',
      time: '09:00',
      tzOffsetMinutes: -480,
      startDate: '2026-12-08',
    };
    const { seen, fetcher } = capture({ rule });
    const r = await savePostingRule({
      base: BASE,
      installId: INSTALL,
      enabled: true,
      platform: 'threads',
      time: '09:00',
      tzOffsetMinutes: -480,
      fetcher,
    });
    expect(r).toEqual({ ok: true, data: { rule } });
    expect(seen.url).toBe(`${BASE}/api/rule`);
    expect(seen.method).toBe('POST');
    expect(JSON.parse(seen.body)).toEqual({
      installId: INSTALL,
      enabled: true,
      platform: 'threads',
      time: '09:00',
      tzOffsetMinutes: -480,
    });
  });

  it('時間格式錯誤如實回 invalid_time(不收斂成 unknown——使用者輸入造成的可行動錯誤)', async () => {
    const { fetcher } = capture({ error: 'invalid_time' }, 400);
    expect(
      await savePostingRule({
        base: BASE,
        installId: INSTALL,
        enabled: true,
        platform: 'threads',
        time: '9:00',
        tzOffsetMinutes: -480,
        fetcher,
      }),
    ).toEqual({ ok: false, code: 'invalid_time' });
  });

  it('GET /api/pool:回 items/size/limit(items[0]=下次要發的那篇)', async () => {
    const items = [{ id: 'p1', text: '第一篇', createdAt: 1, source: 'diary-ai' }];
    const { seen, fetcher } = capture({ items, size: 1, limit: 120 });
    expect(await listPool({ base: BASE, installId: INSTALL, fetcher })).toEqual({
      ok: true,
      data: { items, size: 1, limit: 120 },
    });
    expect(seen.url).toBe(`${BASE}/api/pool?install=${encodeURIComponent(INSTALL)}`);
  });

  it('POST /api/pool/add:body 含 texts 陣列與平台、來源標記', async () => {
    const { seen, fetcher } = capture({ added: 2, size: 2, limit: 120 }, 201);
    const r = await addPoolItems({
      base: BASE,
      installId: INSTALL,
      texts: ['一', '二'],
      platform: 'threads',
      source: 'diary-ai',
      fetcher,
    });
    expect(r).toEqual({ ok: true, data: { added: 2, size: 2, limit: 120 } });
    expect(seen.url).toBe(`${BASE}/api/pool/add`);
    expect(JSON.parse(seen.body)).toEqual({
      installId: INSTALL,
      texts: ['一', '二'],
      platform: 'threads',
      source: 'diary-ai',
    });
  });

  it('池滿如實回 pool_full(可行動:先清池或等它發完)', async () => {
    const { fetcher } = capture({ error: 'pool_full', size: 120 }, 409);
    expect(
      await addPoolItems({ base: BASE, installId: INSTALL, texts: ['一'], platform: 'threads', fetcher }),
    ).toEqual({ ok: false, code: 'pool_full' });
  });

  it('POST /api/pool/remove:刪一筆帶 itemId,清空帶 all(互斥,不混送)', async () => {
    const one = capture({ removed: 1, size: 0 });
    await removePoolItems({ base: BASE, installId: INSTALL, itemId: 'p1', fetcher: one.fetcher });
    expect(one.seen.url).toBe(`${BASE}/api/pool/remove`);
    expect(JSON.parse(one.seen.body)).toEqual({ installId: INSTALL, itemId: 'p1' });

    const all = capture({ removed: 3, size: 0 });
    await removePoolItems({ base: BASE, installId: INSTALL, all: true, fetcher: all.fetcher });
    expect(JSON.parse(all.seen.body)).toEqual({ installId: INSTALL, all: true });
  });

  it('多平台規則與池(P4b):facebook/linkedin 帶 platform 參數;threads 沿用既有省略形狀', async () => {
    const rFb = capture({ rule: null });
    await getPostingRule({ base: BASE, installId: INSTALL, platform: 'facebook', fetcher: rFb.fetcher });
    expect(rFb.seen.url).toBe(`${BASE}/api/rule?install=${encodeURIComponent(INSTALL)}&platform=facebook`);

    const pLi = capture({ items: [], size: 0, limit: 120 });
    await listPool({ base: BASE, installId: INSTALL, platform: 'linkedin', fetcher: pLi.fetcher });
    expect(pLi.seen.url).toBe(`${BASE}/api/pool?install=${encodeURIComponent(INSTALL)}&platform=linkedin`);

    const rmFb = capture({ removed: 1, size: 0 });
    await removePoolItems({ base: BASE, installId: INSTALL, platform: 'facebook', itemId: 'p9', fetcher: rmFb.fetcher });
    expect(JSON.parse(rmFb.seen.body)).toEqual({ installId: INSTALL, itemId: 'p9', platform: 'facebook' });
  });

  it('GET /api/threads/quota(P5):回傳 usage/total/durationSec/remaining', async () => {
    const q = { usage: 5, total: 250, durationSec: 86400, remaining: 245 };
    const { seen, fetcher } = capture(q);
    expect(await fetchThreadsQuota({ base: BASE, installId: INSTALL, fetcher })).toEqual({ ok: true, data: q });
    expect(seen.url).toBe(`${BASE}/api/threads/quota?install=${encodeURIComponent(INSTALL)}`);
    expect(seen.method).toBe('GET');
  });
});
