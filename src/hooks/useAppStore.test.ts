// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** 草稿管理測試前種入空 drafts:隔離「全新使用者預設範本」行為,聚焦被測邏輯。 */
function seedEmptyDrafts(): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ drafts: [] }));
}

import { useAppStore } from './useAppStore';
import { generatePlatformVariants, suggestHashtagsFor } from '../services/gemini/variants';
import { generateJournalPost, rewriteWithGemini } from '../services/gemini/rewrite';
import {
  addPoolItems,
  checkThreadsStatus,
  libraryLoad,
  librarySave,
  listPool,
  listThreadsQueue,
  savePostingRule,
  scheduleThreadsPost,
} from '../services/backend/client';
import { encryptLibraryBlob } from '../services/library/crypto';
import { buildLibraryPayload } from '../services/library/payload';
import { buildNoteMarkdown, noteFileName } from '../services/notes/vaultMarkdown';
import { buildNewVaultNote } from '../services/diary/vaultMarkdown';
import { tomorrowISO } from '../utils/pipeline';
import { toISODate } from '../utils/date';
import { FAMILY_COPY, STORAGE_COPY } from '../constants';
import { HANDOFF_KEY, scheduleFeedKey } from '../services/family/config';
import { parseHandoff } from '../services/family/handoff';

// 第四期(Gemini 產出)僅 mock 服務層;BYOK 分流與 UI 狀態走真實 store 邏輯
vi.mock('../services/gemini/variants', () => ({
  generatePlatformVariants: vi.fn(),
  suggestHashtagsFor: vi.fn(),
}));

// 「停止」測試:僅 mock 語氣改寫入口(abort 由 signal 驅動),其餘(key 存取等)走真實模組
vi.mock('../services/gemini/rewrite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/gemini/rewrite')>();
  return { ...actual, rewriteWithGemini: vi.fn(), generateJournalPost: vi.fn() };
});

// 文庫雲端備份(方案 A):client 傳輸層 mock,加密/payload 走真實模組;
// 二期測試需要 BACKEND_ENABLED=true(啟動比對/自動同步閘門),故 mock config,
// 並 stub 兩個狀態查詢避免 hooks 掛載時真的發請求。
vi.mock('../services/backend/config', () => ({
  BACKEND_API_BASE: 'https://worker.test',
  BACKEND_ENABLED: true,
}));

vi.mock('../services/backend/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/backend/client')>();
  return {
    ...actual,
    librarySave: vi.fn(),
    libraryLoad: vi.fn(),
    checkThreadsStatus: vi.fn(async () => ({ ok: true, data: { connected: false } })),
    disconnectThreads: vi.fn(async () => ({ ok: true, data: { ok: true } })),
    checkFacebookStatus: vi.fn(async () => ({ ok: true, data: { connected: false, pageName: null, mode: 'oauth' } })),
    disconnectFacebook: vi.fn(async () => ({ ok: true, data: { ok: true } })),
    // LinkedIn(2026-10-07 新增的第三平台)當初漏了 stub:未 mock 時 useLinkedInProxy
    // 會真的發請求,回應在 jsdom 環境拆掉之後才 resolve → setState 撞上已不存在的
    // window,整個 run 以 unhandled rejection 失敗(測試本身全綠,只有 Errors: 1)。
    // 本機不一定重現、CI 穩定重現——新增平台 hook 時必須同步補這裡。
    checkLinkedInStatus: vi.fn(async () => ({ ok: true, data: { connected: false, memberName: null } })),
    disconnectLinkedIn: vi.fn(async () => ({ ok: true, data: { ok: true } })),
    // 互動唯讀代讀是「按下才讀」,目前不會在掛載時發請求;仍先 stub 住,
    // 以免日後改成自動讀時重演上面那次只在 CI 現形的紅燈
    fetchThreadsInteractions: vi.fn(async () => ({ ok: true, data: { items: [], scanned: 0 } })),
    fetchThreadsQuota: vi.fn(async () => ({
      ok: true,
      data: { usage: 0, total: 250, durationSec: 86400, remaining: 250 },
    })),
    // 管線 A 測試(2026-11-25)需要 Threads 佇列讀寫;未 stub 會真的 fetch worker.test
    listThreadsQueue: vi.fn(async () => ({ ok: true, data: { items: [] } })),
    scheduleThreadsPost: vi.fn(async () => ({ ok: true, data: { itemId: 'q-test' } })),
    // 無人值守(架構 2 / P4,2026-12-08):useCloudPipeline **掛載時**就讀規則與池,
    // 不 stub 就是上面 LinkedIn 那次紅燈的完全重演(真的 fetch → 回應在 jsdom 拆掉後才
    // resolve → setState 撞上已不存在的 window)。
    getPostingRule: vi.fn(async () => ({ ok: true, data: { rule: null } })),
    savePostingRule: vi.fn(async () => ({
      ok: true,
      data: {
        rule: {
          enabled: true,
          platform: 'threads',
          time: '09:00',
          tzOffsetMinutes: -480,
          startDate: '2026-12-08',
        },
      },
    })),
    listPool: vi.fn(async () => ({ ok: true, data: { items: [], size: 0, limit: 120 } })),
    addPoolItems: vi.fn(async () => ({ ok: true, data: { added: 0, size: 0, limit: 120 } })),
    removePoolItems: vi.fn(async () => ({ ok: true, data: { removed: 0, size: 0 } })),
  };
});

// 測試環境未設 VITE_GMAIL_CLIENT_ID → Gmail 為 disabled(示範模式),不需 mock Google 服務

const STORAGE_KEY = 'text-message:v2';

function readStore(): Record<string, unknown> {
  return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Record<string, unknown>;
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
});

// vitest 未開 globals → RTL 不會自動 cleanup:hook 跨測試存活會讓自動同步的
// 背景計時器洩漏到後續測試(二期實測踩到),逐測試卸載
afterEach(() => {
  cleanup();
});

describe('useAppStore:文管庫範本', () => {
  it('addTemplate 依當前分頁寫入對應資料集並持久化', () => {
    const { result } = renderHook(() => useAppStore());
    const before = result.current.templates.length;

    act(() => {
      result.current.addTemplate('測試範本', '內容');
    });
    expect(result.current.templates.length).toBe(before + 1);
    expect(readStore().templates).toEqual(result.current.templates);

    act(() => {
      result.current.setLibraryMainTab('copy');
    });
    act(() => {
      result.current.addTemplate('測試文案', '內容');
    });
    expect(
      (result.current.copyTemplates.find((t) => t.title === '測試文案') as { text: string }).text,
    ).toBe('內容');
  });

  it('updateTemplate 更新標題內容(分類不變),deleteTemplate 移除', () => {
    const { result } = renderHook(() => useAppStore());
    const target = result.current.templates[0];

    act(() => {
      result.current.updateTemplate(target.id, { title: '改標題', text: '改內容' });
    });
    const updated = result.current.templates.find((t) => t.id === target.id);
    expect(updated?.title).toBe('改標題');
    expect(updated?.text).toBe('改內容');
    expect(updated?.category).toBe(target.category);
    expect(readStore().templates).toEqual(result.current.templates);

    act(() => {
      result.current.deleteTemplate(target.id);
    });
    expect(result.current.templates.some((t) => t.id === target.id)).toBe(false);
    expect(readStore().templates).toEqual(result.current.templates);
  });
});

describe('useAppStore:草稿持久化', () => {
  it('草稿內容/平台選擇/來源在重新掛載後還原', () => {
    const first = renderHook(() => useAppStore());
    act(() => {
      first.result.current.startBlankDraft();
      first.result.current.setDraftText('未完成的草稿');
      first.result.current.togglePlatform('threads');
    });
    first.unmount();
    expect(readStore().draftText).toBe('未完成的草稿');

    const second = renderHook(() => useAppStore());
    expect(second.result.current.selectedMailId).toBe('blank');
    expect(second.result.current.draftText).toBe('未完成的草稿');
    expect(second.result.current.draftPlatforms).toEqual({
      fb: true,
      ig: true,
      threads: true,
      line: false,
      yt: false,
      linkedin: false,
    });
  });

  it('discardDraft 清空草稿並同步清除持久化內容', () => {
    const first = renderHook(() => useAppStore());
    act(() => {
      first.result.current.startBlankDraft();
      first.result.current.setDraftText('將被捨棄');
    });
    first.unmount();

    const second = renderHook(() => useAppStore());
    expect(second.result.current.draftText).toBe('將被捨棄');
    act(() => {
      second.result.current.discardDraft();
    });
    expect(second.result.current.selectedMailId).toBeNull();
    expect(second.result.current.draftText).toBe('');
    expect(readStore().draftText).toBe('');
    expect(readStore().draftSourceId).toBeNull();
  });

  it('舊版持久化資料(無草稿欄位)載入不爆錯,草稿為預設空值', () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ templates: [], copyTemplates: [], scheduleItems: [] }),
    );
    const { result } = renderHook(() => useAppStore());
    expect(result.current.draftText).toBe('');
    expect(result.current.selectedMailId).toBeNull();
    expect(result.current.draftPlatforms).toEqual({
      fb: true,
      ig: true,
      threads: false,
      line: false,
      yt: false,
      linkedin: false,
    });
  });
});

describe('useAppStore:其他操作', () => {
  it('無 key 時 applyTone 走規則示範(親切附加文字)', () => {
    const { result } = renderHook(() => useAppStore());
    act(() => {
      result.current.startBlankDraft();
    });
    act(() => {
      result.current.setDraftText('早安');
    });
    act(() => {
      result.current.applyTone('親切');
    });
    expect(result.current.draftText).toContain('早安');
    expect(result.current.draftText).toContain('謝謝你一直以來的陪伴');
  });

  it('stopAi(2026-10-08):中止進行中的 AI 呼叫——busy 解除、草稿不動、提示已停止', async () => {
    localStorage.setItem('text-message:gemini-key', 'k');
    vi.mocked(rewriteWithGemini).mockImplementation(
      (input: { signal?: AbortSignal }) =>
        new Promise((resolve) => {
          // 已中止的 signal 不會補發 abort 事件(applyTone 的第一個 await 可能晚於 stopAi)
          if (input.signal?.aborted) {
            resolve({ ok: false, code: 'aborted' as const });
            return;
          }
          input.signal?.addEventListener('abort', () => resolve({ ok: false, code: 'aborted' as const }));
        }) as unknown as ReturnType<typeof rewriteWithGemini>,
    );
    const { result } = renderHook(() => useAppStore());
    act(() => {
      result.current.startBlankDraft();
    });
    act(() => {
      result.current.setDraftText('原本內容');
    });
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.applyTone('親切');
    });
    expect(result.current.aiBusy).toBe(true);

    act(() => {
      result.current.stopAi();
    });
    await act(async () => {
      await pending;
    });
    expect(result.current.aiBusy).toBe(false);
    expect(result.current.draftText).toBe('原本內容');
    expect(result.current.toastMessage).toContain('已停止');
  });

  it('confirmSchedule 依已選平台建立排程(預設 fb+ig 兩筆)並持久化', () => {
    const { result } = renderHook(() => useAppStore());
    act(() => {
      result.current.startBlankDraft();
    });
    act(() => {
      result.current.setDraftText('排程來源草稿');
    });
    act(() => {
      result.current.confirmSchedule('2030-01-01', '09:30');
    });
    const items = result.current.scheduleItems.filter((i) => i.date === '2030-01-01');
    expect(items.map((i) => i.platform).sort()).toEqual(['fb', 'ig']);
    expect(result.current.activeTab).toBe('schedule');
    expect(readStore().scheduleItems).toEqual(result.current.scheduleItems);
  });
});

