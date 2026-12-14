/**
 * 平台代發後端 client(階段三前端串接):URL 組裝為純函式,
 * fetch 可注入測試;所有錯誤統一為 BackendErrorCode(不向外拋例外)。
 * 資料邊界紅線:只送貼文內容與 installId,絕不送 emails/AI key。
 */

import { BACKEND_API_KEY } from './config';

export type BackendErrorCode =
  | 'network'
  | 'not_connected'
  | 'invalid_text'
  | 'invalid_publish_at'
  | 'invalid_install_id'
  | 'not_found'
  | 'not_pending'
  | 'forbidden_origin'
  | 'publish_failed'
  /** 代管 token 已過期且無法自動續約 → 需重新連接(2026-12-13)。 */
  | 'token_expired'
  /** 後端啟用 WORKER_API_KEY 但請求未帶或帶錯 Bearer 憑證(2026-12-13)。 */
  | 'unauthorized'
  /** FB 系統工作人員模式的 token 存於 worker secret,不可由前端 API 撤銷(2026-12-13)。 */
  | 'system_mode_readonly'
  /** 代管 token 缺 threads_read_replies 等唯讀權限 → 需重新連接(2026-10-14)。 */
  | 'scope_required'
  /** 平台唯讀 API 讀取失敗(非權限問題)。 */
  | 'read_failed'
  /** 無人值守內容池已滿(架構 2 / P4,2026-12-08;可行動=先清池或等它發完)。 */
  | 'pool_full'
  /** 規則時間格式不符(同前批,使用者輸入造成,需如實傳到 UI)。 */
  | 'invalid_time'
  | 'unknown';

export type BackendResult<T> = { ok: true; data: T } | { ok: false; code: BackendErrorCode };

export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

export interface ThreadsQueueItemView {
  id: string;
  /** 佇列項目平台:'threads' | 'facebook'(舊資料無此欄位 = threads)。 */
  platform?: string;
  text: string;
  publishAt: number;
  status: 'pending' | 'done' | 'failed' | 'cancelled';
  attempts: number;
  lastError?: string;
  postId?: string;
}

/** OAuth 起始 URL(瀏覽器新分頁開啟;state 由 worker 簽章)。 */
export function threadsAuthStartUrl(base: string, installId: string): string {
  return `${base}/auth/threads/start?install=${encodeURIComponent(installId)}`;
}

/** Facebook OAuth 起始 URL(2026-09-30;同款簽章 state)。 */
export function facebookAuthStartUrl(base: string, installId: string): string {
  return `${base}/auth/facebook/start?install=${encodeURIComponent(installId)}`;
}

async function requestJson<T>(
  url: string,
  init: RequestInit,
  fetcher: Fetcher,
): Promise<BackendResult<T>> {
  let resp: Response;
  try {
    resp = await fetcher(url, init);
  } catch {
    return { ok: false, code: 'network' };
  }
  let body: unknown = null;
  try {
    body = await resp.json();
  } catch {
    body = null;
  }
  if (!resp.ok) {
    const code = (body as { error?: string } | null)?.error;
    // 2026-12-13:優先辨識 worker 明確回傳的結構化 error code(包含 HTTP 502 的
    // publish_failed / read_failed),不再被 5xx 統一壓成 unknown;非 JSON 的 5xx
    // (如上游 502 HTML 或純文字)仍安全收斂為 unknown。
    const known: BackendErrorCode[] = [
      'not_connected',
      'invalid_text',
      'invalid_publish_at',
      'invalid_install_id',
      'not_found',
      'not_pending',
      'forbidden_origin',
      'publish_failed',
      'token_expired',
      'unauthorized',
      'system_mode_readonly',
      'scope_required',
      'read_failed',
      'pool_full',
      'invalid_time',
    ];
    return {
      ok: false,
      code: known.includes(code as BackendErrorCode) ? (code as BackendErrorCode) : 'unknown',
    };
  }
  return { ok: true, data: body as T };
}

