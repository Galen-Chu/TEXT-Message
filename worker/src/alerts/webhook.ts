/**
 * 排程發佈終局失敗的主動告警 Webhook(選用,2026-12-13 安全與穩態加固)。
 *
 * 紅線守門:
 * - **只送非敏感維運中繼資料**(platform、itemId、attempts、截斷後的錯誤摘要、時間戳),
 *   **絕不送貼文全文、installId 原文、token 或任何個人資料**。
 * - 只在項目進入終局 `failed` 時觸發(不在暫時性重試時狂噴告警)。
 * - 盡力而為(best-effort):未設 `ALERT_WEBHOOK_URL` 或送出失敗時靜默略過,絕不阻斷 cron 主流程。
 * - body 同時帶 `content`(Discord 相容)與 `text`(Slack/通用 Webhook 相容)。
 */
import type { Fetcher } from '../threads/oauth';

export interface PublishFailureAlertInput {
  webhookUrl?: string;
  platform: string;
  itemId: string;
  attempts: number;
  error: string;
  failedAt: number;
}

export interface PublishFailureAlertPayload {
  event: 'publish_failed';
  platform: string;
  itemId: string;
  attempts: number;
  error: string;
  failedAt: string;
  content: string;
  text: string;
}

/** 僅允許 https:// 網址(避免誤填本機位址或非法 URL)。 */
export function isValidWebhookUrl(url: string | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function buildFailureAlertPayload(input: Omit<PublishFailureAlertInput, 'webhookUrl'>): PublishFailureAlertPayload {
  const errSummary = input.error.replace(/\s+/g, ' ').trim().slice(0, 160) || 'unknown error';
  const failedAt = new Date(input.failedAt).toISOString();
  const summary = `[TEXT-Message] 排程發佈失敗 (${input.platform} · ${input.itemId}, 嘗試 ${input.attempts} 次): ${errSummary}`;
  return {
    event: 'publish_failed',
    platform: input.platform,
    itemId: input.itemId,
    attempts: input.attempts,
    error: errSummary,
    failedAt,
    content: summary,
    text: summary,
  };
}

/** 發送終局失敗告警(永不拋例外)。回傳是否成功送出。 */
export async function notifyPublishFailed(
  input: PublishFailureAlertInput,
  fetcher: Fetcher = fetch,
): Promise<boolean> {
  if (!isValidWebhookUrl(input.webhookUrl)) return false;
  const payload = buildFailureAlertPayload(input);
  try {
    const resp = await fetcher(input.webhookUrl.trim(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify(payload),
    });
    return resp.ok;
  } catch (err) {
    console.error('alert webhook failed:', String(err));
    return false;
  }
}