describe('useAppStore:排程狀態流轉與發佈記錄', () => {
  it('confirmSchedule 建立的排程附帶貼文全文,addManualSchedule 可帶內容', () => {
    const { result } = renderHook(() => useAppStore());
    act(() => {
      result.current.startBlankDraft();
    });
    act(() => {
      result.current.setDraftText('第一行標題\n第二行內容');
    });
    act(() => {
      result.current.confirmSchedule('2030-01-01', '09:00');
    });
    const fromDraft = result.current.scheduleItems.find((i) => i.date === '2030-01-01');
    expect(fromDraft?.title).toBe('第一行標題');
    expect(fromDraft?.content).toBe('第一行標題\n第二行內容');

    act(() => {
      result.current.addManualSchedule('手動排程', '2030-01-02', '10:00', 'threads', '手動內容');
    });
    const manual = result.current.scheduleItems.find((i) => i.title === '手動排程');
    expect(manual?.content).toBe('手動內容');
  });

  it('markSchedulePublished:狀態轉 published,以真實記錄寫入 socialHistory 並持久化', () => {
    const { result } = renderHook(() => useAppStore());
    act(() => {
      result.current.addManualSchedule('將發佈的排程', '2030-01-01', '09:00', 'threads', '實際發佈內容');
    });
    expect(result.current.socialHistoryIsDemo).toBe(true);

    const target = result.current.scheduleItems.find((i) => i.title === '將發佈的排程');
    act(() => {
      result.current.markSchedulePublished(target!.id);
    });
    expect(
      result.current.scheduleItems.find((i) => i.id === target!.id)?.status,
    ).toBe('published');
    expect(result.current.socialHistoryIsDemo).toBe(false);
    const record = result.current.socialHistory[0];
    expect(record.platform).toBe('threads');
    expect(record.title).toBe('將發佈的排程');
    expect(record.content).toBe('實際發佈內容');
    expect(readStore().publishedHistory).toEqual([record]);
    // 重複標記不重複寫入
    act(() => {
      result.current.markSchedulePublished(target!.id);
    });
    expect(result.current.socialHistory.length).toBe(1);
  });

  it('publishedHistory 在重新掛載後還原,socialHistory 維持真實記錄(不退回示範)', () => {
    const first = renderHook(() => useAppStore());
    act(() => {
      first.result.current.addManualSchedule('持久化發佈', '2030-01-01', '09:00', 'fb', '內容');
    });
    const target = first.result.current.scheduleItems.find((i) => i.title === '持久化發佈');
    act(() => {
      first.result.current.markSchedulePublished(target!.id);
    });
    first.unmount();

    const second = renderHook(() => useAppStore());
    expect(second.result.current.socialHistoryIsDemo).toBe(false);
    expect(second.result.current.socialHistory.some((p) => p.title === '持久化發佈')).toBe(true);
  });

  it('updateScheduleItem 更新欄位且狀態不變,日期變動時 selectedDay 跟隨', () => {
    const { result } = renderHook(() => useAppStore());
    act(() => {
      result.current.addManualSchedule('原始標題', '2030-01-01', '09:00', 'fb');
    });
    const target = result.current.scheduleItems.find((i) => i.title === '原始標題')!;

    act(() => {
      result.current.updateScheduleItem(target.id, {
        title: '新標題',
        time: '14:00',
        platform: 'ig',
        date: '2030-02-02',
      });
    });
    const updated = result.current.scheduleItems.find((i) => i.id === target.id)!;
    expect(updated.title).toBe('新標題');
    expect(updated.time).toBe('14:00');
    expect(updated.platform).toBe('ig');
    expect(updated.status).toBe('scheduled');
    expect(result.current.selectedDay).toBe('2030-02-02');
    expect(readStore().scheduleItems).toEqual(result.current.scheduleItems);
  });
});

describe('useAppStore:文管庫深化第一期', () => {
  it('applyTemplateToDraft 帶填值:變數替換、未填保留、統計遞增並持久化', () => {
    const { result } = renderHook(() => useAppStore());
    const target = result.current.copyTemplates.find((t) => t.text.includes('{{品牌名稱}}'))!;

    act(() => {
      result.current.applyTemplateToDraft(target, { 品牌名稱: '光影香氛' });
    });
    // 草稿含替換後文字與未填變數的原樣佔位符
    expect(result.current.draftText).toContain('光影香氛');
    expect(result.current.draftText).toContain('{{產品名稱}}');
    expect(result.current.draftText).not.toContain('{{品牌名稱}}');
    expect(result.current.activeTab).toBe('draft');
    // 統計
    const after = result.current.copyTemplates.find((t) => t.id === target.id)!;
    expect(after.appliedCount).toBe(1);
    expect(after.lastAppliedAt).toBeTruthy();
    expect(readStore().copyTemplates).toEqual(result.current.copyTemplates);
  });

  it('insertTemplateIntoDraft 帶填值附加到草稿並計數', () => {
    const { result } = renderHook(() => useAppStore());
    act(() => {
      result.current.startBlankDraft();
    });
    act(() => {
      result.current.setDraftText('既有內容');
    });
    const target = result.current.copyTemplates.find((t) => t.text.includes('{{品牌名稱}}'))!;
    act(() => {
      result.current.insertTemplateIntoDraft(target, { 品牌名稱: 'B', 產品名稱: 'P' });
    });
    expect(result.current.draftText.startsWith('既有內容')).toBe(true);
    expect(result.current.draftText).toContain('B');
    expect(result.current.draftText).toContain('P');
    expect(result.current.draftText).not.toContain('{{');
    expect(
      result.current.copyTemplates.find((t) => t.id === target.id)!.appliedCount,
    ).toBe(1);
  });

  it('saveSocialPostAsTemplate:以記錄內容建立文案範本並持久化', () => {
    const { result } = renderHook(() => useAppStore());
    const post = result.current.socialHistory[0];
    const before = result.current.copyTemplates.length;

    act(() => {
      result.current.saveSocialPostAsTemplate(post, '我的新範本', '日常分享');
    });
    const saved = result.current.copyTemplates[0];
    expect(saved.title).toBe('我的新範本');
    expect(saved.category).toBe('日常分享');
    expect(saved.text).toBe(post.content);
    expect(saved.appliedCount).toBeUndefined();
    expect(result.current.copyTemplates.length).toBe(before + 1);
    expect(readStore().copyTemplates).toEqual(result.current.copyTemplates);
  });
});

describe('useAppStore:文管庫深化第二期(平台變體)', () => {
  it('applyTemplateToDraft 依勾選平台插入變體段([平台名 版] 與 [通用版])', () => {
    const { result } = renderHook(() => useAppStore());
    act(() => {
      result.current.updateTemplate(result.current.copyTemplates[0].id, {
        title: 'T',
        text: '通用文字',
        platformVariants: { threads: '短版' },
      });
    });
    // 預設勾選 fb+ig(皆無變體)→ 通用文字(第一期行為)
    act(() => {
      result.current.applyTemplateToDraft(result.current.copyTemplates[0]);
    });
    expect(result.current.draftText).toBe('通用文字');

    act(() => {
      result.current.togglePlatform('threads');
    });
    act(() => {
      result.current.applyTemplateToDraft(result.current.copyTemplates[0]);
    });
    // 附加段落:threads 變體 + 其餘勾選平台共用通用版
    expect(result.current.draftText.endsWith('[Threads 版]\n短版\n\n[通用版]\n通用文字')).toBe(
      true,
    );
  });

  it('copyTemplate 指定平台版本:複製該變體(含填值)', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const { result } = renderHook(() => useAppStore());
    act(() => {
      result.current.updateTemplate(result.current.copyTemplates[0].id, {
        title: 'T',
        text: '通用',
        platformVariants: { threads: '短版 {{x}}' },
      });
    });
    await act(async () => {
      await result.current.copyTemplate(result.current.copyTemplates[0], { x: '填值' }, 'threads');
    });
    expect(writeText).toHaveBeenCalledWith('短版 填值');
  });

  it('addTemplate/updateTemplate 帶平台變體並持久化;清空變體則移除欄位', () => {
    const { result } = renderHook(() => useAppStore());
    act(() => {
      result.current.setLibraryMainTab('copy');
    });
    act(() => {
      result.current.addTemplate('V', 'text', { threads: 't 版' });
    });
    const added = result.current.copyTemplates[0];
    expect(added.platformVariants).toEqual({ threads: 't 版' });
    expect(readStore().copyTemplates).toEqual(result.current.copyTemplates);

    act(() => {
      result.current.updateTemplate(added.id, { title: 'V', text: 'text', platformVariants: {} });
    });
    expect(result.current.copyTemplates[0].platformVariants).toBeUndefined();
    expect(
      (readStore().copyTemplates as Array<Record<string, unknown>>)[0].platformVariants,
    ).toBeUndefined();
  });
});

describe('useAppStore:文管庫深化第四期(AI 平台版本與標籤,BYOK)', () => {
  function prepareDraft(result: { current: ReturnType<typeof useAppStore> }, text: string) {
    act(() => {
      result.current.startBlankDraft();
    });
    act(() => {
      result.current.setDraftText(text);
    });
  }

  it('無 key:產生平台版本僅提示不動作(D5 決議),不呼叫服務', async () => {
    const { result } = renderHook(() => useAppStore());
    prepareDraft(result, '草稿內容');
    await act(async () => {
      await result.current.generateDraftVariants();
    });
    expect(generatePlatformVariants).not.toHaveBeenCalled();
    expect(result.current.draftVariants).toBeNull();
    expect(result.current.toastMessage).toContain('Gemini key');
  });

  it('有 key:生成結果進入可編輯面板;附加到草稿採 [平台名 版] 格式', async () => {
    vi.mocked(generatePlatformVariants).mockResolvedValue({
      ok: true,
      variants: { fb: 'F 版', threads: 'T 版' },
    });
    const { result } = renderHook(() => useAppStore());
    act(() => {
      result.current.setGeminiKey('test-key');
    });
    prepareDraft(result, '原始草稿');
    act(() => {
      result.current.togglePlatform('threads');
    });
    await act(async () => {
      await result.current.generateDraftVariants();
    });
    expect(result.current.draftVariants).toEqual({ fb: 'F 版', threads: 'T 版' });

    act(() => {
      result.current.setDraftVariant('threads', '編輯後版本');
    });
    act(() => {
      result.current.appendDraftVariantsToDraft();
    });
    expect(result.current.draftText).toBe(
      '原始草稿\n\n[Facebook 版]\nF 版\n\n[Threads 版]\n編輯後版本',
    );
    expect(result.current.draftVariants).toBeNull();
  });

  it('平台版本可存為文案範本(通用內容=草稿全文)並持久化', async () => {
    vi.mocked(generatePlatformVariants).mockResolvedValue({
      ok: true,
      variants: { threads: '短版' },
    });
    const { result } = renderHook(() => useAppStore());
    act(() => {
      result.current.setGeminiKey('test-key');
    });
    prepareDraft(result, '通用內容全文');
    await act(async () => {
      await result.current.generateDraftVariants();
    });
    act(() => {
      result.current.saveDraftVariantsAsTemplate('AI 範本', '日常分享');
    });
    const saved = result.current.copyTemplates[0];
    expect(saved.title).toBe('AI 範本');
    expect(saved.text).toBe('通用內容全文');
    expect(saved.platformVariants).toEqual({ threads: '短版' });
    expect(result.current.draftVariants).toBeNull();
    expect(readStore().copyTemplates).toEqual(result.current.copyTemplates);
  });

  it('hashtag:無 key 僅提示;有 key 生成後可逐個/全部加入草稿', async () => {
    const { result } = renderHook(() => useAppStore());
    prepareDraft(result, '貼文內容');
    await act(async () => {
      await result.current.requestHashtags();
    });
    expect(suggestHashtagsFor).not.toHaveBeenCalled();
    expect(result.current.toastMessage).toContain('Gemini key');

    act(() => {
      result.current.setGeminiKey('test-key');
    });
    vi.mocked(suggestHashtagsFor).mockResolvedValue({ ok: true, hashtags: ['#生活', '#旅遊'] });
    await act(async () => {
      await result.current.requestHashtags();
    });
    expect(result.current.hashtagSuggestions).toEqual(['#生活', '#旅遊']);

    act(() => {
      result.current.addHashtagsToDraft(['#生活']);
    });
    expect(result.current.draftText).toBe('貼文內容\n\n#生活');
    act(() => {
      result.current.clearHashtagSuggestions();
    });
    expect(result.current.hashtagSuggestions).toEqual([]);
  });
});

