/**
 * 無人值守內容池(PIPELINE-PLAN 架構 2 / P4,2026-12-08)。
 *
 * 資料形狀(KV `pool:<installId>:<createdAt 補零>:<id>`,值為 JSON 字串):
 *   { id, text, createdAt, source? }
 *
 * 紅線:池裡是**瀏覽器生成好的排程貼文成品文字**,落在「後端僅接收排程貼文內容與平台
 * token」之內,**不需修訂紅線**。生成仍只在瀏覽器(Gemini 金鑰不離開瀏覽器)——所以架構 2
 * 是「無人**發佈**」而非「無人生成」,池見底仍要開站補。
 *
 * 為什麼是**一筆一鍵**而不是單鍵存陣列:
 * ①單鍵陣列的「取一筆」是 read-modify-write,前端補池與 cron 取用會互相覆寫(lost update);
 * ②一筆一鍵天然無此問題,且 KV list 回傳按金鑰字典序 → 金鑰裡的 createdAt **補零**即得 FIFO
 *   (先補的先發,於是「池的第一筆」就是「明天要發的那篇」,前端可誠實預覽)。
 */

export const POOL_PREFIX = 'pool:';

/** 每個安裝的池上限(約三個月的量;超過即拒,防誤按連補)。 */
export const POOL_MAX_ITEMS = 120;

/** 單次 `/api/pool/add` 最多收幾筆。 */
export const POOL_MAX_ADD = 30;

/** createdAt 補零寬度:14 位足以涵蓋到西元 2286 年之後,保證字典序=時間序。 */
const CREATED_AT_WIDTH = 14;

export interface PoolItem {
  id: string;
  /** 已生成好的貼文成品文字。 */
  text: string;
  createdAt: number;
  /** 來源標記(顯示用:'journal-ai' | 'diary-ai' | 'templates' | 'manual')。 */
  source?: string;
}

/**
 * 池前綴:
 * - threads(預設)沿用既有 `pool:<installId>:`,100% 向後相容;
 * - facebook / linkedin 採 `pool-<platform>:<installId>:`,避免前綴重疊、各平台獨立 FIFO。
 */
export function poolPrefixFor(installId: string, platform?: string): string {
  if (!platform || platform === 'threads') return `${POOL_PREFIX}${installId}:`;
  return `pool-${platform}:${installId}:`;
}

export function poolKey(installId: string, createdAt: number, id: string, platform?: string): string {
  return `${poolPrefixFor(installId, platform)}${String(createdAt).padStart(CREATED_AT_WIDTH, '0')}:${id}`;
}

export function parsePoolItem(raw: string | null): PoolItem | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<PoolItem>;
    if (typeof v.id !== 'string' || typeof v.text !== 'string' || typeof v.createdAt !== 'number') {
      return null;
    }
    return {
      id: v.id,
      text: v.text,
      createdAt: v.createdAt,
      source: typeof v.source === 'string' ? v.source : undefined,
    };
  } catch {
    return null;
  }
}
