import { useCallback, useEffect, useRef, useState } from 'react';
import { useDrive } from './useDrive';
import { useFacebookProxy } from './useFacebookProxy';
import { useGmail } from './useGmail';
import { useLinkedInProxy } from './useLinkedInProxy';
import { useCloudPipeline } from './useCloudPipeline';
import { useThreadsProxy } from './useThreadsProxy';
import { useYoutube } from './useYoutube';
import {
  BACKEND_COPY,
  BACKEND_ERROR_COPY,
  BACKEND_FB_COPY,
  BACKEND_FB_ERROR_COPY,
  BACKEND_LINKEDIN_COPY,
  BACKEND_LINKEDIN_ERROR_COPY,
  DIARY_COPY,
  DIARY_EXPORT_COPY,
  NOTES_EXPORT_COPY,
  DOC_KIND_LABELS,
  DRAFT_AI_COPY,
  DRAFT_LIBRARY_COPY,
  DRAFT_SAVE_COPY,
  DRAFT_VARIANTS_COPY,
  DRIVE_COPY,
  DRIVE_STYLE_SAMPLE_LIMIT,
  FAMILY_COPY,
  GEMINI_ERROR_COPY,
  LANGUAGE_OPTIONS,
  LIBRARY_BACKUP_COPY,
  LIBRARY_COPY,
  NOTES_COPY,
  PIPELINE_COPY,
  PLATFORM_LIST,
  PLATFORM_META,
  POOL_MAX_ADD,
  ROLE_OPTIONS,
  SCHEDULE_COPY,
  STORAGE_COPY,
  TONE_REWRITES,
  type LibraryMainTab,
  type RewriteLanguage,
  type Role,
  type Tone,
} from '../constants';
import {
  clearGeminiKey,
  loadGeminiKey,
  rewriteWithGemini,
  rewriteWithInstruction,
  saveGeminiKey,
  summarizeWithGemini,
} from '../services/gemini/rewrite';
import { generatePlatformVariants, suggestHashtagsFor } from '../services/gemini/variants';
import { generateJournalPost } from '../services/gemini/rewrite';
import { parseJournal, pickJournalEntries } from '../services/gemini/journal';
import { diaryToJournalEntries } from '../services/diary/pipelineSource';
import type { DiaryJournalEntry } from '../services/diary/pipelineSource';
import { BACKEND_API_BASE, BACKEND_ENABLED } from '../services/backend/config';
import { libraryLoad, librarySave } from '../services/backend/client';
import { backfillFromQueue } from '../services/backend/publishedBackfill';
import {
  loadDiaryExportState,
  saveDiaryExportState,
  type DiaryExportState,
} from '../services/diary/exportStore';
import { isDiaryEntry, loadDiaryEntries, saveDiaryEntries } from '../services/diary/storage';
import {
  downloadMarkdown,
  ensureLifeDirectory,
  ensureSubtree,
  isVaultExportSupported,
  pickVaultDirectory,
  readNote,
  VaultError,
  writeNote,
} from '../services/diary/vaultFs';
import {
  buildCombinedMarkdown,
  buildDiaryBlock,
  buildNewVaultNote,
  dateVersion,
  datesNeedingExport,
  exportDates,
  rangeBounds,
  spliceDiaryBlock,
  vaultNoteName,
  type ExportStamps,
} from '../services/diary/vaultMarkdown';
import {
  loadNotesExportState,
  saveNotesExportState,
  type NotesExportState,
} from '../services/notes/exportStore';
import {
  buildNoteBlock,
  buildNoteMarkdown,
  buildNotesCombinedMarkdown,
  noteFileName,
  notesNeedingExport,
  spliceNoteBlock,
  VAULT_NOTES_PATH,
  type NoteExportStamps,
} from '../services/notes/vaultMarkdown';
import { isNote, loadNotes, noteInsertText, saveNotes } from '../services/notes/storage';
import { HANDOFF_KEY } from '../services/family/config';
import { publishOwnFeed, readPeerFeed, type ScheduleFeed } from '../services/family/feed';
import {
  loadInbox as loadFamilyInbox,
  pendingToPeerCount,
  sendCaptionToPeer,
  takeHandoff as takeFamilyHandoff,
  type HandoffItem,
} from '../services/family/handoff';
import { clearStoredSyncCode, loadStoredSyncCode, saveStoredSyncCode } from '../services/library/codeStore';
import { codeIdOf, decryptLibraryBlob, encryptLibraryBlob } from '../services/library/crypto';
import {
  buildLibraryPayload,
  isPipelineSettings,
  isValidLibraryPayload,
  pipelineSettingsOf,
  type LibraryPayload,
} from '../services/library/payload';
import {
  hasUnbackedChange,
  localSummary,
  payloadSummary,
  type LibrarySideSummary,
} from '../services/library/compare';
import { backupFileName, downloadLibraryJson } from '../services/library/localFile';
import { isStoragePersisted, requestPersistentStorage } from '../services/library/persist';
import {
  DEMO_DRIVE_DOC_TEXT,
  initialCopyTemplates,
  initialDrafts,
  initialEmails,
  initialSchedule,
  initialSocialHistory,
  initialTemplates,
} from '../data/mockData';
import type {
  AutoPipeline,
  DiaryEntry,
  DocKind,
  DraftDoc,
  Email,
  EmailTag,
  Note,
  PlatformKey,
  ScheduleItem,
  SocialPost,
  Tab,
  Template,
} from '../types';
import { charCount, getWeekDates, toISODate } from '../utils/date';
import {
  buildDailyPlan,
  maxDate,
  needsTopUp,
  pickRotated,
  pipelineMode,
  poolTopUpCount,
  queuedLocalDates,
  remainingDays,
  tomorrowISO,
} from '../utils/pipeline';
import { buildPublishTarget } from '../utils/publish';
import { buildTemplateInsertText, templateCopyText } from '../utils/variants';

export type AppStore = ReturnType<typeof useAppStore>;

// 使用者建立的內容(範本/排程/已發佈記錄/草稿)存 localStorage,重新整理不消失;
// 讀寫失敗(隱私模式等)時靜默退回記憶體模式。
const STORAGE_KEY = 'text-message:v2';

function loadPersisted<T>(field: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const data = raw ? JSON.parse(raw) : null;
    return data && Array.isArray(data[field]) ? (data[field] as T) : fallback;
  } catch {
    return fallback;
  }
}

/** 同上,但供非陣列欄位(草稿文字/來源/平台選擇)使用,以 isValid 校驗形狀。 */
function loadPersistedValue<T>(field: string, fallback: T, isValid: (v: unknown) => v is T): T {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const data = raw ? JSON.parse(raw) : null;
    const v = data ? (data as Record<string, unknown>)[field] : undefined;
    return isValid(v) ? v : fallback;
  } catch {
    return fallback;
  }
}

/** 新資料 id:crypto.randomUUID(防快速連續操作碰撞),不支援時退回時間戳+隨機。 */
function newId(prefix: string): string {
  const uuid = typeof crypto !== 'undefined' ? crypto.randomUUID?.() : undefined;
  return prefix + (uuid ?? Date.now().toString(36) + Math.random().toString(36).slice(2, 8));
}

const DEFAULT_DRAFT_PLATFORMS: Record<PlatformKey, boolean> = {
  fb: true,
  ig: true,
  threads: false,
  line: false,
  yt: false,
  linkedin: false,
};

/** 管線預設值(P1):關閉、Threads、每天 09:00、範本輪替、預排 7 天。 */
export const DEFAULT_AUTO_PIPELINE: AutoPipeline = {
  enabled: false,
  platform: 'threads',
  time: '09:00',
  daysOfWeek: [],
  source: 'templates',
  horizonDays: 7,
  queuedThrough: '',
  lastFilledAt: 0,
  journalFileId: '',
  journalFileName: '',
  usedJournalDates: [],
  usedTemplateIds: [],
};

/** 舊資料欄位容錯(P2 欄位未存=預設;形狀壞=整組退回預設、管線停在關閉)。 */
function isValidAutoPipeline(v: unknown): v is AutoPipeline {
  if (!v || typeof v !== 'object') return false;
  const p = v as Partial<AutoPipeline>;
  return (
    typeof p.enabled === 'boolean' &&
    typeof p.platform === 'string' &&
    typeof p.time === 'string' &&
    Array.isArray(p.daysOfWeek) &&
    (p.source === 'journal-ai' || p.source === 'diary-ai' || p.source === 'templates' || p.source === 'manual') &&
    typeof p.horizonDays === 'number' &&
    typeof p.queuedThrough === 'string' &&
    typeof p.lastFilledAt === 'number' &&
    typeof p.journalFileId === 'string' &&
    typeof p.journalFileName === 'string' &&
    Array.isArray(p.usedJournalDates) &&
    Array.isArray(p.usedTemplateIds)
  );
}

/**
 * 草稿集合載入(IA Phase 2 D8;2026-09-07 增預設範本):
 * 1. 已有 drafts 欄位 → 照儲存值(尊重「清空過」的狀態,不重新種入預設)
 * 2. 無欄位但有舊版單一草稿緩衝(draftText)→ 遷移一筆 kind='draft'
 * 3. 全新使用者 → 預設電子郵件範本(mockData.initialDrafts)
 */
function loadDrafts(): DraftDoc[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const data = raw ? (JSON.parse(raw) as Record<string, unknown> | null) : null;
    if (Array.isArray(data?.drafts)) return data.drafts as DraftDoc[];
    const legacyText = typeof data?.draftText === 'string' ? (data.draftText as string) : '';
    if (legacyText.trim()) {
      const storedPlatforms =
        data?.draftPlatforms && typeof data.draftPlatforms === 'object'
          ? (data.draftPlatforms as Partial<Record<PlatformKey, boolean>>)
          : {};
      return [
        {
          id: newId('doc-'),
          kind: 'draft',
          title: legacyText.trim().slice(0, 12),
          text: legacyText,
          platforms: { ...DEFAULT_DRAFT_PLATFORMS, ...storedPlatforms },
          sourceId: typeof data?.draftSourceId === 'string' ? (data.draftSourceId as string) : null,
          updatedAt: new Date().toISOString(),
        },
      ];
    }
  } catch {
    // 解析失敗退回預設範本
  }
  return initialDrafts();
}

/** 平台變體清理:移除空白內容;全空回 undefined(不落地該欄位,維持舊資料形狀)。 */
function cleanVariants(
  variants?: Partial<Record<PlatformKey, string>>,
): Partial<Record<PlatformKey, string>> | undefined {
  if (!variants) return undefined;
  const cleaned = Object.fromEntries(
    Object.entries(variants).filter(([, v]) => typeof v === 'string' && v.trim()),
  ) as Partial<Record<PlatformKey, string>>;
  return Object.keys(cleaned).length ? cleaned : undefined;
}

function toWorkerPlatform(p: PlatformKey): 'threads' | 'facebook' | 'linkedin' {
  return p === 'fb' ? 'facebook' : p === 'linkedin' ? 'linkedin' : 'threads';
}

