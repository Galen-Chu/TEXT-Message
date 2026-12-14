/**
 * KV 存取層:token(加密)與佇列項目的讀寫。
 * 佇列值不加密(內容僅為排程貼文文字——依資料邊界紅線,後端只收這類內容);
 * token 一律 AES-GCM 加密後落地。
 */
import { QUEUE_TERMINAL_TTL_SECONDS, type KvLike } from '../config';
import { aesDecrypt, aesEncrypt } from './crypto';
import type { FacebookToken } from '../facebook/oauth';
import type { LinkedInToken } from '../linkedin/oauth';
import type { ThreadsToken } from '../threads/oauth';
import { parseQueueItem, type QueueItem } from '../queue/due';
import { RULE_PREFIX, parseRule, ruleKey, type PostingRule } from '../pipeline/rule';
import { parsePoolItem, poolKey, poolPrefixFor, type PoolItem } from '../pipeline/pool';

const TOKEN_PREFIX = 'token:threads:';
const FB_TOKEN_PREFIX = 'token:facebook:';
const LI_TOKEN_PREFIX = 'token:linkedin:';

function tokenKey(installId: string): string {
  return `${TOKEN_PREFIX}${installId}`;
}

export async function saveThreadsToken(
  kv: KvLike,
  installId: string,
  token: ThreadsToken,
  encryptionKey: string,
): Promise<void> {
  const payload = await aesEncrypt(JSON.stringify(token), encryptionKey);
  // token 60 天效期;保存期 90 天後自動由 KV 清除(過期即須重新授權)
  await kv.put(tokenKey(installId), payload, { expirationTtl: 90 * 24 * 60 * 60 });
}

export async function loadThreadsToken(
  kv: KvLike,
  installId: string,
  encryptionKey: string,
): Promise<ThreadsToken | null> {
  const payload = await kv.get(tokenKey(installId));
  if (!payload) return null;
  try {
    const parsed = JSON.parse(await aesDecrypt(payload, encryptionKey)) as Partial<ThreadsToken> & {
      userId?: unknown;
    };
    // 舊版寫入的 userId 為 JSON number(Meta 回應型別),容錯轉字串
    const userId = typeof parsed.userId === 'number' ? String(parsed.userId) : parsed.userId;
    if (typeof parsed.accessToken !== 'string' || typeof userId !== 'string') return null;
    return { accessToken: parsed.accessToken, userId, expiresAt: parsed.expiresAt ?? 0 };
  } catch {
    return null;
  }
}

/** FB 粉專 page token(加密落地)。與 threads 不同:page token 不隨時間過期,故不設 TTL——
 *  失效時(改密碼/收回權限)由發佈失敗反映,使用者重新授權覆寫即可。 */
export async function saveFacebookToken(
  kv: KvLike,
  installId: string,
  token: FacebookToken,
  encryptionKey: string,
): Promise<void> {
  await kv.put(`${FB_TOKEN_PREFIX}${installId}`, await aesEncrypt(JSON.stringify(token), encryptionKey));
}

export async function loadFacebookToken(
  kv: KvLike,
  installId: string,
  encryptionKey: string,
): Promise<FacebookToken | null> {
  const payload = await kv.get(`${FB_TOKEN_PREFIX}${installId}`);
  if (!payload) return null;
  try {
    const parsed = JSON.parse(await aesDecrypt(payload, encryptionKey)) as Partial<FacebookToken>;
    if (
      typeof parsed.pageId !== 'string' ||
      typeof parsed.pageName !== 'string' ||
      typeof parsed.accessToken !== 'string'
    ) {
      return null;
    }
    return { pageId: parsed.pageId, pageName: parsed.pageName, accessToken: parsed.accessToken };
  } catch {
    return null;
  }
}

/** LinkedIn token(加密落地;access 60 天+選配 refresh token,靠 worker cron 盡力刷新——
 *  無 refresh token 的 App 到期由使用者重新授權覆寫,故不設 TTL)。 */
export async function saveLinkedInToken(
  kv: KvLike,
  installId: string,
  token: LinkedInToken,
  encryptionKey: string,
): Promise<void> {
  await kv.put(`${LI_TOKEN_PREFIX}${installId}`, await aesEncrypt(JSON.stringify(token), encryptionKey));
}

export async function loadLinkedInToken(
  kv: KvLike,
  installId: string,
  encryptionKey: string,
): Promise<LinkedInToken | null> {
  const payload = await kv.get(`${LI_TOKEN_PREFIX}${installId}`);
  if (!payload) return null;
  try {
    const parsed = JSON.parse(await aesDecrypt(payload, encryptionKey)) as Partial<LinkedInToken>;
    if (
      typeof parsed.accessToken !== 'string' ||
      typeof parsed.memberId !== 'string' ||
      typeof parsed.memberName !== 'string'
    ) {
      return null;
    }
    return {
      accessToken: parsed.accessToken,
      memberId: parsed.memberId,
      memberName: parsed.memberName,
      refreshToken: typeof parsed.refreshToken === 'string' ? parsed.refreshToken : '',
      expiresAt: parsed.expiresAt ?? 0,
      refreshExpiresAt: parsed.refreshExpiresAt ?? 0,
    };
  } catch {
    return null;
  }
}

