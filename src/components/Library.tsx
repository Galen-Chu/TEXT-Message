import { useRef, useState } from 'react';
import {
  COPY_CATEGORIES,
  DRAFT_LIBRARY_COPY,
  FAMILY_COPY,
  LIBRARY_BACKUP_COPY,
  LIBRARY_CATEGORIES,
  LIBRARY_COPY,
  PLATFORM_LIST,
  PLATFORM_META,
  type LibraryMainTab,
} from '../constants';
import type { AppStore } from '../hooks/useAppStore';
import { overwriteRisk, type LibrarySideSummary } from '../services/library/compare';
import type { DraftDoc, PlatformKey, Template } from '../types';
import { shortDateLabel } from '../utils/date';
import { buildTemplateInsertText, templateCopyText } from '../utils/variants';
import { extractVariables } from '../utils/variables';
import FamilyCard from './FamilyCard';
import Modal from './Modal';
import VariableFillModal from './VariableFillModal';

const MAIN_TABS: Array<{ key: LibraryMainTab; label: string }> = [
  { key: 'message', label: '訊息管理' },
  { key: 'copy', label: '文案管理' },
  { key: 'draft', label: DRAFT_LIBRARY_COPY.tabLabel },
];

type SortBy = 'default' | 'used' | 'recent';

/** 還原確認 Modal 的待確認資料(來源:worker 備份或離線 JSON 檔,兩者同形)。 */
type PendingRestore = {
  savedAt: number;
  diaryCount: number | null;
  noteCount: number | null;
  hasPipeline: boolean;
  summary: LibrarySideSummary;
};

/** 讀取/還原失敗的錯誤碼 → 文案(三個入口共用)。 */
const RESTORE_FAIL_COPY: Record<string, string> = {
  empty: LIBRARY_BACKUP_COPY.emptyCodeToast,
  network: LIBRARY_BACKUP_COPY.failToast,
  not_found: LIBRARY_BACKUP_COPY.notFoundToast,
  bad_code: LIBRARY_BACKUP_COPY.wrongCodeToast,
  bad_payload: LIBRARY_BACKUP_COPY.badPayloadToast,
};

const SORT_OPTIONS: Array<{ key: SortBy; label: string }> = [
  { key: 'default', label: LIBRARY_COPY.sortDefault },
  { key: 'used', label: LIBRARY_COPY.sortMostUsed },
  { key: 'recent', label: LIBRARY_COPY.sortRecent },
];

function filterTemplates(list: Template[], category: string, search: string): Template[] {
  return list.filter((t) => {
    const matchCat = category === '全部' || t.category === category;
    const q = search.trim();
    const matchSearch = !q || t.title.includes(q) || t.text.includes(q);
    return matchCat && matchSearch;
  });
}

/** 排序:最常用(次數降序)/最近使用(時間降序);default = 原始順序(新加入在前)。 */
function sortTemplates(list: Template[], sortBy: SortBy): Template[] {
  if (sortBy === 'default') return list;
  return [...list].sort((a, b) =>
    sortBy === 'used'
      ? (b.appliedCount ?? 0) - (a.appliedCount ?? 0)
      : (b.lastAppliedAt ?? '').localeCompare(a.lastAppliedAt ?? ''),
  );
}

/** 範本實際擁有的(非空白)平台變體鍵值。 */
function variantKeys(tpl: Template): PlatformKey[] {
  return PLATFORM_LIST.map((p) => p.key).filter((k) => (tpl.platformVariants?.[k] ?? '').trim());
}

