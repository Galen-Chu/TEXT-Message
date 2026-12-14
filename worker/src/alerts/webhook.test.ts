import { describe, expect, it, vi } from 'vitest';
import {
  buildFailureAlertPayload,
  isValidWebhookUrl,
  notifyPublishFailed,
} from './webhook';
import type { Fetcher } from '../threads/oauth';

describe('isValidWebhookUrl', () => {
  it('僅接受 https:// 網址,拒絕 http/空白/非法字串', () => {
    expect(isValidWebhookUrl('https://discord.com/api/webhooks/123/abc')).toBe(true);
    expect(isValidWebhookUrl('http://example.com/hook')).toBe(false);
    expect(isValidWebhookUrl('')).toBe(false);
    expect(isValidWebhookUrl(undefined)).toBe(false);
    expect(isValidWebhookUrl('not-a-url')).toBe(false);
  });
});

describe('buildFailureAlertPayload', () => {
  it('組出相容 Discord(content)與 Slack(text)的精簡維運 payload,並截斷過長錯誤', () => {
    const payload = buildFailureAlertPayload({
      platform: 'threads',
      itemId: 'rule-2026-12-14',
      attempts: 3,
      error: 'E'.repeat(300),
      failedAt: Date.UTC(2026, 11, 14, 1, 0, 0),
    });
    expect(payload.event).toBe('publish_failed');
    expect(payload.platform).toBe('threads');
    expect(payload.itemId).toBe('rule-2026-12-14');
    expect(payload.attempts).toBe(3);
    expect(payload.error.length).toBe(160);
    expect(payload.failedAt).toBe('2026-12-14T01:00:00.000Z');
    expect(payload.content).toContain('[TEXT-Message] 排程發佈失敗 (threads · rule-2026-12-14, 嘗試 3 次)');
    expect(payload.text).toBe(payload.content);
  });
});

describe('notifyPublishFailed', () => {
  it('未設定或非 https URL 時靜默略過、不發請求', async () => {
    const fetcher = vi.fn();
    expect(
      await notifyPublishFailed(
        { platform: 'threads', itemId: 'q1', attempts: 1, error: 'not_connected', failedAt: 1 },
        fetcher as unknown as Fetcher,
      ),
    ).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('有效 https URL 時 POST JSON 並帶完整欄位', async () => {
    let seenUrl = '';
    let seenMethod = '';
    let seenBody = '';
    const fetcher: Fetcher = async (url, init) => {
      seenUrl = String(url);
      seenMethod = String(init?.method ?? '');
      seenBody = String(init?.body ?? '');
      return new Response(null, { status: 204 });
    };
    const ok = await notifyPublishFailed(
      {
        webhookUrl: 'https://hooks.example.com/alert',
        platform: 'facebook',
        itemId: 'item-9',
        attempts: 1,
        error: 'not_connected',
        failedAt: Date.UTC(2026, 11, 14, 2, 0, 0),
      },
      fetcher,
    );
    expect(ok).toBe(true);
    expect(seenUrl).toBe('https://hooks.example.com/alert');
    expect(seenMethod).toBe('POST');
    const parsed = JSON.parse(seenBody) as Record<string, unknown>;
    expect(parsed.event).toBe('publish_failed');
    expect(parsed.platform).toBe('facebook');
    expect(parsed.itemId).toBe('item-9');
  });

  it('網路失敗或 5xx 時永不拋例外(回傳 false,不阻斷 cron)', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failFetch: Fetcher = async () => {
      throw new Error('network down');
    };
    expect(
      await notifyPublishFailed(
        {
          webhookUrl: 'https://hooks.example.com/alert',
          platform: 'threads',
          itemId: 'q2',
          attempts: 3,
          error: '502',
          failedAt: 1,
        },
        failFetch,
      ),
    ).toBe(false);
    errSpy.mockRestore();
  });
});
