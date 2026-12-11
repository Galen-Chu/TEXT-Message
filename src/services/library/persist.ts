/**
 * 持久化儲存(Storage API,2026-12-12):要求瀏覽器不要在儲存壓力下自動清掉本來源的
 * localStorage。日記與便條是**不可再生**的第一方內容,被自動清除就真的沒了。
 *
 * 事實與限制(UI 必須誠實標示,見 LIBRARY_BACKUP_COPY.persistNote):
 * - `persist()` 由瀏覽器裁決:Chromium 看網站參與度等啟發式規則自己決定(不一定同意、
 *   通常不彈窗),Firefox 會向使用者要 `persistent-storage` 權限,部分瀏覽器不支援
 *   → 一律 best-effort,失敗不影響任何功能。因為**可能彈權限提示**,刻意不在掛載時
 *   自動呼叫,只在使用者按下按鈕時要求(見 Library 備份卡)。
 * - 擋的是「瀏覽器自動清理」,**擋不住使用者自己清除網站資料**,也擋不住無痕模式。
 * - 權限是**整個 origin**的:`galen-chu.github.io` 與媒管庫同源(約 5MB 配額本來就兩庫
 *   共吃),這裡要到持久化,對方也一併受保護。
 */

/** 目前是否已持久化;不支援或查詢失敗一律回 false(不謊報保護)。 */
export async function isStoragePersisted(): Promise<boolean> {
  try {
    if (!navigator.storage?.persisted) return false;
    return await navigator.storage.persisted();
  } catch {
    return false;
  }
}

/** 要求持久化;回傳瀏覽器的裁決結果(不支援=false)。 */
export async function requestPersistentStorage(): Promise<boolean> {
  try {
    if (!navigator.storage?.persist) return false;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

/** 瀏覽器是否提供這組 API(不支援時 UI 直接不顯示這一列,不給按了沒用的按鈕)。 */
export function isStoragePersistSupported(): boolean {
  return typeof navigator !== 'undefined' && !!navigator.storage?.persist;
}
