/**
 * Threads 24 小時發佈額度唯讀查詢(PIPELINE-PLAN P5,2026-12-13)。
 *
 * 官方文件(2026-12-13 查證):
 * - 端點:GET https://graph.threads.net/v1.0/{threads-user-id}/threads_publishing_limit?fields=quota_usage,config
 *   https://developers.facebook.com/documentation/threads/overview
 *   https://developers.facebook.com/documentation/threads/troubleshooting
 * - 所需權限:threads_basic + threads_content_publish(既已包含於 THREADS_SCOPES,無需重新授權)
 * - 回應形狀:{ data: [{ quota_usage: number, config: { quota_total: number, quota_duration: number } }] }
 * - 資料邊界:唯讀代讀、直接轉傳前端、不寫 KV、Cache-Control: no-store。
 */
import { THREADS_API_BASE } from '../config';
import { isPermissionError, ThreadsScopeError } from './interactions';
import type { Fetcher } from './oauth';

export const QUOTA_FIELDS = 'quota_usage,config';
export const DEFAULT_QUOTA_TOTAL = 250;
export const DEFAULT_QUOTA_DURATION_SEC = 86_400;

export interface ThreadsQuota {
  /** 過去 24 小時移動視窗內已透過 API 發佈的篇數。 */
  usage: number;
  /** 平台當下宣告的 24 小時額度上限(優先讀 config.quota_total,不寫死 250)。 */
  total: number;
  /** 移動視窗秒數(通常為 86400 = 24 小時)。 */
  durationSec: number;
  /** 剩餘可用額度(下限為 0)。 */
  remaining: number;
}

export function buildPublishingLimitUrl(userId: string): string {
  const params = new URLSearchParams({ fields: QUOTA_FIELDS });
  return `${THREADS_API_BASE}/${encodeURIComponent(userId)}/threads_publishing_limit?${params.toString()}`;
}

export function parseThreadsQuota(data: Record<string, unknown>): ThreadsQuota {
  const list = Array.isArray(data.data) ? data.data : [];
  const first = (list[0] && typeof list[0] === 'object' ? list[0] : {}) as Record<string, unknown>;
  const cfg = (first.config && typeof first.config === 'object' ? first.config : {}) as Record<string, unknown>;

  const rawUsage = Number(first.quota_usage);
  const rawTotal = Number(cfg.quota_total);
  const rawDuration = Number(cfg.quota_duration);

  const usage = Number.isFinite(rawUsage) && rawUsage >= 0 ? Math.floor(rawUsage) : 0;
  const total = Number.isFinite(rawTotal) && rawTotal > 0 ? Math.floor(rawTotal) : DEFAULT_QUOTA_TOTAL;
  const durationSec =
    Number.isFinite(rawDuration) && rawDuration > 0 ? Math.floor(rawDuration) : DEFAULT_QUOTA_DURATION_SEC;

  return {
    usage,
    total,
    durationSec,
    remaining: Math.max(0, total - usage),
  };
}

export function isQuotaExhausted(quota: ThreadsQuota): boolean {
  return quota.remaining <= 0;
}

/** 讀取 Threads 24h 發佈額度(可注入 fetcher 測試)。 */
export async function fetchThreadsQuota(
  opts: { userId: string; accessToken: string },
  fetcher: Fetcher = fetch,
): Promise<ThreadsQuota> {
  const resp = await fetcher(buildPublishingLimitUrl(opts.userId), {
    method: 'GET',
    headers: { Authorization: `Bearer ${opts.accessToken}` },
  });
  const raw = await resp.text();
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new Error(`threads quota non-json response: ${raw.slice(0, 200)}`);
  }
  if (!resp.ok) {
    if (isPermissionError(data)) throw new ThreadsScopeError(JSON.stringify(data).slice(0, 200));
    throw new Error(`threads quota failed: ${JSON.stringify(data).slice(0, 200)}`);
  }
  return parseThreadsQuota(data);
}