describe('useAppStore:草稿管理(IA Phase 2 三大類文檔)', () => {
  it('遷移:舊版單一草稿緩衝(draftText)自動轉入一筆 kind=draft 文檔,舊欄位照舊', () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        draftText: '舊草稿的前十二個字元哦哦哦哦後續內容',
        draftPlatforms: { fb: true, ig: false, threads: true, line: false, yt: false, linkedin: false },
        draftSourceId: 'mail-1',
      }),
    );
    const { result } = renderHook(() => useAppStore());
    expect(result.current.drafts).toHaveLength(1);
    const doc = result.current.drafts[0];
    expect(doc.kind).toBe('draft');
    expect(doc.title).toBe('舊草稿的前十二個字元哦哦');
    expect(doc.text).toContain('後續內容');
    expect(doc.sourceId).toBe('mail-1');
    expect(doc.platforms.threads).toBe(true);
    // 舊欄位仍驅動編輯器緩衝,不受遷移影響
    expect(result.current.draftText).toContain('舊草稿');
  });

  it('saveDraft:建立新文檔並持久化;再次儲存原地更新(不重複建立)', () => {
    seedEmptyDrafts();
    const { result } = renderHook(() => useAppStore());
    act(() => {
      result.current.startBlankDraft();
    });
    act(() => {
      result.current.setDraftKind('draft');
    });
    act(() => {
      result.current.setDraftText('第一版內容');
    });
    act(() => {
      result.current.saveDraft();
    });
    expect(result.current.drafts).toHaveLength(1);
    expect(result.current.drafts[0].text).toBe('第一版內容');
    expect(result.current.activeDraftId).toBe(result.current.drafts[0].id);
    expect(readStore().drafts).toEqual(result.current.drafts);

    act(() => {
      result.current.setDraftText('第二版內容');
    });
    act(() => {
      result.current.saveDraft();
    });
    expect(result.current.drafts).toHaveLength(1);
    expect(result.current.drafts[0].text).toBe('第二版內容');
  });

  it('saveDraft:空白內容僅提示,不建立文檔', () => {
    seedEmptyDrafts();
    const { result } = renderHook(() => useAppStore());
    act(() => {
      result.current.startBlankDraft();
    });
    act(() => {
      result.current.saveDraft();
    });
    expect(result.current.drafts).toHaveLength(0);
  });

  it('openDraftDoc 載入緩衝並跳轉編輯器;deleteDraftDoc 移除並解除追蹤', () => {
    seedEmptyDrafts();
    const { result } = renderHook(() => useAppStore());
    act(() => {
      result.current.startBlankDraft();
    });
    act(() => {
      result.current.setDraftKind('draft');
    });
    act(() => {
      result.current.setDraftText('要開啟的草稿');
    });
    act(() => {
      result.current.saveDraft();
    });
    const id = result.current.drafts[0].id;

    // 先清空緩衝模擬離開後重回
    act(() => {
      result.current.discardDraft();
    });
    act(() => {
      result.current.openDraftDoc(id);
    });
    expect(result.current.draftText).toBe('要開啟的草稿');
    expect(result.current.activeTab).toBe('draft');
    expect(result.current.activeDraftId).toBe(id);

    act(() => {
      result.current.deleteDraftDoc(id);
    });
    expect(result.current.drafts).toHaveLength(0);
    expect(result.current.activeDraftId).toBeNull();
    expect(readStore().drafts).toEqual([]);
  });

  it('儲存文體歸檔(B4,2026-09-11):文案→文案管理、訊息→訊息管理、草稿→草稿管理;同緩衝原地更新;重新掛載追蹤不變;刪除內容重置', () => {
    seedEmptyDrafts();
    const first = renderHook(() => useAppStore());
    expect(first.result.current.draftKind).toBe('copy');

    // copy → copyTemplates(文案管理)
    act(() => {
      first.result.current.startBlankDraft();
    });
    act(() => {
      first.result.current.setDraftText('文案內容');
    });
    act(() => {
      first.result.current.saveDraft();
    });
    expect(first.result.current.drafts).toHaveLength(0);
    const copyTpl = first.result.current.copyTemplates.find((t) => t.text === '文案內容');
    expect(copyTpl).toBeTruthy();
    expect(copyTpl?.category).toBe('日常分享');

    // 同緩衝再儲存 → 原地更新(不重複建立)
    act(() => {
      first.result.current.setDraftText('文案第二版');
    });
    act(() => {
      first.result.current.saveDraft();
    });
    expect(
      first.result.current.copyTemplates.filter((t) => t.id === copyTpl?.id),
    ).toHaveLength(1);
    expect(first.result.current.copyTemplates.find((t) => t.id === copyTpl?.id)?.text).toBe(
      '文案第二版',
    );

    // message → templates(訊息管理);kind 持久化
    act(() => {
      first.result.current.setDraftKind('message');
    });
    act(() => {
      first.result.current.setDraftText('留言回覆內容');
    });
    act(() => {
      first.result.current.saveDraft();
    });
    expect(first.result.current.templates.some((t) => t.text === '留言回覆內容')).toBe(true);
    expect(readStore().draftKind).toBe('message');

    // draft → drafts(草稿管理)
    act(() => {
      first.result.current.setDraftKind('draft');
    });
    act(() => {
      first.result.current.setDraftText('長文草稿');
    });
    act(() => {
      first.result.current.saveDraft();
    });
    expect(first.result.current.drafts[0].kind).toBe('draft');

    // 刪除內容(原捨棄草稿)重置 kind 與追蹤
    act(() => {
      first.result.current.discardDraft();
    });
    expect(first.result.current.draftKind).toBe('copy');

    const id = first.result.current.drafts[0].id;
    act(() => {
      first.result.current.openDraftDoc(id);
    });
    expect(first.result.current.draftKind).toBe('draft');

    // 追蹤為「最近儲存目標」:存過訊息/草稿後切回文案體,另建新範本(舊文案範本不動)
    first.unmount();
    const second = renderHook(() => useAppStore());
    act(() => {
      second.result.current.setDraftKind('copy');
    });
    act(() => {
      second.result.current.setDraftText('文案第三版');
    });
    act(() => {
      second.result.current.saveDraft();
    });
    expect(second.result.current.copyTemplates.filter((t) => t.text === '文案第三版')).toHaveLength(
      1,
    );
    expect(second.result.current.copyTemplates.find((t) => t.id === copyTpl?.id)?.text).toBe(
      '文案第二版',
    );
  });

  it('儲存文體(B4):重新掛載(重整)後追蹤仍指向原範本,同文體再儲存原地更新', () => {
    seedEmptyDrafts();
    const first = renderHook(() => useAppStore());
    act(() => {
      first.result.current.startBlankDraft();
    });
    act(() => {
      first.result.current.setDraftText('文案A');
    });
    act(() => {
      first.result.current.saveDraft();
    });
    const id = first.result.current.copyTemplates.find((t) => t.text === '文案A')?.id;
    expect(id).toBeTruthy();

    first.unmount();
    const second = renderHook(() => useAppStore());
    act(() => {
      second.result.current.setDraftText('文案A改');
    });
    act(() => {
      second.result.current.saveDraft();
    });
    expect(second.result.current.copyTemplates.filter((t) => t.text === '文案A改')).toHaveLength(1);
    expect(second.result.current.copyTemplates.find((t) => t.id === id)?.text).toBe('文案A改');
  });

  it('AI 角色與語言(B2/B3,2026-09-11):選擇、持久化;無 key 選非預設時提示;規則示範路徑不受影響', () => {
    const { result } = renderHook(() => useAppStore());
    expect(result.current.aiRole).toBeNull();
    expect(result.current.aiLanguage).toBe('繁體中文');

    act(() => {
      result.current.selectAiRole('行銷小編');
    });
    expect(result.current.aiRole).toBe('行銷小編');
    expect(result.current.toastMessage).toContain('需真實 AI');

    act(() => {
      result.current.selectAiLanguage('日文');
    });
    expect(result.current.aiLanguage).toBe('日文');
    expect(readStore().aiRole).toBe('行銷小編');
    expect(readStore().aiLanguage).toBe('日文');

    // 無 key 規則示範:角色/語言不參與改寫,僅提示
    act(() => {
      result.current.startBlankDraft();
    });
    act(() => {
      result.current.setDraftText('早安');
    });
    act(() => {
      result.current.applyTone('親切');
    });
    expect(result.current.draftText).toContain('早安');
    expect(result.current.draftText).toContain('謝謝你一直以來的陪伴');
    expect(result.current.toastMessage).toContain('角色/語言潤飾需');

    // 取消角色回到預設
    act(() => {
      result.current.selectAiRole(null);
    });
    expect(result.current.aiRole).toBeNull();
  });

  it('全新使用者:草稿管理載入預設電子郵件範本(2026-09-07 UX 優化)', () => {
    const { result } = renderHook(() => useAppStore());
    expect(result.current.drafts.length).toBeGreaterThanOrEqual(3);
    expect(result.current.drafts.every((d) => d.kind === 'draft')).toBe(true);
    expect(result.current.drafts.some((d) => d.title.includes('感謝來信'))).toBe(true);
    // 一旦使用者有自己的紀錄(drafts 欄位落地)即尊重之,不再重新種入
    act(() => {
      result.current.deleteDraftDoc(result.current.drafts[0].id);
    });
    const after = result.current.drafts.length;
    const second = renderHook(() => useAppStore());
    expect(second.result.current.drafts).toHaveLength(after);
  });

  it('Drive 風格樣本(D6):標記/上限 10(2026-11-25 由 3 放寬)/取消;持久化僅中繼資料(內容不落地)', () => {
    const { result } = renderHook(() => useAppStore());
    const doc = (i: number) => ({ id: `dd-${i}`, name: `文檔${i}`, mimeType: 'application/vnd.google-apps.document' });
    for (let i = 1; i <= 10; i += 1) act(() => result.current.toggleDriveStyleSample(doc(i)));
    expect(result.current.driveStyleSamples).toHaveLength(10);

    act(() => result.current.toggleDriveStyleSample(doc(11)));
    expect(result.current.driveStyleSamples).toHaveLength(10); // 上限不超

    act(() => result.current.toggleDriveStyleSample(doc(2)));
    expect(result.current.driveStyleSamples).toHaveLength(9);
    expect(result.current.driveStyleSamples.some((s) => s.id === 'dd-2')).toBe(false);

    // 持久化內容僅 id/name/mimeType——不含任何文檔文字(紅線)
    const stored = readStore().driveStyleSamples as Array<Record<string, unknown>>;
    expect(stored).toHaveLength(9);
    expect(Object.keys(stored[0]).sort()).toEqual(['id', 'mimeType', 'name']);
  });

  it('saveDriveDocAsTemplate(D7):草稿→drafts;文案→copyTemplates;訊息→templates', () => {
    seedEmptyDrafts();
    const { result } = renderHook(() => useAppStore());
    const beforeCopy = result.current.copyTemplates.length;
    const beforeMsg = result.current.templates.length;

    act(() => result.current.saveDriveDocAsTemplate('draft', '', '草稿類內容'));
    act(() => result.current.saveDriveDocAsTemplate('copy', '文案標題', '文案內容'));
    act(() => result.current.saveDriveDocAsTemplate('message', '訊息標題', '訊息內容'));

    expect(result.current.drafts[0].kind).toBe('draft');
    expect(result.current.drafts[0].title).toBe('草稿類內容'.slice(0, 12));
    expect(result.current.copyTemplates).toHaveLength(beforeCopy + 1);
    expect(result.current.copyTemplates[0].title).toBe('文案標題');
    expect(result.current.copyTemplates[0].category).toBe('日常分享');
    expect(result.current.templates).toHaveLength(beforeMsg + 1);
    expect(result.current.templates[0].title).toBe('訊息標題');
    expect(result.current.templates[0].category).toBe('粉絲互動');
  });

  it('insertDriveText:附加到既有草稿尾端;無草稿則空白開始並跳轉編發器(雲端列一期)', () => {
    const { result } = renderHook(() => useAppStore());
    act(() => {
      result.current.insertDriveText('第一段引用');
    });
    expect(result.current.draftText).toBe('第一段引用');
    expect(result.current.activeTab).toBe('draft');
    expect(result.current.selectedMailId).toBe('blank');

    act(() => {
      result.current.insertDriveText('第二段引用');
    });
    expect(result.current.draftText).toBe('第一段引用\n\n第二段引用');
  });

  it('排程類別(IA Phase 4 D10):confirmSchedule 帶 draftKind;addManualSchedule 預設 copy、可指定', () => {
    const { result } = renderHook(() => useAppStore());
    act(() => {
      result.current.startBlankDraft();
    });
    act(() => {
      result.current.setDraftKind('message');
    });
    act(() => {
      result.current.setDraftText('訊息型排程');
    });
    act(() => {
      result.current.confirmSchedule('2030-01-01', '09:00');
    });
    const fromEditor = result.current.scheduleItems.find((i) => i.date === '2030-01-01');
    expect(fromEditor?.docKind).toBe('message');

    act(() => {
      result.current.addManualSchedule('手動預設', '2030-01-02', '10:00', 'fb');
    });
    act(() => {
      result.current.addManualSchedule('手動指定', '2030-01-02', '11:00', 'fb', '', 'draft');
    });
    const defaults = result.current.scheduleItems.find((i) => i.title === '手動預設');
    const specified = result.current.scheduleItems.find((i) => i.title === '手動指定');
    expect(defaults?.docKind).toBe('copy');
    expect(specified?.docKind).toBe('draft');
    expect(readStore().scheduleItems).toEqual(result.current.scheduleItems);
  });

  it('convertToDraft 重置文檔追蹤:轉新郵件後儲存會建立新文檔而非覆蓋舊筆', async () => {
    seedEmptyDrafts();
    const { result } = renderHook(() => useAppStore());
    act(() => {
      result.current.startBlankDraft();
    });
    act(() => {
      result.current.setDraftKind('draft');
    });
    act(() => {
      result.current.setDraftText('手寫草稿');
    });
    act(() => {
      result.current.saveDraft();
    });
    expect(result.current.drafts).toHaveLength(1);

    const mail = {
      id: 'mail-9',
      initial: '測',
      sender: '測試寄件者',
      subject: '測試信',
      snippet: '信件節錄',
      fullBody: '全文',
      date: '2026-09-07',
      tag: '電子報' as const,
      suitable: true,
    };
    await act(async () => {
      await result.current.convertToDraft(mail);
    });
    expect(result.current.activeDraftId).toBeNull();
    act(() => {
      result.current.setDraftKind('draft');
    });
    act(() => {
      result.current.saveDraft();
    });
    expect(result.current.drafts).toHaveLength(2);
    expect(result.current.drafts[0].sourceId).toBe('mail-9');
  });
});

