/**
 * 統一 Token 續約層(2026-12-13 安全與穩態加固):
 * - 立即發佈(/api/threads/publish、/api/linkedin/publish)、唯讀互動(/api/threads/interactions)
 *   與 cron 排程發佈**共用同一條取用與到期前自動刷新路徑**,不再只有 cron 才續約;
 * - 每日 UTC 00:00(台北 08:00)由 cron 額外執行一次主動巡檢(refreshExpiringTokens),
 *   讓長期無排程佇列的安裝也不會在 60 天後靜默過期(僅增 2 次 KV list/日,遠低於 1,000/日上限);
 * - 刷新失敗時的韌性降級:若原 token 尚未過期(expiresAt > now),先沿用原 token 不中斷發佈;
 *   若已明確過期(expiresAt > 0 && expiresAt <= now)且無法續約,拋出 TokenExpiredError(HTTP 401)。
 */
import type { Env } from './config';
import {
  listTokenInstallIds,
  loadLinkedInToken,
  loadThreadsToken,
  saveLinkedInToken,
  saveThreadsToken,
} from './store/kv';
import {
  needsRefresh as needsThreadsRefresh,
  refreshToken as defaultRefreshThreads,
  type Fetcher,
  type ThreadsToken,
} from './threads/oauth';
import {
  needsLinkedInRefresh,
  refreshLinkedInToken as defaultRefreshLinkedIn,
  type LinkedInToken,
} from './linkedin/oauth';

export class TokenExpiredError extends Error {
  readonly platform: 'threads' | 'linkedin';
  constructor(platform: 'threads' | 'linkedin', message?: string) {
    super(message ?? `${platform} token_expired`);
    this.name = 'TokenExpiredError';
    this.platform = platform;
  }
}

export interface TokenRefreshDeps {
  fetcher?: Fetcher;
  refreshThreads?: typeof defaultRefreshThreads;
  refreshLinkedIn?: typeof defaultRefreshLinkedIn;
}

/** 讀取 Threads token;到期前 7 天內自動刷新並寫回 KV。未連線回 null,已過期且刷新失敗拋 TokenExpiredError。 */
export async function resolveThreadsToken(
  env: Env,
  installId: string,
  now = Date.now(),
  deps: TokenRefreshDeps = {},
): Promise<ThreadsToken | null> {
  const token = await loadThreadsToken(env.QUEUE, installId, env.TOKEN_ENCRYPTION_KEY);
  if (!token) return null;
  if (!needsThreadsRefresh(token, now)) return token;

  const refreshFn = deps.refreshThreads ?? defaultRefreshThreads;
  try {
    const refreshed = await refreshFn({ accessToken: token.accessToken }, deps.fetcher);
    const updated: ThreadsToken = {
      accessToken: refreshed.accessToken,
      userId: token.userId,
      expiresAt: refreshed.expiresIn > 0 ? now + refreshed.expiresIn * 1000 : 0,
    };
    await saveThreadsToken(env.QUEUE, installId, updated, env.TOKEN_ENCRYPTION_KEY);
    return updated;
  } catch (err) {
    console.error('threads token refresh failed:', String(err));
    if (token.expiresAt > 0 && token.expiresAt <= now) {
      throw new TokenExpiredError('threads', `token_expired: ${String(err).slice(0, 160)}`);
    }
    // 尚未過期:先沿用舊 token(防平台刷新端點瞬斷影響發佈)
    return token;
  }
}

/** 讀取 LinkedIn token;有 refreshToken 且到期前 7 天內自動刷新。已明確過期且無法刷新時拋 TokenExpiredError。 */
export async function resolveLinkedInToken(
  env: Env,
  installId: string,
  now = Date.now(),
  deps: TokenRefreshDeps = {},
): Promise<LinkedInToken | null> {
  const token = await loadLinkedInToken(env.QUEUE, installId, env.TOKEN_ENCRYPTION_KEY);
  if (!token) return null;
  if (!needsLinkedInRefresh(token, now)) return token;

  const isExpired = token.expiresAt > 0 && token.expiresAt <= now;
  if (!token.refreshToken) {
    if (isExpired) {
      throw new TokenExpiredError('linkedin', 'token_expired: no refresh token');
    }
    return token;
  }

  const refreshFn = deps.refreshLinkedIn ?? defaultRefreshLinkedIn;
  try {
    const refreshed = await refreshFn(
      {
        refreshToken: token.refreshToken,
        clientId: env.LINKEDIN_CLIENT_ID,
        clientSecret: env.LINKEDIN_CLIENT_SECRET,
      },
      deps.fetcher,
    );
    if (!refreshed) {
      if (isExpired) throw new TokenExpiredError('linkedin', 'token_expired: refresh returned empty');
      return token;
    }
    const updated: LinkedInToken = {
      ...token,
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken || token.refreshToken,
      expiresAt: refreshed.expiresIn > 0 ? now + refreshed.expiresIn * 1000 : 0,
      refreshExpiresAt:
        refreshed.refreshExpiresIn > 0 ? now + refreshed.refreshExpiresIn * 1000 : token.refreshExpiresAt,
    };
    await saveLinkedInToken(env.QUEUE, installId, updated, env.TOKEN_ENCRYPTION_KEY);
    return updated;
  } catch (err) {
    if (err instanceof TokenExpiredError) throw err;
    console.error('linkedin token refresh failed:', String(err));
    if (isExpired) {
      throw new TokenExpiredError('linkedin', `token_expired: ${String(err).slice(0, 160)}`);
    }
    return token;
  }
}

/**
 * 定期主動續約巡檢(供每日一次 cron 呼叫):
 * 掃描所有已保存的 Threads 與 LinkedIn token,將在 7 天內到期者主動續約,
 * 避免長期無排程發佈時 60 天 token 靜默失效。單一安裝失敗不連坐其餘安裝。
 */
export async function refreshExpiringTokens(
  env: Env,
  now = Date.now(),
  deps: TokenRefreshDeps = {},
): Promise<{ threadsChecked: number; linkedinChecked: number }> {
  let threadsChecked = 0;
  let linkedinChecked = 0;
  try {
    const threadsIds = await listTokenInstallIds(env.QUEUE, 'threads');
    for (const id of threadsIds) {
      threadsChecked += 1;
      try {
        await resolveThreadsToken(env, id, now, deps);
      } catch {
        // 已過期或刷新失敗:記於 resolveThreadsToken log,不阻斷其餘安裝
      }
    }
  } catch {
    // list 失敗不影響主排程
  }
  try {
    const linkedinIds = await listTokenInstallIds(env.QUEUE, 'linkedin');
    for (const id of linkedinIds) {
      linkedinChecked += 1;
      try {
        await resolveLinkedInToken(env, id, now, deps);
      } catch {
        // 同上
      }
    }
  } catch {
    // list 失敗不影響主排程
  }
  return { threadsChecked, linkedinChecked };
}
