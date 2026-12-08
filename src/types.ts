export type Tab = 'dashboard' | 'inbox' | 'social' | 'drive' | 'post' | 'schedule' | 'draft' | 'diary' | 'library';

export type PlatformKey = 'fb' | 'ig' | 'threads' | 'line' | 'yt' | 'linkedin';

export type EmailTag = '電子報' | '合作邀約' | '讀者來信' | '互動通知' | '活動通知';

export interface Email {
  id: string;
  initial: string;
  sender: string;
  subject: string;
  snippet: string;
  fullBody: string;
  date: string;
  tag: EmailTag;
  suitable: boolean;
  /** 真實郵件的 Gmail 標籤 id(唯讀;示範資料無此欄位)——供 Gmail 標籤篩選。 */
  labelIds?: string[];
  /** 寄件者 email(唯讀;供「在 Gmail 建立篩選器」深連結)。 */
  senderEmail?: string;
}

export interface Template {
  id: string;
  category: string;
  title: string;
  text: string;
  /** 使用統計(2026-09 文管庫深化):套用/複製成功時遞增;舊資料無此欄位 = 未啟用 */
  appliedCount?: number;
  lastAppliedAt?: string; // ISO
  /** 平台變體(第二期):各平台的專屬版本,留空的平台使用通用 text;舊資料無此欄位 = 僅通用版 */
  platformVariants?: Partial<Record<PlatformKey, string>>;
}

/**
 * 三大類文檔(IA 重整 D3/D8):kind 標示內容類型——草稿(郵件向)/文案(發文向)/訊息(留言向),
 * 決定文庫歸位與後續 Gemini 分流(Phase 3)與排程類別(Phase 4)。
 */
export type DocKind = 'draft' | 'copy' | 'message';

/** 草稿管理的文檔單元(多筆可管理集合;有別於編輯器的單一作用中緩衝)。 */
export interface DraftDoc {
  id: string;
  kind: DocKind;
  /** 顯示標題;空白時 UI 以內容前綴代替。 */
  title: string;
  text: string;
  platforms: Record<PlatformKey, boolean>;
  /** 來源:郵件 id、'blank'(空白開始)或 null(未知/舊資料)。 */
  sourceId: string | null;
  updatedAt: string; // ISO
}

/**
 * 日記沉澱小節的鍵(DIARY-PLAN D9,2026-11-10 路二拍板):對映 vault
 * `templates/life-daily.md` 的四個固定小節——app 表單為選填一行欄,有填才匯出。
 * 英文標題的對照表在 `constants.ts` 的 DIARY_SECTIONS(**vault 模板改版須同步**)。
 */
export type DiarySectionKey = 'moment' | 'feeling' | 'somethingNew' | 'grateful';

/**
 * 日記條目(DIARY-PLAN D4,2026-10-24):私密的第一方內容,純前端、零後端——
 * localStorage 獨立鍵 `text-message:diary:v1`,不進 `text-message:v2`、不進 `family:*`、
 * 絕不進 worker/KV。date=管線取材單位(P2 與 usedJournalDates 對齊);
 * 同日多筆生成時合併(沿用 parseJournal 慣例)。
 */
export interface DiaryEntry {
  id: string;
  date: string; // 'YYYY-MM-DD' 條目日期
  title: string; // 選用;空字串=無標題
  body: string;
  mood?: string; // 選用(2026-10-24 追加);UI 限定 DIARY_MOODS,儲存層只驗型別與長度
  /** 沉澱小節(2026-11-10 D9):選填;字數計入 100–500 統計、不進管線素材(仍取 body)。 */
  sections?: Partial<Record<DiarySectionKey, string>>;
  createdAt: number; // epoch ms
  updatedAt: number; // epoch ms
}

/**
 * 便條類型(POST-PLAN D3,2026-11-01):筆記 / 好文章 / 靈感三分類——
 * 用途不同(筆記=自己寫的、文章=外部來源附連結、靈感=待長成貼文的種子),
 * 分類只影響篩選與顯示,不影響儲存結構。
 */