describe('useAppStore:家族串接(U3/U4,2026-10-12)', () => {
  it('sendToMediaMessage 寫入交接佇列並提示待取用筆數', () => {
    const { result } = renderHook(() => useAppStore());
    act(() => result.current.sendToMediaMessage('  今天的貼文  '));
    const items = parseHandoff(localStorage.getItem(HANDOFF_KEY));
    // 前後空白修掉:對方直接把這段帶進說明欄,不該帶著空白進去
    expect(items.map((i) => i.text)).toEqual(['今天的貼文']);
    expect(items[0].to).toBe('media-message');
    expect(result.current.familyPendingCount).toBe(1);
    expect(result.current.toastMessage).toBe(FAMILY_COPY.sentToast(1));
  });

  it('連送兩筆是 append,計數累加(不覆蓋前一筆)', () => {
    const { result } = renderHook(() => useAppStore());
    act(() => result.current.sendToMediaMessage('第一筆'));
    act(() => result.current.sendToMediaMessage('第二筆'));
    expect(parseHandoff(localStorage.getItem(HANDOFF_KEY))).toHaveLength(2);
    expect(result.current.familyPendingCount).toBe(2);
  });

  it('空內容不寫入佇列,只提示', () => {
    const { result } = renderHook(() => useAppStore());
    act(() => result.current.sendToMediaMessage('   \n  '));
    expect(localStorage.getItem(HANDOFF_KEY)).toBeNull();
    expect(result.current.toastMessage).toBe(FAMILY_COPY.sendEmptyToast);
  });

  it('掛載時發佈自己的排程摘要,且只寫自己那把鍵', () => {
    renderHook(() => useAppStore());
    expect(localStorage.getItem(scheduleFeedKey('text-message'))).not.toBeNull();
    expect(localStorage.getItem(scheduleFeedKey('media-message'))).toBeNull();
  });

  it('讀得到媒管庫的摘要;陳舊(超過 7 天)則整區不顯示', () => {
    const now = Date.now();
    const feed = (updatedAt: number) =>
      JSON.stringify({
        v: 1,
        product: 'media-message',
        updatedAt,
        items: [{ platform: 'ig', when: now + 86_400_000, snippet: '新片預告' }],
      });

    localStorage.setItem(scheduleFeedKey('media-message'), feed(now));
    const fresh = renderHook(() => useAppStore());
    expect(fresh.result.current.familyPeerFeed?.items[0].snippet).toBe('新片預告');
    cleanup();

    localStorage.setItem(scheduleFeedKey('media-message'), feed(now - 8 * 24 * 60 * 60 * 1000));
    const stale = renderHook(() => useAppStore());
    expect(stale.result.current.familyPeerFeed).toBeNull();
  });
});

describe('useAppStore:本機儲存配額(O2,2026-10-09)', () => {
  // Storage.prototype 的 spy 一旦洩漏會讓後續測試全部寫不進 localStorage,逐測試還原
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('QuotaExceededError:提示使用者,且同一 session 只提示一次', () => {
    vi.useFakeTimers();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });

    const { result } = renderHook(() => useAppStore());
    // 持久化 effect 於掛載即寫入 → 立刻失敗 → 提示
    expect(result.current.toastMessage).toBe(STORAGE_COPY.quotaExceededToast);

    // toast 自清後再次變更內容:寫入仍失敗,但不重複彈(否則每次編輯都會跳)
    act(() => {
      vi.advanceTimersByTime(2500);
    });
    expect(result.current.toastMessage).toBe('');
    act(() => result.current.setDraftText('配額用盡後仍繼續編輯'));
    expect(result.current.toastMessage).toBe('');
  });

  it('非配額錯誤(私密模式/停用 localStorage):維持靜默記憶體模式,不提示', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });

    const { result } = renderHook(() => useAppStore());
    expect(result.current.toastMessage).toBe('');
    act(() => result.current.setDraftText('不可用環境下編輯'));
    expect(result.current.toastMessage).toBe('');
  });
});

describe('useAppStore:文庫雲端備份(方案 A,2026-10-05)', () => {
  it('備份:加密後送 worker(codeId=同步碼 SHA-256);同步碼不合格僅提示、不送出', async () => {
    vi.mocked(librarySave).mockResolvedValue({ ok: true, data: { savedAt: 1 } });
    const { result } = renderHook(() => useAppStore());
    act(() => result.current.startBlankDraft());
    act(() => result.current.setDraftText('要備份的草稿'));

    let ok = true;
    await act(async () => {
      ok = await result.current.backupLibraryToCloud('short');
    });
    expect(ok).toBe(false);
    expect(librarySave).not.toHaveBeenCalled();

    await act(async () => {
      ok = await result.current.backupLibraryToCloud('good-code-2026');
    });
    expect(ok).toBe(true);
    expect(librarySave).toHaveBeenCalledTimes(1);
    const arg = vi.mocked(librarySave).mock.calls[0][0];
    expect(arg.codeId).toMatch(/^[0-9a-f]{64}$/);
    expect(arg.savedAt).toBeGreaterThan(0);
    expect(arg.data.length).toBeGreaterThan(0);
    // 備份成功會啟用自動同步並掛上 30 秒計時器——測試尾端解除武裝,避免洩漏到後續測試
    act(() => result.current.disableAutoSync());
  });

  it('還原兩段式:prepare(抓取+解密+驗證)→ apply 覆蓋本機並持久化;錯誤同步碼→ bad_code 且本機不動', async () => {
    seedEmptyDrafts();
    const payload = buildLibraryPayload({
      templates: [],
      copyTemplates: [],
      scheduleItems: [],
      publishedHistory: [],
      drafts: [],
      activeDraftId: null,
      activeTemplateId: null,
      draftText: '雲端還原後的內容',
      draftPlatforms: { fb: true, ig: false, threads: false, line: false, yt: false, linkedin: false },
      draftSourceId: 'blank',
      draftKind: 'copy',
      aiRole: null,
      aiLanguage: '繁體中文',
      driveStyleSamples: [],
      driveStyleEnabled: true,
      diary: [{ id: 'diary-cloud', date: '2026-10-23', title: '', body: '雲端日記', createdAt: 1, updatedAt: 1 }],
      notes: [
        { id: 'note-cloud', kind: 'idea', title: '雲端便條', body: '雲端內容', tags: [], createdAt: 1, updatedAt: 1 },
      ],
      // 2026-11-02 折衷:管線「設定+素材游標」隨備份(下面另驗 enabled/queuedThrough 不被覆蓋)
      pipelineSettings: {
        platform: 'threads',
        time: '08:30',
        daysOfWeek: [],
        source: 'journal-ai',
        horizonDays: 14,
        journalFileId: 'doc-1',
        journalFileName: '夢境日誌',
        usedJournalDates: ['2026-10-20'],
        sourceCategory: undefined,
        usedTemplateIds: ['t1'],
      },
    });
    const enc = await encryptLibraryBlob('restore-code-1', JSON.stringify(payload));
    vi.mocked(libraryLoad).mockResolvedValue({
      ok: true,
      data: { v: 1, data: enc.data, iv: enc.iv, savedAt: payload.savedAt },
    });

    const { result } = renderHook(() => useAppStore());
    act(() => result.current.startBlankDraft());
    act(() => result.current.setDraftText('本機舊內容'));
    // D2:本機先有一篇日記——apply 後應被雲端備份內容覆蓋
    act(() => result.current.addDiaryEntry({ date: '2026-10-24', title: '', body: '本機日記' }));
    // POST-PLAN D2:便條同規——本機先有一張,apply 後應被雲端備份內容覆蓋
    act(() => result.current.addNote({ kind: 'note', title: '本機便條', body: '本機內容', tags: [] }));
    // 2026-11-02:本機管線先有機器本地狀態(enabled/queuedThrough)與不同設定——
    // apply 後設定+游標被雲端覆蓋,但 enabled/queuedThrough/lastFilledAt 必須保留本機值
    act(() =>
      result.current.updateAutoPipeline({ enabled: true, queuedThrough: '2026-11-01', lastFilledAt: 999, time: '07:00', source: 'templates' }),
    );

    let r:
      | { ok: boolean; savedAt?: number; diaryCount?: number | null; noteCount?: number | null; hasPipeline?: boolean; code?: string }
      | undefined;
    await act(async () => {
      r = await result.current.restoreLibraryPrepare('restore-code-1');
    });
    expect(r?.ok).toBe(true);
    expect(r?.savedAt).toBe(payload.savedAt);
    expect(r?.diaryCount).toBe(1);
    expect(r?.noteCount).toBe(1);
    expect(r?.hasPipeline).toBe(true);
    act(() => {
      expect(result.current.restoreLibraryApply()).toBe(true);
    });
    expect(result.current.draftText).toBe('雲端還原後的內容');
    expect(result.current.draftPlatforms.fb).toBe(true);
    expect(result.current.diaryEntries.map((e) => e.id)).toEqual(['diary-cloud']);
    expect(result.current.notes.map((n) => n.id)).toEqual(['note-cloud']);
    expect(readStore().draftText).toBe('雲端還原後的內容');
    // 管線:設定+素材游標採雲端值…
    expect(result.current.autoPipeline.time).toBe('08:30');
    expect(result.current.autoPipeline.source).toBe('journal-ai');
    expect(result.current.autoPipeline.horizonDays).toBe(14);
    expect(result.current.autoPipeline.journalFileId).toBe('doc-1');
    expect(result.current.autoPipeline.usedJournalDates).toEqual(['2026-10-20']);
    expect(result.current.autoPipeline.usedTemplateIds).toEqual(['t1']);
    // …機器本地三欄保留本機值(佇列按 installId 分帳,不隨備份漫遊)
    expect(result.current.autoPipeline.enabled).toBe(true);
    expect(result.current.autoPipeline.queuedThrough).toBe('2026-11-01');
    expect(result.current.autoPipeline.lastFilledAt).toBe(999);
    const storedPipeline = readStore().autoPipeline as { time: string; enabled: boolean };
    expect(storedPipeline.time).toBe('08:30');
    expect(storedPipeline.enabled).toBe(true);

    // D2:舊備份(無 diary/notes 欄)還原——日記與便條保持本機現狀,不被舊快照清空
    const oldPayload = buildLibraryPayload({
      templates: [],
      copyTemplates: [],
      scheduleItems: [],
      publishedHistory: [],
      drafts: [],
      activeDraftId: null,
      activeTemplateId: null,
      draftText: '舊備份的內容',
      draftPlatforms: { fb: false, ig: false, threads: false, line: false, yt: false, linkedin: false },
      draftSourceId: 'blank',
      draftKind: 'copy',
      aiRole: null,
      aiLanguage: '繁體中文',
      driveStyleSamples: [],
      driveStyleEnabled: true,
    });
    const oldEnc = await encryptLibraryBlob('restore-code-1', JSON.stringify(oldPayload));
    vi.mocked(libraryLoad).mockResolvedValue({
      ok: true,
      data: { v: 1, data: oldEnc.data, iv: oldEnc.iv, savedAt: oldPayload.savedAt },
    });
    await act(async () => {
      r = await result.current.restoreLibraryPrepare('restore-code-1');
    });
    expect(r?.ok).toBe(true);
    expect(r?.diaryCount).toBe(null);
    expect(r?.noteCount).toBe(null);
    expect(r?.hasPipeline).toBe(false);
    act(() => {
      expect(result.current.restoreLibraryApply()).toBe(true);
    });
    expect(result.current.draftText).toBe('舊備份的內容');
    expect(result.current.diaryEntries.map((e) => e.id)).toEqual(['diary-cloud']);
    expect(result.current.notes.map((n) => n.id)).toEqual(['note-cloud']);
    // 舊備份無 pipelineSettings → 本機管線全部不動(含設定)
    expect(result.current.autoPipeline.time).toBe('08:30');
    expect(result.current.autoPipeline.enabled).toBe(true);

    await act(async () => {
      r = await result.current.restoreLibraryPrepare('wrong-code-x');
    });
    expect(r).toEqual({ ok: false, code: 'bad_code' });
    expect(result.current.draftText).toBe('舊備份的內容');
  });
});