function jsonInit(method: 'GET' | 'POST', body?: unknown, apiKey = BACKEND_API_KEY): RequestInit {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  return {
    method,
    headers: Object.keys(headers).length ? headers : undefined,
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

export function checkThreadsStatus(opts: {
  base: string;
  installId: string;
  apiKey?: string;
  fetcher?: Fetcher;
}): Promise<BackendResult<{ connected: boolean }>> {
  return requestJson(
    `${opts.base}/api/threads/status?install=${encodeURIComponent(opts.installId)}`,
    jsonInit('GET', undefined, opts.apiKey),
    opts.fetcher ?? fetch,
  );
}

export function disconnectThreads(opts: {
  base: string;
  installId: string;
  apiKey?: string;
  fetcher?: Fetcher;
}): Promise<BackendResult<{ ok: boolean }>> {
  return requestJson(
    `${opts.base}/api/threads/disconnect`,
    jsonInit('POST', { installId: opts.installId }, opts.apiKey),
    opts.fetcher ?? fetch,
  );
}

export function publishThreadsNow(opts: {
  base: string;
  installId: string;
  text: string;
  apiKey?: string;
  fetcher?: Fetcher;
}): Promise<BackendResult<{ id: string }>> {
  return requestJson(
    `${opts.base}/api/threads/publish`,
    jsonInit('POST', { installId: opts.installId, text: opts.text }, opts.apiKey),
    opts.fetcher ?? fetch,
  );
}

/** Threads 互動(唯讀代讀;worker 不儲存,每次都是當下的即時結果)。 */
export interface ThreadsInteractionView {
  id: string;
  username: string;
  text: string;
  permalink: string;
  /** ms epoch;平台給了壞時間戳時為 0。 */
  timestamp: number;
  postId: string;
  postSnippet: string;
}

/**
 * 讀取最近互動(2026-10-14)。worker 以代管 token 打 Threads 唯讀 API 後直接轉傳,
 * 不落地儲存;`scanned` = 本輪掃描的自己貼文篇數(UI 誠實標示範圍)。
 */
export function fetchThreadsInteractions(opts: {
  base: string;
  installId: string;
  apiKey?: string;
  fetcher?: Fetcher;
}): Promise<BackendResult<{ items: ThreadsInteractionView[]; scanned: number }>> {
  return requestJson(
    `${opts.base}/api/threads/interactions?install=${encodeURIComponent(opts.installId)}`,
    jsonInit('GET', undefined, opts.apiKey),
    opts.fetcher ?? fetch,
  );
}

/** Threads 24h 發佈額度(PIPELINE-PLAN P5,2026-12-13;唯讀代讀、不寫 KV)。 */
export interface ThreadsQuotaView {
  usage: number;
  total: number;
  durationSec: number;
  remaining: number;
}

export function fetchThreadsQuota(opts: {
  base: string;
  installId: string;
  apiKey?: string;
  fetcher?: Fetcher;
}): Promise<BackendResult<ThreadsQuotaView>> {
  return requestJson(
    `${opts.base}/api/threads/quota?install=${encodeURIComponent(opts.installId)}`,
    jsonInit('GET', undefined, opts.apiKey),
    opts.fetcher ?? fetch,
  );
}

/** FB 粉專狀態(2026-09-30):connected + pageName + mode(未連線時 pageName 為 null)。 */
export function checkFacebookStatus(opts: {
  base: string;
  installId: string;
  apiKey?: string;
  fetcher?: Fetcher;
}): Promise<BackendResult<{ connected: boolean; pageName: string | null; mode?: 'system' | 'oauth' }>> {
  return requestJson(
    `${opts.base}/api/facebook/status?install=${encodeURIComponent(opts.installId)}`,
    jsonInit('GET', undefined, opts.apiKey),
    opts.fetcher ?? fetch,
  );
}

export function disconnectFacebook(opts: {
  base: string;
  installId: string;
  apiKey?: string;
  fetcher?: Fetcher;
}): Promise<BackendResult<{ ok: boolean }>> {
  return requestJson(
    `${opts.base}/api/facebook/disconnect`,
    jsonInit('POST', { installId: opts.installId }, opts.apiKey),
    opts.fetcher ?? fetch,
  );
}

export function publishFacebookNow(opts: {
  base: string;
  installId: string;
  text: string;
  apiKey?: string;
  fetcher?: Fetcher;
}): Promise<BackendResult<{ id: string }>> {
  return requestJson(
    `${opts.base}/api/facebook/publish`,
    jsonInit('POST', { installId: opts.installId, text: opts.text }, opts.apiKey),
    opts.fetcher ?? fetch,
  );
}

export function scheduleThreadsPost(opts: {
  base: string;
  installId: string;
  text: string;
  publishAt: number;
  apiKey?: string;
  fetcher?: Fetcher;
}): Promise<BackendResult<{ itemId: string }>> {
  return requestJson(
    `${opts.base}/api/schedule`,
    jsonInit('POST', { installId: opts.installId, text: opts.text, publishAt: opts.publishAt }, opts.apiKey),
    opts.fetcher ?? fetch,
  );
}

/** FB 粉專排程(platform='facebook';佇列與 Threads 共用,由 worker cron 依平台代發)。 */
export function scheduleFacebookPost(opts: {
  base: string;
  installId: string;
  text: string;
  publishAt: number;
  apiKey?: string;
  fetcher?: Fetcher;
}): Promise<BackendResult<{ itemId: string }>> {
  return requestJson(
    `${opts.base}/api/schedule`,
    jsonInit('POST', {
      installId: opts.installId,
      text: opts.text,
      publishAt: opts.publishAt,
      platform: 'facebook',
    }, opts.apiKey),
    opts.fetcher ?? fetch,
  );
}

/** LinkedIn(2026-10-07):狀態(connected+memberName)、立即發佈、排程(platform='linkedin')。 */
export function linkedinAuthStartUrl(base: string, installId: string): string {
  return `${base}/auth/linkedin/start?install=${encodeURIComponent(installId)}`;
}

export function checkLinkedInStatus(opts: {
  base: string;
  installId: string;
  apiKey?: string;
  fetcher?: Fetcher;
}): Promise<BackendResult<{ connected: boolean; memberName: string | null }>> {
  return requestJson(
    `${opts.base}/api/linkedin/status?install=${encodeURIComponent(opts.installId)}`,
    jsonInit('GET', undefined, opts.apiKey),
    opts.fetcher ?? fetch,
  );
}

export function disconnectLinkedIn(opts: {
  base: string;
  installId: string;
  apiKey?: string;
  fetcher?: Fetcher;
}): Promise<BackendResult<{ ok: boolean }>> {
  return requestJson(
    `${opts.base}/api/linkedin/disconnect`,
    jsonInit('POST', { installId: opts.installId }, opts.apiKey),
    opts.fetcher ?? fetch,
  );
}

export function publishLinkedInNow(opts: {
  base: string;
  installId: string;
  text: string;
  apiKey?: string;
  fetcher?: Fetcher;
}): Promise<BackendResult<{ id: string }>> {
  return requestJson(
    `${opts.base}/api/linkedin/publish`,
    jsonInit('POST', { installId: opts.installId, text: opts.text }, opts.apiKey),
    opts.fetcher ?? fetch,
  );
}

export function scheduleLinkedInPost(opts: {
  base: string;
  installId: string;
  text: string;
  publishAt: number;
  apiKey?: string;
  fetcher?: Fetcher;
}): Promise<BackendResult<{ itemId: string }>> {
  return requestJson(
    `${opts.base}/api/schedule`,
    jsonInit('POST', {
      installId: opts.installId,
      text: opts.text,
      publishAt: opts.publishAt,
      platform: 'linkedin',
    }),
    opts.fetcher ?? fetch,
  );
}

export function listThreadsQueue(opts: {
  base: string;
  installId: string;
  fetcher?: Fetcher;
}): Promise<BackendResult<{ items: ThreadsQueueItemView[] }>> {
  return requestJson(
    `${opts.base}/api/queue?install=${encodeURIComponent(opts.installId)}`,
    jsonInit('GET'),
    opts.fetcher ?? fetch,
  );
}

export function cancelThreadsQueueItem(opts: {
  base: string;
  installId: string;
  itemId: string;
  fetcher?: Fetcher;
}): Promise<BackendResult<{ ok: boolean }>> {
  return requestJson(
    `${opts.base}/api/queue/cancel`,
    jsonInit('POST', { installId: opts.installId, itemId: opts.itemId }),
    opts.fetcher ?? fetch,
  );
}

/**
 * 無人值守發文:規則 + 內容池(架構 2 / P4,2026-12-08)。
 * 紅線不變:池裡只有**瀏覽器生成好的貼文成品文字**,生成仍只在瀏覽器
 * ——所以這是「無人**發佈**」,池見底仍要開站補。
 */
export interface PostingRuleView {
  enabled: boolean;
  platform: string;
  /** 'HH:mm',本機時區。 */
  time: string;
  tzOffsetMinutes: number;
  /** 啟用當日(本機 YYYY-MM-DD):當天不補發,從隔天起算。 */
  startDate: string;
  lastFiredDate?: string;
  lastFiredAt?: number;
}

export interface PoolItemView {
  id: string;
  text: string;
  createdAt: number;
  source?: string;
}

export function getPostingRule(opts: {
  base: string;
  installId: string;
  platform?: string;
  fetcher?: Fetcher;
}): Promise<BackendResult<{ rule: PostingRuleView | null }>> {
  const qs =
    opts.platform && opts.platform !== 'threads'
      ? `&platform=${encodeURIComponent(opts.platform)}`
      : '';
  return requestJson(
    `${opts.base}/api/rule?install=${encodeURIComponent(opts.installId)}${qs}`,
    jsonInit('GET'),
    opts.fetcher ?? fetch,
  );
}

/** 寫入規則。`tzOffsetMinutes` 一律由瀏覽器給(worker 不做 IANA 時區換算,見 worker/src/pipeline/rule.ts 檔頭)。 */
export function savePostingRule(opts: {
  base: string;
  installId: string;
  enabled: boolean;
  platform: string;
  time: string;
  tzOffsetMinutes: number;
  fetcher?: Fetcher;
}): Promise<BackendResult<{ rule: PostingRuleView }>> {
  return requestJson(
    `${opts.base}/api/rule`,
    jsonInit('POST', {
      installId: opts.installId,
      enabled: opts.enabled,
      platform: opts.platform,
      time: opts.time,
      tzOffsetMinutes: opts.tzOffsetMinutes,
    }),
    opts.fetcher ?? fetch,
  );
}

/** 列出內容池;**FIFO**——`items[0]` 就是下次規則到點要發的那篇。 */
export function listPool(opts: {
  base: string;
  installId: string;
  platform?: string;
  fetcher?: Fetcher;
}): Promise<BackendResult<{ items: PoolItemView[]; size: number; limit: number }>> {
  const qs =
    opts.platform && opts.platform !== 'threads'
      ? `&platform=${encodeURIComponent(opts.platform)}`
      : '';
  return requestJson(
    `${opts.base}/api/pool?install=${encodeURIComponent(opts.installId)}${qs}`,
    jsonInit('GET'),
    opts.fetcher ?? fetch,
  );
}

export function addPoolItems(opts: {
  base: string;
  installId: string;
  texts: string[];
  platform: string;
  source?: string;
  fetcher?: Fetcher;
}): Promise<BackendResult<{ added: number; size: number; limit: number }>> {
  return requestJson(
    `${opts.base}/api/pool/add`,
    jsonInit('POST', {
      installId: opts.installId,
      texts: opts.texts,
      platform: opts.platform,
      source: opts.source,
    }),
    opts.fetcher ?? fetch,
  );
}

/** 刪池:給 `itemId` 刪一筆,`all: true` 清空。 */
export function removePoolItems(opts: {
  base: string;
  installId: string;
  platform?: string;
  itemId?: string;
  all?: boolean;
  fetcher?: Fetcher;
}): Promise<BackendResult<{ removed: number; size: number }>> {
  const baseBody = opts.all
    ? { installId: opts.installId, all: true }
    : { installId: opts.installId, itemId: opts.itemId };
  const payload =
    opts.platform && opts.platform !== 'threads'
      ? { ...baseBody, platform: opts.platform }
      : baseBody;
  return requestJson(
    `${opts.base}/api/pool/remove`,
    jsonInit('POST', payload),
    opts.fetcher ?? fetch,
  );
}

/** 文庫雲端備份(方案 A,2026-10-05;UI 現名「Cloudflare worker 備份」):存/取瀏覽器加密後的密文 blob(以 codeId 定位,不帶同步碼原文)。 */
export function librarySave(opts: {
  base: string;
  codeId: string;
  data: string;
  iv: string;
  savedAt: number;
  fetcher?: Fetcher;
}): Promise<BackendResult<{ savedAt: number }>> {
  return requestJson(
    `${opts.base}/api/library/save`,
    jsonInit('POST', { codeId: opts.codeId, data: opts.data, iv: opts.iv, savedAt: opts.savedAt }),
    opts.fetcher ?? fetch,
  );
}

export function libraryLoad(opts: {
  base: string;
  codeId: string;
  fetcher?: Fetcher;
}): Promise<BackendResult<{ v: 1; data: string; iv: string; savedAt: number }>> {
  return requestJson(
    `${opts.base}/api/library/load`,
    jsonInit('POST', { codeId: opts.codeId }),
    opts.fetcher ?? fetch,
  );
}
