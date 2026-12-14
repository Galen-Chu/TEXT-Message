/**
 * text-message-worker:平台代發後端(階段三,Cloudflare Workers + KV)。
 * 職責嚴格限定(資料邊界紅線):Threads/Facebook OAuth 代管、token 加密保存、代發文、排程 cron。
 * 不接收 emails、AI key 或任何其他前端資料。
 *
 * 路由:
 *   GET  /health
 *   GET  /auth/threads/start?install=<id>          → 302 至 Threads 授權頁
 *   GET  /auth/threads/callback?code&state         → 交換並加密保存 token,302 回前端
 *   GET  /auth/facebook/start?install=<id>         → 302 至 Facebook 授權頁(2026-09-30)
 *   GET  /auth/facebook/callback?code&state        → 換長效 token、取首個粉專 page token 加密保存
 *   GET  /auth/linkedin/start?install=<id>         → 302 至 LinkedIn 授權頁(2026-10-07)
 *   GET  /auth/linkedin/callback?code&state        → 交換 60 天 token+member id 加密保存
 *   POST /api/threads/publish   {installId, text}            → 立即代發(含到期前自動續約)
 *   POST /api/threads/disconnect {installId}                 → 撤銷/清除 KV 內 token
 *   POST /api/facebook/publish  {installId, text}            → FB 粉專立即發佈
 *   POST /api/facebook/disconnect {installId}                → 撤銷/清除 KV 內 token
 *   POST /api/linkedin/publish  {installId, text}            → LinkedIn 個人檔案立即發佈(含續約)
 *   POST /api/linkedin/disconnect {installId}                → 撤銷/清除 KV 內 token
 *   POST /api/schedule          {installId, text, publishAt, platform?} → 加入排程佇列(platform 預設 threads)
 *   GET  /api/queue?install=<id>                            → 檢視佇列
 *   POST /api/queue/cancel      {installId, itemId}          → 取消排程
 *   GET  /api/rule?install=<id>                             → 無人值守規則(架構 2 / P4,2026-12-08)
 *   POST /api/rule   {installId, enabled, platform?, time, tzOffsetMinutes} → 設定規則
 *   GET  /api/pool?install=<id>                             → 內容池(FIFO:第一筆=下次要發的)
 *   POST /api/pool/add    {installId, texts[], platform?, source?} → 補池
 *   POST /api/pool/remove {installId, itemId | all:true}    → 刪一筆 / 清空
 * cron(每小時整點,見 wrangler.toml):⓪UTC 00:00 每日主動巡檢續約到期 token
 *   ①先依規則把池裡的一筆 materialize 成 pending 佇列項目
 *   ②掃描到期項目並依 platform 代發,暫時性失敗指數退避重試(上限 3 次)、永久性失敗立即轉 failed 並發送選配告警 Webhook
 *   ③清掃過期終局項目。
 */
import type { Env } from './config';
import { facebookSystemUserMode, QUEUE_TERMINAL_TTL_SECONDS } from './config';
import {
  isDue,
  isStale,
  applyFailure,
  applySuccess,
  queueKey,
  QUEUE_PREFIX,
  type QueueItem,
} from './queue/due';
import { hmacHex, timingSafeEqualStr } from './store/crypto';
import {
  addPoolItem,
  deleteFacebookToken,
  deleteLinkedInToken,
  deletePoolKey,
  deleteThreadsToken,
  listPoolEntries,
  listQueueItems,
  listRules,
  loadFacebookToken,
  loadLinkedInToken,
  loadQueueItem,
  loadRule,
  loadThreadsToken,
  saveFacebookToken,
  saveLinkedInToken,
  saveQueueItem,
  saveRule,
  saveThreadsToken,
} from './store/kv';
import {
  localParts,
  parseHhMm,
  ruleDueDate,
  ruleFireAt,
  ruleItemId,
  type PostingRule,
} from './pipeline/rule';
import { POOL_MAX_ADD, POOL_MAX_ITEMS, type PoolItem } from './pipeline/pool';
import { publishLinkedInText, validateLinkedInText } from './linkedin/publish';
import {
  buildLinkedInAuthorizeUrl,
  exchangeLinkedInCode,
  fetchLinkedInMember,
} from './linkedin/oauth';
import { publishFacebookText, validateFacebookText } from './facebook/publish';
import { loadLibraryBlob, isValidCodeId, saveLibraryBlob, validateSaveRequest } from './library/store';
import {
  buildFbAuthorizeUrl,
  exchangeCode as exchangeFbCode,
  exchangeLongLivedUserToken,
  facebookDiagnostics,
  listFacebookPages,
} from './facebook/oauth';
import { publishThreadsText, validateThreadsText } from './threads/publish';
import { fetchThreadsInteractions, ThreadsScopeError } from './threads/interactions';
import { fetchThreadsQuota } from './threads/quota';
import {
  buildAuthorizeUrl,
  exchangeCode,
  exchangeLongLived,
  parseState,
  serializeState,
} from './threads/oauth';
import {
  refreshExpiringTokens,
  resolveLinkedInToken,
  resolveThreadsToken,
  TokenExpiredError,
} from './tokens';
import { notifyPublishFailed } from './alerts/webhook';

const INSTALL_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** 排程時間界線:未來 1 秒 ~ 90 天。 */
const MAX_SCHEDULE_AHEAD_MS = 90 * 24 * 60 * 60 * 1000;