export type NoteKind = 'note' | 'article' | 'idea';

/** 便條(POST-PLAN D3):小筆記/好文章/靈感,零後端落地於獨立鍵 `text-message:notes:v1`。 */
export interface Note {
  id: string;
  kind: NoteKind;
  title: string; // 選用;空字串=無標題
  body: string;
  url?: string; // 選用:外部文章連結
  tags: string[]; // 自由標籤(納入搜尋)
  createdAt: number; // epoch ms
  updatedAt: number; // epoch ms
}

/**
 * 排程狀態:'published' 由使用者「標記已發佈」寫入;「逾期」不是儲存狀態,
 * 而是依目前時間即時推導(scheduled 且已過排定時間)——見 utils/schedule.ts。
 */
export type ScheduleStatus = 'scheduled' | 'draft' | 'published';

export interface ScheduleItem {
  id: string;
  date: string; // YYYY-MM-DD
  time: string; // HH:mm
  platform: PlatformKey;
  title: string;
  /** 貼文全文(供複製/深連結預填);手動新增或舊資料可為空 */
  content?: string;
  status: ScheduleStatus;
  /** 對應三大類文檔(IA Phase 4 D10);舊資料無此欄位 = 顯示與篩選時視為 'copy' */
  docKind?: DocKind;
}

export interface SocialPost {
  id: string;
  platform: PlatformKey;
  title: string;
  content: string;
  date: string; // YYYY-MM-DD
  time: string; // HH:mm
}

/**
 * 自動發文管線設定(PIPELINE-PLAN 架構 1,P1 骨架 2026-10-15):
 * 併入 `text-message:v2` 持久化(可進文庫雲端備份)。
 * 紅線分界(§3.4):此物件**只有設定與游標**——日誌原文/emails/token 絕不進入;
 * 日誌來源僅存 Doc id/檔名與已用日期(journalFileId/journalFileName/usedJournalDates)。
 */
export interface AutoPipeline {
  enabled: boolean; // 一期預設 false(D1:保留人審窗口)
  platform: PlatformKey; // 一期固定 threads;FB/LinkedIn 同機制可擴(D4)
  time: string; // 'HH:mm',本機時區
  daysOfWeek: number[]; // 一期固定每日,欄位先留
  source: 'journal-ai' | 'diary-ai' | 'templates' | 'manual'; // D2 定案 journal-ai;管線 A(2026-11-25)增 diary-ai=本機日記;P1 先以 templates 輪替驗骨架
  horizonDays: number; // 一次預排幾天(7/14/30)
  queuedThrough: string; // 'YYYY-MM-DD' 已排到哪天(低水位判斷)
  lastFilledAt: number; // 上次補糧時間(epoch ms)
  journalFileId: string; // Drive Doc id(內容絕不落地)
  journalFileName: string; // 顯示用(改名只是顯示舊名,不影響讀取)
  usedJournalDates: string[]; // 'YYYY-MM-DD'[],選料游標;只有日期(P2 使用)
  sourceCategory?: string; // templates 來源的分類篩選
  usedTemplateIds: string[]; // 範本輪替游標
  /**
   * 交付模式(架構 2 / P4,2026-12-08;**選用欄位**——舊資料與舊備份無此欄=`'prefill'`,
   * 即既有行為不變):
   * - `'prefill'`(架構 1)=前端逐日預排到雲端佇列,每天一筆有日期的 pending 項目。
   * - `'cloud-rule'`(架構 2)=前端補「內容池」,worker 依週期規則每天自己取一筆發
   *   ——**無人值守發佈**,但生成仍只在瀏覽器(Gemini 金鑰不離開瀏覽器),池見底仍要開站補。
   * 兩者**互斥**:同時開會在同一天各排一篇=重複發文。
   */
  mode?: 'prefill' | 'cloud-rule';
}

export interface PlatformMeta {
  key: PlatformKey;
  label: string;
  color: string;
  badge: string;
  limit: number;
}
