import { PAGE_BACKUP_LINE_COPY } from '../constants';
import type { AppStore } from '../hooks/useAppStore';
import { shortDateTimeLabel } from '../utils/date';

/**
 * 頁內備份狀態列(2026-12-12 維護者拍板):寫日記與貼便條的儲存區下方一行。
 * 寫完一篇想確定「存進去了」時不必繞去文庫看——狀態直接在記錄的地方。
 *
 * 形態(拍板「狀態列 + 條件按鈕 + flush」):
 * - 一行狀態:已備份到某時間 / 有新內容尚未備份 / 尚未備份過;
 * - 「立即備份」**只在待備份時出現**(平時不佔視覺),按下=把 30 秒 debounce flush 掉;
 * - 「分頁隱藏時 flush」在 store 的自動同步 effect 裡(切走/關分頁也盡力寫出去)。
 *
 * 刻意不做:還原與同步碼設定仍只在文庫頁(UIUX §五 單一操作點);未啟用自動同步時
 * 整列不顯示(內容頁不放設定入口);雲端較新的衝突狀態只顯示警告、按鈕不出現——
 * 那條路要先看會蓋掉什麼,必須回文庫的雙向守門流程處理。
 */
export default function BackupLine({ store, pending }: { store: AppStore; pending: boolean }) {
  if (!store.libraryAutoSyncOn) return null;
  const conflict = store.libraryCloudNewer !== null;
  const label = conflict
    ? PAGE_BACKUP_LINE_COPY.conflictLabel
    : pending
      ? PAGE_BACKUP_LINE_COPY.pendingLabel
      : store.librarySavedAt > 0
        ? PAGE_BACKUP_LINE_COPY.syncedLabel(shortDateTimeLabel(store.librarySavedAt))
        : PAGE_BACKUP_LINE_COPY.neverLabel;
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        flexWrap: 'wrap',
        marginTop: 10,
        paddingTop: 10,
        borderTop: '1px solid var(--border-1)',
      }}
    >
      <span className="t-meta" style={{ color: conflict ? 'var(--error)' : undefined }}>
        {label}
      </span>
      {!conflict && pending && (
        <button
          className="btn btn-outline btn-sm"
          onClick={() => void store.flushLibraryBackup()}
          disabled={store.libraryFlushBusy}
        >
          {store.libraryFlushBusy
            ? PAGE_BACKUP_LINE_COPY.flushingLabel
            : PAGE_BACKUP_LINE_COPY.flushButton}
        </button>
      )}
    </div>
  );
}