/** 撤銷/清除 KV 內加密保存的平台 token(中斷連線端點用)。 */
export async function deleteThreadsToken(kv: KvLike, installId: string): Promise<void> {
  await kv.delete(tokenKey(installId));
}

export async function deleteFacebookToken(kv: KvLike, installId: string): Promise<void> {
  await kv.delete(`${FB_TOKEN_PREFIX}${installId}`);
}

export async function deleteLinkedInToken(kv: KvLike, installId: string): Promise<void> {
  await kv.delete(`${LI_TOKEN_PREFIX}${installId}`);
}

/** 列出某平台所有已保存 token 的 installId(供每日定期續約巡檢用)。 */
export async function listTokenInstallIds(
  kv: KvLike,
  platform: 'threads' | 'linkedin',
): Promise<string[]> {
  const prefix = platform === 'linkedin' ? LI_TOKEN_PREFIX : TOKEN_PREFIX;
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix, cursor });
    for (const { name } of page.keys) {
      if (name.startsWith(prefix)) {
        const id = name.slice(prefix.length);
        if (id) ids.push(id);
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return ids;
}

/**
 * 寫入佇列項目。**終局狀態(done/failed/cancelled)帶 `expirationTtl`**(風險 8,2026-12-07):
 * 已完成的項目只有「前端回填發文趨勢」一個用途,保留期過後留著只是讓 cron 每小時多讀一輪。
 * pending 刻意不設 TTL——排程可以排到很久以後,TTL 會把還沒發的項目清掉。
 */
export async function saveQueueItem(kv: KvLike, item: QueueItem): Promise<void> {
  const key = `queue:${item.installId}:${item.id}`;
  const value = JSON.stringify(item);
  if (item.status === 'pending') {
    await kv.put(key, value);
    return;
  }
  await kv.put(key, value, { expirationTtl: QUEUE_TERMINAL_TTL_SECONDS });
}

export async function loadQueueItem(
  kv: KvLike,
  installId: string,
  itemId: string,
): Promise<QueueItem | null> {
  return parseQueueItem(await kv.get(`queue:${installId}:${itemId}`));
}

/** 列出指定 installId 的所有佇列項目(處理 KV list 分頁)。 */
export async function listQueueItems(kv: KvLike, prefix: string): Promise<QueueItem[]> {
  const items: QueueItem[] = [];
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix, cursor });
    for (const { name } of page.keys) {
      const item = parseQueueItem(await kv.get(name));
      if (item) items.push(item);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return items;
}

// ---- 無人值守規則與內容池(架構 2 / P4,2026-12-08)----
// 兩者都**不設 TTL**:規則是設定、池是使用者看得到的待發內容(靜默刪掉使用者以為還在的
// 貼文比多留幾個鍵糟糕得多)。池的成長由每個安裝 POOL_MAX_ITEMS 上限封住。

/** 寫入/覆寫某安裝指定平台的發文規則(threads 沿用 rule:<id>;其餘為 rule:<id>:<platform>)。 */
export async function saveRule(kv: KvLike, rule: PostingRule): Promise<void> {
  await kv.put(ruleKey(rule.installId, rule.platform), JSON.stringify(rule));
}

export async function loadRule(kv: KvLike, installId: string, platform?: string): Promise<PostingRule | null> {
  return parseRule(await kv.get(ruleKey(installId, platform)));
}

/** 列出所有安裝的規則(cron 用;形狀壞的單筆略過不連坐)。 */
export async function listRules(kv: KvLike): Promise<PostingRule[]> {
  const rules: PostingRule[] = [];
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix: RULE_PREFIX, cursor });
    for (const { name } of page.keys) {
      const rule = parseRule(await kv.get(name));
      if (rule) rules.push(rule);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return rules;
}

/** 池項目連同它的 KV 金鑰(cron 取用後要按金鑰刪除)。 */
export interface PoolEntry {
  key: string;
  item: PoolItem;
}

export async function addPoolItem(
  kv: KvLike,
  installId: string,
  item: PoolItem,
  platform?: string,
): Promise<void> {
  await kv.put(poolKey(installId, item.createdAt, item.id, platform), JSON.stringify(item));
}

/** 列出某安裝指定平台的池,**FIFO 順序**(KV list 按金鑰字典序,金鑰內 createdAt 已補零)。 */
export async function listPoolEntries(
  kv: KvLike,
  installId: string,
  platform?: string,
): Promise<PoolEntry[]> {
  const entries: PoolEntry[] = [];
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix: poolPrefixFor(installId, platform), cursor });
    for (const { name } of page.keys) {
      const item = parsePoolItem(await kv.get(name));
      if (item) entries.push({ key: name, item });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return entries;
}

export async function deletePoolKey(kv: KvLike, key: string): Promise<void> {
  await kv.delete(key);
}