export default function Library({ store }: { store: AppStore }) {
  const [showNewModal, setShowNewModal] = useState(false);
  const [editing, setEditing] = useState<Template | null>(null);
  const [newTitle, setNewTitle] = useState('');
  const [newText, setNewText] = useState('');
  const [sortBy, setSortBy] = useState<SortBy>('default');
  const [newVariants, setNewVariants] = useState<Partial<Record<PlatformKey, string>>>({});
  const [activeVariant, setActiveVariant] = useState<PlatformKey>('fb');
  const [applyFill, setApplyFill] = useState<{ tpl: Template; text: string } | null>(null);
  const [copyChoice, setCopyChoice] = useState<{ tpl: Template } | null>(null);
  const [copyFill, setCopyFill] = useState<{
    tpl: Template;
    choice: PlatformKey | 'generic';
    text: string;
  } | null>(null);

  // Cloudflare worker 備份(方案 A,歷史名「文庫雲端備份」):同步碼僅存在此元件狀態,不落地
  const [syncCode, setSyncCode] = useState('');
  /* 忙碌階段(2026-12-12):備份方向先比對再寫,兩段的提示字不同——
     只用一個 boolean 會在上傳時還停在「比對中…」,那是不誠實的標示。 */
  const [busyPhase, setBusyPhase] = useState<'' | 'compare' | 'backup' | 'restore'>('');
  const backupBusy = busyPhase !== '';
  const [pendingRestore, setPendingRestore] = useState<PendingRestore | null>(null);
  // 雙向守門(2026-12-12):備份方向比對出風險才跳確認(沒風險就直接備份,不加無謂摩擦)
  const [pendingBackup, setPendingBackup] = useState<{ code: string; summary: LibrarySideSummary } | null>(null);
  const importRef = useRef<HTMLInputElement>(null);

  const isMessageTab = store.libraryMainTab === 'message';
  const isDraftTab = store.libraryMainTab === 'draft';
  const categories = isMessageTab ? LIBRARY_CATEGORIES : COPY_CATEGORIES;
  const category = isMessageTab ? store.libraryCategory : store.copyCategory;
  const setCategory = isMessageTab ? store.setLibraryCategory : store.setCopyCategory;
  const search = isMessageTab ? store.librarySearch : store.copySearch;
  const setSearch = isMessageTab ? store.setLibrarySearch : store.setCopySearch;
  const filtered = sortTemplates(
    filterTemplates(isMessageTab ? store.templates : store.copyTemplates, category, search),
    sortBy,
  );

  /** 套用:先組出「依勾選平台 + 變體」的插入文字,含變數先填值。 */
  const runApply = (tpl: Template) => {
    const selected = PLATFORM_LIST.filter((p) => store.draftPlatforms[p.key]).map((p) => p.key);
    const text = buildTemplateInsertText(tpl, selected);
    if (extractVariables(text).length > 0) {
      setApplyFill({ tpl, text });
      return;
    }
    store.applyTemplateToDraft(tpl);
  };

  /** 複製:有平台變體先選版本;含變數先填值。 */
  const startCopy = (tpl: Template) => {
    if (variantKeys(tpl).length > 0) {
      setCopyChoice({ tpl });
      return;
    }
    continueCopy(tpl, 'generic');
  };

  const continueCopy = (tpl: Template, choice: PlatformKey | 'generic') => {
    const text = templateCopyText(tpl, choice);
    if (extractVariables(text).length > 0) {
      setCopyFill({ tpl, choice, text });
      return;
    }
    void store.copyTemplate(tpl, {}, choice);
  };

  const openNewModal = () => {
    setEditing(null);
    setNewTitle('');
    setNewText('');
    setNewVariants({});
    setActiveVariant('fb');
    setShowNewModal(true);
  };

  const openEditModal = (tpl: Template) => {
    setEditing(tpl);
    setNewTitle(tpl.title);
    setNewText(tpl.text);
    setNewVariants({ ...(tpl.platformVariants ?? {}) });
    setActiveVariant(variantKeys(tpl)[0] ?? 'fb');
    setShowNewModal(true);
  };

  const saveNewTemplate = () => {
    if (!newTitle.trim()) {
      store.showToast('請輸入標題');
      return;
    }
    if (editing) {
      store.updateTemplate(editing.id, {
        title: newTitle,
        text: newText,
        platformVariants: newVariants,
      });
    } else {
      store.addTemplate(newTitle, newText, newVariants);
    }
    setShowNewModal(false);
  };

  /**
   * 備份(本機 → 備份):**先比對**再寫。被覆蓋的那一側(雲端)較新/較多時跳確認 Modal;
   * 比不出風險(雲端還沒有備份、或讀不回來)就照常備份——不拿無謂的確認擋住正常路徑。
   */
  const runBackup = async (code: string) => {
    setBusyPhase('compare');
    const pre = await store.backupPreflight(code);
    if (pre.kind === 'ok' && overwriteRisk(store.librarySummary, pre.summary).risky) {
      setBusyPhase('');
      setPendingBackup({ code, summary: pre.summary });
      return;
    }
    setBusyPhase('backup');
    await store.backupLibraryToCloud(code);
    setBusyPhase('');
  };

  /** 還原(備份 → 本機):抓取解密後開確認 Modal(本機較新時 Modal 內會警告)。 */
  const runRestore = async (code: string) => {
    setBusyPhase('restore');
    const r = await store.restoreLibraryPrepare(code);
    setBusyPhase('');
    if (r.ok) {
      setPendingRestore(r);
    } else {
      store.showToast(RESTORE_FAIL_COPY[r.code] ?? LIBRARY_BACKUP_COPY.failToast);
    }
  };

  /** 離線 JSON 檔還原:驗證後走同一個確認 Modal(restoreLibraryApply 不分來源)。 */
  const runImport = async (file: File) => {
    const r = await store.importLibraryBackupFile(file);
    if (r.ok) {
      setPendingRestore(r);
    } else {
      store.showToast(
        r.code === 'bad_payload' ? LIBRARY_BACKUP_COPY.importBadToast : LIBRARY_BACKUP_COPY.importFailToast,
      );
    }
  };

  /** 覆蓋警告區塊:keep=會保留的那一側,overwrite=會被覆蓋的那一側;沒風險回 null。 */
  const renderOverwriteWarning = (
    keep: LibrarySideSummary,
    overwrite: LibrarySideSummary,
    sideLabel: string,
  ) => {
    const risk = overwriteRisk(keep, overwrite);
    if (!risk.risky) return null;
    return (
      <div
        style={{
          border: '1px solid var(--error)',
          borderRadius: 9,
          padding: '8px 12px',
          marginBottom: 14,
          color: 'var(--error)',
        }}
      >
        <div className="t-sub" style={{ fontWeight: 'var(--weight-bold)', marginBottom: 2 }}>
          {LIBRARY_BACKUP_COPY.overwriteWarnTitle}
        </div>
        <div className="t-sub" style={{ lineHeight: 'var(--leading-normal)' }}>
          {LIBRARY_BACKUP_COPY.overwriteWarnBody(
            sideLabel,
            risk,
            overwrite.diaryNewest,
            keep.diaryNewest,
          )}
        </div>
      </div>
    );
  };

  /** 草稿管理(IA Phase 2):依更新時間排序展示;複製走剪貼簿(同範本複製的容錯)。 */
  const sortedDrafts = [...store.drafts].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const copyDraftDoc = (doc: DraftDoc) => {
    void navigator.clipboard.writeText(doc.text).then(
      () => store.showToast('已複製到剪貼簿'),
      () => store.showToast(LIBRARY_COPY.copyFailToast),
    );
  };

  return (
    <div>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-end',
          marginBottom: 16,
        }}
      >
        <div>
          <div className="t-page-title" style={{ marginBottom: 4 }}>
            文庫 Library
          </div>
          <div className="t-page-desc">
            可套用草稿的常用內容與保存的編輯成果,分為訊息管理、文案管理與草稿管理;Cloudflare worker 備份也在此頁設定
          </div>
        </div>
        {!isDraftTab && (
          <button className="btn btn-primary" onClick={openNewModal}>
            + 新增內容
          </button>
        )}
      </div>

      <FamilyCard store={store} />

      {store.backendEnabled && (
        <div className="card" style={{ padding: 16, marginBottom: 20 }}>
          <div className="t-sec-title" style={{ marginBottom: 4 }}>
            {LIBRARY_BACKUP_COPY.cardTitle}
            {store.librarySyncCode ? ` · ${LIBRARY_BACKUP_COPY.autoSyncOn}` : ''}
          </div>
          <div className="t-meta" style={{ marginBottom: 12 }}>
            {store.librarySyncCode ? LIBRARY_BACKUP_COPY.autoSyncHint : LIBRARY_BACKUP_COPY.cardDesc}
          </div>

          {store.libraryCloudNewer !== null && (
            <div
              style={{
                border: '1px solid var(--brand)',
                background: 'var(--pill-brand-bg)',
                borderRadius: 9,
                padding: '8px 12px',
                marginBottom: 12,
                display: 'flex',
                gap: 8,
                flexWrap: 'wrap',
                alignItems: 'center',
              }}
            >
              <span
                className="t-sub"
                style={{ color: 'var(--brand)', fontWeight: 'var(--weight-bold)' }}
              >
                {LIBRARY_BACKUP_COPY.cloudNewerHint(
                  new Date(store.libraryCloudNewer).toLocaleString('zh-TW'),
                )}
              </span>
              <button
                className="btn btn-outline"
                style={{ borderRadius: 8, marginLeft: 'auto' }}
                disabled={backupBusy}
                onClick={() => void runRestore(store.librarySyncCode)}
              >
                {LIBRARY_BACKUP_COPY.restoreButton}
              </button>
              {/* 衝突二選一的「以此機覆蓋備份」也走 runBackup(2026-12-12):這一側正是
                  雲端較新、按下就蓋掉的情形,要讓它跟一般備份一樣先比對再確認。
                  取消的話 newerAt 維持設定中 → 自動上傳繼續暫停(防舊蓋新)。 */}
              <button
                className="btn btn-ghost"
                style={{ borderRadius: 8 }}
                disabled={backupBusy}
                onClick={() => void runBackup(store.librarySyncCode)}
              >
                {LIBRARY_BACKUP_COPY.keepLocalButton}
              </button>
            </div>
          )}

          {store.librarySyncCode ? (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <span className="t-meta">
                {store.librarySavedAt
                  ? LIBRARY_BACKUP_COPY.lastSyncedLabel(
                      new Date(store.librarySavedAt).toLocaleString('zh-TW'),
                    )
                  : LIBRARY_BACKUP_COPY.neverSynced}
              </span>
              <div style={{ display: 'flex', gap: 8, marginLeft: 'auto' }}>
                <button
                  className="btn btn-outline"
                  style={{ borderRadius: 9 }}
                  disabled={backupBusy}
                  onClick={() => void runBackup(store.librarySyncCode)}
                >
                  {busyPhase === 'compare'
                    ? LIBRARY_BACKUP_COPY.comparingLabel
                    : busyPhase === 'backup'
                      ? LIBRARY_BACKUP_COPY.backingUpLabel
                      : LIBRARY_BACKUP_COPY.backupNowButton}
                </button>
                <button
                  className="btn btn-outline"
                  style={{ borderRadius: 9 }}
                  disabled={backupBusy}
                  onClick={() => void runRestore(store.librarySyncCode)}
                >
                  {busyPhase === 'restore'
                    ? LIBRARY_BACKUP_COPY.restoringLabel
                    : LIBRARY_BACKUP_COPY.restoreButton}
                </button>
                <button
                  className="btn btn-ghost"
                  style={{ borderRadius: 9 }}
                  onClick={store.disableAutoSync}
                >
                  {LIBRARY_BACKUP_COPY.disableButton}
                </button>
              </div>
            </div>
          ) : (
            <>
              {/* 未啟用時的明確警告(2026-12-12):原本只有中性說明,看不出「沒有任何副本」。 */}
              <div
                className="t-sub"
                style={{
                  border: '1px solid var(--error)',
                  borderRadius: 9,
                  padding: '8px 12px',
                  marginBottom: 12,
                  color: 'var(--error)',
                  lineHeight: 'var(--leading-normal)',
                }}
              >
                {LIBRARY_BACKUP_COPY.notEnabledWarning}
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <input
                  className="text-input"
                  type="password"
                  value={syncCode}
                  onChange={(e) => setSyncCode(e.target.value)}
                  placeholder={LIBRARY_BACKUP_COPY.codePlaceholder}
                  aria-label={LIBRARY_BACKUP_COPY.codeLabel}
                  style={{ flex: 1, minWidth: 220, borderRadius: 9, padding: '8px 12px' }}
                />
                <button
                  className="btn btn-outline"
                  style={{ borderRadius: 9 }}
                  disabled={backupBusy}
                  onClick={() => void runBackup(syncCode)}
                >
                  {busyPhase === 'compare'
                    ? LIBRARY_BACKUP_COPY.comparingLabel
                    : busyPhase === 'backup'
                      ? LIBRARY_BACKUP_COPY.backingUpLabel
                      : LIBRARY_BACKUP_COPY.backupButton}
                </button>
                <button
                  className="btn btn-outline"
                  style={{ borderRadius: 9 }}
                  disabled={backupBusy}
                  onClick={() => void runRestore(syncCode)}
                >
                  {busyPhase === 'restore'
                    ? LIBRARY_BACKUP_COPY.restoringLabel
                    : LIBRARY_BACKUP_COPY.restoreButton}
                </button>
              </div>
            </>
          )}

          {/* 韌性(2026-12-12):快照只有一份 → 離線 JSON 副本;瀏覽器會在空間不足時
              自動清理 → 要求持久化。兩者都零後端、不經網路。 */}
          <div className="t-note" style={{ marginTop: 12, lineHeight: 'var(--leading-normal)' }}>
            {LIBRARY_BACKUP_COPY.noHistoryNote}
          </div>
          <div
            style={{
              display: 'flex',
              gap: 8,
              flexWrap: 'wrap',
              alignItems: 'center',
              marginTop: 8,
              paddingTop: 12,
              borderTop: '1px solid var(--line)',
            }}
          >
            <button
              className="btn btn-outline"
              style={{ borderRadius: 9 }}
              onClick={store.downloadLibraryBackup}
            >
              {LIBRARY_BACKUP_COPY.downloadButton}
            </button>
            <button
              className="btn btn-ghost"
              style={{ borderRadius: 9 }}
              onClick={() => importRef.current?.click()}
            >
              {LIBRARY_BACKUP_COPY.importButton}
            </button>
            <input
              ref={importRef}
              type="file"
              accept="application/json,.json"
              style={{ display: 'none' }}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = ''; // 同一個檔案再選一次也要能觸發
                if (file) void runImport(file);
              }}
            />
            {!store.storagePersisted && (
              <button
                className="btn btn-ghost"
                style={{ borderRadius: 9, marginLeft: 'auto' }}
                onClick={() => void store.requestStoragePersist()}
              >
                {LIBRARY_BACKUP_COPY.persistButton}
              </button>
            )}
          </div>
          <div className="t-note" style={{ marginTop: 8, lineHeight: 'var(--leading-normal)' }}>
            {LIBRARY_BACKUP_COPY.downloadNote}
          </div>
          <div className="t-note" style={{ marginTop: 4, lineHeight: 'var(--leading-normal)' }}>
            {LIBRARY_BACKUP_COPY.persistTitle}:
            {store.storagePersisted ? LIBRARY_BACKUP_COPY.persistOn : LIBRARY_BACKUP_COPY.persistOff}
            ——{LIBRARY_BACKUP_COPY.persistNote}
          </div>
        </div>
      )}

      <div style={{ display: 'flex', gap: 8, marginBottom: 20 }}>
        {MAIN_TABS.map((tab) => {
          const active = store.libraryMainTab === tab.key;
          return (
            <button
              key={tab.key}
              onClick={() => store.setLibraryMainTab(tab.key)}
              className="t-body"
              style={{
                padding: '9px 18px',
                borderRadius: 10,
                fontWeight: 'var(--weight-bold)',
                background: active ? 'var(--brand-fill)' : 'var(--card)',
                color: active ? 'var(--on-brand-fill)' : 'var(--text-sub)',
                border: `1px solid ${active ? 'var(--brand)' : 'var(--border-3)'}`,
              }}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {!isDraftTab && (
      <div className="library-layout" style={{ display: 'flex', gap: 20, alignItems: 'flex-start' }}>
        <div className="library-cats">
          {categories.map((cat) => {
            const active = category === cat;
            return (
              <button
                key={cat}
                onClick={() => setCategory(cat)}
                className="t-body"
                style={{
                  textAlign: 'left',
                  padding: '10px 12px',
                  borderRadius: 9,
                  fontWeight: active ? 'var(--weight-bold)' : 'var(--weight-medium)',
                  color: active ? 'var(--brand)' : 'var(--text-sub)',
                  background: active ? 'var(--pill-brand-bg)' : 'transparent',
                }}
              >
                {cat}
              </button>
            );
          })}
        </div>

        <div style={{ flex: 1 }}>
          <div className="t-sub" style={{ marginBottom: 10 }}>
            {isMessageTab
              ? '訊息管理:可直接套用到編發器的通用文字片段(問候、感謝、常見問答等)'
              : '文案管理:針對社群發文設計的完整貼文草稿範本'}
          </div>
          <input
            className="text-input"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={isMessageTab ? '搜尋內容標題或文字…' : '搜尋文案標題或內容…'}
            style={{ maxWidth: 360, borderRadius: 10, padding: '10px 14px', marginBottom: 12 }}
          />

          <div style={{ display: 'flex', gap: 6, marginBottom: 16, alignItems: 'center' }}>
            <span className="t-meta" style={{ marginRight: 2 }}>
              排序
            </span>
            {SORT_OPTIONS.map((opt) => {
              const active = sortBy === opt.key;
              return (
                <button
                  key={opt.key}
                  onClick={() => setSortBy(opt.key)}
                  className="t-meta"
                  style={{
                    padding: '5px 10px',
                    borderRadius: 8,
                    fontWeight: 'var(--weight-semibold)',
                    background: active ? 'var(--pill-brand-bg)' : 'var(--card)',
                    color: active ? 'var(--brand)' : 'var(--text-faint)',
                    border: `1px solid ${active ? 'var(--brand)' : 'var(--border-3)'}`,
                  }}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
            {filtered.map((tpl) => (
              <div key={tpl.id} className="card" style={{ borderRadius: 14, padding: 16 }}>
                <div style={{ display: 'flex', gap: 6, marginBottom: 8, alignItems: 'center' }}>
                  <span className="pill pill-brand">{tpl.category}</span>
                  {variantKeys(tpl).length > 0 && (
                    <span className="pill pill-brand" title={variantKeys(tpl)
                      .map((k) => PLATFORM_META[k].label)
                      .join('、')}>
                      {LIBRARY_COPY.hasVariantBadge}
                    </span>
                  )}
                </div>
                <div
                  className="t-item-title"
                  style={{ fontWeight: 'var(--weight-bold)', marginBottom: 6 }}
                >
                  {tpl.title}
                </div>
                <div
                  className="t-sub"
                  style={{
                    lineHeight: 'var(--leading-normal)',
                    marginBottom: 8,
                    whiteSpace: 'pre-line',
                  }}
                >
                  {tpl.text}
                </div>
                {tpl.appliedCount ? (
                  <div className="t-meta" style={{ marginBottom: 10 }}>
                    {LIBRARY_COPY.usedCount(tpl.appliedCount)}
                    {tpl.lastAppliedAt
                      ? ' · ' +
                        LIBRARY_COPY.lastUsedAt(shortDateLabel(new Date(tpl.lastAppliedAt)))
                      : ''}
                  </div>
                ) : null}
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    onClick={() => runApply(tpl)}
                    style={{
                      flex: 1,
                      textAlign: 'center',
                      padding: 8,
                      borderRadius: 8,
                      background: 'var(--brand-fill)',
                      color: 'var(--on-brand-fill)',
                      fontSize: 'var(--text-sm)',
                      fontWeight: 'var(--weight-bold)',
                    }}
                  >
                    套用編發器
                  </button>
                  <button
                    onClick={() => openEditModal(tpl)}
                    style={{
                      padding: '8px 12px',
                      borderRadius: 8,
                      background: 'var(--bg)',
                      color: 'var(--brand)',
                      fontSize: 'var(--text-sm)',
                      fontWeight: 'var(--weight-bold)',
                    }}
                  >
                    編輯
                  </button>
                  <button
                    onClick={() => startCopy(tpl)}
                    style={{
                      padding: '8px 12px',
                      borderRadius: 8,
                      background: 'var(--bg)',
                      color: 'var(--brand)',
                      fontSize: 'var(--text-sm)',
                      fontWeight: 'var(--weight-bold)',
                    }}
                  >
                    複製
                  </button>
                  {/* U3 交接:送通用版文字(平台變體是本庫概念,對方只要說明文案) */}
                  <button
                    onClick={() => store.sendToMediaMessage(tpl.text)}
                    title={FAMILY_COPY.sendTitle}
                    style={{
                      padding: '8px 12px',
                      borderRadius: 8,
                      background: 'var(--bg)',
                      color: 'var(--brand)',
                      fontSize: 'var(--text-sm)',
                      fontWeight: 'var(--weight-bold)',
                    }}
                  >
                    {FAMILY_COPY.sendButton}
                  </button>
                  <button
                    onClick={() => store.deleteTemplate(tpl.id)}
                    style={{
                      padding: '8px 12px',
                      borderRadius: 8,
                      background: 'var(--bg)',
                      color: 'var(--error)',
                      fontSize: 'var(--text-sm)',
                      fontWeight: 'var(--weight-bold)',
                    }}
                  >
                    刪除
                  </button>
                </div>
              </div>
            ))}
          </div>
          {filtered.length === 0 && (
            <div
              className="t-sub"
              style={{ padding: '32px 0', textAlign: 'center', color: 'var(--text-faint)' }}
            >
              沒有符合條件的內容
            </div>
          )}
        </div>
      </div>
      )}

      {isDraftTab && (
        <div>
          <div className="t-sub" style={{ marginBottom: 14 }}>
            {DRAFT_LIBRARY_COPY.subtitle}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
            {sortedDrafts.map((doc) => (
              <div key={doc.id} className="card" style={{ borderRadius: 14, padding: 16 }}>
                <div style={{ display: 'flex', gap: 6, marginBottom: 8, alignItems: 'center' }}>
                  <span className="pill pill-brand">{DRAFT_LIBRARY_COPY.kindBadge[doc.kind]}</span>
                </div>
                <div
                  className="t-item-title"
                  style={{ fontWeight: 'var(--weight-bold)', marginBottom: 6 }}
                >
                  {doc.title || '未命名草稿'}
                </div>
                <div
                  className="t-sub"
                  style={{
                    lineHeight: 'var(--leading-normal)',
                    marginBottom: 8,
                    whiteSpace: 'pre-line',
                  }}
                >
                  {doc.text}
                </div>
                <div className="t-meta t-num" style={{ marginBottom: 10 }}>
                  更新 {shortDateLabel(new Date(doc.updatedAt))}
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    onClick={() => store.openDraftDoc(doc.id)}
                    style={{
                      flex: 1,
                      textAlign: 'center',
                      padding: 8,
                      borderRadius: 8,
                      background: 'var(--brand-fill)',
                      color: 'var(--on-brand-fill)',
                      fontSize: 'var(--text-sm)',
                      fontWeight: 'var(--weight-bold)',
                    }}
                  >
                    {DRAFT_LIBRARY_COPY.openToEditor}
                  </button>
                  <button
                    onClick={() => copyDraftDoc(doc)}
                    style={{
                      padding: '8px 12px',
                      borderRadius: 8,
                      background: 'var(--bg)',
                      color: 'var(--brand)',
                      fontSize: 'var(--text-sm)',
                      fontWeight: 'var(--weight-bold)',
                    }}
                  >
                    {DRAFT_LIBRARY_COPY.copyButton}
                  </button>
                  <button
                    onClick={() => store.sendToMediaMessage(doc.text)}
                    title={FAMILY_COPY.sendTitle}
                    style={{
                      padding: '8px 12px',
                      borderRadius: 8,
                      background: 'var(--bg)',
                      color: 'var(--brand)',
                      fontSize: 'var(--text-sm)',
                      fontWeight: 'var(--weight-bold)',
                    }}
                  >
                    {FAMILY_COPY.sendButton}
                  </button>
                  <button
                    onClick={() => store.deleteDraftDoc(doc.id)}
                    style={{
                      padding: '8px 12px',
                      borderRadius: 8,
                      background: 'var(--bg)',
                      color: 'var(--error)',
                      fontSize: 'var(--text-sm)',
                      fontWeight: 'var(--weight-bold)',
                    }}
                  >
                    {DRAFT_LIBRARY_COPY.deleteButton}
                  </button>
                </div>
              </div>
            ))}
          </div>
          {sortedDrafts.length === 0 && (
            <div className="card" style={{ padding: 48, textAlign: 'center' }}>
              <div className="t-card-title" style={{ marginBottom: 6 }}>
                {DRAFT_LIBRARY_COPY.emptyTitle}
              </div>
              <div className="t-page-desc">{DRAFT_LIBRARY_COPY.emptyDesc}</div>
            </div>
          )}
        </div>
      )}

      {showNewModal && (
        <Modal
          onClose={() => setShowNewModal(false)}
          width={440}
          label={editing ? '編輯內容' : '新增內容'}
        >
          <div className="t-card-title" style={{ marginBottom: 16 }}>
            {editing ? '編輯內容' : '新增內容'}
          </div>
          <div className="field-label">標題</div>
          <input
            className="text-input"
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            placeholder="例如:感謝訂閱電子報"
            style={{ marginBottom: 14 }}
          />
          <div className="field-label">內容</div>
          <textarea
            className="text-input"
            value={newText}
            onChange={(e) => setNewText(e.target.value)}
            placeholder="輸入範本內容…"
            style={{
              minHeight: 100,
              lineHeight: 'var(--leading-normal)',
              marginBottom: 14,
              resize: 'vertical',
            }}
          />

          <div className="field-label">{LIBRARY_COPY.variantSectionLabel}</div>
          <div className="t-meta" style={{ marginBottom: 8 }}>
            {LIBRARY_COPY.variantSectionHint}
          </div>
          <div style={{ display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap' }}>
            {PLATFORM_LIST.map((p) => {
              const active = activeVariant === p.key;
              const has = !!(newVariants[p.key] ?? '').trim();
              return (
                <button
                  key={p.key}
                  onClick={() => setActiveVariant(p.key)}
                  className="t-meta"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: '6px 10px',
                    borderRadius: 8,
                    fontWeight: 'var(--weight-semibold)',
                    background: active ? 'var(--pill-brand-bg)' : 'var(--card)',
                    color: active ? 'var(--brand)' : 'var(--text-faint)',
                    border: `1px solid ${active ? 'var(--brand)' : 'var(--border-3)'}`,
                  }}
                >
                  <span
                    style={{
                      width: 16,
                      height: 16,
                      borderRadius: 4,
                      background: p.color,
                      color: '#fff',
                      fontSize: 'var(--text-micro)',
                      fontWeight: 'var(--weight-bold)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    {p.badge}
                  </span>
                  {p.label}
                  {has && <span style={{ color: 'var(--brand)' }}>●</span>}
                </button>
              );
            })}
          </div>
          <textarea
            className="text-input"
            value={newVariants[activeVariant] ?? ''}
            onChange={(e) =>
              setNewVariants((v) => ({ ...v, [activeVariant]: e.target.value }))
            }
            placeholder={`${PLATFORM_META[activeVariant].label} 的專屬版本(留空 = 使用通用內容)…`}
            aria-label={`${PLATFORM_META[activeVariant].label} 版本`}
            style={{
              minHeight: 72,
              lineHeight: 'var(--leading-normal)',
              marginBottom: 8,
              resize: 'vertical',
            }}
          />
          {(newVariants[activeVariant] ?? '').trim() && (
            <button
              onClick={() => setNewVariants((v) => ({ ...v, [activeVariant]: '' }))}
              className="t-meta"
              style={{
                fontWeight: 'var(--weight-semibold)',
                color: 'var(--error)',
                marginBottom: 16,
                padding: '2px 4px',
              }}
            >
              {LIBRARY_COPY.variantClear}
            </button>
          )}

          <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
            <button className="btn btn-ghost" style={{ borderRadius: 9 }} onClick={() => setShowNewModal(false)}>
              取消
            </button>
            <button className="btn btn-primary" style={{ borderRadius: 9 }} onClick={saveNewTemplate}>
              {editing ? '儲存變更' : '儲存範本'}
            </button>
          </div>
        </Modal>
      )}

      {applyFill && (
        <VariableFillModal
          text={applyFill.text}
          onClose={() => setApplyFill(null)}
          onApply={(values) => {
            const { tpl } = applyFill;
            setApplyFill(null);
            store.applyTemplateToDraft(tpl, values);
          }}
        />
      )}

      {copyChoice && (
        <Modal
          onClose={() => setCopyChoice(null)}
          width={360}
          label={LIBRARY_COPY.copyVariantTitle}
        >
          <div className="t-card-title" style={{ marginBottom: 14 }}>
            {LIBRARY_COPY.copyVariantTitle}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <button
              className="btn btn-outline"
              style={{ borderRadius: 9 }}
              onClick={() => {
                const { tpl } = copyChoice;
                setCopyChoice(null);
                continueCopy(tpl, 'generic');
              }}
            >
              {LIBRARY_COPY.variantPickerGeneric}
            </button>
            {variantKeys(copyChoice.tpl).map((k) => (
              <button
                key={k}
                className="btn btn-outline"
                style={{ borderRadius: 9 }}
                onClick={() => {
                  const { tpl } = copyChoice;
                  setCopyChoice(null);
                  continueCopy(tpl, k);
                }}
              >
                {LIBRARY_COPY.variantPicker(PLATFORM_META[k].label)}
              </button>
            ))}
          </div>
        </Modal>
      )}

      {copyFill && (
        <VariableFillModal
          text={copyFill.text}
          confirmLabel={LIBRARY_COPY.fillCopy}
          onClose={() => setCopyFill(null)}
          onApply={(values) => {
            const { tpl, choice } = copyFill;
            setCopyFill(null);
            void store.copyTemplate(tpl, values, choice);
          }}
        />
      )}

      {pendingRestore !== null && (
        <Modal
          onClose={() => setPendingRestore(null)}
          width={420}
          label={LIBRARY_BACKUP_COPY.confirmTitle}
        >
          <div className="t-card-title" style={{ marginBottom: 14 }}>
            {LIBRARY_BACKUP_COPY.confirmTitle}
          </div>
          <div
            className="t-sub"
            style={{
              color: 'var(--text-sub)',
              lineHeight: 'var(--leading-normal)',
              marginBottom: 18,
            }}
          >
            {LIBRARY_BACKUP_COPY.confirmDesc(
              new Date(pendingRestore.savedAt).toLocaleString('zh-TW'),
              pendingRestore.diaryCount,
              pendingRestore.noteCount,
              pendingRestore.hasPipeline,
            )}
          </div>
          {/* 還原=備份蓋掉本機 → 會被覆蓋的那一側是本機(2026-12-12)。 */}
          {renderOverwriteWarning(
            pendingRestore.summary,
            store.librarySummary,
            LIBRARY_BACKUP_COPY.sideLocal,
          )}
          <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
            <button
              className="btn btn-ghost"
              style={{ borderRadius: 9 }}
              onClick={() => setPendingRestore(null)}
            >
              取消
            </button>
            <button
              className="btn btn-primary"
              style={{ borderRadius: 9 }}
              onClick={() => {
                if (store.restoreLibraryApply()) setPendingRestore(null);
              }}
            >
              {LIBRARY_BACKUP_COPY.confirmApply}
            </button>
          </div>
        </Modal>
      )}

      {/* 備份方向的確認 Modal(2026-12-12):只在比對出風險時才會被設起來。 */}
      {pendingBackup !== null && (
        <Modal
          onClose={() => setPendingBackup(null)}
          width={420}
          label={LIBRARY_BACKUP_COPY.confirmBackupTitle}
        >
          <div className="t-card-title" style={{ marginBottom: 14 }}>
            {LIBRARY_BACKUP_COPY.confirmBackupTitle}
          </div>
          <div
            className="t-sub"
            style={{
              color: 'var(--text-sub)',
              lineHeight: 'var(--leading-normal)',
              marginBottom: 18,
            }}
          >
            {LIBRARY_BACKUP_COPY.confirmBackupDesc(
              new Date(pendingBackup.summary.savedAt).toLocaleString('zh-TW'),
            )}
          </div>
          {/* 備份=本機蓋掉備份端 → 會被覆蓋的那一側是備份端。 */}
          {renderOverwriteWarning(
            store.librarySummary,
            pendingBackup.summary,
            LIBRARY_BACKUP_COPY.sideCloud,
          )}
          <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
            <button
              className="btn btn-ghost"
              style={{ borderRadius: 9 }}
              onClick={() => setPendingBackup(null)}
            >
              取消
            </button>
            <button
              className="btn btn-primary"
              style={{ borderRadius: 9 }}
              onClick={async () => {
                const code = pendingBackup.code;
                setPendingBackup(null);
                setBusyPhase('backup');
                await store.backupLibraryToCloud(code);
                setBusyPhase('');
              }}
            >
              {LIBRARY_BACKUP_COPY.confirmBackupApply}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