describe('useAppStore:備份雙向守門與離線 JSON(2026-12-12)', () => {
  /** 建一份含日記/便條的備份 payload,供前置比對與離線檔還原共用。 */
  const cloudPayload = (opts: { diaryDates: string[]; noteCount: number }) =>
    buildLibraryPayload({
      templates: [],
      copyTemplates: [],
      scheduleItems: [],
      publishedHistory: [],
      drafts: [],
      activeDraftId: null,
      activeTemplateId: null,
      draftText: '備份端的草稿',
      draftPlatforms: { fb: false, ig: false, threads: false, line: false, yt: false, linkedin: false },
      draftSourceId: 'blank',
      draftKind: 'copy',
      aiRole: null,
      aiLanguage: '繁體中文',
      driveStyleSamples: [],
      driveStyleEnabled: true,
      diary: opts.diaryDates.map((d, i) => ({
        id: `cloud-${i}`,
        date: d,
        title: '',
        body: '雲端日記',
        createdAt: 1,
        updatedAt: 1,
      })),
      notes: Array.from({ length: opts.noteCount }, (_, i) => ({
        id: `cloud-note-${i}`,
        kind: 'note' as const,
        title: '',
        body: '雲端便條',
        tags: [],
        createdAt: 1,
        updatedAt: 1,
      })),
    });

  it('備份前置比對:讀回備份端摘要且**不寫任何東西**;本機摘要同步可比', async () => {
    const payload = cloudPayload({ diaryDates: ['2026-12-09', '2026-12-11'], noteCount: 3 });
    const enc = await encryptLibraryBlob('preflight-code-1', JSON.stringify(payload));
    vi.mocked(libraryLoad).mockResolvedValue({
      ok: true,
      data: { v: 1, data: enc.data, iv: enc.iv, savedAt: payload.savedAt },
    });
    vi.mocked(librarySave).mockResolvedValue({ ok: true, data: { savedAt: 1 } });

    const { result } = renderHook(() => useAppStore());
    act(() => result.current.addDiaryEntry({ date: '2026-12-01', title: '', body: '本機日記' }));

    let pre: Awaited<ReturnType<typeof result.current.backupPreflight>> | undefined;
    await act(async () => {
      pre = await result.current.backupPreflight('preflight-code-1');
    });
    expect(pre).toEqual({
      kind: 'ok',
      summary: { savedAt: payload.savedAt, diaryCount: 2, diaryNewest: '2026-12-11', noteCount: 3 },
    });
    // 比對是唯讀的:不得寫入備份、不得啟用自動同步
    expect(librarySave).not.toHaveBeenCalled();
    expect(result.current.librarySyncCode).toBe('');
    // 本機側摘要:備份端日記較多且較新 → UI 才有東西可比
    expect(result.current.librarySummary.diaryCount).toBe(1);
    expect(result.current.librarySummary.diaryNewest).toBe('2026-12-01');
  });

  it('備份前置比對:備份端還沒有這組同步碼 → none;讀不回來 → unreadable(都不擋備份)', async () => {
    const { result } = renderHook(() => useAppStore());

    vi.mocked(libraryLoad).mockResolvedValue({ ok: false, code: 'not_found' });
    let pre: Awaited<ReturnType<typeof result.current.backupPreflight>> | undefined;
    await act(async () => {
      pre = await result.current.backupPreflight('none-code-2026');
    });
    expect(pre).toEqual({ kind: 'none' });

    vi.mocked(libraryLoad).mockResolvedValue({ ok: false, code: 'network' });
    await act(async () => {
      pre = await result.current.backupPreflight('none-code-2026');
    });
    expect(pre).toEqual({ kind: 'unreadable' });

    // 同步碼不合格也不去打網路
    vi.mocked(libraryLoad).mockClear();
    await act(async () => {
      pre = await result.current.backupPreflight('short');
    });
    expect(pre).toEqual({ kind: 'unreadable' });
    expect(libraryLoad).not.toHaveBeenCalled();
  });

  it('離線 JSON 檔還原:走同一個兩段式確認(prepare 形狀一致),壞檔只提示不動本機', async () => {
    const payload = cloudPayload({ diaryDates: ['2026-12-11'], noteCount: 2 });
    const { result } = renderHook(() => useAppStore());
    act(() => result.current.startBlankDraft());
    act(() => result.current.setDraftText('本機舊內容'));

    let r: Awaited<ReturnType<typeof result.current.importLibraryBackupFile>> | undefined;
    await act(async () => {
      r = await result.current.importLibraryBackupFile(
        new File([JSON.stringify(payload)], 'b.json', { type: 'application/json' }),
      );
    });
    expect(r?.ok).toBe(true);
    expect(r?.ok === true && r.diaryCount).toBe(1);
    expect(r?.ok === true && r.noteCount).toBe(2);
    expect(r?.ok === true && r.summary.diaryNewest).toBe('2026-12-11');
    // 離線檔不經網路
    expect(libraryLoad).not.toHaveBeenCalled();
    act(() => {
      expect(result.current.restoreLibraryApply()).toBe(true);
    });
    expect(result.current.draftText).toBe('備份端的草稿');

    // 不是備份檔 → bad_payload,本機不動
    await act(async () => {
      r = await result.current.importLibraryBackupFile(
        new File(['{"hello":1}'], 'x.json', { type: 'application/json' }),
      );
    });
    expect(r).toEqual({ ok: false, code: 'bad_payload' });
    expect(result.current.draftText).toBe('備份端的草稿');
  });
});

describe('useAppStore:文庫雲端備份二期(自動同步,2026-10-06)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('啟動比對:雲端較新 → cloudNewer 提示、不自動上傳(防舊蓋新)', async () => {
    vi.useRealTimers();
    localStorage.setItem('text-message:library-code', 'auto-code-2026');
    /* 啟動比對以受控 promise 停在 libraryLoad(與下一支測試同一套路):
       ①前置的 codeId 衍生是**真實 WebCrypto**,只靠 advanceTimersByTimeAsync 推進不保證等得到
         ——CI #114(2026-12-14)就在這裡搶跑讀到 null,而同一棵樹的 #113 是綠的;
       ②「雲端較新 → 不自動上傳」要有牙齒,30 秒計時器必須在 fake timers 底下才排程
         (真實計時器排的那一個,切到 fake 之後推不動)。 */
    let releaseStartup!: (v: unknown) => void;
    const startupLoad = new Promise((res) => {
      releaseStartup = res;
    });
    vi.mocked(libraryLoad).mockImplementation((() => startupLoad) as unknown as typeof libraryLoad);
    vi.mocked(librarySave).mockResolvedValue({ ok: true, data: { savedAt: 1 } });

    const { result } = renderHook(() => useAppStore());
    // 不用固定秒數等衍生:等到真的呼叫了 libraryLoad 才切換計時器
    await waitFor(() => expect(libraryLoad).toHaveBeenCalled());

    vi.useFakeTimers();
    await act(async () => {
      releaseStartup({ ok: true, data: { v: 1, data: 'eA==', iv: 'aXY=', savedAt: 1896500000000 } });
      await startupLoad;
    });
    expect(result.current.libraryCloudNewer).toBe(1896500000000);

    // 雲端較新期間:即使推過 debounce 的 30 秒也不得自動上傳
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31_000);
    });
    /* 備份本身是真實 WebCrypto:推完 30 秒還要給它一段真實時間 settle,否則「沒呼叫
       librarySave」只是還沒輪到——負向斷言成空包彈,真出錯還會漏到下一支測試才爆。 */
    vi.useRealTimers();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 500));
    });
    expect(librarySave).not.toHaveBeenCalled();
  });

  it('自動同步:內容變更後 30 秒靜默備份(成功更新 savedAt);再次編輯重置計時', async () => {
    vi.useFakeTimers();
    seedEmptyDrafts();
    localStorage.setItem('text-message:library-code', 'auto-code-2026');
    // 啟動比對以受控 promise 停在 libraryLoad:確保 30 秒計時器在 fake timers 下排程後才放行
    let releaseStartup!: (v: unknown) => void;
    vi.mocked(libraryLoad).mockImplementation(
      (() => new Promise((res) => { releaseStartup = res; })) as unknown as typeof libraryLoad,
    );
    vi.mocked(librarySave).mockResolvedValue({ ok: true, data: { savedAt: 1 } });

    const { result } = renderHook(() => useAppStore());
    // 啟動比對前置的 codeId 衍生是真實 WebCrypto——切真實計時器等它走到 await libraryLoad
    vi.useRealTimers();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 150));
    });
    vi.useFakeTimers();
    // 放行啟動比對(not_found:不設 cloudNewer)→ startupCheckDone 觸發 debounce 排程 30 秒計時器
    await act(async () => {
      releaseStartup({ ok: false, code: 'not_found' });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    // 推進虛擬時間觸發計時器;計時器內的加密是真實非同步——再切真實計時器等它完成
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31_000);
      vi.useRealTimers();
      await new Promise((r) => setTimeout(r, 600));
      vi.useFakeTimers();
    });
    expect(librarySave).toHaveBeenCalledTimes(1);
    const arg = vi.mocked(librarySave).mock.calls[0][0];
    expect(arg.codeId).toMatch(/^[0-9a-f]{64}$/);
    expect(result.current.librarySavedAt).toBeGreaterThan(0);

    // 編輯 → 計時重置:29 秒時不備份,30 秒後備份
    vi.mocked(librarySave).mockClear();
    act(() => result.current.setDraftText('編輯後內容'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(29_000);
    });
    expect(librarySave).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
      vi.useRealTimers();
      await new Promise((r) => setTimeout(r, 600));
      vi.useFakeTimers();
    });
    expect(librarySave).toHaveBeenCalledTimes(1);
  });

  it('備份後 savedAt 必須一併落地(否則下次啟動會在備份來源機誤判「雲端較新」)', async () => {
    seedEmptyDrafts();
    vi.mocked(libraryLoad).mockResolvedValue({ ok: false, code: 'not_found' });
    vi.mocked(librarySave).mockResolvedValue({ ok: true, data: { savedAt: 1 } });

    const { result } = renderHook(() => useAppStore());
    await act(async () => {
      await result.current.backupLibraryToCloud('persist-savedat-code');
    });

    const saved = result.current.librarySavedAt;
    expect(saved).toBeGreaterThan(0);
    // 回歸守門:librarySavedAt 曾被序列化進 blob 卻漏在持久化 effect 的依賴陣列,
    // 導致「備份完成→關掉分頁」後重開仍讀到舊 savedAt,衝突提示誤觸、自動上傳停擺。
    expect(readStore().librarySavedAt).toBe(saved);
  });

  it('備份成功即落地同步碼(啟用自動同步);disableAutoSync 清除', async () => {
    vi.useFakeTimers();
    seedEmptyDrafts();
    vi.mocked(libraryLoad).mockResolvedValue({ ok: false, code: 'not_found' });
    vi.mocked(librarySave).mockResolvedValue({ ok: true, data: { savedAt: 1 } });
    expect(localStorage.getItem('text-message:library-code')).toBeNull();

    const { result } = renderHook(() => useAppStore());
    await act(async () => {
      await result.current.backupLibraryToCloud('brand-new-code');
    });
    expect(localStorage.getItem('text-message:library-code')).toBe('brand-new-code');
    expect(result.current.librarySyncCode).toBe('brand-new-code');

    act(() => result.current.disableAutoSync());
    expect(localStorage.getItem('text-message:library-code')).toBeNull();
    expect(result.current.librarySyncCode).toBe('');
  });
});

