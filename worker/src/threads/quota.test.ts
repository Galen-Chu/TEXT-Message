import { describe, expect, it } from 'vitest';
import { THREADS_API_BASE } from '../config';
import { ThreadsScopeError } from './interactions';
import type { Fetcher } from './oauth';
import {
  buildPublishingLimitUrl,
  DEFAULT_QUOTA_DURATION_SEC,
  DEFAULT_QUOTA_TOTAL,
  fetchThreadsQuota,
  isQuotaExhausted,
  parseThreadsQuota,
} from './quota';

describe('buildPublishingLimitUrl(官方文件形狀)', () => {
  it('GET /{userId}/threads_publishing_limit?fields=quota_usage,config', () => {
    const url = new URL(buildPublishingLimitUrl('1234567890123456789'));
    expect(`${url.origin}${url.pathname}`).toBe(
      `${THREADS_API_BASE}/1234567890123456789/threads_publishing_limit`,
    );
    expect(url.searchParams.get('fields')).toBe('quota_usage,config');
  });
});

describe('parseThreadsQuota & isQuotaExhausted', () => {
  it('從回應讀取 quota_usage 與 config.quota_total(不寫死 250)', () => {
    const q = parseThreadsQuota({
      data: [{ quota_usage: 12, config: { quota_total: 300, quota_duration: 86400 } }],
    });
    expect(q).toEqual({ usage: 12, total: 300, durationSec: 86400, remaining: 288 });
    expect(isQuotaExhausted(q)).toBe(false);
  });

  it('已達上限或超過上限 → remaining 夾在 0 且 isQuotaExhausted=true', () => {
    const q = parseThreadsQuota({
      data: [{ quota_usage: 260, config: { quota_total: 250, quota_duration: 86400 } }],
    });
    expect(q.remaining).toBe(0);
    expect(isQuotaExhausted(q)).toBe(true);
  });

  it('缺少 config 時安全退回預設值 250 / 86400', () => {
    const q = parseThreadsQuota({ data: [{ quota_usage: 3 }] });
    expect(q).toEqual({
      usage: 3,
      total: DEFAULT_QUOTA_TOTAL,
      durationSec: DEFAULT_QUOTA_DURATION_SEC,
      remaining: DEFAULT_QUOTA_TOTAL - 3,
    });
  });
});

describe('fetchThreadsQuota(完整請求形狀與錯誤分類)', () => {
  it('GET + Authorization Bearer header 並解析額度', async () => {
    let seenUrl = '';
    let seenMethod = '';
    let seenAuth = '';
    const fetcher: Fetcher = async (url, init) => {
      seenUrl = String(url);
      seenMethod = String(init?.method ?? '');
      seenAuth = String((init?.headers as Record<string, string>)?.Authorization ?? '');
      return new Response(
        JSON.stringify({ data: [{ quota_usage: 4, config: { quota_total: 250, quota_duration: 86400 } }] }),
        { status: 200 },
      );
    };
    const q = await fetchThreadsQuota({ userId: 'u-99', accessToken: 'tok-1' }, fetcher);
    expect(seenUrl).toBe(`${THREADS_API_BASE}/u-99/threads_publishing_limit?fields=quota_usage%2Cconfig`);
    expect(seenMethod).toBe('GET');
    expect(seenAuth).toBe('Bearer tok-1');
    expect(q).toEqual({ usage: 4, total: 250, durationSec: 86400, remaining: 246 });
  });

  it('Meta 回權限錯誤(code 190/200)→ 拋 ThreadsScopeError', async () => {
    const fetcher: Fetcher = async () =>
      new Response(JSON.stringify({ error: { code: 190, message: 'Invalid OAuth access token' } }), {
        status: 400,
      });
    await expect(fetchThreadsQuota({ userId: 'u1', accessToken: 'bad' }, fetcher)).rejects.toBeInstanceOf(
      ThreadsScopeError,
    );
  });
});
