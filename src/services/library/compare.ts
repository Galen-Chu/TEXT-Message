/**
 * 覆蓋前的雙向比對(2026-12-12)。
 *
 * 動機:備份卡的兩顆按鈕都是**單向覆蓋**,而備份只有一份最新快照、沒有版本歷程——
 * 按錯一顆就把另一側的內容換掉且無法復原(維護者實機各按錯過一次)。原本的流程裡
 * 「還原」有確認 Modal 但只說雲端有什麼、沒說本機會失去什麼,「備份」則連確認都沒有。
 *
 * 這支模組只做**純比對**:給定「保留側」與「將被覆蓋側」的摘要,算出覆蓋後會不會
 * 弄掉對側獨有的內容。方向由呼叫端決定:
 *   - 立即備份(本機 → 備份):keep = 本機,overwrite = 雲端
 *   - 還原  (備份 → 本機):keep = 雲端,overwrite = 本機
 *
 * **只比篇數與最新日期,刻意不宣稱更多**:兩側篇數相同但內容不同時這裡看不出來,
 * 文案因此只講「多出 N 篇」「最新到哪一天」這些真的算得出來的事(見 LIBRARY_BACKUP_COPY)。
 */
import type { DiaryEntry, Note } from '../../types';
import type { LibraryPayload } from './payload';

export interface LibrarySideSummary {
  /** 這一側的時間戳(本機=上次備份時間,可能為 0=尚未備份過)。 */
  savedAt: number;
  /** null = 這一側沒有日記這個欄位(舊備份)——還原時不會動到對側的日記。 */
  diaryCount: number | null;
  /** 最新日記日期 `YYYY-MM-DD`;沒有日記或沒有該欄位 = null。 */
  diaryNewest: string | null;
  /** null = 沒有便條欄位(同 diaryCount)。 */
  noteCount: number | null;
}

export interface OverwriteRisk {
  /** 將被覆蓋的那一側有保留側沒有的東西 → UI 必須明確警告。 */
  risky: boolean;
  /** 被覆蓋側比保留側多出的日記篇數(不會是負數)。 */
  diaryLoss: number;
  /** 同上,便條張數。 */
  noteLoss: number;
  /** 被覆蓋側的最新日記比保留側更新(「比較新的那幾天會不見」)。 */
  diaryNewer: boolean;
}

/**
 * 任一側的欄位是 null 就不算損失:
 *   - 保留側沒有該欄位 → 還原時本機該類資料**不動**(見 restoreLibraryApply),沒有損失;
 *   - 被覆蓋側沒有該欄位 → 那邊本來就沒東西可以弄掉。
 * 兩個方向共用這一條規則,不必各寫一套。
 */
const lossOf = (keep: number | null, overwrite: number | null): number =>
  keep === null || overwrite === null ? 0 : Math.max(0, overwrite - keep);

export function overwriteRisk(keep: LibrarySideSummary, overwrite: LibrarySideSummary): OverwriteRisk {
  const diaryLoss = lossOf(keep.diaryCount, overwrite.diaryCount);
  const noteLoss = lossOf(keep.noteCount, overwrite.noteCount);
  /* 日期比較同樣要先確認保留側真的會覆蓋過去(keep.diaryCount 非 null);
     ISO 日期字串可直接字典序比大小。 */
  const diaryNewer =
    keep.diaryCount !== null &&
    overwrite.diaryNewest !== null &&
    (keep.diaryNewest === null || overwrite.diaryNewest > keep.diaryNewest);
  return { risky: diaryLoss > 0 || noteLoss > 0 || diaryNewer, diaryLoss, noteLoss, diaryNewer };
}

/** 本機側摘要(日記/便條都一定有欄位,故 count 不會是 null)。 */
export function localSummary(diary: DiaryEntry[], notes: Note[], savedAt: number): LibrarySideSummary {
  return {
    savedAt,
    diaryCount: diary.length,
    diaryNewest: newestDate(diary),
    noteCount: notes.length,
  };
}

/** 備份 payload 側摘要(選用欄位缺席 → null,語意見 LibrarySideSummary)。 */
export function payloadSummary(p: Pick<LibraryPayload, 'savedAt' | 'diary' | 'notes'>): LibrarySideSummary {
  return {
    savedAt: p.savedAt,
    diaryCount: p.diary ? p.diary.length : null,
    diaryNewest: p.diary ? newestDate(p.diary) : null,
    noteCount: p.notes ? p.notes.length : null,
  };
}

/**
 * 「這批內容裡有沒有比上次備份更新的」(2026-12-12 狀態列)。
 *
 * 用內容自己的 `updatedAt` 對上次備份成功的時間戳比較,而不是另記一個 dirty 旗標——
 * 這樣**重新開頁也算得出來**(關掉分頁的那 30 秒缺口若沒 flush 成功,下次進站仍看得到待備份)。
 * 備份失敗時 savedAt 不前進,所以「失敗」自動維持 true,不必額外記失敗狀態。
 *
 * **看不出刪除**:刪掉一篇不會動到任何 updatedAt,此時雲端還留著那篇(多、不是少),
 * 不算資料損失;文案因此只說「已備份到某時間」這個事實,不宣稱兩側完全一致。
 */
export function hasUnbackedChange(
  items: ReadonlyArray<{ updatedAt?: unknown }>,
  savedAt: number,
): boolean {
  if (!items.length) return false;
  // 從未備份成功過(或時間戳壞掉)而本機已經有內容 → 一定還沒備份
  if (!Number.isFinite(savedAt) || savedAt <= 0) return true;
  return items.some((i) => typeof i.updatedAt === 'number' && i.updatedAt > savedAt);
}

/** 最新日期;壞形狀的單筆(date 非字串)忽略,與 storage 層的防禦式解析一致。 */
function newestDate(diary: DiaryEntry[]): string | null {
  let newest: string | null = null;
  for (const e of diary) {
    const d = (e as { date?: unknown }).date;
    if (typeof d !== 'string' || !d) continue;
    if (newest === null || d > newest) newest = d;
  }
  return newest;
}