/**
 * 頁內備份狀態列與 flush(2026-12-12 拍板):寫日記/貼便條的儲存區旁顯示備份現狀,
 * 待備份時才多出「立即備份」;另補「分頁隱藏時 flush」把 30 秒缺口修掉。
 * 這裡守三件真的會壞的事:①備份成功不得讓自動同步 effect 自我重掛(每 30 秒無限備份)、
 * ②待備份旗標要隨內容/備份正確翻面、③雲端較新時 flush 必須不動作(防舊蓋新)。
 */
describe('useAppStore:頁內備份狀態列與 flush(2026-12-12)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('待備份旗標:新增日記 → 日記待備份(便條不受影響);flush 後清掉', async () => {
    seedEmptyDrafts();
    vi.mocked(libraryLoad).mockResolvedValue({ ok: false, code: 'not_found' });
    vi.mocked(librarySave).mockResolvedValue({ ok: true, data: { savedAt: 1 } });

    const { result } = renderHook(() => useAppStore());
    // 先手動備份一次:啟用自動同步(狀態列只在已啟用時出現)
    await act(async () => {
      await result.current.backupLibraryToCloud('page-line-code');
    });
    expect(result.current.libraryAutoSyncOn).toBe(true);
    expect(result.current.diaryBackupPending).toBe(false);

    // 讓時鐘前進一點再寫入:updatedAt 必須晚於 savedAt(同毫秒不算更新)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
    act(() => {
      result.current.addDiaryEntry({ date: '2026-12-12', title: '測試', body: 'x'.repeat(100) });
    });
    expect(result.current.diaryBackupPending).toBe(true);
    expect(result.current.notesBackupPending).toBe(false);

    vi.mocked(librarySave).mockClear();
    await act(async () => {
      await result.current.flushLibraryBackup();
    });
    expect(librarySave).toHaveBeenCalledTimes(1);
    expect(result.current.diaryBackupPending).toBe(false);
  });

  it('雲端較新時 flushLibraryBackup 不動作(防舊蓋新,改由文庫雙向守門處理)', async () => {
    localStorage.setItem('text-message:library-code', 'conflict-flush-code');
    vi.mocked(libraryLoad).mockResolvedValue({
      ok: true,
      data: { v: 1, data: 'eA==', iv: 'aXY=', savedAt: 1896500000000 },
    });
    vi.mocked(librarySave).mockResolvedValue({ ok: true, data: { savedAt: 1 } });

    const { result } = renderHook(() => useAppStore());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(result.current.libraryCloudNewer).toBe(1896500000000);

    let ok: boolean | undefined;
    await act(async () => {
      ok = await result.current.flushLibraryBackup();
    });
    expect(ok).toBe(false);
    expect(librarySave).not.toHaveBeenCalled();
  });

  it('分頁隱藏時 flush:不等 30 秒就靜默備份,重複隱藏不重複送', async () => {
    vi.useFakeTimers();
    seedEmptyDrafts();
    localStorage.setItem('text-message:library-code', 'hide-flush-code');
    // 受控 promise 停在 libraryLoad:確保 30 秒計時器在 fake timers 下排程後才放行
    let releaseStartup!: (v: unknown) => void;
    vi.mocked(libraryLoad).mockImplementation(
      (() => new Promise((res) => { releaseStartup = res; })) as unknown as typeof libraryLoad,
    );
    vi.mocked(librarySave).mockResolvedValue({ ok: true, data: { savedAt: 1 } });

    renderHook(() => useAppStore());
    vi.useRealTimers();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 150));
    });
    vi.useFakeTimers();
    await act(async () => {
      releaseStartup({ ok: false, code: 'not_found' });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(librarySave).not.toHaveBeenCalled();

    // jsdom 預設 visible;蓋掉 getter 模擬切走/關掉分頁
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    try {
      vi.useRealTimers();
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        await new Promise((r) => setTimeout(r, 600));
      });
      expect(librarySave).toHaveBeenCalledTimes(1);

      /* 再隱藏一次不該又送一份。這一條同時是「備份成功不得讓 effect 自我重掛」的回歸守門:
         backupLibraryToCloud 成功後若 setLibraryStartup 每次都換新物件(libraryStartup 在
         自動同步 effect 的依賴陣列裡),effect 會重掛 → 重新註冊 fired=false 的監聽器 →
         這次 dispatch 就會送出第二份(而且 30 秒計時器也會跟著永久重排,每 30 秒備份一次)。 */
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        await new Promise((r) => setTimeout(r, 400));
      });
      expect(librarySave).toHaveBeenCalledTimes(1);
    } finally {
      Reflect.deleteProperty(document, 'visibilityState');
    }
  });
});

/**
 * 日記匯出到 vault(DIARY-PLAN D7):用假的 File System Access handle 跑完整流程。
 * 這裡守的是三件真的會壞的事:①既有檔案走 splice(手寫內容不能被動到)、
 * ②沒有檔案才新建、③戳記讓第二次按下不重寫(增量)。
 */
describe('useAppStore:日記匯出到 Obsidian vault', () => {
  /** 極簡假 vault:`files` 是「路徑 → 內容」的平面 map,目錄 handle 只記自己的前綴。 */
  function fakeVault(files: Record<string, string> = {}, writes: string[] = []) {
    const makeDir = (prefix: string): FileSystemDirectoryHandle =>
      ({
        name: prefix === '' ? 'MyVault' : prefix.replace(/\/$/, ''),
        getDirectoryHandle: async (seg: string) => makeDir(`${prefix}${seg}/`),
        getFileHandle: async (name: string, opts?: { create?: boolean }) => {
          const path = `${prefix}${name}`;
          if (!(path in files) && !opts?.create) {
            throw new DOMException('missing', 'NotFoundError');
          }
          return {
            getFile: async () => ({ text: async () => files[path] ?? '' }),
            createWritable: async () => ({
              write: async (content: string) => {
                files[path] = content;
                writes.push(path); // 「有沒有真的寫檔」要能被斷言(內容相同時應該不寫)
              },
              close: async () => {},
            }),
          };
        },
      }) as unknown as FileSystemDirectoryHandle;

    const win = window as unknown as { showDirectoryPicker?: () => Promise<FileSystemDirectoryHandle> };
    win.showDirectoryPicker = async () => makeDir('');
    return files;
  }

  afterEach(() => {
    delete (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker;
  });

  it('vault 沒有該天的檔案 → 依 life 範本新建,並記下戳記使第二次不重寫', async () => {
    const files = fakeVault();
    const { result } = renderHook(() => useAppStore());

    act(() =>
      result.current.addDiaryEntry({ date: '2026-10-24', title: '散步', body: '走了 3.5 公里' }),
    );
    await act(async () => {
      await result.current.exportDiaryToVault('all');
    });

    const written = files['daily/life/2026-10-24.md'];
    expect(written).toBeDefined();
    expect(written).toContain('type: life'); // 新建走範本形狀
    expect(written).toContain('## Moment Worth Remembering');
    expect(written).toContain('<!-- text-message:diary -->');
    expect(written).toContain('走了 3.5 公里');
    // 戳記落地在自己的鍵(不在日記鍵、也不在 v2)
    const stamps = JSON.parse(localStorage.getItem('text-message:diary-export:v1') ?? '{}');
    expect(stamps.stamps['2026-10-24']).toBeGreaterThan(0);
    expect(result.current.diaryExport.lastExportAt).toBeGreaterThan(0);

    // 增量:內容沒變 → 第二次按下不再寫入(把檔案換成哨兵,確認沒被蓋掉)
    files['daily/life/2026-10-24.md'] = 'SENTINEL';
    await act(async () => {
      await result.current.exportDiaryToVault('all');
    });
    expect(files['daily/life/2026-10-24.md']).toBe('SENTINEL');
  });

  /**
   * 戳記自我修復(2026-12-11):戳記是機器本地狀態(刻意不進雲端備份),清掉瀏覽器
   * 資料或換機後整個範圍都會被列為待寫——但 vault 那邊其實一字不差。這時應該
   * **不寫檔**(不白動 Obsidian 的修改時間)卻照記戳記,下次按下就誠實歸零。
   */
  it('戳記遺失但 vault 內容相同 → 不寫檔、照記戳記,toast 說已是最新', async () => {
    const files: Record<string, string> = {};
    const writes: string[] = [];
    fakeVault(files, writes);
    const { result } = renderHook(() => useAppStore());

    act(() =>
      result.current.addDiaryEntry({ date: '2026-10-24', title: '散步', body: '走了 3.5 公里' }),
    );
    // vault 先備好「已經匯出過」的檔案(與 app 會寫出的一字不差),戳記卻是空的
    const path = 'daily/life/2026-10-24.md';
    files[path] = buildNewVaultNote(result.current.diaryEntries, '2026-10-24');

    await act(async () => {
      await result.current.exportDiaryToVault('all');
    });

    expect(writes).toEqual([]); // 關鍵:一個檔都沒重寫
    const stamps = JSON.parse(localStorage.getItem('text-message:diary-export:v1') ?? '{}');
    expect(stamps.stamps['2026-10-24']).toBeGreaterThan(0); // 戳記補回來了
    expect(result.current.toastMessage).toContain('已是最新');
  });

  it('既有筆記 → 只換自己的標記區塊,手寫內容與 frontmatter 原封不動', async () => {
    const existing = [
      '---',
      'type: life',
      'mood: 😊 開心',
      '---',
      '',
      '## How I Felt',
      '',
      '- 我在 Obsidian 手寫的這行不能消失',
      '',
      '<!-- text-message:diary -->',
      '',
      '## 舊版',
      '',
      '舊內容',
      '<!-- /text-message:diary -->',
      '',
      '---',
      '*[[weekly-2026-W43]]*',
      '',
    ].join('\n');
    const files = fakeVault({ 'daily/life/2026-10-24.md': existing });
    const { result } = renderHook(() => useAppStore());

    act(() => result.current.addDiaryEntry({ date: '2026-10-24', title: '新版', body: '新內容' }));
    await act(async () => {
      await result.current.exportDiaryToVault('all');
    });

    const out = files['daily/life/2026-10-24.md'];
    expect(out).toContain('- 我在 Obsidian 手寫的這行不能消失');
    expect(out).toContain('mood: 😊 開心');
    expect(out).toContain('*[[weekly-2026-W43]]*');
    expect(out).toContain('新內容');
    expect(out).not.toContain('舊內容');
    expect(out.split('<!-- text-message:diary -->')).toHaveLength(2); // 沒有重複插入
  });
});

describe('useAppStore:日記 P2 路徑 B(條目卡生成貼文,2026-11-03)', () => {
  it('無 key 僅提示不呼叫 Gemini;有 key → generateJournalPost 帶標題/心情,成功回傳文字並可帶入編發器', async () => {
    const { result } = renderHook(() => useAppStore());
    act(() =>
      result.current.addDiaryEntry({ date: '2026-11-03', title: '晨走', body: '今天的內容'.repeat(30), mood: '😊 開心' }),
    );
    const entry = result.current.diaryEntries[0];

    let r: { ok: boolean; text?: string } | undefined;
    await act(async () => {
      r = await result.current.generateDiaryPostFromEntry(entry);
    });
    expect(r?.ok).toBe(false);
    expect(generateJournalPost).not.toHaveBeenCalled();

    act(() => result.current.setGeminiKey('AQ.test-key-for-diary'));
    vi.mocked(generateJournalPost).mockResolvedValue({ ok: true, text: '生成好的貼文' });
    await act(async () => {
      r = await result.current.generateDiaryPostFromEntry(entry);
    });
    expect(r).toEqual({ ok: true, text: '生成好的貼文' });
    expect(generateJournalPost).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: 'AQ.test-key-for-diary',
        entryTitle: '晨走',
        moodHint: '😊 開心',
        entryBody: entry.body,
      }),
    );

    act(() => result.current.insertDiaryPostText('生成好的貼文'));
    expect(result.current.draftText).toContain('生成好的貼文');
    expect(result.current.activeTab).toBe('draft');
  });

  it('生成失敗(如 quota)→ 回傳 ok:false(錯誤文案由 toast 呈現)', async () => {
    const { result } = renderHook(() => useAppStore());
    act(() => result.current.setGeminiKey('AQ.test-key-for-diary-2'));
    act(() => result.current.addDiaryEntry({ date: '2026-11-03', title: '', body: '另一段內容'.repeat(30) }));
    vi.mocked(generateJournalPost).mockResolvedValue({ ok: false, code: 'quota' });
    let r: { ok: boolean } | undefined;
    await act(async () => {
      r = await result.current.generateDiaryPostFromEntry(result.current.diaryEntries[0]);
    });
    expect(r?.ok).toBe(false);
  });
});

