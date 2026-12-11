/**
 * 離線 JSON 備份(2026-12-12):把備份 payload 直接存成本機檔案,與 Cloudflare worker
 * 備份互補。
 *
 * 為什麼需要:worker 上只有**一份最新快照、沒有版本歷程**——誤刪後 30 秒自動同步就把
 * 雲端副本一起覆蓋掉;同步碼遺失也等於密文無解。離線檔是使用者自己掌握的時間點副本,
 * 要存幾份、放哪裡都由他決定。
 *
 * **這個檔案沒有加密**(worker 路徑是零知識加密,這條不是):內含日記與便條全文,
 * UI 必須誠實標示請自行妥善保管(見 LIBRARY_BACKUP_COPY.downloadNote)。
 * 零依賴紅線下不引入壓縮或加密套件。
 */
import type { LibraryPayload } from './payload';

/** 檔名:日期 + 時分,同一天多份不會互相覆蓋。純函式,供測試釘住格式。 */
export function backupFileName(now: Date): string {
  const p2 = (n: number) => String(n).padStart(2, '0');
  const d = `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())}`;
  return `text-message-backup-${d}-${p2(now.getHours())}${p2(now.getMinutes())}.json`;
}

/** 觸發瀏覽器下載(唯一碰 DOM 的一支)。 */
export function downloadLibraryJson(payload: LibraryPayload, now = new Date()): void {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = backupFileName(now);
  a.click();
  /* 立刻 revoke 會讓部分瀏覽器來不及開始下載;下一輪 task 再放掉即可。 */
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