export function useAppStore() {
  const weekDates = getWeekDates();
  const gmail = useGmail();
  const youtube = useYoutube();
  const threadsProxy = useThreadsProxy();
  const facebookProxy = useFacebookProxy();
  const linkedinProxy = useLinkedInProxy();
  const drive = useDrive();

  const [activeTab, setActiveTab] = useState<Tab>('dashboard');
  const [demoEmails] = useState<Email[]>(initialEmails);
  // 已連線 Gmail → 真實郵件(即使為空也不退回示範資料);否則示範模式
  const emails = gmail.status === 'connected' ? gmail.emails : demoEmails;
  const [templates, setTemplates] = useState<Template[]>(() =>
    loadPersisted('templates', initialTemplates()),
  );
  const [copyTemplates, setCopyTemplates] = useState<Template[]>(() =>
    loadPersisted('copyTemplates', initialCopyTemplates()),
  );
  // 已發佈記錄:由「標記已發佈」產生的真實資料,隨其他使用者內容持久化;
  // 有真實記錄時 socialHistory 完全取代示範資料(同 emails 的連線分流哲學)。
  const [publishedHistory, setPublishedHistory] = useState<SocialPost[]>(() =>
    loadPersisted('publishedHistory', [] as SocialPost[]),
  );
  const socialHistory = publishedHistory.length ? publishedHistory : initialSocialHistory();
  const socialHistoryIsDemo = publishedHistory.length === 0;
  const [scheduleItems, setScheduleItems] = useState<ScheduleItem[]>(() =>
    loadPersisted('scheduleItems', initialSchedule()),
  );

  // 草稿:來源郵件 id、'blank'(空白草稿)或 null(尚未開始)。
  // 與範本/排程一併持久化(草稿屬使用者內容;emails 與 token 仍不落地)。
  const [selectedMailId, setSelectedMailId] = useState<string | null>(() =>
    loadPersistedValue('draftSourceId', null, (v): v is string => typeof v === 'string'),
  );
  // 文檔類型(IA Phase 3 D9):影響 AI 生成文體與「儲存文體」的文庫歸檔;預設 'copy'(編輯器主產出是貼文)。
  const [draftKind, setDraftKind] = useState<DocKind>(() =>
    loadPersistedValue<DocKind>(
      'draftKind',
      'copy',
      (v): v is DocKind => v === 'draft' || v === 'copy' || v === 'message',
    ),
  );
  // AI 角色與語言(2026-09-11 B2/B3):語氣/自訂指令/平台版本生成的共同維度,隨偏好持久化。
  const [aiRole, setAiRole] = useState<Role | null>(() =>
    loadPersistedValue<Role | null>(
      'aiRole',
      null,
      (v): v is Role | null => v === null || (ROLE_OPTIONS as readonly string[]).includes(v as Role),
    ),
  );
  const [aiLanguage, setAiLanguage] = useState<RewriteLanguage>(() =>
    loadPersistedValue<RewriteLanguage>(
      'aiLanguage',
      '繁體中文',
      (v): v is RewriteLanguage =>
        (LANGUAGE_OPTIONS as readonly string[]).includes(v as RewriteLanguage),
    ),
  );
  // Drive 風格樣本(DRIVE-PLAN D6):**僅存中繼資料(id/name/mimeType)**——文檔內容不落地,
  // 生成時即時自 Drive API 匯出(未連線時示範文檔用內建文案)。
  const [driveStyleSamples, setDriveStyleSamples] = useState<
    Array<{ id: string; name: string; mimeType: string }>
  >(() =>
    loadPersisted('driveStyleSamples', [] as Array<{ id: string; name: string; mimeType: string }>),
  );
  const [driveStyleEnabled, setDriveStyleEnabled] = useState(() =>
    loadPersistedValue('driveStyleEnabled', true, (v): v is boolean => typeof v === 'boolean'),
  );
  const [draftText, setDraftText] = useState(() =>
    loadPersistedValue('draftText', '', (v): v is string => typeof v === 'string'),
  );
  const [draftPlatforms, setDraftPlatforms] = useState<Record<PlatformKey, boolean>>(() => {
    const stored = loadPersistedValue<Partial<Record<PlatformKey, boolean>>>(
      'draftPlatforms',
      {},
      (v): v is Partial<Record<PlatformKey, boolean>> =>
        !!v && typeof v === 'object' && Object.values(v).every((x) => typeof x === 'boolean'),
    );
    return { ...DEFAULT_DRAFT_PLATFORMS, ...stored };
  });

  // 草稿管理集合(IA Phase 2 D8):多筆可管理文檔;activeDraftId 標示編輯緩衝對應的
  // 集合文檔(「儲存文體」選草稿體時更新該筆;null = 下次儲存建立新文檔)。
  const [drafts, setDrafts] = useState<DraftDoc[]>(() => loadDrafts());
  const [activeDraftId, setActiveDraftId] = useState<string | null>(() =>
    loadPersistedValue('activeDraftId', null, (v): v is string => typeof v === 'string'),
  );
  // 「儲存文體」選文案/訊息體時追蹤的範本 id(B4,2026-09-11):同緩衝再儲存即原地更新;
  // null = 下次儲存建立新範本。切換文體儲存後追蹤會改指新目標。
  const [activeTemplateId, setActiveTemplateId] = useState<string | null>(() =>
    loadPersistedValue('activeTemplateId', null, (v): v is string => typeof v === 'string'),
  );
  // 文庫雲端備份二期(2026-10-06):上次成功同步時間(0=從未)、自動同步同步碼(記憶體,
  // 來源 localStorage 另鍵)、啟動比對結果(單一物件原子提交——避免「比對完成但雲端較新
  // 未標記」的瞬間態讓 debounce 先排程)。
  const [librarySavedAt, setLibrarySavedAt] = useState<number>(() =>
    loadPersistedValue('librarySavedAt', 0, (v): v is number => typeof v === 'number' && v > 0),
  );
  const [librarySyncCode, setLibrarySyncCode] = useState(() => loadStoredSyncCode());
  const [libraryStartup, setLibraryStartup] = useState<{ done: boolean; newerAt: number | null }>({
    done: false,
    newerAt: null,
  });
  // 持久化儲存現狀(2026-12-12):掛載時讀一次供備份卡顯示;要求保護是使用者按下才做
  // (Firefox 會彈權限提示),見 requestStoragePersist。
  const [storagePersisted, setStoragePersisted] = useState(false);
  // 頁內「立即備份」進行中(2026-12-12):寫日記/貼便條狀態列的按鈕用,與文庫備份卡的
  // busyPhase 各自獨立(兩處同時按也只是各自顯示自己的忙碌狀態)。
  const [libraryFlushBusy, setLibraryFlushBusy] = useState(false);
  // 自動發文管線 P1(PIPELINE-PLAN 架構 1,2026-10-15):併入 v2 持久化;預設關閉(D1 人審窗口)。
  // 此物件只有設定與游標(§3.4 紅線分界)——日誌原文/emails/token 絕不進入。
  const [autoPipeline, setAutoPipeline] = useState<AutoPipeline>(() =>
    loadPersistedValue<AutoPipeline>('autoPipeline', DEFAULT_AUTO_PIPELINE, isValidAutoPipeline),
  );
  const pipelineWorkerPlatform = toWorkerPlatform(autoPipeline.platform);
  const cloudPipeline = useCloudPipeline(pipelineWorkerPlatform);
  const pipelinePlatformConnected =
    autoPipeline.platform === 'fb'
      ? facebookProxy.status === 'connected'
      : autoPipeline.platform === 'linkedin'
        ? linkedinProxy.status === 'connected'
        : threadsProxy.status === 'connected';
  /** 補糧進行中防連點;掛起時掛載不重跑。 */
  const pipelineBusyRef = useRef(false);

  // 日記(DIARY-PLAN P1,2026-10-24):私密的第一方內容——純前端、零後端,
  // 獨立鍵 text-message:diary:v1 持久化(D1),不進 text-message:v2、不進 family:*。
  const [diaryEntries, setDiaryEntries] = useState<DiaryEntry[]>(() =>
    loadDiaryEntries(localStorage),
  );

  // 日記匯出戳記(DIARY-PLAN D7,2026-11-01):機器本地狀態、獨立鍵、**不進雲端備份**
  // (每台機器的 vault 資料夾不同,同步過去只會讓另一台誤判「已寫過」而跳過)。
  const [diaryExport, setDiaryExport] = useState<DiaryExportState>(() =>
    loadDiaryExportState(localStorage),
  );
  /** vault 資料夾 handle 只存記憶體(刻意不落地):重開網頁要再挑一次=D7 的半自動。 */
  const vaultDirRef = useRef<FileSystemDirectoryHandle | null>(null);
  /** handle 在 ref 裡不觸發 render,所以另以此 state 當 UI 的「本 session 已選好」訊號。 */
  const [vaultFolder, setVaultFolder] = useState<string | null>(null);
  const [diaryExporting, setDiaryExporting] = useState(false);

  // 便條匯出(POST-PLAN P3,2026-11-12):戳記另鍵(機器本地、不進備份);
  // 資料夾 handle 與日記**各自獨立**——日記→Journal vault、便條→Library vault(11-12 維護者改拍板)。
  const [notesExport, setNotesExport] = useState<NotesExportState>(() =>
    loadNotesExportState(localStorage),
  );
  const [notesExporting, setNotesExporting] = useState(false);
  const notesVaultDirRef = useRef<FileSystemDirectoryHandle | null>(null);
  const [notesFolder, setNotesFolder] = useState<string | null>(null);

  // 便條(POST-PLAN,2026-11-01):小筆記/好文章/靈感——同日記的儲存形態,
  // 獨立鍵 text-message:notes:v1(D1),不進 text-message:v2、不進 family:*;
  // 內容隨文庫雲端備份(D2,加密 blob 的選用欄位)。
  const [notes, setNotes] = useState<Note[]>(() => loadNotes(localStorage));

  const [inboxSearch, setInboxSearch] = useState('');
  const [inboxFilter, setInboxFilter] = useState<'全部' | EmailTag>('全部');
  /** Gmail 使用者標籤篩選(label id;null = 不套用)——僅已連線時生效。 */
  const [inboxLabelId, setInboxLabelId] = useState<string | null>(null);
  const [libraryMainTab, setLibraryMainTab] = useState<LibraryMainTab>('message');
  const [librarySearch, setLibrarySearch] = useState('');
  const [libraryCategory, setLibraryCategory] = useState('全部');
  const [copySearch, setCopySearch] = useState('');
  const [copyCategory, setCopyCategory] = useState('全部');
  const [socialFilter, setSocialFilter] = useState('全部');
  const [selectedDay, setSelectedDay] = useState(toISODate(new Date()));

  const [toastMessage, setToastMessage] = useState('');
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToastMessage(''), 2200);
  }, []);

  // unmount 時清掉待發的 toast 計時器——否則測試拆除 jsdom 後計時器仍觸發
  // (setTimeout 回呼裡的 setState 撞上已不存在的 window),成為偶發 Errors: 1。
  useEffect(() => () => clearTimeout(toastTimer.current), []);

  /** 配額用盡只提示一次(此 effect 每次內容變更都跑,否則會連環彈 toast)。 */
  const storageQuotaWarned = useRef(false);

  // 一期持久化:整個區塊一次寫入。注意本 effect 必須排在 showToast 之後——dep array
  // 於 render 期求值,放在 showToast 宣告之前會踩 TDZ。
  useEffect(() => {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          templates,
          copyTemplates,
          scheduleItems,
          publishedHistory,
          draftText,
          draftPlatforms,
          draftSourceId: selectedMailId,
          draftKind,
          aiRole,
          aiLanguage,
          driveStyleSamples,
          driveStyleEnabled,
          drafts,
          activeDraftId,
          activeTemplateId,
          librarySavedAt,
          autoPipeline,
        }),
      );
    } catch (err) {
      // 配額用盡 = 真實資料沒存進去(publishedHistory 等也在同一區塊),必須說;
      // 其餘情形(私密模式/停用 localStorage)維持靜默退回記憶體模式,不影響操作。
      const name = err instanceof DOMException ? err.name : '';
      if (
        (name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED') &&
        !storageQuotaWarned.current
      ) {
        storageQuotaWarned.current = true;
        showToast(STORAGE_COPY.quotaExceededToast);
      }
    }
  }, [templates, copyTemplates, scheduleItems, publishedHistory, draftText, draftPlatforms, selectedMailId, draftKind, aiRole, aiLanguage, driveStyleSamples, driveStyleEnabled, drafts, activeDraftId, activeTemplateId, librarySavedAt, autoPipeline, showToast]);

  // 日記獨立持久化(D1):寫日記是高頻操作,獨立鍵+獨立 effect,不觸發主 v2 區塊
  // 整包重新序列化;配額提示與主 effect 共用 storageQuotaWarned(每 session 一次)。
  useEffect(() => {
    const r = saveDiaryEntries(diaryEntries, localStorage);
    if (!r.ok && r.quota && !storageQuotaWarned.current) {
      storageQuotaWarned.current = true;
      showToast(STORAGE_COPY.quotaExceededToast);
    }
  }, [diaryEntries, showToast]);

  // 便條獨立持久化(POST-PLAN D1):同日記的理由(高頻、獨立 schema),
  // 配額提示共用同一個一次性 ref。
  useEffect(() => {
    const r = saveNotes(notes, localStorage);
    if (!r.ok && r.quota && !storageQuotaWarned.current) {
      storageQuotaWarned.current = true;
      showToast(STORAGE_COPY.quotaExceededToast);
    }
  }, [notes, showToast]);

  // 匯出戳記持久化(D7):寫入失敗靜默——戳記遺失只會讓下次多寫幾個檔案(splice 冪等),
  // 不值得佔用那個「每 session 一次」的配額提示。
  useEffect(() => {
    saveDiaryExportState(diaryExport, localStorage);
  }, [diaryExport]);

  // 便條匯出戳記持久化(P3):同日記——失敗靜默,遺失只是多寫幾個檔案。
  useEffect(() => {
    saveNotesExportState(notesExport, localStorage);
  }, [notesExport]);

  // ── 家族串接(U3/U4,2026-10-12 + V2 接收聲管庫講稿,2026-12-13):契約鍵 family:* ──
  const [familyPendingCount, setFamilyPendingCount] = useState(0);
  const [familyPeerFeed, setFamilyPeerFeed] = useState<ScheduleFeed | null>(null);
  const [familyInbox, setFamilyInbox] = useState<HandoffItem[]>([]);

  /** 開站與跨分頁 storage/focus 時重讀家族佇列與排程摘要。 */
  useEffect(() => {
    const refresh = () => {
      const now = Date.now();
      setFamilyPendingCount(pendingToPeerCount({ storage: localStorage, now }));
      setFamilyPeerFeed(readPeerFeed({ storage: localStorage, now }));
      setFamilyInbox(loadFamilyInbox({ storage: localStorage, now }));
    };
    refresh();
    const onStorage = (e: StorageEvent) => {
      if (e.key === HANDOFF_KEY || e.key === null) refresh();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('focus', refresh);
    };
  }, []);

  /** U4:只寫自己那把鍵。排程變動即更新摘要(對方開站時才會讀,不必即時推送)。 */
  useEffect(() => {
    publishOwnFeed(scheduleItems, { storage: localStorage, now: Date.now() });
  }, [scheduleItems]);

  /**
   * U3:把文案 append 進交接佇列(不覆蓋——媒庫收件匣可列多筆)。
   * 交接是使用者明確發起的動作,儲存不可用時必須提示失敗,不得靜默吞掉。
   */
  const sendToMediaMessage = useCallback(
    (text: string) => {
      const body = text.trim();
      if (!body) {
        showToast(FAMILY_COPY.sendEmptyToast);
        return;
      }
      const count = sendCaptionToPeer(body, {
        storage: localStorage,
        now: Date.now(),
        id: crypto.randomUUID(),
      });
      if (count === null) {
        showToast(FAMILY_COPY.sendFailToast);
        return;
      }
      setFamilyPendingCount(count);
      showToast(FAMILY_COPY.sentToast(count));
    },
    [showToast],
  );

  const applyFamilyInboxItem = useCallback(
    (id: string) => {
      const { inbox, item } = takeFamilyHandoff(id, { storage: localStorage, now: Date.now() });
      setFamilyInbox(inbox);
      if (!item) return;
      setDraftText((prev) => (prev.trim() ? `${prev.trimEnd()}\n\n${item.text}` : item.text));
      setActiveTab('draft');
      showToast(FAMILY_COPY.inboxAppliedToast);
    },
    [showToast],
  );

  const dismissFamilyInboxItem = useCallback(
    (id: string) => {
      const { inbox, item } = takeFamilyHandoff(id, { storage: localStorage, now: Date.now() });
      setFamilyInbox(inbox);
      if (item) showToast(FAMILY_COPY.inboxDismissedToast);
    },
    [showToast],
  );

  /** 草稿可能發佈到多個平台:字數上限取「已選平台中最嚴格者」。 */
  const strictestSelectedLimit = (): number | undefined => {
    const limits = PLATFORM_LIST.filter((p) => draftPlatforms[p.key]).map(
      (p) => PLATFORM_META[p.key].limit,
    );
    return limits.length ? Math.min(...limits) : undefined;
  };

  /**
   * 郵件 → 草稿:先以節錄內容立即開啟草稿頁;有 Gemini key 時再以真實 AI
   * 摘要取代(使用者已手動編輯則不覆蓋),失敗時草稿保持節錄內容、僅 toast。
   */
  const convertToDraft = async (mail: Email) => {
    setSelectedMailId(mail.id);
    setActiveDraftId(null);
    setActiveTemplateId(null);
    setDraftKind('copy');
    const fallback = mail.snippet + '\n\n' + DRAFT_AI_COPY.convertFallbackNote;
    setDraftText(fallback);
    setActiveTab('draft');
    showToast('已將郵件轉換為草稿 ✨');
    if (!geminiKey || aiBusy) return;
    setAiBusy(true);
    const ac = new AbortController();
    aiAbortRef.current = ac;
    const result = await summarizeWithGemini({
      apiKey: geminiKey,
      subject: mail.subject,
      from: mail.sender,
      body: mail.fullBody,
      limit: strictestSelectedLimit(),
      signal: ac.signal,
    });
    setAiBusy(false);
    if (aiAbortRef.current === ac) aiAbortRef.current = undefined;
    if (result.ok) {
      const text = result.text;
      setDraftText((t) => (t === fallback ? text : t));
      showToast(DRAFT_AI_COPY.convertDoneToast);
    } else {
      showToast(GEMINI_ERROR_COPY[result.code] ?? GEMINI_ERROR_COPY.unknown);
    }
  };

  const startBlankDraft = () => {
    setSelectedMailId('blank');
    setActiveDraftId(null);
    setActiveTemplateId(null);
    setDraftKind('copy');
    setDraftText('');
  };

  /** 刪除內容(原「捨棄草稿」,2026-09-11 B4 更名):清空編輯緩衝與來源,回到空狀態(持久化隨之清除)。 */
  const discardDraft = () => {
    setSelectedMailId(null);
    setActiveDraftId(null);
    setActiveTemplateId(null);
    setDraftKind('copy');
    setDraftText('');
    setDraftPlatforms({ ...DEFAULT_DRAFT_PLATFORMS });
    showToast(DRAFT_SAVE_COPY.deletedToast);
  };

  // Gemini BYOK:key 僅存使用者瀏覽器;未設定 → 規則示範路徑
  const [geminiKey, setGeminiKeyState] = useState(() => loadGeminiKey());
  const [aiBusy, setAiBusy] = useState(false);
  // 「停止」(2026-10-08):進行中 AI 呼叫的 AbortController——Gemini 卡住時可立即中止,
  // 草稿不動;服務層把 AbortError 映射為 'aborted' 錯誤碼(顯示「已停止」而非網路錯誤)。
  const aiAbortRef = useRef<AbortController | undefined>(undefined);

  /** 停止進行中的 AI 呼叫(無進行中呼叫則靜默)。 */
  const stopAi = () => {
    aiAbortRef.current?.abort();
  };

  // 第四期:平台變體生成結果(可編輯)與 hashtag 建議(工作階段狀態,不落地)
  const [draftVariants, setDraftVariants] = useState<Partial<Record<PlatformKey, string>> | null>(
    null,
  );
  const [hashtagSuggestions, setHashtagSuggestions] = useState<string[]>([]);

  const setGeminiKey = (key: string) => {
    if (key) saveGeminiKey(key);
    else clearGeminiKey();
    setGeminiKeyState(key);
  };

  /** 角色與語言選擇(2026-09-11 B2/B3):僅影響真實 AI 路徑;無 key 時選了即提示(角色/翻譯無法規則示範)。 */
  const selectAiRole = (role: Role | null) => {
    setAiRole(role);
    if (role && !geminiKey) showToast(DRAFT_AI_COPY.roleLangNeedKey);
  };

  const selectAiLanguage = (language: RewriteLanguage) => {
    setAiLanguage(language);
    if (language !== '繁體中文' && !geminiKey) showToast(DRAFT_AI_COPY.roleLangNeedKey);
  };

  const applyTone = async (tone: Tone) => {
    if (aiBusy) return;
    const limit = strictestSelectedLimit();
    if (!geminiKey) {
      const next = TONE_REWRITES[tone](draftText);
      setDraftText(next);
      // 規則示範不懂字數:超過所選平台最嚴格上限時明確告知,而不是默默通過
      if (limit && charCount(next) > limit) {
        showToast(DRAFT_AI_COPY.overLimitHint(limit));
      } else if (aiRole || aiLanguage !== '繁體中文') {
        showToast(DRAFT_AI_COPY.toneDemoExtrasToast(tone));
      } else {
        showToast(DRAFT_AI_COPY.toneDemoToast(tone));
      }
      return;
    }
    setAiBusy(true);
    const ac = new AbortController();
    aiAbortRef.current = ac;
    const styleSamples = driveStyleEnabled ? await getDriveStyleSampleTexts() : [];
    const result = await rewriteWithGemini({
      apiKey: geminiKey,
      text: draftText,
      tone,
      limit,
      kind: draftKind,
      styleSamples,
      role: aiRole,
      language: aiLanguage,
      signal: ac.signal,
    });
    setAiBusy(false);
    if (aiAbortRef.current === ac) aiAbortRef.current = undefined;
    if (result.ok) {
      setDraftText(result.text);
      showToast(`Gemini 已套用「${tone}」語氣 ✨`);
    } else {
      showToast(GEMINI_ERROR_COPY[result.code] ?? GEMINI_ERROR_COPY.unknown);
    }
  };

  /** 自訂指令改寫(僅真實 AI 路徑;規則示範無法對應任意指令)。 */
  const applyCustomInstruction = async (instruction: string) => {
    const inst = instruction.trim();
    if (!inst) {
      showToast(DRAFT_AI_COPY.customInstructionEmpty);
      return;
    }
    if (!draftText.trim()) {
      showToast(DRAFT_AI_COPY.customInstructionEmptyDraft);
      return;
    }
    if (aiBusy) return;
    if (!geminiKey) {
      showToast(DRAFT_AI_COPY.customInstructionNeedKey);
      return;
    }
    setAiBusy(true);
    const ac = new AbortController();
    aiAbortRef.current = ac;
    const styleSamples = driveStyleEnabled ? await getDriveStyleSampleTexts() : [];
    const result = await rewriteWithInstruction({
      apiKey: geminiKey,
      text: draftText,
      instruction: inst,
      limit: strictestSelectedLimit(),
      kind: draftKind,
      styleSamples,
      role: aiRole,
      language: aiLanguage,
      signal: ac.signal,
    });
    setAiBusy(false);
    if (aiAbortRef.current === ac) aiAbortRef.current = undefined;
    if (result.ok) {
      setDraftText(result.text);
      showToast(DRAFT_AI_COPY.customInstructionDoneToast);
    } else {
      showToast(GEMINI_ERROR_COPY[result.code] ?? GEMINI_ERROR_COPY.unknown);
    }
  };

  /** 產生平台版本(第四期 F6,BYOK;無 key 依 D5 決議顯示按鈕但點擊僅提示)。 */
  const generateDraftVariants = async () => {
    if (!draftText.trim()) {
      showToast(DRAFT_VARIANTS_COPY.variantsEmptyDraftToast);
      return;
    }
    const platforms = PLATFORM_LIST.filter((p) => draftPlatforms[p.key]);
    if (!platforms.length) {
      showToast(DRAFT_VARIANTS_COPY.variantsNoPlatformToast);
      return;
    }
    if (aiBusy) return;
    if (!geminiKey) {
      showToast(DRAFT_VARIANTS_COPY.variantsNeedKeyToast);
      return;
    }
    setAiBusy(true);
    const ac = new AbortController();
    aiAbortRef.current = ac;
    const styleSamples = driveStyleEnabled ? await getDriveStyleSampleTexts() : [];
    const result = await generatePlatformVariants({
      apiKey: geminiKey,
      text: draftText,
      platforms: platforms.map((p) => ({ key: p.key, label: p.label, limit: p.limit })),
      styleSamples,
      role: aiRole,
      language: aiLanguage,
      signal: ac.signal,
    });
    setAiBusy(false);
    if (aiAbortRef.current === ac) aiAbortRef.current = undefined;
    if (result.ok) {
      setDraftVariants(result.variants);
      setHashtagSuggestions([]);
      showToast(DRAFT_VARIANTS_COPY.variantsDoneToast);
    } else {
      showToast(GEMINI_ERROR_COPY[result.code] ?? GEMINI_ERROR_COPY.unknown);
    }
  };

  const setDraftVariant = (key: PlatformKey, text: string) => {
    setDraftVariants((v) => (v ? { ...v, [key]: text } : v));
  };

  /** 附加平台版本到草稿尾端(沿用 D3 的 [平台名 版] 段落格式)。 */
  const appendDraftVariantsToDraft = () => {
    if (!draftVariants) return;
    const segments = PLATFORM_LIST.filter((p) => (draftVariants[p.key] ?? '').trim()).map(
      (p) => `[${p.label} 版]\n${draftVariants[p.key]}`,
    );
    if (!segments.length) return;
    setDraftText((t) => (t ? t + '\n\n' : '') + segments.join('\n\n'));
    setDraftVariants(null);
    showToast(DRAFT_VARIANTS_COPY.variantsAppendedToast);
  };

  /** 平台版本存為文案範本(通用內容 = 目前草稿全文,平台版本 = 生成結果)。 */
  const saveDraftVariantsAsTemplate = (title: string, category: string) => {
    if (!draftVariants) return;
    const tpl: Template = {
      id: newId('sv'),
      category: category || '日常分享',
      title,
      text: draftText,
      platformVariants: { ...draftVariants },
    };
    setCopyTemplates((list) => [tpl, ...list]);
    setDraftVariants(null);
    showToast(DRAFT_VARIANTS_COPY.variantsSavedToast);
  };

  /** hashtag 建議(第四期 F7,BYOK;無 key 依 D5 顯示按鈕但點擊僅提示)。 */
  const requestHashtags = async () => {
    if (!draftText.trim()) {
      showToast(DRAFT_VARIANTS_COPY.variantsEmptyDraftToast);
      return;
    }
    if (aiBusy) return;
    if (!geminiKey) {
      showToast(DRAFT_VARIANTS_COPY.hashtagsNeedKeyToast);
      return;
    }
    setAiBusy(true);
    const ac = new AbortController();
    aiAbortRef.current = ac;
    const result = await suggestHashtagsFor({ apiKey: geminiKey, text: draftText, signal: ac.signal });
    setAiBusy(false);
    if (aiAbortRef.current === ac) aiAbortRef.current = undefined;
    if (result.ok) {
      setHashtagSuggestions(result.hashtags);
      showToast(DRAFT_VARIANTS_COPY.hashtagsDoneToast);
    } else {
      showToast(GEMINI_ERROR_COPY[result.code] ?? GEMINI_ERROR_COPY.unknown);
    }
  };

  const addHashtagsToDraft = (tags: string[]) => {
    const joined = tags.join(' ');
    if (!joined) return;
    setDraftText((t) => (t ? t + (t.endsWith('\n') ? '' : '\n\n') : '') + joined);
    showToast(DRAFT_VARIANTS_COPY.hashtagAppendedToast);
  };

  const togglePlatform = (key: PlatformKey) => {
    setDraftPlatforms((p) => ({ ...p, [key]: !p[key] }));
  };

  /** 目前草稿勾選的平台鍵值(範本插入時決定要帶入哪些平台變體)。 */
  const selectedDraftPlatformKeys = (): PlatformKey[] =>
    PLATFORM_LIST.filter((p) => draftPlatforms[p.key]).map((p) => p.key);

  /** 使用統計:套用/複製成功時遞增(文管庫深化第一期)。 */
  const markTemplateApplied = (id: string) => {
    const patch = (t: Template): Template => ({
      ...t,
      appliedCount: (t.appliedCount ?? 0) + 1,
      lastAppliedAt: new Date().toISOString(),
    });
    if (templates.some((t) => t.id === id)) {
      setTemplates((list) => list.map((t) => (t.id === id ? patch(t) : t)));
    }
    if (copyTemplates.some((t) => t.id === id)) {
      setCopyTemplates((list) => list.map((t) => (t.id === id ? patch(t) : t)));
    }
  };

  const insertTemplateIntoDraft = (tpl: Template, values?: Record<string, string>) => {
    setDraftText(
      (t) =>
        (t ? t + '\n\n' : '') +
        buildTemplateInsertText(tpl, selectedDraftPlatformKeys(), values ?? {}),
    );
    markTemplateApplied(tpl.id);
    showToast('已插入文庫內容');
  };

  /** 套用社群媒體歷史貼文到草稿(附加到尾端),若尚無草稿目標則視為空白草稿開始。 */
  const pickSocialPost = (post: SocialPost) => {
    setSelectedMailId((id) => id ?? 'blank');
    setDraftText((t) => (t ? t + '\n\n' : '') + post.content);
    setActiveTab('draft');
    showToast('已套用社群媒體歷史貼文');
  };

  /** 引用 Drive 文檔到編輯緩衝(附加到尾端;DRIVE-PLAN D3),若尚無草稿目標則視為空白草稿開始。 */
  const insertDriveText = (text: string) => {
    setSelectedMailId((id) => id ?? 'blank');
    setDraftText((t) => (t ? t + '\n\n' : '') + text);
    setActiveTab('draft');
    showToast(DRIVE_COPY.referenceToast);
  };

  const applyTemplateToDraft = (tpl: Template, values?: Record<string, string>) => {
    setSelectedMailId((id) => id ?? 'blank');
    setDraftText(
      (t) =>
        (t ? t + '\n\n' : '') +
        buildTemplateInsertText(tpl, selectedDraftPlatformKeys(), values ?? {}),
    );
    setActiveTab('draft');
    markTemplateApplied(tpl.id);
    showToast('已套用範本到草稿');
  };

  /** 複製範本:choice 指定平台變體或 'generic' 通用版(第二期)。 */
  const copyTemplate = async (
    tpl: Template,
    values?: Record<string, string>,
    choice: PlatformKey | 'generic' = 'generic',
  ) => {
    try {
      await navigator.clipboard.writeText(templateCopyText(tpl, choice, values ?? {}));
      markTemplateApplied(tpl.id);
      showToast('已複製到剪貼簿');
    } catch {
      showToast('複製失敗,請手動選取複製');
    }
  };

  /** 「+ 新增內容」:依文管庫當前分頁寫入對應資料集,分類取該分頁當前選取分類。 */
  const addTemplate = (
    title: string,
    text: string,
    platformVariants?: Partial<Record<PlatformKey, string>>,
  ) => {
    const variants = cleanVariants(platformVariants);
    if (libraryMainTab === 'copy') {
      const tpl: Template = {
        id: newId('nc'),
        category: copyCategory === '全部' ? '其他' : copyCategory,
        title,
        text,
        ...(variants ? { platformVariants: variants } : {}),
      };
      setCopyTemplates((list) => [tpl, ...list]);
      showToast('已新增至文案管理');
      return;
    }
    const tpl: Template = {
      id: newId('nt'),
      category: libraryCategory === '全部' ? '其他' : libraryCategory,
      title,
      text,
      ...(variants ? { platformVariants: variants } : {}),
    };
    setTemplates((list) => [tpl, ...list]);
    showToast('已新增至訊息管理');
  };

  /** 編輯範本:依 id 找到所屬資料集(訊息/文案)更新標題與內容;分類維持原值。 */
  const updateTemplate = (
    id: string,
    patch: { title: string; text: string; platformVariants?: Partial<Record<PlatformKey, string>> },
  ) => {
    const inTemplates = templates.some((t) => t.id === id);
    const inCopy = copyTemplates.some((t) => t.id === id);
    if (!inTemplates && !inCopy) return;
    const map = (list: Template[]) =>
      list.map((t) => {
        if (t.id !== id) return t;
        const next = { ...t, ...patch };
        // 僅在呼叫端明確傳入變體欄位時處理(空物件 = 清除全部變體;未傳 = 維持原值)
        if ('platformVariants' in patch) next.platformVariants = cleanVariants(patch.platformVariants);
        return next;
      });
    if (inTemplates) setTemplates(map);
    if (inCopy) setCopyTemplates(map);
    showToast('已更新內容');
  };

  /** 刪除範本:兩個資料集皆以 id 過濾(mock 與新增 id 前綴互不重疊)。 */
  const deleteTemplate = (id: string) => {
    setTemplates((list) => list.filter((t) => t.id !== id));
    setCopyTemplates((list) => list.filter((t) => t.id !== id));
    showToast('已刪除內容');
  };

  /** 以社群發文記錄建立文案範本(文管庫深化第一期:F2)。 */
  const saveSocialPostAsTemplate = (post: SocialPost, title: string, category: string) => {
    const tpl: Template = {
      id: newId('sc'),
      category: category || '日常分享',
      title,
      text: post.content,
    };
    setCopyTemplates((list) => [tpl, ...list]);
    showToast(LIBRARY_COPY.savedToast);
  };

  // 草稿已隨內容變動自動持久化(見上方 effect);按鈕僅回饋確認
  /**
   * 文案/訊息體的「儲存文體」(2026-09-11 B4):存入對應範本集(文案管理/訊息管理),
   * activeTemplateId 追蹤同緩衝的原地更新;分類預設沿 saveDriveDocAsTemplate(D7)慣例。
   */
  const saveEditorTemplate = (kind: 'copy' | 'message') => {
    const isCopy = kind === 'copy';
    const list = isCopy ? copyTemplates : templates;
    const existing = activeTemplateId ? list.find((t) => t.id === activeTemplateId) : undefined;
    if (existing) {
      const map = (l: Template[]) =>
        l.map((t) => (t.id === existing.id ? { ...t, text: draftText } : t));
      if (isCopy) setCopyTemplates(map);
      else setTemplates(map);
    } else {
      const tpl: Template = {
        id: newId(isCopy ? 'ec' : 'em'),
        category: DRAFT_SAVE_COPY.defaultCategory[kind],
        title: draftText.trim().slice(0, 12),
        text: draftText,
      };
      if (isCopy) setCopyTemplates((l) => [tpl, ...l]);
      else setTemplates((l) => [tpl, ...l]);
      setActiveTemplateId(tpl.id);
    }
    showToast(DRAFT_SAVE_COPY.savedToast[kind]);
  };

  /**
   * 「儲存文體」(原「儲存草稿」,IA Phase 2 D8;2026-09-11 B4 依文檔類型歸檔)——
   * 草稿體存入文庫 · 草稿管理(activeDraftId 有對應文檔則原地更新,否則建立新文檔);
   * 文案/訊息體存入對應範本集(文案管理/訊息管理),不再是「草稿管理 + kind 標籤」。
   */
  const saveDraft = () => {
    if (!draftText.trim()) {
      showToast(DRAFT_SAVE_COPY.needTextToast);
      return;
    }
    if (draftKind !== 'draft') {
      saveEditorTemplate(draftKind);
      return;
    }
    const now = new Date().toISOString();
    const existing = activeDraftId ? drafts.find((d) => d.id === activeDraftId) : undefined;
    if (existing) {
      setDrafts((ds) =>
        ds.map((d) =>
          d === existing
            ? { ...d, kind: 'draft', text: draftText, platforms: draftPlatforms, sourceId: selectedMailId, updatedAt: now }
            : d,
        ),
      );
    } else {
      const doc: DraftDoc = {
        id: newId('doc-'),
        kind: 'draft',
        title: draftText.trim().slice(0, 12),
        text: draftText,
        platforms: draftPlatforms,
        sourceId: selectedMailId,
        updatedAt: now,
      };
      setDrafts((ds) => [doc, ...ds]);
      setActiveDraftId(doc.id);
    }
    showToast(DRAFT_SAVE_COPY.savedToast.draft);
  };

  /** 開啟草稿文檔至編輯器:載入緩衝並追蹤 activeDraftId(後續儲存原地更新同一筆);範本追蹤解除。 */
  const openDraftDoc = (id: string) => {
    const doc = drafts.find((d) => d.id === id);
    if (!doc) return;
    setActiveDraftId(doc.id);
    setActiveTemplateId(null);
    setSelectedMailId(doc.sourceId);
    setDraftKind(doc.kind);
    setDraftText(doc.text);
    setDraftPlatforms({ ...DEFAULT_DRAFT_PLATFORMS, ...doc.platforms });
    setActiveTab('draft');
    showToast(DRAFT_LIBRARY_COPY.openedToast);
  };

  /** 刪除草稿文檔(編輯緩衝若正對應該文檔則解除追蹤,緩衝內容不動)。 */
  const deleteDraftDoc = (id: string) => {
    setDrafts((ds) => ds.filter((d) => d.id !== id));
    if (activeDraftId === id) setActiveDraftId(null);
    showToast(DRAFT_LIBRARY_COPY.deletedToast);
  };

  // ---- 日記 CRUD(DIARY-PLAN P1,2026-10-24)----
  /** 新增日記:前插(列表新→舊);title 空字串=無標題、mood/sections 選填(UI 已正規化);id 與時間戳統一在此發。 */
  const addDiaryEntry = useCallback(
    (input: { date: string; title: string; body: string; mood?: string; sections?: DiaryEntry['sections'] }) => {
      const now = Date.now();
      const e: DiaryEntry = { id: newId('diary-'), createdAt: now, updatedAt: now, ...input };
      setDiaryEntries((list) => [e, ...list]);
      showToast(DIARY_COPY.savedToast);
    },
    [showToast],
  );

  const updateDiaryEntry = useCallback(
    (id: string, patch: { date: string; title: string; body: string; mood?: string; sections?: DiaryEntry['sections'] }) => {
      setDiaryEntries((list) =>
        list.map((e) => (e.id === id ? { ...e, ...patch, updatedAt: Date.now() } : e)),
      );
      showToast(DIARY_COPY.updatedToast);
    },
    [showToast],
  );

  const deleteDiaryEntry = useCallback(
    (id: string) => {
      setDiaryEntries((list) => list.filter((e) => e.id !== id));
      showToast(DIARY_COPY.deletedToast);
    },
    [showToast],
  );

  // ---- 日記 P2 路徑 B(2026-11-03):單筆日記 → AI 生成貼文 → 人審後任平台 ----
  /** 風格沿用 Drive 風格樣本(維護者拍板:發佈記錄語料待累積,先引用 Drive 文件檔);
   *  隱私規則由 generateJournalPost 內建(不照抄/不提來源),素材只在生成當下送出、不落地;
   *  無 key 僅提示(同其他 AI 入口);abort 由 D15 stopAi 統一接管(aiAbortRef)。 */
  const generateDiaryPostFromEntry = async (
    entry: DiaryEntry,
  ): Promise<{ ok: true; text: string } | { ok: false }> => {
    if (!geminiKey) {
      showToast(DIARY_COPY.genNeedKeyToast);
      return { ok: false };
    }
    if (aiBusy) return { ok: false };
    setAiBusy(true);
    const ac = new AbortController();
    aiAbortRef.current = ac;
    try {
      const styleSamples = driveStyleEnabled ? await getDriveStyleSampleTexts() : [];
      const result = await generateJournalPost({
        apiKey: geminiKey,
        entryTitle: entry.title || undefined,
        entryBody: entry.body,
        moodHint: entry.mood,
        styleSamples,
        signal: ac.signal,
      });
      if (!result.ok) {
        showToast(GEMINI_ERROR_COPY[result.code] ?? GEMINI_ERROR_COPY.unknown);
        return { ok: false };
      }
      return { ok: true, text: result.text };
    } finally {
      if (aiAbortRef.current === ac) aiAbortRef.current = undefined;
      setAiBusy(false);
    }
  };

  /** 生成貼文帶入編發器:附加到草稿尾端+跳頁(沿用 insertDriveText 慣例)。 */
  const insertDiaryPostText = (text: string) => {
    setSelectedMailId((id) => id ?? 'blank');
    setDraftText((t) => (t ? t + '\n\n' : '') + text);
    setActiveTab('draft');
    showToast(DIARY_COPY.genToDraftToast);
  };

  // ---- 日記匯出到 Obsidian vault(DIARY-PLAN D6/D7,2026-11-01)----
  /** 挑 vault 根目錄並預先走到 daily/life/(權限問題當場就報,不要等按下匯出才炸)。 */
  const pickDiaryVault = useCallback(async () => {
    try {
      const root = await pickVaultDirectory();
      if (!root) {
        showToast(DIARY_EXPORT_COPY.cancelledToast);
        return;
      }
      await ensureLifeDirectory(root); // 先驗一次權限與路徑可建立
      vaultDirRef.current = root;
      setVaultFolder(root.name);
      setDiaryExport((s) => ({ ...s, folderName: root.name }));
      showToast(DIARY_EXPORT_COPY.pickedToast(root.name));
    } catch (err) {
      const code = err instanceof VaultError ? err.code : 'permission';
      showToast(DIARY_EXPORT_COPY.errorToast[code] ?? DIARY_EXPORT_COPY.errorToast.permission);
    }
  }, [showToast]);

  /**
   * 逐日寫入:只處理「上次匯出後有變更」的天(增量,冪等)。
   * 每天獨立 try——**單天失敗不連坐**(某個檔案被 Obsidian 鎖住時其他天照樣寫完),
   * 且只有寫成功的天才記戳記,失敗的下次會再試。
   */
  const exportDiaryToVault = useCallback(
    async (range: 'all' | 'year' | 'month') => {
      const bounds = rangeBounds(range, toISODate(new Date()));
      const dates = datesNeedingExport(diaryEntries, diaryExport.stamps, bounds);

      // 不支援目錄寫入(Firefox/Safari)→ 退回下載彙整檔(冷備份)。
      // 此路徑不看戳記也不寫戳記:下載的是範圍內全部日期,與「活體副本」是兩回事。
      if (!isVaultExportSupported()) {
        const all = exportDates(diaryEntries).filter(
          (d) => (!bounds.from || d >= bounds.from) && (!bounds.to || d <= bounds.to),
        );
        if (all.length === 0) {
          showToast(DIARY_EXPORT_COPY.nothingToast);
          return;
        }
        downloadMarkdown(buildCombinedMarkdown(diaryEntries, all), `diary-${toISODate(new Date())}.md`);
        showToast(DIARY_EXPORT_COPY.downloadedToast);
        return;
      }

      if (!vaultDirRef.current) {
        await pickDiaryVault();
        if (!vaultDirRef.current) return; // 取消或失敗(toast 已由 pick 發)
      }
      if (dates.length === 0) {
        showToast(DIARY_EXPORT_COPY.nothingToast);
        return;
      }

      setDiaryExporting(true);
      try {
        const dir = await ensureLifeDirectory(vaultDirRef.current);
        const stamps: ExportStamps = {};
        let failed = 0;
        let skipped = 0;
        for (const date of dates) {
          try {
            const existing = await readNote(dir, vaultNoteName(date));
            const block = buildDiaryBlock(diaryEntries, date);
            const content =
              existing === null
                ? buildNewVaultNote(diaryEntries, date)
                : spliceDiaryBlock(existing, block);
            /* 戳記自我修復(2026-12-11):戳記是機器本地狀態,清掉瀏覽器資料或換機後
               整個範圍都會被列為待寫,但 vault 那邊其實已經有一模一樣的區塊。splice
               結果與現有檔案逐字相同 → **不寫檔**(不白動 Obsidian 的修改時間、不讓
               最近修改清單被幾十個檔淹掉),但照記戳記,下次按下就誠實歸零。 */
            if (existing !== null && content === existing) {
              skipped += 1;
            } else {
              await writeNote(dir, vaultNoteName(date), content);
            }
            stamps[date] = dateVersion(diaryEntries, date);
          } catch {
            failed += 1;
          }
        }
        const okCount = dates.length - failed - skipped;
        setDiaryExport((s) => ({
          ...s,
          stamps: { ...s.stamps, ...stamps },
          lastExportAt: okCount > 0 ? Date.now() : s.lastExportAt,
          folderName: vaultDirRef.current?.name ?? s.folderName,
        }));
        showToast(
          failed === 0
            ? DIARY_EXPORT_COPY.doneToast(okCount, skipped)
            : DIARY_EXPORT_COPY.partialToast(okCount, failed),
        );
      } catch (err) {
        const code = err instanceof VaultError ? err.code : 'write_failed';
        showToast(DIARY_EXPORT_COPY.errorToast[code] ?? DIARY_EXPORT_COPY.errorToast.write_failed);
      } finally {
        setDiaryExporting(false);
      }
    },
    [diaryEntries, diaryExport.stamps, pickDiaryVault, showToast],
  );

  // ---- 便條匯出到 Obsidian vault(POST-PLAN P3,2026-11-12)----
  /** 挑便條的 vault 根目錄(**Library**——與日記的 Journal 不同 vault,各挑各的、
   *  picker id 各自記住上次位置)並預先走到 notes/(權限問題當場就報)。 */
  const pickNotesVault = useCallback(async () => {
    try {
      const root = await pickVaultDirectory('text-message-notes-vault');
      if (!root) {
        showToast(NOTES_EXPORT_COPY.cancelledToast);
        return;
      }
      await ensureSubtree(root, VAULT_NOTES_PATH);
      notesVaultDirRef.current = root;
      setNotesFolder(root.name);
      setNotesExport((s) => ({ ...s, folderName: root.name }));
      showToast(NOTES_EXPORT_COPY.pickedToast(root.name));
    } catch (err) {
      const code = err instanceof VaultError ? err.code : 'permission';
      showToast(NOTES_EXPORT_COPY.errorToast[code] ?? NOTES_EXPORT_COPY.errorToast.permission);
    }
  }, [showToast]);

  /** 落點=**Library** vault 的 notes/(2026-11-12 維護者改拍板——兩 vault 實況均為私人,
   *  Library 是其原始意願;**刻意放頂層不在 raw/ 之下**,避開 compile.py 的 scan_raw 掃描,
   *  私密便條不進編譯管線**——見 Library CLAUDE.md 的 notes/ 子樹章節)。
   *  鏡像日記:逐張獨立 try(單張失敗不連坐)、只有寫成功的記戳記。 */
  const exportNotesToVault = useCallback(
    async (range: 'all' | 'year' | 'month') => {
      const bounds = rangeBounds(range, toISODate(new Date()));
      const pending = notesNeedingExport(notes, notesExport.stamps, bounds);

      // 不支援目錄寫入(Firefox/Safari)→ 退回下載彙整檔(範圍內全部、不看也不寫戳記)。
      if (!isVaultExportSupported()) {
        const all = notesNeedingExport(notes, {}, bounds);
        if (all.length === 0) {
          showToast(NOTES_EXPORT_COPY.nothingToast);
          return;
        }
        downloadMarkdown(buildNotesCombinedMarkdown(all), `notes-${toISODate(new Date())}.md`);
        showToast(NOTES_EXPORT_COPY.downloadedToast);
        return;
      }

      if (!notesVaultDirRef.current) {
        await pickNotesVault();
        if (!notesVaultDirRef.current) return; // 取消或失敗(toast 已由 pick 發)
      }
      if (pending.length === 0) {
        showToast(NOTES_EXPORT_COPY.nothingToast);
        return;
      }

      setNotesExporting(true);
      try {
        const dir = await ensureSubtree(notesVaultDirRef.current, VAULT_NOTES_PATH);
        const stamps: NoteExportStamps = {};
        let failed = 0;
        let skipped = 0;
        for (const n of pending) {
          try {
            const name = noteFileName(n);
            const existing = await readNote(dir, name);
            const content =
              existing === null
                ? buildNoteMarkdown(n)
                : spliceNoteBlock(existing, buildNoteBlock(n));
            // 戳記自我修復:同日記(見 exportDiaryToVault 的說明)。
            if (existing !== null && content === existing) {
              skipped += 1;
            } else {
              await writeNote(dir, name, content);
            }
            stamps[n.id] = n.updatedAt;
          } catch {
            failed += 1;
          }
        }
        const okCount = pending.length - failed - skipped;
        setNotesExport((s) => ({
          ...s,
          stamps: { ...s.stamps, ...stamps },
          lastExportAt: okCount > 0 ? Date.now() : s.lastExportAt,
          folderName: notesVaultDirRef.current?.name ?? s.folderName,
        }));
        showToast(
          failed === 0
            ? NOTES_EXPORT_COPY.doneToast(okCount, skipped)
            : NOTES_EXPORT_COPY.partialToast(okCount, failed),
        );
      } catch (err) {
        const code = err instanceof VaultError ? err.code : 'write_failed';
        showToast(NOTES_EXPORT_COPY.errorToast[code] ?? NOTES_EXPORT_COPY.errorToast.write_failed);
      } finally {
        setNotesExporting(false);
      }
    },
    [notes, notesExport.stamps, pickNotesVault, showToast],
  );

  // ---- 便條 CRUD(POST-PLAN,2026-11-01)----
  /** 新增便條:前插(列表更新時間新→舊);url/tags 選填;id 與時間戳統一在此發。 */
  const addNote = useCallback(
    (input: { kind: Note['kind']; title: string; body: string; url?: string; tags: string[] }) => {
      const now = Date.now();
      const n: Note = { id: newId('note-'), createdAt: now, updatedAt: now, ...input };
      setNotes((list) => [n, ...list]);
      showToast(NOTES_COPY.savedToast);
    },
    [showToast],
  );

  const updateNote = useCallback(
    (
      id: string,
      patch: { kind: Note['kind']; title: string; body: string; url?: string; tags: string[] },
    ) => {
      setNotes((list) =>
        list.map((n) => (n.id === id ? { ...n, ...patch, updatedAt: Date.now() } : n)),
      );
      showToast(NOTES_COPY.updatedToast);
    },
    [showToast],
  );

  const deleteNote = useCallback(
    (id: string) => {
      setNotes((list) => list.filter((n) => n.id !== id));
      showToast(NOTES_COPY.deletedToast);
    },
    [showToast],
  );

  /** 便條 → 編發器:附加到既有草稿尾端並跳頁(沿 insertDriveText 慣例)。 */
  const applyNoteToDraft = (note: Note) => {
    setSelectedMailId((id) => id ?? 'blank');
    setDraftText((t) => (t ? t + '\n\n' : '') + noteInsertText(note));
    setActiveTab('draft');
    showToast(NOTES_COPY.appliedToast);
  };

  // ---- 自動發文管線(PIPELINE-PLAN;2026-10-15 架構 1、2026-12-08 架構 2)----
  // 冪等鐵則(PIPELINE-PLAN §7 風險表):補糧前必先 GET /api/queue 比對 pending 日期,
  // 略過已排——否則每次開站都補會同一天排到多筆。時間一律本機時區(見 utils/pipeline)。
  //
  // 兩個交付模式(`autoPipeline.mode`,P4)**互斥**——同時跑會在同一天各排一篇=重複發文:
  //  - 'prefill'(架構 1,預設/舊資料)= topUpPipeline:逐日預排到雲端佇列,每天一筆看得到日期。
  //  - 'cloud-rule'(架構 2)= fillPool:只把生成好的成品送進 worker 內容池,
  //    worker 依規則每天到點自己取一篇排進佇列(無人**發佈**;生成仍只在瀏覽器)。
  // 兩者共用素材選取(selectPipelineMaterial)與 Gemini 生成(generatePostsFromEntries)。
  const updateAutoPipeline = (patch: Partial<AutoPipeline>) => {
    setAutoPipeline((p) => ({ ...p, ...patch }));
  };

  /**
   * 素材選取(兩個模式共用):依 source 取 AI 素材或文庫範本。
   * 前置不符時**已經 toast 過**,只把回傳碼帶回去(沿用 P1/P2 的語意):
   * -3=前置不符(缺 key/缺日誌 Doc/讀取失敗/格式不符)、-2=無可用範本、0=素材用盡的誠實停止。
   */
  const selectPipelineMaterial = async (
    count: number,
  ): Promise<
    | { ok: true; kind: 'ai'; entries: DiaryJournalEntry[] }
    | { ok: true; kind: 'templates'; picked: Template[]; nextUsedIds: string[] }
    | { ok: false; code: number }
  > => {
    if (autoPipeline.source === 'journal-ai') {
      if (!geminiKey) {
        showToast(PIPELINE_COPY.needKeyToast);
        return { ok: false, code: -3 };
      }
      if (!autoPipeline.journalFileId) {
        showToast(PIPELINE_COPY.needJournalToast);
        return { ok: false, code: -3 };
      }
      const journalDoc = drive.docs.find((d) => d.id === autoPipeline.journalFileId);
      if (!journalDoc) {
        showToast(PIPELINE_COPY.needJournalToast);
        return { ok: false, code: -3 };
      }
      let journalRaw: string;
      try {
        journalRaw = await drive.previewText(journalDoc); // 純文字匯出,用完即棄(§3.4:絕不落地)
      } catch {
        showToast(PIPELINE_COPY.driveReadFailedToast);
        return { ok: false, code: -3 };
      }
      const entries = parseJournal(journalRaw);
      if (!entries.length) {
        showToast(PIPELINE_COPY.journalFormatToast);
        return { ok: false, code: -3 };
      }
      const picked = pickJournalEntries(entries, {
        today: toISODate(new Date()),
        usedDates: autoPipeline.usedJournalDates,
        count,
      });
      if (!picked.length) {
        showToast(PIPELINE_COPY.journalEmptyToast);
        return { ok: false, code: 0 }; // 素材用盡=誠實停止(不湊數)
      }
      return { ok: true, kind: 'ai', entries: picked };
    }

    // 管線 A(DIARY-PLAN P2 路徑 A,2026-11-25):本機日記為素材——免 Drive 連線(素材
    // 在本機)、免日誌 Doc;usedJournalDates 與 Drive 日誌源共用游標(選料單位都是日期)
    if (autoPipeline.source === 'diary-ai') {
      if (!geminiKey) {
        showToast(PIPELINE_COPY.needKeyToast);
        return { ok: false, code: -3 };
      }
      const entries = diaryToJournalEntries(diaryEntries);
      if (!entries.length) {
        showToast(PIPELINE_COPY.needDiaryToast);
        return { ok: false, code: -3 };
      }
      const picked = pickJournalEntries(entries, {
        today: toISODate(new Date()),
        usedDates: autoPipeline.usedJournalDates,
        count,
      });
      if (!picked.length) {
        showToast(PIPELINE_COPY.diaryEmptyToast);
        return { ok: false, code: 0 };
      }
      return { ok: true, kind: 'ai', entries: picked };
    }

    const pool = (
      autoPipeline.sourceCategory && autoPipeline.sourceCategory !== '全部'
        ? copyTemplates.filter((t) => t.category === autoPipeline.sourceCategory)
        : copyTemplates
    ).filter((t) => t.text.trim());
    if (!pool.length) return { ok: false, code: -2 }; // 無可用範本(誠實提示,不排)
    const { picked, nextUsedIds } = pickRotated(pool, autoPipeline.usedTemplateIds, count);
    return { ok: true, kind: 'templates', picked, nextUsedIds };
  };

  /**
   * AI 素材 → Gemini 逐條生成貼文成品(兩個模式共用)。
   * 風格參照=best-effort(維護者拍板「Drive 連線成敗都照生成,成功率優先」):
   * getDriveStyleSampleTexts 在未連線時 toast 後回 [],生成照走(無風格參照)。
   * 失敗即停,**半成品照用**(風險 5):已生成的留下,失敗之後的不試。
   * 回傳成品文字與其素材日期(同序)——呼叫端據此推進 usedJournalDates 游標。
   */
  const generatePostsFromEntries = async (
    picked: DiaryJournalEntry[],
    limit: number,
  ): Promise<Array<{ text: string; date: string }>> => {
    const styleSamples = driveStyleEnabled ? await getDriveStyleSampleTexts() : [];
    const out: Array<{ text: string; date: string }> = [];
    for (const entry of picked) {
      const r = await generateJournalPost({
        apiKey: geminiKey,
        entryTitle: entry.title,
        entryBody: entry.body,
        moodHint: entry.mood,
        styleSamples,
        limit,
      });
      if (!r.ok) {
        showToast(GEMINI_ERROR_COPY[r.code] ?? GEMINI_ERROR_COPY.unknown);
        break;
      }
      const text =
        charCount(r.text) > limit ? Array.from(r.text).slice(0, limit).join('') : r.text;
      out.push({ text, date: entry.date });
    }
    return out;
  };

  /**
   * 補糧:明天起排 horizonDays 天(略過佇列已排與 queuedThrough 內日期),
   * P1 內容=文庫範本輪替(source='templates';D2 的日誌+AI 生成屬 P2)。
   * 回傳排了幾天(-1=前置不符未執行),供 UI toast 與測試斷言。
   */
  const topUpPipeline = async (): Promise<number> => {
    if (pipelineBusyRef.current) return -1;
    if (!autoPipeline.enabled || !BACKEND_ENABLED) return -1;
    if (!pipelinePlatformConnected) return -1;
    const platform = autoPipeline.platform;
    const workerPlatform = toWorkerPlatform(platform);
    const scheduleForPlatform = (text: string, publishAt: number) =>
      workerPlatform === 'facebook'
        ? facebookProxy.schedule(text, publishAt)
        : workerPlatform === 'linkedin'
          ? linkedinProxy.schedule(text, publishAt)
          : threadsProxy.schedule(text, publishAt);
    pipelineBusyRef.current = true;
    try {
      await threadsProxy.loadQueue();
      const queued = queuedLocalDates(
        threadsProxy.queue.filter(
          (i) => i.status === 'pending' && (i.platform ?? 'threads') === workerPlatform,
        ),
      );
      // skipDates=雲端已排 ∪ queuedThrough(含)以前——兩道保險:佇列讀取失敗至少擋住游標內
      const through = maxDate([autoPipeline.queuedThrough, ...queued]);
      const skipBefore = (date: string) => date <= through;
      const plan = buildDailyPlan({
        from: tomorrowISO(),
        horizonDays: autoPipeline.horizonDays,
        time: autoPipeline.time,
      }).filter((p) => !skipBefore(p.date) && !queued.includes(p.date));
      if (!plan.length) {
        // 冪等/備糧足:游標仍要推進到實際存量,否則低水位提醒永遠跳
        if (through > autoPipeline.queuedThrough) {
          setAutoPipeline((p) => ({ ...p, queuedThrough: through }));
        }
        return 0;
      }
      // 素材選取(硬前置不符 → 已誠實提示,不退回範本偷跑)
      const material = await selectPipelineMaterial(plan.length);
      if (!material.ok) return material.code;

      if (material.kind === 'ai') {
        const generated = await generatePostsFromEntries(
          material.entries,
          PLATFORM_META[platform].limit,
        );
        let scheduled = 0;
        const usedDates = [...autoPipeline.usedJournalDates];
        for (let i = 0; i < generated.length; i++) {
          const q = await scheduleForPlatform(generated[i].text, plan[i].publishAt);
          if (q?.ok) {
            scheduled += 1;
            usedDates.push(generated[i].date); // 只有成功排程才標記已用
          }
        }
        if (scheduled > 0) {
          const done = maxDate(plan.slice(0, scheduled).map((p) => p.date));
          setAutoPipeline((p) => ({
            ...p,
            queuedThrough: done,
            lastFilledAt: Date.now(),
            usedJournalDates: usedDates,
          }));
          showToast(PIPELINE_COPY.fillDoneToast(scheduled, done));
        } else {
          showToast(PIPELINE_COPY.fillFailedToast);
        }
        await threadsProxy.loadQueue();
        return scheduled;
      }

      let scheduled = 0;
      for (let i = 0; i < material.picked.length; i++) {
        const r = await scheduleForPlatform(material.picked[i].text, plan[i].publishAt);
        if (r?.ok) scheduled += 1;
      }
      if (scheduled > 0) {
        // 游標推進到「實際排到的最後一天」(失敗的日期不標記為已排,下次補糧重試)
        const done = maxDate(plan.slice(0, scheduled).map((p) => p.date));
        setAutoPipeline((p) => ({
          ...p,
          queuedThrough: done,
          lastFilledAt: Date.now(),
          usedTemplateIds: material.nextUsedIds,
        }));
        showToast(PIPELINE_COPY.fillDoneToast(scheduled, done));
      } else {
        showToast(PIPELINE_COPY.fillFailedToast);
      }
      await threadsProxy.loadQueue();
      return scheduled;
    } finally {
      pipelineBusyRef.current = false;
    }
  };

  /**
   * 補池(架構 2 / P4 + P4b 多平台):把生成好的貼文成品送進該平台的 worker 內容池——
   * worker 到點自己取一篇排進佇列。與 topUpPipeline **互斥**(見上方分模式說明)。
   * 回傳補了幾筆;-1=前置不符/忙碌/寫入失敗,-2/-3/0 同 topUpPipeline 的語意。
   * 冪等:補幾筆由「想備的天數 − 池內現有」算出(poolTopUpCount),池裡還在的就是備糧,不重複備。
   */
  const fillPool = async (): Promise<number> => {
    if (pipelineBusyRef.current) return -1;
    if (!autoPipeline.enabled || !BACKEND_ENABLED) return -1;
    if (!pipelinePlatformConnected) return -1;
    pipelineBusyRef.current = true;
    try {
      // 存量一定要用 loadPool 的**回傳值**:同一個 async 流程裡讀 state 會讀到舊值
      const snapshot = await cloudPipeline.loadPool();
      if (!snapshot) {
        showToast(PIPELINE_COPY.poolReadFailedToast);
        return -1;
      }
      const count = poolTopUpCount({
        horizonDays: autoPipeline.horizonDays,
        size: snapshot.size,
        limit: snapshot.limit,
        maxPerAdd: POOL_MAX_ADD,
      });
      if (count <= 0) {
        showToast(PIPELINE_COPY.poolEnoughToast(snapshot.size));
        return 0;
      }
      const material = await selectPipelineMaterial(count);
      if (!material.ok) return material.code;

      const platform = autoPipeline.platform;
      const workerPlatform = toWorkerPlatform(platform);
      const texts: string[] = [];
      const dates: string[] = []; // AI 來源的素材日期(與 texts 同序;範本來源留空)
      if (material.kind === 'ai') {
        for (const g of await generatePostsFromEntries(
          material.entries,
          PLATFORM_META[platform].limit,
        )) {
          texts.push(g.text);
          dates.push(g.date);
        }
      } else {
        for (const t of material.picked) texts.push(t.text);
      }
      if (!texts.length) {
        showToast(PIPELINE_COPY.fillFailedToast);
        return 0;
      }
      const r = await cloudPipeline.addToPool({
        texts,
        platform: workerPlatform,
        source: autoPipeline.source,
      });
      if (!r) return -1; // 連點被同步鎖忽略(呼叫端靜默返回,不視為錯誤)
      if (!r.ok) {
        showToast(
          r.code === 'pool_full' ? PIPELINE_COPY.poolFullToast : PIPELINE_COPY.poolAddFailedToast,
        );
        return -1;
      }
      const added = r.data.added;
      if (added <= 0) {
        showToast(PIPELINE_COPY.fillFailedToast);
        return 0;
      }
      setAutoPipeline((p) => ({
        ...p,
        lastFilledAt: Date.now(),
        // 游標只推進「真的進了池」的那幾筆(worker 會跳過不合法的文字);
        // queuedThrough 刻意不動——這個模式沒有「排到哪天」,發幾天由池存量決定
        usedJournalDates: dates.length
          ? [...p.usedJournalDates, ...dates.slice(0, added)]
          : p.usedJournalDates,
        usedTemplateIds: material.kind === 'templates' ? material.nextUsedIds : p.usedTemplateIds,
      }));
      showToast(PIPELINE_COPY.poolFilledToast(added, r.data.size));
      return added;
    } finally {
      pipelineBusyRef.current = false;
    }
  };

  /** 啟用/停用雲端規則(平台與時間取管線設定當下值;worker 只做純算術,時區由瀏覽器給)。 */
  const saveCloudRule = async (enabled: boolean): Promise<boolean> => {
    const r = await cloudPipeline.saveRule({
      enabled,
      platform: toWorkerPlatform(autoPipeline.platform),
      time: autoPipeline.time,
    });
    if (!r) return false; // 連點被同步鎖忽略
    if (!r.ok) {
      showToast(
        r.code === 'invalid_time' ? PIPELINE_COPY.ruleInvalidTimeToast : PIPELINE_COPY.ruleFailedToast,
      );
      return false;
    }
    showToast(PIPELINE_COPY.ruleSavedToast(enabled));
    return true;
  };

  /** 從池內刪一篇(誤生成的成品不該被 worker 發出去)。 */
  const removePoolItem = async (itemId: string) => {
    const r = await cloudPipeline.removeFromPool(itemId);
    if (r?.ok) showToast(PIPELINE_COPY.poolRemovedToast);
  };

  /** 清空池(呼叫端負責確認 Modal——清掉的成品不可再生)。 */
  const clearPool = async () => {
    const r = await cloudPipeline.clearPool();
    if (r?.ok) showToast(PIPELINE_COPY.poolClearedToast(r.data.removed));
  };

  // 開站補糧(架構 1 的「週期性」):管線開啟且後端/目標平台就緒時掛載即補一次;
  // 未就緒不報錯——Settings 卡會誠實顯示前置狀態。
  const pipelineBootRef = useRef(false);
  useEffect(() => {
    if (pipelineBootRef.current) return;
    pipelineBootRef.current = true;
    if (!autoPipeline.enabled || !BACKEND_ENABLED) return;
    if (pipelinePlatformConnected) {
      // 兩模式互斥:cloud-rule 只補池,prefill 只預排佇列(同時跑=同一天重複發文)
      if (pipelineMode(autoPipeline) === 'cloud-rule') void fillPool();
      else void topUpPipeline();
    }
    // 僅掛載一次;topUp 內部閉包讀掛載當下的設定(補糧後的變更下次掛載/手動補糧生效)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 雲端佇列 → 發文趨勢回填(PIPELINE-PLAN §5 風險 9,2026-12-07):
  // cron 代發的貼文沒有人去按「標記已發佈」,不回填的話 publishedHistory 收不到任何自動發的文,
  // 發文趨勢面板會變空殼(明明每天都在發)。每次佇列載入後比對一次即可——
  // 回填 id 是決定性的 `q-<itemId>`,重複讀取同一批佇列不會記第二筆(見 publishedBackfill.ts)。
  useEffect(() => {
    if (!BACKEND_ENABLED || !threadsProxy.queue.length) return;
    setPublishedHistory((list) => {
      const add = backfillFromQueue(list, threadsProxy.queue);
      // 沒有新項目就回原本的參照——否則每次載入佇列都產生新陣列,持久化與自動同步會被白白觸發
      return add.length ? [...add, ...list] : list;
    });
  }, [threadsProxy.queue]);
  // localStorage 另鍵(text-message:library-code)啟用自動同步——金鑰仍每次衍生,風險面不變。
  const pendingRestoreRef = useRef<LibraryPayload | null>(null);

  const validSyncCode = (code: string): boolean => {
    const c = code.trim();
    return c.length >= 8 && c.length <= 64 && !/\s/.test(c);
  };

  /** 本機側摘要(2026-12-12 雙向守門):給備份卡比對「會被覆蓋的那一側是不是比較新」。 */
  const librarySummary: LibrarySideSummary = localSummary(diaryEntries, notes, librarySavedAt);

  /** 備份 payload 組裝(worker 加密路徑與離線 JSON 下載共用同一份內容)。 */
  const currentLibraryPayload = (): LibraryPayload =>
    buildLibraryPayload({
      templates,
      copyTemplates,
      scheduleItems,
      publishedHistory,
      drafts,
      activeDraftId,
      activeTemplateId,
      draftText,
      draftPlatforms,
      draftSourceId: selectedMailId,
      draftKind,
      aiRole,
      aiLanguage,
      driveStyleSamples,
      driveStyleEnabled,
      diary: diaryEntries, // D2(2026-10-24):日記隨文庫備份(獨立鍵的內容,進同一加密 blob)
      notes, // POST-PLAN D2(2026-11-01):便條同規——獨立鍵的內容,進同一加密 blob
      // 2026-11-02 折衷:管線「設定+素材游標」隨備份;enabled/queuedThrough/lastFilledAt
      // 是機器本地狀態(佇列按 installId 分帳),刻意排除——見 payload.ts PipelineSettings
      pipelineSettings: pipelineSettingsOf(autoPipeline),
    });

  /** 備份:本機全部使用者內容(emails 與 Gemini key 除外)→ 同步碼加密 → worker。
   *  成功即落地同步碼(啟用自動同步)並更新 librarySavedAt;silent=自動同步路徑不 toast。 */
  const backupLibraryToCloud = async (code: string, opts?: { silent?: boolean }): Promise<boolean> => {
    const c = code.trim();
    if (!validSyncCode(c)) {
      if (!opts?.silent) showToast(LIBRARY_BACKUP_COPY.emptyCodeToast);
      return false;
    }
    const payload = currentLibraryPayload();
    const enc = await encryptLibraryBlob(c, JSON.stringify(payload));
    const r = await librarySave({
      base: BACKEND_API_BASE,
      codeId: enc.codeId,
      data: enc.data,
      iv: enc.iv,
      savedAt: payload.savedAt,
    });
    if (!r.ok) {
      showToast(LIBRARY_BACKUP_COPY.failToast);
      return false;
    }
    saveStoredSyncCode(c);
    setLibrarySyncCode(c);
    setLibrarySavedAt(payload.savedAt);
    /* 已經是 null 就回傳同一個物件(2026-12-12 修):libraryStartup 在自動同步 effect 的
       依賴陣列裡,每次備份成功都換一個新參照會讓 effect 重掛 → 再排一次 30 秒備份 →
       成功後又重掛……變成永久每 30 秒備份一次。React 對「回傳同一參照」會跳過重渲染。 */
    setLibraryStartup((s) => (s.newerAt === null ? s : { ...s, newerAt: null }));
    if (!opts?.silent) {
      showToast(LIBRARY_BACKUP_COPY.backedUpToast(new Date(payload.savedAt).toLocaleString('zh-TW')));
    }
    return true;
  };

  /**
   * 備份前置比對(2026-12-12 雙向守門):讀回雲端現有備份並摘要,**不寫任何東西**。
   * 'none' = 雲端還沒有這組同步碼的備份(覆蓋不掉任何東西);
   * 'unreadable' = 讀不到或解不開(網路失敗、或密文已損毀)——無法比對,交由呼叫端
   * 直接進行備份(真的是網路問題的話,接著的 librarySave 也會失敗並顯示 failToast)。
   */
  const backupPreflight = async (
    code: string,
  ): Promise<{ kind: 'ok'; summary: LibrarySideSummary } | { kind: 'none' } | { kind: 'unreadable' }> => {
    const c = code.trim();
    if (!validSyncCode(c)) return { kind: 'unreadable' };
    const r = await libraryLoad({ base: BACKEND_API_BASE, codeId: await codeIdOf(c) });
    if (!r.ok) return r.code === 'not_found' ? { kind: 'none' } : { kind: 'unreadable' };
    try {
      const parsed: unknown = JSON.parse(await decryptLibraryBlob(c, r.data));
      if (!isValidLibraryPayload(parsed)) return { kind: 'unreadable' };
      return { kind: 'ok', summary: payloadSummary(parsed) };
    } catch {
      return { kind: 'unreadable' };
    }
  };

  /** 還原第一步:抓取+解密+驗證,不動本機;成功後暫存 payload 供 restoreLibraryApply。 */
  const restoreLibraryPrepare = async (
    code: string,
  ): Promise<
    | {
        ok: true;
        savedAt: number;
        diaryCount: number | null;
        noteCount: number | null;
        hasPipeline: boolean;
        summary: LibrarySideSummary;
      }
    | { ok: false; code: 'empty' | 'network' | 'not_found' | 'bad_code' | 'bad_payload' }
  > => {
    const c = code.trim();
    if (!validSyncCode(c)) return { ok: false, code: 'empty' };
    pendingRestoreRef.current = null;
    const r = await libraryLoad({ base: BACKEND_API_BASE, codeId: await codeIdOf(c) });
    if (!r.ok) return { ok: false, code: r.code === 'not_found' ? 'not_found' : 'network' };
    let json: string;
    try {
      json = await decryptLibraryBlob(c, r.data);
    } catch {
      return { ok: false, code: 'bad_code' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      return { ok: false, code: 'bad_payload' };
    }
    if (!isValidLibraryPayload(parsed)) return { ok: false, code: 'bad_payload' };
    pendingRestoreRef.current = parsed;
    // count=null 代表舊備份不含該欄(還原時不動本機該類資料),供還原確認 Modal 誠實標示;
    // summary 另供雙向守門比對(本機側較新時警告「這些會消失」,2026-12-12)
    const summary = payloadSummary(parsed);
    return {
      ok: true,
      savedAt: r.data.savedAt,
      diaryCount: summary.diaryCount,
      noteCount: summary.noteCount,
      hasPipeline: isPipelineSettings(parsed.pipelineSettings),
      summary,
    };
  };

  /**
   * 離線 JSON 備份(2026-12-12):同一份 payload 直接存成本機檔案。
   * worker 上只有一份最新快照、沒有版本歷程,離線檔是使用者自己掌握的時間點副本。
   * **檔案沒有加密**(UI 已誠實標示),不經任何網路。
   */
  const downloadLibraryBackup = (): void => {
    const now = new Date();
    downloadLibraryJson(currentLibraryPayload(), now);
    showToast(LIBRARY_BACKUP_COPY.downloadedToast(backupFileName(now)));
  };

  /**
   * 從離線 JSON 檔還原第一步:驗證形狀後暫存,仍走既有的兩段式確認 Modal
   * (restoreLibraryApply 不分來源)——下載得到的檔案若不能還原,等於半個功能。
   */
  const importLibraryBackupFile = async (
    file: File,
  ): Promise<
    | {
        ok: true;
        savedAt: number;
        diaryCount: number | null;
        noteCount: number | null;
        hasPipeline: boolean;
        summary: LibrarySideSummary;
      }
    | { ok: false; code: 'bad_payload' | 'read' }
  > => {
    pendingRestoreRef.current = null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(await file.text());
    } catch {
      return { ok: false, code: 'read' };
    }
    if (!isValidLibraryPayload(parsed)) return { ok: false, code: 'bad_payload' };
    pendingRestoreRef.current = parsed;
    const summary = payloadSummary(parsed);
    return {
      ok: true,
      savedAt: parsed.savedAt,
      diaryCount: summary.diaryCount,
      noteCount: summary.noteCount,
      hasPipeline: isPipelineSettings(parsed.pipelineSettings),
      summary,
    };
  };

  /**
   * 持久化儲存(2026-12-12):要求瀏覽器別在空間不足時自動清掉本來源的 localStorage。
   * **只在使用者按下時呼叫**——Firefox 會彈權限提示,掛載時自動要求等於無預警彈窗;
   * 掛載時只讀取現狀供顯示(見下方 effect)。
   */
  const requestStoragePersist = async (): Promise<boolean> => {
    const ok = await requestPersistentStorage();
    setStoragePersisted(ok);
    showToast(ok ? LIBRARY_BACKUP_COPY.persistGrantedToast : LIBRARY_BACKUP_COPY.persistDeniedToast);
    return ok;
  };

  /** 還原第二步(使用者確認後):以雲端內容覆蓋本機全部文庫資料。 */
  const restoreLibraryApply = (): boolean => {
    const p = pendingRestoreRef.current;
    if (!p) return false;
    pendingRestoreRef.current = null;
    setTemplates(p.templates);
    setCopyTemplates(p.copyTemplates);
    setScheduleItems(p.scheduleItems);
    setPublishedHistory(p.publishedHistory);
    setDrafts(p.drafts);
    setActiveDraftId(p.activeDraftId);
    setActiveTemplateId(p.activeTemplateId);
    setSelectedMailId(p.draftSourceId);
    setDraftKind(p.draftKind);
    setAiRole(p.aiRole);
    setAiLanguage(p.aiLanguage);
    setDriveStyleSamples(p.driveStyleSamples);
    setDriveStyleEnabled(p.driveStyleEnabled);
    // D2:diary 為選用欄位——舊備份無此欄=不動本機日記(防舊快照清掉現存日記);有帶則逐筆過濾
    if (p.diary !== undefined) setDiaryEntries(p.diary.filter(isDiaryEntry));
    // POST-PLAN D2:便條同規——舊備份無此欄=不動本機便條
    if (p.notes !== undefined) setNotes(p.notes.filter(isNote));
    // 2026-11-02 折衷:管線「設定+素材游標」隨備份套用;enabled/queuedThrough/lastFilledAt
    // 保留本機現況(spread 不含這三欄)——還原後啟用狀態不變,要開要關都在本機操作
    if (isPipelineSettings(p.pipelineSettings)) {
      const ps = p.pipelineSettings;
      setAutoPipeline((cur) => ({ ...cur, ...ps }));
    }
    setDraftText(p.draftText);
    setDraftPlatforms(p.draftPlatforms);
    setLibrarySavedAt(p.savedAt);
    setLibraryStartup((s) => (s.newerAt === null ? s : { ...s, newerAt: null }));
    showToast(LIBRARY_BACKUP_COPY.restoredToast);
    return true;
  };

  /** 停用自動同步:清除落地同步碼(手動流程不受影響,再備份一次即重新啟用)。 */
  const disableAutoSync = () => {
    clearStoredSyncCode();
    setLibrarySyncCode('');
    setLibraryStartup((s) => (s.newerAt === null ? s : { ...s, newerAt: null }));
    showToast(LIBRARY_BACKUP_COPY.disabledToast);
  };

  /* 衝突二選一之「保留本機」原本是獨立的 keepLocalOverwriteCloud();2026-12-12 雙向守門
     後改走 Library 的 runBackup(先比對再寫)——那正是「雲端較新」的情境,最需要先看一眼
     會蓋掉什麼。取消就不動 newerAt,自動上傳維持暫停;備份成功時 backupLibraryToCloud
     自己會清掉 newerAt,語意與舊函式一致。 */

  // 啟動比對(二期):有落地同步碼時,載入雲端 savedAt 與本機比較——雲端較新則提示
  // (還原/覆蓋由使用者決定,期間暫停自動上傳);其餘情況交給 debounce 自動同步。
  // 結果以單一物件一次提交:比對完成與雲端較新同時生效,不留可排程的瞬間態。
  useEffect(() => {
    if (!BACKEND_ENABLED || !librarySyncCode) {
      setLibraryStartup({ done: true, newerAt: null });
      return;
    }
    let cancelled = false;
    void (async () => {
      const r = await libraryLoad({ base: BACKEND_API_BASE, codeId: await codeIdOf(librarySyncCode) });
      if (cancelled) return;
      setLibraryStartup({
        done: true,
        newerAt: r.ok && r.data.savedAt > librarySavedAt ? r.data.savedAt : null,
      });
    })();
    return () => {
      cancelled = true;
    };
    // 僅掛載時執行一次;初值取自 state 快照即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 持久化儲存現狀(2026-12-12):只讀不要求(persist() 可能彈權限提示,見 persist.ts)。
  // cancelled 守門是必要的:這個 promise 在每個 hook 測試裡都會跑,resolve 若落在
  // jsdom 環境拆掉之後,setState 會撞上已不存在的 window(CI 的 `Errors: 1` 陷阱)。
  useEffect(() => {
    let cancelled = false;
    void isStoragePersisted().then((v) => {
      if (!cancelled) setStoragePersisted(v);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // 自動同步(二期):內容變更後 30 秒無操作 → 靜默備份;開啟網站也會同步一次
  // (啟動比對完成後起算)。雲端較新待處理或未啟用時暫停,避免舊蓋新。
  const autoSyncTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    if (
      !BACKEND_ENABLED ||
      !librarySyncCode ||
      !libraryStartup.done ||
      libraryStartup.newerAt !== null
    ) {
      return;
    }
    clearTimeout(autoSyncTimer.current);
    /* fired 一次性旗標:計時器與「分頁隱藏」兩個觸發點共用同一次備份,
       誰先到都算——否則隱藏時寫出去之後,30 秒的計時器還會再送一次。 */
    let fired = false;
    const fire = () => {
      if (fired) return;
      fired = true;
      clearTimeout(autoSyncTimer.current);
      void backupLibraryToCloud(librarySyncCode, { silent: true });
    };
    autoSyncTimer.current = setTimeout(fire, 30_000);
    /* 分頁隱藏時 flush(2026-12-12 拍板):切走/關掉分頁可能就不再回來,
       debounce 還沒到的那一次備份原本就這樣沒了(資料仍在 localStorage,
       但雲端副本會落後一個版本)。**盡力而為**——關閉分頁時能不能把請求送完由瀏覽器決定。
       這個 effect 只在內容真的變動(或啟動完成)後掛上,所以不會每次切分頁都備份。 */
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') fire();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearTimeout(autoSyncTimer.current);
      document.removeEventListener('visibilitychange', onVisibility);
    };
    // 內容欄位與一期持久化 effect 同步集合,加 diaryEntries 與 notes(D2:兩者也在備份內容裡)
    // 與 autoPipeline(2026-11-02:設定+素材游標隨備份——改時間/來源/選日誌 Doc 後也會 30 秒備份);
    // backupLibraryToCloud 讀最新 state(閉包經重渲染更新)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    templates, copyTemplates, scheduleItems, publishedHistory, draftText, draftPlatforms,
    selectedMailId, draftKind, aiRole, aiLanguage, driveStyleSamples, driveStyleEnabled,
    drafts, activeDraftId, activeTemplateId, diaryEntries, notes, autoPipeline, librarySyncCode, libraryStartup,
  ]);

  /**
   * 頁內備份狀態列(2026-12-12 拍板):寫日記/貼便條的儲存區附近用。
   * 待備份判定走內容自己的 updatedAt(重開頁仍算得出來、失敗時自動維持 true),
   * 侷限見 compare.ts 的 hasUnbackedChange;未啟用自動同步時整列不顯示。
   */
  const libraryAutoSyncOn = BACKEND_ENABLED && !!librarySyncCode;
  const diaryBackupPending = libraryAutoSyncOn && hasUnbackedChange(diaryEntries, librarySavedAt);
  const notesBackupPending = libraryAutoSyncOn && hasUnbackedChange(notes, librarySavedAt);

  /**
   * 「立即備份」= 把 debounce flush 掉,走自動同步同一條路徑(成功會 toast,按下要有回饋)。
   * **刻意不經 backupPreflight 覆蓋前比對**:自動路徑本來就在覆蓋,這裡再問一次是假摩擦。
   * 真正要防的「舊蓋新」由 newerAt 守門——雲端較新時直接不做,UI 也會停用按鈕並指回文庫。
   */
  const flushLibraryBackup = async (): Promise<boolean> => {
    if (!libraryAutoSyncOn || libraryStartup.newerAt !== null || libraryFlushBusy) return false;
    clearTimeout(autoSyncTimer.current);
    setLibraryFlushBusy(true);
    try {
      return await backupLibraryToCloud(librarySyncCode);
    } finally {
      setLibraryFlushBusy(false);
    }
  };

  /** Drive 風格樣本(DRIVE-PLAN D6;上限 2026-11-25 由 3 放寬為 10——單篇截 800 字控制 prompt 長度)。 */
  const toggleDriveStyleSample = (doc: { id: string; name: string; mimeType: string }) => {
    setDriveStyleSamples((list) => {
      if (list.some((s) => s.id === doc.id)) {
        showToast(DRIVE_COPY.styleUnmarkedToast);
        return list.filter((s) => s.id !== doc.id);
      }
      if (list.length >= DRIVE_STYLE_SAMPLE_LIMIT) {
        showToast(DRIVE_COPY.styleFullToast(DRIVE_STYLE_SAMPLE_LIMIT));
        return list;
      }
      showToast(DRIVE_COPY.styleMarkedToast);
      return [...list, doc];
    });
  };

  /**
   * 取得樣本文字:已連線走 Drive API 即時匯出(內容不落地);
   * 未連線時示範文檔用內建文案(D6:示範模式流程可完整體驗)。
   */
  const getDriveStyleSampleTexts = async (): Promise<string[]> => {
    if (!driveStyleSamples.length) return [];
    if (drive.status !== 'connected') {
      const demo = driveStyleSamples
        .map((s) => DEMO_DRIVE_DOC_TEXT[s.id])
        .filter((t): t is string => !!t);
      if (demo.length) return demo;
      showToast(DRIVE_COPY.styleNotConnected);
      return [];
    }
    const texts: string[] = [];
    let failed = 0;
    for (const s of driveStyleSamples) {
      try {
        texts.push(await drive.previewText(s));
      } catch {
        failed += 1;
      }
    }
    if (failed) showToast(DRIVE_COPY.stylePartialFail(failed));
    return texts;
  };

  /** Drive 文檔存為範本(D7):草稿→drafts;文案/訊息→對應範本集(分類預設,入庫後可改)。 */
  const saveDriveDocAsTemplate = (kind: DocKind, title: string, text: string) => {
    const t = title.trim() || text.slice(0, 12);
    if (kind === 'draft') {
      const doc: DraftDoc = {
        id: newId('doc-'),
        kind: 'draft',
        title: t,
        text,
        platforms: { ...DEFAULT_DRAFT_PLATFORMS },
        sourceId: null,
        updatedAt: new Date().toISOString(),
      };
      setDrafts((ds) => [doc, ...ds]);
    } else {
      const tpl: Template = {
        id: newId('dt-'),
        category: kind === 'copy' ? '日常分享' : '粉絲互動',
        title: t,
        text,
      };
      if (kind === 'copy') setCopyTemplates((l) => [tpl, ...l]);
      else setTemplates((l) => [tpl, ...l]);
    }
    showToast(DRIVE_COPY.savedAsTemplateToast(DOC_KIND_LABELS[kind]));
  };

  /** 「加入排程」:依已選平台各建立一筆排程(附全文供發佈輔助),並跳轉排程頁。 */
  const confirmSchedule = (date: string, time: string) => {
    const platforms = PLATFORM_LIST.filter((p) => draftPlatforms[p.key]).map((p) => p.key);
    const title = (draftText || '未命名草稿').split('\n')[0].slice(0, 24);
    const newItems: ScheduleItem[] = (platforms.length ? platforms : ['fb' as const]).map(
      (p, i) => ({
        id: newId('ns' + i + '-'),
        date,
        time,
        platform: p,
        title,
        content: draftText,
        status: 'scheduled',
        docKind: draftKind,
      }),
    );
    setScheduleItems((list) => [...list, ...newItems]);
    setSelectedDay(date);
    setActiveTab('schedule');
    showToast('已加入排程 🎉');
  };

  const addManualSchedule = (
    title: string,
    date: string,
    time: string,
    platform: PlatformKey,
    content = '',
    docKind: DocKind = 'copy',
  ) => {
    const item: ScheduleItem = {
      id: newId('ms'),
      date,
      time,
      platform,
      title,
      content,
      status: 'scheduled',
      docKind,
    };
    setScheduleItems((list) => [...list, item]);
    setSelectedDay(date);
    showToast(SCHEDULE_COPY.addedToast);
  };

  /** 編輯排程:更新標題/內容/日期/時間/平台/文檔類別;狀態維持原值。 */
  const updateScheduleItem = (
    id: string,
    patch: Partial<Pick<ScheduleItem, 'title' | 'content' | 'date' | 'time' | 'platform' | 'docKind'>>,
  ) => {
    setScheduleItems((list) => list.map((i) => (i.id === id ? { ...i, ...patch } : i)));
    if (patch.date) setSelectedDay(patch.date);
    showToast(SCHEDULE_COPY.updatedToast);
  };

  /** 以「現在」寫入一筆真實已發佈記錄(標記已發佈/YouTube 立即公開共用)。 */
  const appendPublishedHistory = (platform: PlatformKey, title: string, content: string) => {
    const now = new Date();
    const post: SocialPost = {
      id: newId('hp'),
      platform,
      title,
      content: content.trim() || title,
      date: toISODate(now),
      time: now.toTimeString().slice(0, 5),
    };
    setPublishedHistory((list) => [post, ...list]);
  };

  /** 標記已發佈:狀態轉為 published,並以實際發佈時間寫入社群媒體歷史(真實資料)。 */
  const markSchedulePublished = (id: string) => {
    const item = scheduleItems.find((i) => i.id === id);
    if (!item || item.status === 'published') return;
    setScheduleItems((list) =>
      list.map((i) => (i.id === id ? { ...i, status: 'published' as const } : i)),
    );
    appendPublishedHistory(item.platform, item.title, item.content ?? '');
    showToast(SCHEDULE_COPY.publishedToast);
  };

  /** Threads 立即代發(階段三前端串接):成功即寫入發文歷史。 */
  const publishDraftToThreadsNow = async () => {
    if (!draftText.trim()) {
      showToast(BACKEND_COPY.needTextToast);
      return;
    }
    const result = await threadsProxy.publish(draftText);
    if (!result) return; // 連點被鎖定忽略
    if (result.ok) {
      appendPublishedHistory('threads', draftText.split('\n')[0], draftText);
      showToast(BACKEND_COPY.publishedToast);
    } else {
      showToast(BACKEND_ERROR_COPY[result.code] ?? BACKEND_ERROR_COPY.unknown);
    }
  };

  /** Threads 排程代發:同步後端雲端佇列(cron 到點自動發佈)並建立本地排程。 */
  const scheduleDraftToThreads = async (publishAtLocal: string) => {
    if (!draftText.trim()) {
      showToast(BACKEND_COPY.needTextToast);
      return;
    }
    const dt = new Date(publishAtLocal);
    if (!publishAtLocal || Number.isNaN(dt.getTime()) || dt.getTime() <= Date.now()) {
      showToast(BACKEND_COPY.pastTimeToast);
      return;
    }
    const result = await threadsProxy.schedule(draftText, dt.getTime());
    if (!result) return; // 連點被鎖定忽略
    if (result.ok) {
      addManualSchedule(
        draftText.split('\n')[0],
        publishAtLocal.slice(0, 10),
        publishAtLocal.slice(11, 16),
        'threads',
        draftText,
        draftKind,
      );
      showToast(BACKEND_COPY.scheduledToast);
    } else {
      showToast(BACKEND_ERROR_COPY[result.code] ?? BACKEND_ERROR_COPY.unknown);
    }
  };

  /** FB 粉專立即發佈(2026-09-30,鏡像 Threads):成功即寫入發文歷史。 */
  const publishDraftToFacebookNow = async () => {
    if (!draftText.trim()) {
      showToast(BACKEND_FB_COPY.needTextToast);
      return;
    }
    const result = await facebookProxy.publish(draftText);
    if (!result) return; // 連點被鎖定忽略
    if (result.ok) {
      appendPublishedHistory('fb', draftText.split('\n')[0], draftText);
      showToast(BACKEND_FB_COPY.publishedToast);
    } else {
      showToast(BACKEND_FB_ERROR_COPY[result.code] ?? BACKEND_ERROR_COPY[result.code] ?? BACKEND_ERROR_COPY.unknown);
    }
  };

  /** FB 粉專排程發佈:加入雲端佇列(platform='facebook',cron 到點自動發佈)並建立本地排程。 */
  const scheduleDraftToFacebook = async (publishAtLocal: string) => {
    if (!draftText.trim()) {
      showToast(BACKEND_FB_COPY.needTextToast);
      return;
    }
    const dt = new Date(publishAtLocal);
    if (!publishAtLocal || Number.isNaN(dt.getTime()) || dt.getTime() <= Date.now()) {
      showToast(BACKEND_FB_COPY.pastTimeToast);
      return;
    }
    const result = await facebookProxy.schedule(draftText, dt.getTime());
    if (!result) return; // 連點被鎖定忽略
    if (result.ok) {
      addManualSchedule(
        draftText.split('\n')[0],
        publishAtLocal.slice(0, 10),
        publishAtLocal.slice(11, 16),
        'fb',
        draftText,
        draftKind,
      );
      showToast(BACKEND_FB_COPY.scheduledToast);
    } else {
      showToast(BACKEND_FB_ERROR_COPY[result.code] ?? BACKEND_ERROR_COPY[result.code] ?? BACKEND_ERROR_COPY.unknown);
    }
  };

  /** LinkedIn 立即發佈(2026-10-07,鏡像 Threads):成功即寫入發文歷史。 */
  const publishDraftToLinkedInNow = async () => {
    if (!draftText.trim()) {
      showToast(BACKEND_LINKEDIN_COPY.needTextToast);
      return;
    }
    const result = await linkedinProxy.publish(draftText);
    if (!result) return; // 連點被鎖定忽略
    if (result.ok) {
      appendPublishedHistory('linkedin', draftText.split('\n')[0], draftText);
      showToast(BACKEND_LINKEDIN_COPY.publishedToast);
    } else {
      showToast(
        BACKEND_LINKEDIN_ERROR_COPY[result.code] ??
          BACKEND_ERROR_COPY[result.code] ??
          BACKEND_ERROR_COPY.unknown,
      );
    }
  };

  /** LinkedIn 排程發佈:加入雲端佇列(platform='linkedin')並建立本地排程。 */
  const scheduleDraftToLinkedIn = async (publishAtLocal: string) => {
    if (!draftText.trim()) {
      showToast(BACKEND_LINKEDIN_COPY.needTextToast);
      return;
    }
    const dt = new Date(publishAtLocal);
    if (!publishAtLocal || Number.isNaN(dt.getTime()) || dt.getTime() <= Date.now()) {
      showToast(BACKEND_LINKEDIN_COPY.pastTimeToast);
      return;
    }
    const result = await linkedinProxy.schedule(draftText, dt.getTime());
    if (!result) return; // 連點被鎖定忽略
    if (result.ok) {
      addManualSchedule(
        draftText.split('\n')[0],
        publishAtLocal.slice(0, 10),
        publishAtLocal.slice(11, 16),
        'linkedin',
        draftText,
        draftKind,
      );
      showToast(BACKEND_LINKEDIN_COPY.scheduledToast);
    } else {
      showToast(
        BACKEND_LINKEDIN_ERROR_COPY[result.code] ??
          BACKEND_ERROR_COPY[result.code] ??
          BACKEND_ERROR_COPY.unknown,
      );
    }
  };

  /** 發佈輔助:複製排程貼文內容(無全文時退回標題)。 */
  const copyScheduleText = async (item: ScheduleItem) => {
    const text = item.content?.trim() || item.title;
    try {
      await navigator.clipboard.writeText(text);
      showToast(SCHEDULE_COPY.copyDoneToast);
    } catch {
      showToast(SCHEDULE_COPY.copyFailToast);
    }
  };

  /**
   * 發佈輔助:開啟平台發佈頁——Threads/X 以 intent 預填文字;
   * FB/IG/LINE 無法預填,先複製到剪貼簿再開啟平台,由使用者貼上(半自動模式)。
   */
  const openSchedulePublish = async (item: ScheduleItem) => {
    const label = PLATFORM_META[item.platform].label;
    const text = item.content?.trim() || item.title;
    const target = buildPublishTarget(item.platform, text);
    if (!target.canPrefill) {
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        // 複製失敗仍開啟平台頁,toast 提示改走手動
        showToast(SCHEDULE_COPY.copyFailToast);
        window.open(target.url, '_blank', 'noopener');
        return;
      }
      window.open(target.url, '_blank', 'noopener');
      showToast(SCHEDULE_COPY.openPasteToast(label));
      return;
    }
    window.open(target.url, '_blank', 'noopener');
    showToast(SCHEDULE_COPY.openPrefillToast(label));
  };

  const deleteScheduleItem = (id: string) => {
    setScheduleItems((list) => list.filter((i) => i.id !== id));
    showToast(SCHEDULE_COPY.deletedToast);
  };

  return {
    weekDates,
    activeTab,
    setActiveTab,
    backendEnabled: BACKEND_ENABLED,
    backupLibraryToCloud,
    backupPreflight,
    restoreLibraryPrepare,
    restoreLibraryApply,
    downloadLibraryBackup,
    importLibraryBackupFile,
    librarySummary,
    storagePersisted,
    requestStoragePersist,
    librarySyncCode,
    librarySavedAt,
    libraryCloudNewer: libraryStartup.newerAt,
    /** 頁內備份狀態列(寫日記/貼便條):自動同步是否啟用 + 這一頁有沒有待備份內容。 */
    libraryAutoSyncOn,
    diaryBackupPending,
    notesBackupPending,
    libraryFlushBusy,
    flushLibraryBackup,
    disableAutoSync,
    autoPipeline,
    updateAutoPipeline,
    topUpPipeline,
    /** 交付模式(架構 2 / P4):舊資料與未設定一律 'prefill'(既有行為)。 */
    pipelineModeValue: pipelineMode(autoPipeline),
    pipelinePlatformConnected,
    cloudPipeline,
    fillPool,
    saveCloudRule,
    removePoolItem,
    clearPool,
    /**
     * 明天(本機)的雲端管線預排預覽(無=未排);Dashboard「明天要發什麼」用。
     * cloud-rule 模式沒有「明天那一筆」——worker 到點才會從池裡取,所以顯示池內第一篇
     * (FIFO=下次到點就是它);池是空的即 null,Dashboard 會顯示「沒有自動排程」。
     */
    pipelineTomorrowPreview: (() => {
      if (pipelineMode(autoPipeline) === 'cloud-rule') {
        const next = cloudPipeline.pool[0];
        return next ? { text: next.text } : null;
      }
      const tomorrow = tomorrowISO();
      const item = threadsProxy.queue.find(
        (i) =>
          i.status === 'pending' &&
          (i.platform ?? 'threads') === pipelineWorkerPlatform &&
          toISODate(new Date(i.publishAt)) === tomorrow,
      );
      return item ? { text: item.text } : null;
    })(),
    /** 管線存量天數:prefill=queuedThrough 距今天;cloud-rule=池內篇數(一天一篇)。 */
    pipelineRemainingDays:
      pipelineMode(autoPipeline) === 'cloud-rule'
        ? cloudPipeline.poolSize
        : remainingDays(autoPipeline.queuedThrough, toISODate(new Date())),
    /** 低水位(存量 ≤3 天);cloud-rule 以池存量判斷,但還沒讀到池之前不亂報警。 */
    pipelineLowWater:
      pipelineMode(autoPipeline) === 'cloud-rule'
        ? cloudPipeline.poolLoaded && cloudPipeline.poolSize <= 3
        : needsTopUp({
            queuedThrough: autoPipeline.queuedThrough,
            today: toISODate(new Date()),
          }),
    sendToMediaMessage,
    familyPendingCount,
    familyPeerFeed,
    familyInbox,
    applyFamilyInboxItem,
    dismissFamilyInboxItem,
    gmail,
    youtube,
    threadsProxy,
    facebookProxy,
    linkedinProxy,
    drive,
    emails,
    templates,
    copyTemplates,
    socialHistory,
    socialHistoryIsDemo,
    publishedHistory,
    scheduleItems,
    selectedMailId,
    draftText,
    setDraftText,
    draftPlatforms,
    draftKind,
    setDraftKind,
    aiRole,
    aiLanguage,
    selectAiRole,
    selectAiLanguage,
    drafts,
    activeDraftId,
    openDraftDoc,
    deleteDraftDoc,
    diaryEntries,
    addDiaryEntry,
    updateDiaryEntry,
    deleteDiaryEntry,
    generateDiaryPostFromEntry,
    insertDiaryPostText,
    diaryExport,
    vaultFolder,
    diaryExporting,
    pickDiaryVault,
    exportDiaryToVault,
    notesExport,
    notesExporting,
    notesFolder,
    pickNotesVault,
    exportNotesToVault,
    notes,
    addNote,
    updateNote,
    deleteNote,
    applyNoteToDraft,
    driveStyleSamples,
    driveStyleEnabled,
    setDriveStyleEnabled,
    toggleDriveStyleSample,
    saveDriveDocAsTemplate,
    inboxSearch,
    setInboxSearch,
    inboxFilter,
    setInboxFilter,
    inboxLabelId,
    setInboxLabelId,
    libraryMainTab,
    setLibraryMainTab,
    librarySearch,
    setLibrarySearch,
    libraryCategory,
    setLibraryCategory,
    copySearch,
    setCopySearch,
    copyCategory,
    setCopyCategory,
    socialFilter,
    setSocialFilter,
    selectedDay,
    setSelectedDay,
    toastMessage,
    showToast,
    convertToDraft,
    startBlankDraft,
    applyTone,
    applyCustomInstruction,
    generateDraftVariants,
    draftVariants,
    setDraftVariant,
    appendDraftVariantsToDraft,
    clearDraftVariants: () => setDraftVariants(null),
    saveDraftVariantsAsTemplate,
    requestHashtags,
    hashtagSuggestions,
    addHashtagsToDraft,
    clearHashtagSuggestions: () => setHashtagSuggestions([]),
    geminiKey,
    setGeminiKey,
    aiBusy,
    stopAi,
    togglePlatform,
    insertTemplateIntoDraft,
    pickSocialPost,
    insertDriveText,
    applyTemplateToDraft,
    copyTemplate,
    addTemplate,
    updateTemplate,
    deleteTemplate,
    saveSocialPostAsTemplate,
    saveDraft,
    discardDraft,
    confirmSchedule,
    addManualSchedule,
    updateScheduleItem,
    markSchedulePublished,
    appendPublishedHistory,
    publishDraftToThreadsNow,
    scheduleDraftToThreads,
    publishDraftToFacebookNow,
    scheduleDraftToFacebook,
    publishDraftToLinkedInNow,
    scheduleDraftToLinkedIn,
    copyScheduleText,
    openSchedulePublish,
    deleteScheduleItem,
    tomorrowISO,
  };
}
