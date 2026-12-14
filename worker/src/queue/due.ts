/**
 * 排程佇列的純邏輯:到期判斷、退避重試、項目序列化。
 * KV 資料形狀(值為 JSON 字串,金鑰 `queue:<installId>:<itemId>`):
 *   { id, installId, platform, text, publishAt, status, attempts, lastError?, postId?, nextAttemptAt? }
 * status: pending → done | failed(重試耗盡)| cancelled
 */
import { BASE_BACKOFF_MS, MAX_ATTEMPTS, MAX_BACKOFF_MS } from '../config';

export type QueueStatus = 'pending' | 'done' | 'failed' | 'cancelled';

export interface QueueItem {
  id: string;
  installId: string;
  platform: string;
  text: string;
  /** 預定發佈時間(ms epoch)。 */
  publishAt: number;
  status: QueueStatus;
  attempts: number;
  lastError?: string;
  postId?: string;
  /** 失敗重試的下次可嘗試時間(ms epoch);無值 = 立即可重試。 */
  nextAttemptAt?: number;
}

export function queueKey(installId: string, itemId: string): string {
  return `queue:${installId}:${itemId}`;
}

export const QUEUE_PREFIX = 'queue:';

/** 從 KV list 的完整金鑰拆回 {installId, itemId}。 */
export function parseQueueKey(key: string): { installId: string; itemId: string } | null {
  const rest = key.startsWith(QUEUE_PREFIX) ? key.slice(QUEUE_PREFIX.length) : '';
  const sep = rest.indexOf(':');
  if (sep <= 0 || sep === rest.length - 1) return null;
  return { installId: rest.slice(0, sep), itemId: rest.slice(sep + 1) };
}

export function parseQueueItem(raw: string | null): QueueItem | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<QueueItem>;
    if (
      typeof v.id !== 'string' ||
      typeof v.installId !== 'string' ||
      typeof v.text !== 'string' ||
      typeof v.publishAt !== 'number' ||
      typeof v.status !== 'string' ||
      typeof v.attempts !== 'number'
    ) {
      return null;
    }
    return { ...(v as QueueItem) };
  } catch {
    return null;
  }
}

/** 此項目現在是否應該被處理(pending、到點、且不在退避冷卻中)。 */
export function isDue(item: QueueItem, now: number): boolean {
  if (item.status !== 'pending') return false;
  if (item.publishAt > now) return false;
  if (item.nextAttemptAt && item.nextAttemptAt > now) return false;
  return true;
}

/** 指數退避:第 n 次失敗後的下次可嘗試延遲(60s → 2m → 4m…上限 15 分鐘)。 */
export function backoffDelayMs(attempts: number): number {
  return Math.min(BASE_BACKOFF_MS * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS);
}

/**
 * 判定錯誤是否屬「永久性失敗」(重試不會成功:未連線、token 過期/撤銷、權限不足、貼文字數/格式不合規)。
 * 永久性錯誤直接轉 failed 並提早通知,避免在每小時整點 cron 白等 3 小時才暴露問題。
 */
export function isPermanentPublishError(error: string): boolean {
  const lower = error.toLowerCase();
  if (
    lower === 'not_connected' ||
    lower.includes('token_expired') ||
    lower.includes('invalid_text') ||
    lower.includes('text is empty') ||
    lower.includes('text exceeds')
  ) {
    return true;
  }
  // Meta / LinkedIn 常見憑證失效或權限拒絕訊號(OAuthException code 190 / HTTP 401 / REVOKED_ACCESS_TOKEN)
  if (
    lower.includes('revoked_access_token') ||
    lower.includes('expired_access_token') ||
    lower.includes('invalid oauth') ||
    lower.includes('error validating access token') ||
    /"code"\s*:\s*190\b/.test(error) ||
    /"status"\s*:\s*401\b/.test(error)
  ) {
    return true;
  }
  return false;
}

/** 套用一次失敗:永久性錯誤或耗盡重試 → 立即轉 failed;暫時性錯誤 → 指數退避。 */
export function applyFailure(
  item: QueueItem,
  error: string,
  now: number,
  opts: { permanent?: boolean } = {},
): QueueItem {
  const attempts = item.attempts + 1;
  const permanent = opts.permanent ?? isPermanentPublishError(error);
  if (permanent || attempts >= MAX_ATTEMPTS) {
    return {
      ...item,
      attempts,
      status: 'failed',
      lastError: error.slice(0, 200),
      nextAttemptAt: undefined,
    };
  }
  return {
    ...item,
    attempts,
    nextAttemptAt: now + backoffDelayMs(attempts),
    lastError: error.slice(0, 200),
  };
}

/**
 * 終局項目(done/failed/cancelled)是否已過保留期 → 可直接清除(風險 8)。
 * 新寫入的終局項目由 KV `expirationTtl` 自行過期;本函式是給 **TTL 上線前就存在的舊項目**
 * 用的清掃判準(那些鍵沒有 TTL,不掃就永遠留著)。pending 永不視為過期。
 */
export function isStale(item: QueueItem, now: number, ttlMs: number): boolean {
  if (item.status === 'pending') return false;
  return item.publishAt + ttlMs <= now;
}

export function applySuccess(item: QueueItem, postId: string): QueueItem {
  return { ...item, status: 'done', postId, lastError: undefined, nextAttemptAt: undefined };
}