describe('useAppStore:便條匯出到 Obsidian vault(POST-PLAN P3,2026-11-12)', () => {
  /** 極簡假 vault(同日記匯出測試的 fakeVault,獨立一份供本 describe 使用)。 */
  function fakeVault(files: Record<string, string> = {}, writes: string[] = []) {
    const makeDir = (prefix: string): FileSystemDirectoryHandle =>
      ({
        name: prefix === '' ? 'MyVault' : prefix.replace(/\/$/, ''),
        getDirectoryHandle: async (seg: string) => makeDir(`${prefix}${seg}/`),
        getFileHandle: async (name: string, opts?: { create?: boolean }) => {
          const path = `${prefix}${name}`;
          if (!(path in files) && !opts?.create) {
            throw new DOMException('missing', 'NotFoundError');
          }
          return {
            getFile: async () => ({ text: async () => files[path] ?? '' }),
            createWritable: async () => ({
              write: async (content: string) => {
                files[path] = content;
                writes.push(path); // 「有沒有真的寫檔」要能被斷言(內容相同時應該不寫)
              },
              close: async () => {},
            }),
          };
        },
      }) as unknown as FileSystemDirectoryHandle;
    (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker = async () =>
      makeDir('');
    return files;
  }

  afterEach(() => {
    delete (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker;
  });

  it('沒有檔案 → notes/ 下新建(frontmatter+標記區塊)、戳記落地自己的鍵;增量=第二次按下不重寫', async () => {
    const files = fakeVault();
    const { result } = renderHook(() => useAppStore());
    act(() =>
      result.current.addNote({
        kind: 'article',
        title: '值得讀的文章',
        body: '要点整理',
        tags: ['AI'],
        url: 'https://example.com/a',
      }),
    );
    const note = result.current.notes[0];

    await act(async () => {
      await result.current.exportNotesToVault('all');
    });

    const path = `notes/${noteFileName(note)}`;
    expect(files[path]).toBeDefined();
    expect(files[path]).toContain('source: text-message-post');
    expect(files[path]).toContain('<!-- text-message:note -->');
    expect(files[path]).toContain('https://example.com/a');
    // 戳記落地在自己的鍵(不等於日記戳記鍵、不在 notes:v1、不在 v2)
    const stamps = JSON.parse(localStorage.getItem('text-message:notes-export:v1') ?? '{}');
    expect(stamps.stamps[note.id]).toBe(note.updatedAt);
    expect(result.current.notesExport.lastExportAt).toBeGreaterThan(0);

    // 增量:內容沒變 → 第二次按下不再寫入(哨兵確認沒被蓋掉)
    files[path] = 'SENTINEL';
    await act(async () => {
      await result.current.exportNotesToVault('all');
    });
    expect(files[path]).toBe('SENTINEL');
  });

  it('戳記遺失但 vault 內容相同 → 不寫檔、照記戳記(同日記的自我修復)', async () => {
    const files: Record<string, string> = {};
    const writes: string[] = [];
    fakeVault(files, writes);
    const { result } = renderHook(() => useAppStore());
    act(() => result.current.addNote({ kind: 'note', title: '備忘', body: '一句話', tags: [] }));
    const note = result.current.notes[0];
    files[`notes/${noteFileName(note)}`] = buildNoteMarkdown(note);

    await act(async () => {
      await result.current.exportNotesToVault('all');
    });

    expect(writes).toEqual([]);
    const stamps = JSON.parse(localStorage.getItem('text-message:notes-export:v1') ?? '{}');
    expect(stamps.stamps[note.id]).toBe(note.updatedAt);
    expect(result.current.toastMessage).toContain('已是最新');
  });

  it('改標題 → 以新檔名寫新檔,舊檔凍結留在原地(凍結語意)', async () => {
    const files = fakeVault();
    const { result } = renderHook(() => useAppStore());
    act(() => result.current.addNote({ kind: 'idea', title: '舊標題', body: '內容', tags: [] }));
    const note = result.current.notes[0];
    await act(async () => {
      await result.current.exportNotesToVault('all');
    });
    const oldPath = `notes/${noteFileName(note)}`;
    expect(files[oldPath]).toContain('# 舊標題');

    act(() =>
      result.current.updateNote(note.id, { kind: 'idea', title: '新標題', body: '內容', tags: [] }),
    );
    const renamed = result.current.notes[0];
    await act(async () => {
      await result.current.exportNotesToVault('all');
    });

    const newPath = `notes/${noteFileName(renamed)}`;
    expect(newPath).not.toBe(oldPath);
    expect(files[newPath]).toContain('# 新標題');
    expect(files[oldPath]).toContain('# 舊標題'); // 舊檔原封不動
  });
});

describe('useAppStore:管線 A(diary-ai 本機日記來源,2026-11-25)', () => {
  /** 掛載後等狀態查詢 settle(threads 依 mock 變 connected)——topUp 的硬前置。 */
  async function settleThreads() {
    vi.mocked(checkThreadsStatus).mockResolvedValue({ ok: true, data: { connected: true } });
  }

  it('補糧:日記→同構素材→Gemini 生成(帶 moodHint)→逐日排程;usedJournalDates 只記成功日', async () => {
    await settleThreads();
    vi.mocked(generateJournalPost).mockResolvedValue({ ok: true, text: '生成的貼文' });
    const { result } = renderHook(() => useAppStore());
    await act(async () => {}); // 掛載的非同步狀態查詢結束

    act(() => result.current.updateAutoPipeline({ enabled: true, source: 'diary-ai', horizonDays: 7 }));
    act(() => result.current.setGeminiKey('AQ.pipeline-a-key'));
    act(() =>
      result.current.addDiaryEntry({ date: '2026-11-18', title: '晨走', body: '第一篇日記內容'.repeat(20), mood: '😊 開心' }),
    );
    act(() => result.current.addDiaryEntry({ date: '2026-11-19', title: '', body: '第二篇日記內容'.repeat(20) }));

    let n = -99;
    await act(async () => {
      n = await result.current.topUpPipeline();
    });
    expect(n).toBe(2);
    expect(generateJournalPost).toHaveBeenCalledTimes(2);
    // 選料新→舊:11-19(無標題無心情)先生成、11-18(帶標題與心情)後生成
    expect(vi.mocked(generateJournalPost).mock.calls[0][0].entryBody).toContain('第二篇');
    expect(vi.mocked(generateJournalPost).mock.calls[0][0].moodHint).toBeUndefined();
    expect(vi.mocked(generateJournalPost).mock.calls[1][0].entryTitle).toBe('晨走');
    expect(vi.mocked(generateJournalPost).mock.calls[1][0].moodHint).toBe('😊 開心');
    expect(scheduleThreadsPost).toHaveBeenCalledTimes(2);
    // 排程順序=預排日期順序(明天起);文字=生成結果
    expect(vi.mocked(scheduleThreadsPost).mock.calls[0][0].text).toBe('生成的貼文');
    expect(result.current.autoPipeline.usedJournalDates).toEqual(['2026-11-19', '2026-11-18']);
    const dayAfter = new Date();
    dayAfter.setDate(dayAfter.getDate() + 2);
    expect(result.current.autoPipeline.queuedThrough).toBe(toISODate(dayAfter));
    expect(result.current.toastMessage).toContain('已排 2 天');
  });

  it('硬前置不符誠實提示:無 key → -3;無日記 → -3;素材全用過 → 0(都不偷跑範本)', async () => {
    await settleThreads();
    const { result } = renderHook(() => useAppStore());
    await act(async () => {});
    act(() => result.current.updateAutoPipeline({ enabled: true, source: 'diary-ai' }));

    let n = -99;
    await act(async () => {
      n = await result.current.topUpPipeline();
    });
    expect(n).toBe(-3);
    expect(result.current.toastMessage).toContain('Gemini key');

    act(() => result.current.setGeminiKey('AQ.pipeline-a-key-2'));
    await act(async () => {
      n = await result.current.topUpPipeline();
    });
    expect(n).toBe(-3);
    expect(result.current.toastMessage).toContain('寫日記還沒有任何條目');

    act(() => result.current.addDiaryEntry({ date: '2026-11-18', title: '', body: '唯一一篇'.repeat(20) }));
    act(() => result.current.updateAutoPipeline({ usedJournalDates: ['2026-11-18'] }));
    await act(async () => {
      n = await result.current.topUpPipeline();
    });
    expect(n).toBe(0);
    expect(result.current.toastMessage).toContain('日記素材已全部用過');
    expect(generateJournalPost).not.toHaveBeenCalled();
    expect(scheduleThreadsPost).not.toHaveBeenCalled();
  });

  it('quota 中止=半成品照排:已成功者保留、後續不試;游標只推進到成功那天', async () => {
    await settleThreads();
    vi.mocked(generateJournalPost)
      .mockResolvedValueOnce({ ok: true, text: '第一篇成功' })
      .mockResolvedValueOnce({ ok: false, code: 'quota' });
    const { result } = renderHook(() => useAppStore());
    await act(async () => {});
    act(() => result.current.updateAutoPipeline({ enabled: true, source: 'diary-ai', horizonDays: 7 }));
    act(() => result.current.setGeminiKey('AQ.pipeline-a-key-3'));
    act(() => result.current.addDiaryEntry({ date: '2026-11-19', title: '', body: '較新的素材'.repeat(20) }));
    act(() => result.current.addDiaryEntry({ date: '2026-11-18', title: '', body: '較舊的素材'.repeat(20) }));

    let n = -99;
    await act(async () => {
      n = await result.current.topUpPipeline();
    });
    expect(n).toBe(1);
    expect(generateJournalPost).toHaveBeenCalledTimes(2); // 第二次失敗後中止,沒有第三次
    expect(scheduleThreadsPost).toHaveBeenCalledTimes(1);
    expect(result.current.autoPipeline.usedJournalDates).toEqual(['2026-11-19']);
    expect(result.current.autoPipeline.queuedThrough).toBe(tomorrowISO()); // 只排到明天
    expect(result.current.toastMessage).toContain('已排 1 天');
  });
});

describe('useAppStore:雲端佇列回填發文趨勢(風險 9,2026-12-07)', () => {
  const doneItem = {
    id: 'q1',
    platform: 'threads',
    text: '自動發的貼文\n第二行',
    publishAt: new Date(2026, 11, 1, 9, 0).getTime(),
    status: 'done' as const,
    attempts: 1,
    postId: 'p1',
  };

  it('載入佇列後 done 項目補進 publishedHistory;pending 不記、重複載入不重複', async () => {
    vi.mocked(checkThreadsStatus).mockResolvedValue({ ok: true, data: { connected: true } });
    vi.mocked(listThreadsQueue).mockResolvedValue({
      ok: true,
      data: {
        items: [
          doneItem,
          { id: 'q2', platform: 'threads', text: '還沒發', publishAt: Date.now() + 86_400_000, status: 'pending', attempts: 0 },
        ],
      },
    });
    const { result } = renderHook(() => useAppStore());
    await act(async () => {}); // 掛載的狀態查詢 settle
    expect(result.current.publishedHistory).toHaveLength(0);

    await act(async () => {
      await result.current.threadsProxy.loadQueue();
    });
    expect(result.current.publishedHistory.map((p) => p.id)).toEqual(['q-q1']);
    expect(result.current.publishedHistory[0].title).toBe('自動發的貼文');
    expect(result.current.publishedHistory[0].platform).toBe('threads');
    expect(result.current.publishedHistory[0].date).toBe('2026-12-01');
    // 回填是真實記錄 → 立刻落地(不是只存在記憶體)
    expect((readStore().publishedHistory as unknown[])).toHaveLength(1);

    // 冪等:再讀一次同一批佇列不會記第二筆
    await act(async () => {
      await result.current.threadsProxy.loadQueue();
    });
    expect(result.current.publishedHistory).toHaveLength(1);
  });

  it('人工已標記過的同一篇不重複(同平台+同日+同內文)', async () => {
    vi.mocked(checkThreadsStatus).mockResolvedValue({ ok: true, data: { connected: true } });
    vi.mocked(listThreadsQueue).mockResolvedValue({ ok: true, data: { items: [doneItem] } });
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        publishedHistory: [
          {
            id: 'hp-manual',
            platform: 'threads',
            title: '自動發的貼文',
            content: '自動發的貼文\n第二行',
            date: '2026-12-01',
            time: '09:05',
          },
        ],
      }),
    );
    const { result } = renderHook(() => useAppStore());
    await act(async () => {});
    await act(async () => {
      await result.current.threadsProxy.loadQueue();
    });
    expect(result.current.publishedHistory.map((p) => p.id)).toEqual(['hp-manual']);
  });
});

