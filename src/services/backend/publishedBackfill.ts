/**
 * 雲端佇列 → 發文趨勢回填(PIPELINE-PLAN §5 風險 9,P3 2026-12-07)。
 *
 * 問題:`publishedHistory`(發文趨勢的唯一資料來源,真實記錄)原本只有兩條寫入路徑——
 * 編發器「立即發佈」與排程頁「標記已發佈」,**都是人按的**。自動管線由 worker cron 代發,
 * 沒人去按 → 趨勢面板會變空殼(明明每天都在發,面板卻顯示沒有資料)。
 *
 * 作法:`/api/queue` 回傳的項目本來就帶 `status:'done'` + `postId` + `publishAt` + `text`
 * (`client.ts` 的 `ThreadsQueueItemView`),所以**前端零新增請求、worker 零改動**即可回填:
 * 每次載入佇列時把 done 項目補成 `SocialPost`。
 *
 * 兩個刻意的設計:
 * - **id 是決定性的**(`q-<itemId>`)——每次開站重讀佇列都會算出同一個 id,據此去重即冪等;
 * - **時間用 `publishAt`(預定時間)而非實際發佈時間**:QueueItem 沒有「完成時刻」欄位,
 *   且 cron 每小時整點跑(精度 ±60 分)。要改成實際時間得動 worker 資料形狀,不值得——
 *   趨勢是按「天」聚合的(`utils/trends.ts`),小時誤差不影響任何結論。
 *
 * 回填的時間窗 = worker 端終局項目的保留期(`QUEUE_TERMINAL_TTL_SECONDS`,30 天):
 * 超過保留期的 done 項目會從 KV 消失,那段期間完全沒開站的話就補不回來了(誠實標示於 UI)。
 */
import { PLATFORM_META } from '../../constants';
import type { PlatformKey, SocialPost } from '../../types';
import type { ThreadsQueueItemView } from './client';
import { toISODate } from '../../utils/date';

/** worker 佇列的 platform 字樣 → 前端 PlatformKey(worker 用 'facebook',前端用 'fb')。 */
const PLATFORM_FROM_QUEUE: Record<string, PlatformKey> = {
  threads: 'threads',
  facebook: 'fb',
  linkedin: 'linkedin',
};

/** 佇列項目 → 前端平台鍵;無欄位(舊資料)視為 threads,不認識的字樣回 null(不猜)。 */
export function queuePlatformKey(platform: string | undefined): PlatformKey | null {
  if (!platform) return 'threads';
  const key = PLATFORM_FROM_QUEUE[platform];
  return key && key in PLATFORM_META ? key : null;
}

/** 貼文標題取第一個非空行(與編發器「立即發佈」的既有慣例一致)。 */
function firstLine(text: string): string {
  return text.split('\n').map((l) => l.trim()).find((l) => l) ?? '';
}

export function backfillPostId(itemId: string): string {
  return `q-${itemId}`;
}

/**
 * 算出佇列裡「尚未進入發文歷史」的已發佈項目(新→舊)。
 * @param existing 現有 publishedHistory
 * @param items    `/api/queue` 的項目(pending/failed/cancelled 一律忽略)
 * @returns 要補進歷史的貼文;無新項目回空陣列(呼叫端據此跳過 setState)
 */
export function backfillFromQueue(
  existing: SocialPost[],
  items: ThreadsQueueItemView[],
): SocialPost[] {
  const seenIds = new Set(existing.map((p) => p.id));
  // 人工「標記已發佈」可能已經記過同一篇(id 不同碰不到上面那層),故再比一次內容:
  // 同平台 + 同一天 + 內文逐字相同 = 視為同一篇,不重複記錄
  const seenContent = new Set(existing.map((p) => `${p.platform}\u0000${p.date}\u0000${p.content.trim()}`));
  const out: SocialPost[] = [];
  for (const item of items) {
    if (item.status !== 'done') continue;
    const platform = queuePlatformKey(item.platform);
    if (!platform) continue;
    const id = backfillPostId(item.id);
    if (seenIds.has(id)) continue;
    const d = new Date(item.publishAt);
    if (Number.isNaN(d.getTime())) continue;
    const date = toISODate(d);
    const content = item.text.trim();
    const contentKey = `${platform}\u0000${date}\u0000${content}`;
    if (seenContent.has(contentKey)) continue;
    const title = firstLine(item.text);
    if (!title) continue; // 空白貼文不記(理論上不會發生,防禦)
    seenIds.add(id);
    seenContent.add(contentKey);
    out.push({
      id,
      platform,
      title,
      content: content || title,
      date,
      time: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`,
    });
  }
  return out.sort((a, b) => (a.date === b.date ? b.time.localeCompare(a.time) : b.date.localeCompare(a.date)));
}