/** Workers scheduled handler 的事件(避免依賴 @cloudflare/workers-types)。 */
interface ScheduledEventLike {
  scheduledTime: number;
  cron: string;
}

function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=UTF-8', ...extraHeaders },
  });
}

function corsHeaders(env: Env): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': new URL(env.FRONTEND_URL).origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Install-Id',
    'Access-Control-Max-Age': '86400',
  };
}

/** Origin 是否明確等於 FRONTEND_URL 的 origin(無 Origin 回 false)。 */
export function hasMatchingOrigin(request: Request, env: Env): boolean {
  const origin = request.headers.get('Origin');
  if (!origin) return false;
  return origin === new URL(env.FRONTEND_URL).origin;
}

/** /api/* 的 CORS 檢查:Origin 必須等於 FRONTEND_URL 的 origin(無 Origin 的非瀏覽器請求預設放行,敏感系統模式另加嚴格檢查)。 */
function checkCors(request: Request, env: Env): boolean {
  const origin = request.headers.get('Origin');
  if (!origin) return true;
  return origin === new URL(env.FRONTEND_URL).origin;
}

/**
 * 選配 Worker API 密鑰檢查(Authorization: Bearer <WORKER_API_KEY>)。
 * 未設 WORKER_API_KEY 時回傳 true(向後相容既有部署);設定後所有 /api/* 皆須帶正確 Bearer 憑證。
 */