describe('useAppStore:無人值守補池(架構 2 / P4,2026-12-08)', () => {
  /** 掛載前置:Threads 已連線(fillPool 的硬前置,與 topUpPipeline 同)。 */
  async function connected() {
    vi.mocked(checkThreadsStatus).mockResolvedValue({ ok: true, data: { connected: true } });
  }

  it('存量夠就不生成:回 0、不碰 Gemini、不寫池', async () => {
    await connected();
    // 想備 7 天、池內已有 7 篇 → poolTopUpCount = 0
    vi.mocked(listPool).mockResolvedValue({
      ok: true,
      data: { items: [], size: 7, limit: 120 },
    });
    const { result } = renderHook(() => useAppStore());
    await act(async () => {});
    act(() =>
      result.current.updateAutoPipeline({
        enabled: true,
        mode: 'cloud-rule',
        source: 'diary-ai',
        horizonDays: 7,
      }),
    );
    act(() => result.current.setGeminiKey('AQ.p4-key-enough'));
    act(() => result.current.addDiaryEntry({ date: '2026-12-05', title: '', body: '素材'.repeat(40) }));

    let n = -99;
    await act(async () => {
      n = await result.current.fillPool();
    });
    expect(n).toBe(0);
    expect(result.current.toastMessage).toContain('池內已有 7 篇');
    expect(generateJournalPost).not.toHaveBeenCalled();
    expect(addPoolItems).not.toHaveBeenCalled();
  });

  it('日記來源:生成成品 → 整批送進池(完整請求形狀);游標推進、queuedThrough 不動', async () => {
    await connected();
    vi.mocked(listPool).mockResolvedValue({ ok: true, data: { items: [], size: 0, limit: 120 } });
    vi.mocked(addPoolItems).mockResolvedValue({
      ok: true,
      data: { added: 2, size: 2, limit: 120 },
    });
    vi.mocked(generateJournalPost).mockResolvedValue({ ok: true, text: '池裡的貼文' });
    const { result } = renderHook(() => useAppStore());
    await act(async () => {});
    act(() =>
      result.current.updateAutoPipeline({
        enabled: true,
        mode: 'cloud-rule',
        source: 'diary-ai',
        horizonDays: 2,
      }),
    );
    act(() => result.current.setGeminiKey('AQ.p4-key-fill'));
    act(() => result.current.addDiaryEntry({ date: '2026-12-04', title: '', body: '較舊素材'.repeat(30) }));
    act(() => result.current.addDiaryEntry({ date: '2026-12-05', title: '', body: '較新素材'.repeat(30) }));

    let n = -99;
    await act(async () => {
      n = await result.current.fillPool();
    });
    expect(n).toBe(2);
    expect(generateJournalPost).toHaveBeenCalledTimes(2);
    // 送池是一次請求帶整批(worker 逐筆寫 KV);平台與來源一併帶上
    expect(addPoolItems).toHaveBeenCalledTimes(1);
    const sent = vi.mocked(addPoolItems).mock.calls[0][0];
    expect(sent.texts).toEqual(['池裡的貼文', '池裡的貼文']);
    expect(sent.platform).toBe('threads');
    expect(sent.source).toBe('diary-ai');
    // 選料新→舊;素材去重游標只記真的進了池的那幾筆
    expect(result.current.autoPipeline.usedJournalDates).toEqual(['2026-12-05', '2026-12-04']);
    // 這個模式沒有「排到哪天」——發幾天由池存量決定,游標刻意不動
    expect(result.current.autoPipeline.queuedThrough).toBe('');
    expect(scheduleThreadsPost).not.toHaveBeenCalled(); // 補池不碰佇列(worker 到點才排)
    expect(result.current.toastMessage).toContain('已補 2 篇進池');
  });

  it('池滿:回 -1、用可行動的專屬提示(不收斂成通用失敗),游標不推進', async () => {
    await connected();
    vi.mocked(listPool).mockResolvedValue({ ok: true, data: { items: [], size: 0, limit: 120 } });
    vi.mocked(addPoolItems).mockResolvedValue({ ok: false, code: 'pool_full' });
    vi.mocked(generateJournalPost).mockResolvedValue({ ok: true, text: '會被拒的貼文' });
    const { result } = renderHook(() => useAppStore());
    await act(async () => {});
    act(() =>
      result.current.updateAutoPipeline({
        enabled: true,
        mode: 'cloud-rule',
        source: 'diary-ai',
        horizonDays: 1,
      }),
    );
    act(() => result.current.setGeminiKey('AQ.p4-key-full'));
    act(() => result.current.addDiaryEntry({ date: '2026-12-05', title: '', body: '素材'.repeat(40) }));

    let n = -99;
    await act(async () => {
      n = await result.current.fillPool();
    });
    expect(n).toBe(-1);
    expect(result.current.toastMessage).toContain('內容池已滿');
    expect(result.current.autoPipeline.usedJournalDates).toEqual([]); // 沒進池就不算用過
  });

  it('worker 只收了一部分:游標只推進 added 筆(剩下的素材下次還能用)', async () => {
    await connected();
    vi.mocked(listPool).mockResolvedValue({ ok: true, data: { items: [], size: 0, limit: 120 } });
    vi.mocked(addPoolItems).mockResolvedValue({ ok: true, data: { added: 1, size: 1, limit: 120 } });
    vi.mocked(generateJournalPost).mockResolvedValue({ ok: true, text: '部分成功' });
    const { result } = renderHook(() => useAppStore());
    await act(async () => {});
    act(() =>
      result.current.updateAutoPipeline({
        enabled: true,
        mode: 'cloud-rule',
        source: 'diary-ai',
        horizonDays: 2,
      }),
    );
    act(() => result.current.setGeminiKey('AQ.p4-key-partial'));
    act(() => result.current.addDiaryEntry({ date: '2026-12-04', title: '', body: '較舊素材'.repeat(30) }));
    act(() => result.current.addDiaryEntry({ date: '2026-12-05', title: '', body: '較新素材'.repeat(30) }));

    let n = -99;
    await act(async () => {
      n = await result.current.fillPool();
    });
    expect(n).toBe(1);
    expect(result.current.autoPipeline.usedJournalDates).toEqual(['2026-12-05']);
    expect(result.current.toastMessage).toContain('已補 1 篇進池');
  });

  it('讀不到池就不生成(避免白燒 Gemini 配額):回 -1 並誠實提示', async () => {
    await connected();
    vi.mocked(listPool).mockResolvedValue({ ok: false, code: 'network' });
    const { result } = renderHook(() => useAppStore());
    await act(async () => {});
    act(() =>
      result.current.updateAutoPipeline({ enabled: true, mode: 'cloud-rule', source: 'diary-ai' }),
    );
    act(() => result.current.setGeminiKey('AQ.p4-key-netfail'));
    act(() => result.current.addDiaryEntry({ date: '2026-12-05', title: '', body: '素材'.repeat(40) }));

    let n = -99;
    await act(async () => {
      n = await result.current.fillPool();
    });
    expect(n).toBe(-1);
    expect(result.current.toastMessage).toContain('讀取內容池失敗');
    expect(generateJournalPost).not.toHaveBeenCalled();
  });

  it('規則寫入:帶上瀏覽器時區偏移(worker 只做純算術);invalid_time 用專屬提示', async () => {
    await connected();
    const { result } = renderHook(() => useAppStore());
    await act(async () => {});
    act(() => result.current.updateAutoPipeline({ time: '08:30', mode: 'cloud-rule' }));

    let ok = false;
    await act(async () => {
      ok = await result.current.saveCloudRule(true);
    });
    expect(ok).toBe(true);
    const sent = vi.mocked(savePostingRule).mock.calls[0][0];
    expect(sent.enabled).toBe(true);
    expect(sent.platform).toBe('threads');
    expect(sent.time).toBe('08:30');
    expect(sent.tzOffsetMinutes).toBe(new Date().getTimezoneOffset());
    expect(result.current.toastMessage).toContain('無人值守');

    vi.mocked(savePostingRule).mockResolvedValueOnce({ ok: false, code: 'invalid_time' });
    await act(async () => {
      ok = await result.current.saveCloudRule(true);
    });
    expect(ok).toBe(false);
    expect(result.current.toastMessage).toContain('時間格式');
  });
});