export function checkApiKey(request: Request, env: Env): boolean {
  const expected = env.WORKER_API_KEY?.trim();
  if (!expected) return true;
  const auth = request.headers.get('Authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!match) return false;
  return timingSafeEqualStr(match[1].trim(), expected);
}

/**
 * 系統工作人員模式的額外存取防線:
 * FACEBOOK_PAGE_TOKEN 為全站單租戶 secret(不綁 installId),若未設定 WORKER_API_KEY,
 * 嚴格要求請求必須帶與 FRONTEND_URL 一致的 Origin(禁止無 Origin 的匿名 curl 直接發粉專或讀診斷)。
 */
export function isAllowedInSystemMode(request: Request, env: Env): boolean {
  if (env.WORKER_API_KEY?.trim()) return true; // 已通過 checkApiKey 驗證
  return hasMatchingOrigin(request, env);
}

/** 讀取 installId:支援 X-Install-Id header(避免進 URL 日誌),回溯相容 body.installId 與 ?install=。 */
function readInstallId(request: Request, url: URL, body?: Record<string, unknown>): string {
  const fromHeader = request.headers.get('X-Install-Id')?.trim();
  if (fromHeader) return fromHeader;
  if (body && body.installId !== undefined) return String(body.installId ?? '');
  return url.searchParams.get('install') ?? '';
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const v = JSON.parse(await request.text()) as unknown;
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** body/查詢字串的 platform 正規化(預設 threads,回溯相容既有前端)。 */
function normalizePlatform(v: unknown): 'threads' | 'facebook' | 'linkedin' {
  return v === 'facebook' ? 'facebook' : v === 'linkedin' ? 'linkedin' : 'threads';
}

/** 依平台驗證貼文字數上限。 */
function validTextFor(platform: string, text: string): boolean {
  if (platform === 'facebook') return validateFacebookText(text).ok;
  if (platform === 'linkedin') return validateLinkedInText(text).ok;
  return validateThreadsText(text).ok;
}

/**
 * 無人值守規則 → 佇列項目(架構 2 / P4,2026-12-08)。
 *
 * 刻意**不直接發佈**:到點時只把池裡的一筆寫成 pending 佇列項目,交給既有到期掃描發。
 * 於是 token 刷新、指數退避重試、終局 30 天 TTL、前端「雲端佇列」卡的可見性、P3a 的
 * 發文趨勢回填,全部沿用,不必為新路徑再寫一套。
 *
 * 兩個「寧漏不重」的順序決定:
 * ①**冪等靠決定性佇列 id**(`rule-<本機日期>`):產出前先讀該鍵,存在即跳過——不依賴規則
 *   寫回成功,也永遠不會把已 `done` 的項目覆寫回 `pending`(那正是重複發文的路徑)。
 * ②**先刪池、後寫佇列**:反過來的話,刪除失敗會讓同一篇素材明天再被取走一次(重複內容,
 *   PIPELINE-PLAN 風險 3);這個順序最壞只是丟掉池裡一筆,代價小得多。
 */
export async function materializeRules(env: Env, now: number): Promise<void> {
  let rules: PostingRule[];
  try {
    rules = await listRules(env.QUEUE);
  } catch {
    return; // 規則列不出來不影響發佈主流程,下個整點再試
  }
  for (const rule of rules) {
    try {
      const date = ruleDueDate(rule, now);
      if (!date) continue;
      const itemId = ruleItemId(date, rule.platform);
      const already = await loadQueueItem(env.QUEUE, rule.installId, itemId);
      if (already) {
        // 今天已產過(可能是上一輪寫回規則失敗):補記 lastFiredDate 讓之後能快速跳過
        if (rule.lastFiredDate !== date) {
          await saveRule(env.QUEUE, { ...rule, lastFiredDate: date, lastFiredAt: now });
        }
        continue;
      }
      const entries = await listPoolEntries(env.QUEUE, rule.installId, rule.platform);
      const next = entries[0]; // FIFO:先補的先發
      // 池乾了:刻意**不**標記 lastFiredDate——當天補了池,下一個整點仍會發出今天這篇
      if (!next) continue;
      const publishAt = ruleFireAt(rule, date);
      if (!Number.isFinite(publishAt)) continue;
      await deletePoolKey(env.QUEUE, next.key);
      // 跨平台防呆:若補池後規則切換到字數上限更嚴格的平台(如 FB→Threads),直接標記 failed
      // 讓使用者在雲端佇列可見並收到告警,不進入無效重試迴圈
      if (!validTextFor(rule.platform, next.item.text)) {
        const invalidItem: QueueItem = {
          id: itemId,
          installId: rule.installId,
          platform: rule.platform,
          text: next.item.text,
          publishAt,
          status: 'failed',
          attempts: 1,
          lastError: `invalid_text: exceeds ${rule.platform} limit`,
        };
        await saveQueueItem(env.QUEUE, invalidItem);
        await saveRule(env.QUEUE, { ...rule, lastFiredDate: date, lastFiredAt: now });
        await notifyPublishFailed({
          webhookUrl: env.ALERT_WEBHOOK_URL,
          platform: invalidItem.platform,
          itemId: invalidItem.id,
          attempts: invalidItem.attempts,
          error: invalidItem.lastError ?? 'invalid_text',
          failedAt: now,
        });
        continue;
      }
      const item: QueueItem = {
        id: itemId,
        installId: rule.installId,
        platform: rule.platform,
        text: next.item.text,
        publishAt,
        status: 'pending',
        attempts: 0,
      };
      await saveQueueItem(env.QUEUE, item);
      await saveRule(env.QUEUE, { ...rule, lastFiredDate: date, lastFiredAt: now });
    } catch {
      // 單一安裝失敗不連坐其他安裝,也不影響發佈主流程
    }
  }
}

function callbackUrl(request: Request, platform: 'threads' | 'facebook' | 'linkedin'): string {
  return `${new URL(request.url).origin}/auth/${platform}/callback`;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const cors = corsHeaders(env);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    if (url.pathname === '/health') {
      return json(
        {
          ok: true,
          threadsConfigured: !!env.THREADS_CLIENT_ID && !!env.THREADS_CLIENT_SECRET,
          facebookConfigured:
            facebookSystemUserMode(env) ||
            (!!env.FACEBOOK_CLIENT_ID && !!env.FACEBOOK_CLIENT_SECRET),
          linkedinConfigured: !!env.LINKEDIN_CLIENT_ID && !!env.LINKEDIN_CLIENT_SECRET,
        },
        200,
        cors,
      );
    }

    // ---- Threads OAuth(瀏覽器頂層導航,不走 CORS 檢查)----
    if (url.pathname === '/auth/threads/start' && request.method === 'GET') {
      const installId = url.searchParams.get('install') ?? '';
      if (!INSTALL_ID_RE.test(installId)) return json({ error: 'invalid_install_id' }, 400, cors);
      const hmac = await hmacHex(installId, env.TOKEN_ENCRYPTION_KEY);
      const authorizeUrl = buildAuthorizeUrl({
        clientId: env.THREADS_CLIENT_ID,
        redirectUri: callbackUrl(request, 'threads'),
        state: serializeState(installId, hmac),
      });
      return Response.redirect(authorizeUrl, 302);
    }

    if (url.pathname === '/auth/threads/callback' && request.method === 'GET') {
      const code = url.searchParams.get('code') ?? '';
      const state = url.searchParams.get('state') ?? '';
      const back = (q: string) => Response.redirect(`${env.FRONTEND_URL}?${q}`, 302);
      const verified = parseState(state, await hmacHex(state.slice(0, state.lastIndexOf('.')), env.TOKEN_ENCRYPTION_KEY));
      if (!code || !verified.ok) return back('threads=error');
      try {
        const short = await exchangeCode({
          code,
          clientId: env.THREADS_CLIENT_ID,
          clientSecret: env.THREADS_CLIENT_SECRET,
          redirectUri: callbackUrl(request, 'threads'),
        });
        const long = await exchangeLongLived({
          accessToken: short.accessToken,
          clientSecret: env.THREADS_CLIENT_SECRET,
        });
        await saveThreadsToken(env.QUEUE, verified.installId, {
          accessToken: long.accessToken,
          userId: short.userId,
          expiresAt: long.expiresIn > 0 ? Date.now() + long.expiresIn * 1000 : 0,
        }, env.TOKEN_ENCRYPTION_KEY);
        return back('threads=connected');
      } catch (err) {
        console.error('threads callback failed:', String(err));
        return back('threads=error');
      }
    }

    // ---- Facebook OAuth(瀏覽器頂層導航,不走 CORS 檢查;2026-09-30)----
    if (url.pathname === '/auth/facebook/start' && request.method === 'GET') {
      const installId = url.searchParams.get('install') ?? '';
      if (!INSTALL_ID_RE.test(installId)) return json({ error: 'invalid_install_id' }, 400, cors);
      const hmac = await hmacHex(installId, env.TOKEN_ENCRYPTION_KEY);
      const authorizeUrl = buildFbAuthorizeUrl({
        clientId: env.FACEBOOK_CLIENT_ID,
        redirectUri: callbackUrl(request, 'facebook'),
        state: serializeState(installId, hmac),
        ...(env.FACEBOOK_LOGIN_CONFIG_ID ? { configId: env.FACEBOOK_LOGIN_CONFIG_ID } : {}),
      });
      return Response.redirect(authorizeUrl, 302);
    }

    if (url.pathname === '/auth/facebook/callback' && request.method === 'GET') {
      const code = url.searchParams.get('code') ?? '';
      const state = url.searchParams.get('state') ?? '';
      const back = (q: string) => Response.redirect(`${env.FRONTEND_URL}?${q}`, 302);
      const verified = parseState(state, await hmacHex(state.slice(0, state.lastIndexOf('.')), env.TOKEN_ENCRYPTION_KEY));
      if (!code || !verified.ok) return back('facebook=error');
      try {
        // code → 短效 user token → 長效 → /me/accounts 取粉專 page token(單粉專場景取第一個;
        // 多粉專的選擇 UI 屬後續增量)。授權帳號無任何粉專時視為失敗,回 error 讓使用者重試。
        const short = await exchangeFbCode({
          code,
          clientId: env.FACEBOOK_CLIENT_ID,
          clientSecret: env.FACEBOOK_CLIENT_SECRET,
          redirectUri: callbackUrl(request, 'facebook'),
        });
        const long = await exchangeLongLivedUserToken({
          accessToken: short.accessToken,
          clientId: env.FACEBOOK_CLIENT_ID,
          clientSecret: env.FACEBOOK_CLIENT_SECRET,
        });
        const pages = await listFacebookPages({ userAccessToken: long.accessToken });
        const page = pages[0];
        if (!page) return back('facebook=error');
        await saveFacebookToken(env.QUEUE, verified.installId, page, env.TOKEN_ENCRYPTION_KEY);
        return back('facebook=connected');
      } catch (err) {
        console.error('facebook callback failed:', String(err));
        return back('facebook=error');
      }
    }

    // ---- LinkedIn OAuth(瀏覽器頂層導航,不走 CORS 檢查;2026-10-07)----
    if (url.pathname === '/auth/linkedin/start' && request.method === 'GET') {
      const installId = url.searchParams.get('install') ?? '';
      if (!INSTALL_ID_RE.test(installId)) return json({ error: 'invalid_install_id' }, 400, cors);
      const hmac = await hmacHex(installId, env.TOKEN_ENCRYPTION_KEY);
      const authorizeUrl = buildLinkedInAuthorizeUrl({
        clientId: env.LINKEDIN_CLIENT_ID,
        redirectUri: callbackUrl(request, 'linkedin'),
        state: serializeState(installId, hmac),
      });
      return Response.redirect(authorizeUrl, 302);
    }

    if (url.pathname === '/auth/linkedin/callback' && request.method === 'GET') {
      const code = url.searchParams.get('code') ?? '';
      const state = url.searchParams.get('state') ?? '';
      const back = (q: string) => Response.redirect(`${env.FRONTEND_URL}?${q}`, 302);
      const verified = parseState(state, await hmacHex(state.slice(0, state.lastIndexOf('.')), env.TOKEN_ENCRYPTION_KEY));
      if (!code || !verified.ok) return back('linkedin=error');
      try {
        // code → 60 天 access token(+選配 refresh)→ /v2/userinfo 取 member id(發文 author URN 用)
        const exchanged = await exchangeLinkedInCode({
          code,
          clientId: env.LINKEDIN_CLIENT_ID,
          clientSecret: env.LINKEDIN_CLIENT_SECRET,
          redirectUri: callbackUrl(request, 'linkedin'),
        });
        const member = await fetchLinkedInMember({ accessToken: exchanged.accessToken });
        await saveLinkedInToken(env.QUEUE, verified.installId, {
          accessToken: exchanged.accessToken,
          memberId: member.memberId,
          memberName: member.memberName,
          refreshToken: exchanged.refreshToken,
          expiresAt: exchanged.expiresIn > 0 ? Date.now() + exchanged.expiresIn * 1000 : 0,
          refreshExpiresAt: exchanged.refreshExpiresIn > 0 ? Date.now() + exchanged.refreshExpiresIn * 1000 : 0,
        }, env.TOKEN_ENCRYPTION_KEY);
        return back('linkedin=connected');
      } catch (err) {
        console.error('linkedin callback failed:', String(err));
        return back('linkedin=error');
      }
    }

    // ---- API(需通過 CORS 與選配 API 密鑰檢查)----
    if (!url.pathname.startsWith('/api/')) return json({ error: 'not_found' }, 404, cors);
    if (!checkCors(request, env)) return json({ error: 'forbidden_origin' }, 403);
    if (!checkApiKey(request, env)) return json({ error: 'unauthorized' }, 401, cors);

    if (url.pathname === '/api/threads/status' && request.method === 'GET') {
      const installId = readInstallId(request, url);
      if (!INSTALL_ID_RE.test(installId)) return json({ error: 'invalid_install_id' }, 400, cors);
      const token = await loadThreadsToken(env.QUEUE, installId, env.TOKEN_ENCRYPTION_KEY);
      // 僅回報「是否已連線」,不揭露 token 內容
      return json({ connected: !!token }, 200, cors);
    }

    if (url.pathname === '/api/threads/disconnect' && request.method === 'POST') {
      const body = await readJsonBody(request);
      const installId = readInstallId(request, url, body);
      if (!INSTALL_ID_RE.test(installId)) return json({ error: 'invalid_install_id' }, 400, cors);
      await deleteThreadsToken(env.QUEUE, installId);
      return json({ ok: true }, 200, cors);
    }

    if (url.pathname === '/api/threads/publish' && request.method === 'POST') {
      const body = await readJsonBody(request);
      const installId = readInstallId(request, url, body);
      const text = String(body.text ?? '');
      if (!INSTALL_ID_RE.test(installId)) return json({ error: 'invalid_install_id' }, 400, cors);
      if (!validateThreadsText(text).ok) return json({ error: 'invalid_text' }, 400, cors);
      try {
        const token = await resolveThreadsToken(env, installId);
        if (!token) return json({ error: 'not_connected' }, 404, cors);
        const outcome = await publishThreadsText({ userId: token.userId, text, accessToken: token.accessToken });
        return json(outcome, 200, cors);
      } catch (err) {
        if (err instanceof TokenExpiredError) return json({ error: 'token_expired' }, 401, cors);
        return json({ error: 'publish_failed', detail: String(err).slice(0, 200) }, 502, cors);
      }
    }

    // 互動唯讀代讀(2026-10-14):以代管 token 打 Threads 唯讀 API,**回應直接轉傳、不寫 KV**。
    // 互動內容不經儲存媒介,故另加 no-store 避免任何中間層留快取;「未讀」判定在前端。
    if (url.pathname === '/api/threads/interactions' && request.method === 'GET') {
      const installId = readInstallId(request, url);
      if (!INSTALL_ID_RE.test(installId)) return json({ error: 'invalid_install_id' }, 400, cors);
      const noStore = { ...cors, 'Cache-Control': 'no-store' };
      try {
        const token = await resolveThreadsToken(env, installId);
        if (!token) return json({ error: 'not_connected' }, 404, noStore);
        const outcome = await fetchThreadsInteractions({
          userId: token.userId,
          accessToken: token.accessToken,
        });
        return json(outcome, 200, noStore);
      } catch (err) {
        if (err instanceof TokenExpiredError) return json({ error: 'token_expired' }, 401, noStore);
        // 權限不足與一般讀取失敗必須分開:前者要使用者重新連接(補 threads_read_replies),
        // 混成同一個錯誤會讓使用者對著「讀取失敗」重試到放棄
        if (err instanceof ThreadsScopeError) return json({ error: 'scope_required' }, 403, noStore);
        return json({ error: 'read_failed', detail: String(err).slice(0, 200) }, 502, noStore);
      }
    }

    // Threads 24h 發佈額度唯讀查詢(PIPELINE-PLAN P5,2026-12-13):直接轉傳、不寫 KV、no-store。
    if (url.pathname === '/api/threads/quota' && request.method === 'GET') {
      const installId = readInstallId(request, url);
      if (!INSTALL_ID_RE.test(installId)) return json({ error: 'invalid_install_id' }, 400, cors);
      const noStore = { ...cors, 'Cache-Control': 'no-store' };
      try {
        const token = await resolveThreadsToken(env, installId);
        if (!token) return json({ error: 'not_connected' }, 404, noStore);
        const quota = await fetchThreadsQuota({
          userId: token.userId,
          accessToken: token.accessToken,
        });
        return json(quota, 200, noStore);
      } catch (err) {
        if (err instanceof TokenExpiredError) return json({ error: 'token_expired' }, 401, noStore);
        if (err instanceof ThreadsScopeError) return json({ error: 'scope_required' }, 403, noStore);
        return json({ error: 'read_failed', detail: String(err).slice(0, 200) }, 502, noStore);
      }
    }

    if (url.pathname === '/api/facebook/status' && request.method === 'GET') {
      const installId = readInstallId(request, url);
      if (!INSTALL_ID_RE.test(installId)) return json({ error: 'invalid_install_id' }, 400, cors);
      // 系統工作人員模式:token 由 worker secret 保管,全站直接可用(不經 per-install OAuth)
      if (facebookSystemUserMode(env)) {
        return json({ connected: true, pageName: null, mode: 'system' }, 200, cors);
      }
      const token = await loadFacebookToken(env.QUEUE, installId, env.TOKEN_ENCRYPTION_KEY);
      // 僅回報「是否已連線」與粉專名稱,不揭露 token 內容
      return json({ connected: !!token, pageName: token?.pageName ?? null, mode: 'oauth' }, 200, cors);
    }

    if (url.pathname === '/api/facebook/disconnect' && request.method === 'POST') {
      const body = await readJsonBody(request);
      const installId = readInstallId(request, url, body);
      if (!INSTALL_ID_RE.test(installId)) return json({ error: 'invalid_install_id' }, 400, cors);
      if (facebookSystemUserMode(env)) return json({ error: 'system_mode_readonly' }, 409, cors);
      await deleteFacebookToken(env.QUEUE, installId);
      return json({ ok: true }, 200, cors);
    }

    if (url.pathname === '/api/facebook/diag' && request.method === 'GET') {
      // 系統模式診斷(2026-10-02,排查 #200):回 token 實際權限與粉專存取任務。
      // 僅在被明確要求時用於維運排查;不揭露 token 本體。
      const installId = readInstallId(request, url);
      if (!INSTALL_ID_RE.test(installId)) return json({ error: 'invalid_install_id' }, 400, cors);
      if (!facebookSystemUserMode(env)) return json({ error: 'not_system_mode' }, 400, cors);
      if (!isAllowedInSystemMode(request, env)) return json({ error: 'forbidden_origin' }, 403, cors);
      try {
        const d = await facebookDiagnostics({ accessToken: env.FACEBOOK_PAGE_TOKEN as string });
        return json(d, 200, cors);
      } catch (err) {
        return json({ error: 'diag_failed', detail: String(err).slice(0, 300) }, 502, cors);
      }
    }

    if (url.pathname === '/api/facebook/publish' && request.method === 'POST') {
      const body = await readJsonBody(request);
      const installId = readInstallId(request, url, body);
      const text = String(body.text ?? '');
      if (!INSTALL_ID_RE.test(installId)) return json({ error: 'invalid_install_id' }, 400, cors);
      if (!validateFacebookText(text).ok) return json({ error: 'invalid_text' }, 400, cors);
      let pageId: string;
      let accessToken: string;
      if (facebookSystemUserMode(env)) {
        if (!isAllowedInSystemMode(request, env)) return json({ error: 'forbidden_origin' }, 403, cors);
        pageId = env.FACEBOOK_PAGE_ID as string;
        accessToken = env.FACEBOOK_PAGE_TOKEN as string;
      } else {
        const token = await loadFacebookToken(env.QUEUE, installId, env.TOKEN_ENCRYPTION_KEY);
        if (!token) return json({ error: 'not_connected' }, 404, cors);
        pageId = token.pageId;
        accessToken = token.accessToken;
      }
      try {
        const outcome = await publishFacebookText({ pageId, text, accessToken });
        return json(outcome, 200, cors);
      } catch (err) {
        return json({ error: 'publish_failed', detail: String(err).slice(0, 200) }, 502, cors);
      }
    }

    if (url.pathname === '/api/schedule' && request.method === 'POST') {
      const body = await readJsonBody(request);
      const installId = readInstallId(request, url, body);
      const text = String(body.text ?? '');
      const publishAt = Number(body.publishAt ?? 0);
      // platform:'threads'(預設,回溯相容既有前端)| 'facebook' | 'linkedin'
      const platform = normalizePlatform(body.platform);
      if (!INSTALL_ID_RE.test(installId)) return json({ error: 'invalid_install_id' }, 400, cors);
      if (platform === 'facebook' && facebookSystemUserMode(env) && !isAllowedInSystemMode(request, env)) {
        return json({ error: 'forbidden_origin' }, 403, cors);
      }
      if (!validTextFor(platform, text)) return json({ error: 'invalid_text' }, 400, cors);
      if (!Number.isFinite(publishAt) || publishAt <= Date.now() || publishAt > Date.now() + MAX_SCHEDULE_AHEAD_MS) {
        return json({ error: 'invalid_publish_at' }, 400, cors);
      }
      const item: QueueItem = {
        id: crypto.randomUUID(),
        installId,
        platform,
        text,
        publishAt,
        status: 'pending',
        attempts: 0,
      };
      await saveQueueItem(env.QUEUE, item);
      return json({ itemId: item.id }, 201, cors);
    }

    // ---- LinkedIn(2026-10-07)----
    if (url.pathname === '/api/linkedin/status' && request.method === 'GET') {
      const installId = readInstallId(request, url);
      if (!INSTALL_ID_RE.test(installId)) return json({ error: 'invalid_install_id' }, 400, cors);
      const token = await loadLinkedInToken(env.QUEUE, installId, env.TOKEN_ENCRYPTION_KEY);
      // 僅回報「是否已連線」與會員名稱,不揭露 token 內容
      return json({ connected: !!token, memberName: token?.memberName ?? null }, 200, cors);
    }

    if (url.pathname === '/api/linkedin/disconnect' && request.method === 'POST') {
      const body = await readJsonBody(request);
      const installId = readInstallId(request, url, body);
      if (!INSTALL_ID_RE.test(installId)) return json({ error: 'invalid_install_id' }, 400, cors);
      await deleteLinkedInToken(env.QUEUE, installId);
      return json({ ok: true }, 200, cors);
    }

    if (url.pathname === '/api/linkedin/publish' && request.method === 'POST') {
      const body = await readJsonBody(request);
      const installId = readInstallId(request, url, body);
      const text = String(body.text ?? '');
      if (!INSTALL_ID_RE.test(installId)) return json({ error: 'invalid_install_id' }, 400, cors);
      if (!validateLinkedInText(text).ok) return json({ error: 'invalid_text' }, 400, cors);
      try {
        const token = await resolveLinkedInToken(env, installId);
        if (!token) return json({ error: 'not_connected' }, 404, cors);
        const outcome = await publishLinkedInText({
          memberId: token.memberId,
          text,
          accessToken: token.accessToken,
        });
        return json(outcome, 200, cors);
      } catch (err) {
        if (err instanceof TokenExpiredError) return json({ error: 'token_expired' }, 401, cors);
        return json({ error: 'publish_failed', detail: String(err).slice(0, 200) }, 502, cors);
      }
    }

    // ---- 文庫雲端備份(方案 A,2026-10-05;payload 為瀏覽器加密之密文,worker 不解析)----
    if (url.pathname === '/api/library/save' && request.method === 'POST') {
      const body = await readJsonBody(request) as { codeId?: unknown; data?: unknown; iv?: unknown; savedAt?: unknown };
      const valid = validateSaveRequest(body);
      if (!valid.ok) return json({ error: valid.reason }, 400, cors);
      await saveLibraryBlob(env.QUEUE, body.codeId as string, valid.blob);
      return json({ savedAt: valid.blob.savedAt }, 201, cors);
    }

    if (url.pathname === '/api/library/load' && request.method === 'POST') {
      const body = await readJsonBody(request);
      if (!isValidCodeId(body.codeId)) return json({ error: 'invalid_code_id' }, 400, cors);
      const blob = await loadLibraryBlob(env.QUEUE, body.codeId);
      if (!blob) return json({ error: 'not_found' }, 404, cors);
      return json(blob, 200, cors);
    }

    if (url.pathname === '/api/queue' && request.method === 'GET') {
      const installId = readInstallId(request, url);
      if (!INSTALL_ID_RE.test(installId)) return json({ error: 'invalid_install_id' }, 400, cors);
      const items = await listQueueItems(env.QUEUE, `${QUEUE_PREFIX}${installId}:`);
      return json({ items }, 200, cors);
    }

    if (url.pathname === '/api/queue/cancel' && request.method === 'POST') {
      const body = await readJsonBody(request);
      const installId = readInstallId(request, url, body);
      const itemId = String(body.itemId ?? '');
      if (!INSTALL_ID_RE.test(installId) || !itemId) return json({ error: 'invalid_request' }, 400, cors);
      const item = await loadQueueItem(env.QUEUE, installId, itemId);
      if (!item) return json({ error: 'not_found' }, 404, cors);
      if (item.status !== 'pending') return json({ error: 'not_pending' }, 409, cors);
      await saveQueueItem(env.QUEUE, { ...item, status: 'cancelled' });
      return json({ ok: true }, 200, cors);
    }

    // ---- 無人值守發文:多平台規則 + 分平台內容池(架構 2 / P4 + P4b 多平台,2026-12-13)----
    // 池裡是瀏覽器生成好的貼文成品文字 → 落在既有資料邊界紅線內,紅線零修訂。
    if (url.pathname === '/api/rule' && request.method === 'GET') {
      const installId = readInstallId(request, url);
      if (!INSTALL_ID_RE.test(installId)) return json({ error: 'invalid_install_id' }, 400, cors);
      const platform = normalizePlatform(url.searchParams.get('platform'));
      return json({ rule: await loadRule(env.QUEUE, installId, platform) }, 200, cors);
    }

    if (url.pathname === '/api/rule' && request.method === 'POST') {
      const body = await readJsonBody(request);
      const installId = readInstallId(request, url, body);
      if (!INSTALL_ID_RE.test(installId)) return json({ error: 'invalid_install_id' }, 400, cors);
      const time = String(body.time ?? '');
      if (parseHhMm(time) === null) return json({ error: 'invalid_time' }, 400, cors);
      const tzOffsetMinutes = Number(body.tzOffsetMinutes);
      if (!Number.isFinite(tzOffsetMinutes) || Math.abs(tzOffsetMinutes) > 14 * 60) {
        return json({ error: 'invalid_timezone' }, 400, cors);
      }
      const enabled = body.enabled === true;
      const platform = normalizePlatform(body.platform);
      if (platform === 'facebook' && facebookSystemUserMode(env) && !isAllowedInSystemMode(request, env)) {
        return json({ error: 'forbidden_origin' }, 403, cors);
      }
      const existing = await loadRule(env.QUEUE, installId, platform);
      // startDate=「啟用當日」:當天刻意不補發,從隔天起算(人審窗口,同架構 1 的「從明天起」)。
      // 已啟用中只改時間 → 保留原 startDate,不必再等一天。
      const startDate =
        existing && existing.enabled && enabled
          ? existing.startDate
          : localParts(Date.now(), tzOffsetMinutes).date;
      const rule: PostingRule = {
        installId,
        enabled,
        platform,
        time,
        tzOffsetMinutes,
        startDate,
        lastFiredDate: existing?.lastFiredDate,
        lastFiredAt: existing?.lastFiredAt,
      };
      await saveRule(env.QUEUE, rule);
      return json({ rule }, 200, cors);
    }

    if (url.pathname === '/api/pool' && request.method === 'GET') {
      const installId = readInstallId(request, url);
      if (!INSTALL_ID_RE.test(installId)) return json({ error: 'invalid_install_id' }, 400, cors);
      const platform = normalizePlatform(url.searchParams.get('platform'));
      const entries = await listPoolEntries(env.QUEUE, installId, platform);
      // FIFO:items[0] 就是下次規則到點要發的那篇(前端據此誠實預覽「明天要發什麼」)
      return json(
        { items: entries.map((e) => e.item), size: entries.length, limit: POOL_MAX_ITEMS },
        200,
        cors,
      );
    }

    if (url.pathname === '/api/pool/add' && request.method === 'POST') {
      const body = await readJsonBody(request);
      const installId = readInstallId(request, url, body);
      if (!INSTALL_ID_RE.test(installId)) return json({ error: 'invalid_install_id' }, 400, cors);
      const texts = Array.isArray(body.texts) ? body.texts : [];
      if (!texts.length) return json({ error: 'invalid_request' }, 400, cors);
      if (texts.length > POOL_MAX_ADD) return json({ error: 'too_many' }, 400, cors);
      const platform = normalizePlatform(body.platform);
      const source = typeof body.source === 'string' ? body.source.slice(0, 32) : undefined;
      const existing = await listPoolEntries(env.QUEUE, installId, platform);
      const room = POOL_MAX_ITEMS - existing.length;
      if (room <= 0) return json({ error: 'pool_full', size: existing.length }, 409, cors);
      const base = Date.now();
      let added = 0;
      for (const raw of texts) {
        if (added >= room) break;
        const text = String(raw ?? '');
        if (!validTextFor(platform, text)) continue; // 單筆不合規跳過,不整批退(沿既制:半成品比全無好)
        // createdAt 逐筆遞增:金鑰字典序=生成順序,池的 FIFO 與瀏覽器生成的順序一致
        const item: PoolItem = { id: crypto.randomUUID(), text, createdAt: base + added, source };
        await addPoolItem(env.QUEUE, installId, item, platform);
        added += 1;
      }
      return json({ added, size: existing.length + added, limit: POOL_MAX_ITEMS }, 201, cors);
    }

    if (url.pathname === '/api/pool/remove' && request.method === 'POST') {
      const body = await readJsonBody(request);
      const installId = readInstallId(request, url, body);
      if (!INSTALL_ID_RE.test(installId)) return json({ error: 'invalid_install_id' }, 400, cors);
      const platform = normalizePlatform(body.platform);
      const all = body.all === true;
      const itemId = String(body.itemId ?? '');
      if (!all && !itemId) return json({ error: 'invalid_request' }, 400, cors);
      const entries = await listPoolEntries(env.QUEUE, installId, platform);
      let removed = 0;
      for (const e of entries) {
        if (!all && e.item.id !== itemId) continue;
        await deletePoolKey(env.QUEUE, e.key);
        removed += 1;
      }
      if (!removed) return json({ error: 'not_found' }, 404, cors);
      return json({ removed, size: entries.length - removed }, 200, cors);
    }

    return json({ error: 'not_found' }, 404, cors);
  },

  /**
   * cron(每小時整點):⓪UTC 00:00 每日主動巡檢續約到期 token
   * ①先依無人值守規則把池裡的一筆 materialize 成 pending 佇列項目
   * ②掃描到期項目依 platform 代發(永久性失敗立即轉 failed 並發送選配告警;暫時性失敗指數退避)
   * ③末尾清掃過期舊項目。
   */
  async scheduled(event: ScheduledEventLike, env: Env): Promise<void> {
    const now =
      typeof event?.scheduledTime === 'number' && Number.isFinite(event.scheduledTime) && event.scheduledTime > 0
        ? event.scheduledTime
        : Date.now();

    // 每日 UTC 00:00(台北 08:00)主動續約即將到期的 Threads/LinkedIn token(每日僅增 2 次 KV list)
    if (new Date(now).getUTCHours() === 0) {
      await refreshExpiringTokens(env, now);
    }

    // 先 materialize 再掃到期:產出的項目 publishAt <= now,同一輪就會被發出去
    await materializeRules(env, now);
    const items = await listQueueItems(env.QUEUE, QUEUE_PREFIX);
    const due = items.filter((i) => isDue(i, now));

    const recordFailure = async (item: QueueItem, error: string, permanent?: boolean) => {
      const failed = applyFailure(item, error, now, permanent === undefined ? undefined : { permanent });
      await saveQueueItem(env.QUEUE, failed);
      if (failed.status === 'failed') {
        await notifyPublishFailed({
          webhookUrl: env.ALERT_WEBHOOK_URL,
          platform: failed.platform,
          itemId: failed.id,
          attempts: failed.attempts,
          error: failed.lastError ?? error,
          failedAt: now,
        });
      }
    };

    for (const item of due) {
      try {
        if (item.platform === 'facebook') {
          // FB page token 不隨時間過期(無刷新邏輯);系統工作人員模式用 worker secret,
          // OAuth 模式讀 KV——失效由發佈失敗反映
          let pageId: string;
          let accessToken: string;
          if (facebookSystemUserMode(env)) {
            pageId = env.FACEBOOK_PAGE_ID as string;
            accessToken = env.FACEBOOK_PAGE_TOKEN as string;
          } else {
            const token = await loadFacebookToken(env.QUEUE, item.installId, env.TOKEN_ENCRYPTION_KEY);
            if (!token) {
              await recordFailure(item, 'not_connected', true);
              continue;
            }
            pageId = token.pageId;
            accessToken = token.accessToken;
          }
          const outcome = await publishFacebookText({ pageId, text: item.text, accessToken });
          await saveQueueItem(env.QUEUE, applySuccess(item, outcome.id));
          continue;
        }
        if (item.platform === 'linkedin') {
          const token = await resolveLinkedInToken(env, item.installId, now);
          if (!token) {
            await recordFailure(item, 'not_connected', true);
            continue;
          }
          const outcome = await publishLinkedInText({
            memberId: token.memberId,
            text: item.text,
            accessToken: token.accessToken,
          });
          await saveQueueItem(env.QUEUE, applySuccess(item, outcome.id));
          continue;
        }
        const token = await resolveThreadsToken(env, item.installId, now);
        if (!token) {
          await recordFailure(item, 'not_connected', true);
          continue;
        }
        const outcome = await publishThreadsText({
          userId: token.userId,
          text: item.text,
          accessToken: token.accessToken,
        });
        await saveQueueItem(env.QUEUE, applySuccess(item, outcome.id));
      } catch (err) {
        const isPermanent = err instanceof TokenExpiredError ? true : undefined;
        await recordFailure(item, String(err), isPermanent);
      }
    }

    // 舊項目清掃(風險 8,2026-12-07):TTL 上線前寫入的終局項目沒有 expirationTtl,
    // 不掃就永遠留在 KV 裡被每小時讀一輪。新寫入的項目由 TTL 自行過期,不會走到這裡。
    const ttlMs = QUEUE_TERMINAL_TTL_SECONDS * 1000;
    for (const item of items) {
      if (!isStale(item, now, ttlMs)) continue;
      try {
        await env.QUEUE.delete(queueKey(item.installId, item.id));
      } catch {
        // 單筆清掃失敗不影響發佈主流程,下個整點再試
      }
    }
  },
};
