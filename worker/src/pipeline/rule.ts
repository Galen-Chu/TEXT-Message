/**
 * 無人值守發文規則(PIPELINE-PLAN 架構 2 / P4,2026-12-08)。
 *
 * 資料形狀(KV `rule:<installId>`,值為 JSON 字串):
 *   { installId, enabled, platform, time, tzOffsetMinutes, startDate, lastFiredDate?, lastFiredAt? }
 *
 * 規則本身**不發佈**:cron 到點時把內容池裡的一筆寫成一筆 `pending` 佇列項目,
 * 由既有到期掃描發佈(於是 token 刷新/退避重試/終局 TTL/前端佇列可見性全部沿用)。
 *
 * ## 時區鐵則(2026-12-08 查證後的設計)
 * worker 在 UTC 跑,規則時間是**使用者本機**的 HH:mm。Workers 有 `Intl`,但 Cloudflare
 * **不公布 tzdata 版本**且有第三方報告指其落後 IANA 數月,故刻意**不**依賴 worker 端的
 * IANA 時區換算——規則存前端 `Date.prototype.getTimezoneOffset()` 的值(UTC−本機,分鐘;
 * 台灣 UTC+8 = −480),worker 只做純算術。代價:有 DST 的時區每年偏一小時,落在產品
 * 本來就宣告的 ±60 分精度內(cron 整點批次);故不建議把規則時間設在午夜前後一小時。
 * offset 由前端每次開站寫回,開著 app 的使用者會自動校正。
 */

export const RULE_PREFIX = 'rule:';

/** 合法的時區偏移範圍(分鐘):實際時區落在 UTC−12 ~ UTC+14。 */
const MAX_TZ_OFFSET_MINUTES = 14 * 60;

export interface PostingRule {
  installId: string;
  enabled: boolean;
  /** 'threads' | 'facebook' | 'linkedin'(與佇列項目的 platform 同一組值)。 */
  platform: string;
  /** 'HH:mm',**本機時區**。 */
  time: string;
  /** `getTimezoneOffset()` 的值:UTC−本機(分鐘)。UTC+8 為 −480。 */
  tzOffsetMinutes: number;
  /** 啟用當日的本機 YYYY-MM-DD:**當天不補發**,從隔天起算(人審窗口,同架構 1 的「從明天起」)。 */
  startDate: string;
  /** 上次產出佇列項目的本機日期(顯示用與快速跳過;真冪等靠決定性佇列鍵)。 */
  lastFiredDate?: string;
  lastFiredAt?: number;
}

/**
 * 規則 KV 金鑰:
 * - threads(預設)沿用既有 `rule:<installId>`,100% 向後相容已部署資料;
 * - facebook / linkedin 採 `rule:<installId>:<platform>`,各平台獨立規則、互不覆寫。
 */
export function ruleKey(installId: string, platform?: string): string {
  if (!platform || platform === 'threads') return `${RULE_PREFIX}${installId}`;
  return `${RULE_PREFIX}${installId}:${platform}`;
}

/** 從 KV list 的完整金鑰拆回 installId(相容 `rule:<id>` 與 `rule:<id>:<platform>`)。 */
export function parseRuleKey(key: string): string | null {
  if (!key.startsWith(RULE_PREFIX)) return null;
  const rest = key.slice(RULE_PREFIX.length);
  if (!rest.length) return null;
  const colon = rest.indexOf(':');
  return colon === -1 ? rest : rest.slice(0, colon) || null;
}

/** 'HH:mm' → 當日分鐘數;格式不符回 null(呼叫端視為不觸發,不猜測)。 */
export function parseHhMm(time: unknown): number | null {
  if (typeof time !== 'string') return null;
  const m = /^(\d{2}):(\d{2})$/.exec(time);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

function isIsoDate(v: unknown): v is string {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
}

export function parseRule(raw: string | null): PostingRule | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<PostingRule>;
    if (
      typeof v.installId !== 'string' ||
      typeof v.enabled !== 'boolean' ||
      typeof v.platform !== 'string' ||
      parseHhMm(v.time) === null ||
      typeof v.tzOffsetMinutes !== 'number' ||
      !Number.isFinite(v.tzOffsetMinutes) ||
      Math.abs(v.tzOffsetMinutes) > MAX_TZ_OFFSET_MINUTES ||
      !isIsoDate(v.startDate)
    ) {
      return null;
    }
    return {
      installId: v.installId,
      enabled: v.enabled,
      platform: v.platform,
      time: v.time as string,
      tzOffsetMinutes: v.tzOffsetMinutes,
      startDate: v.startDate,
      lastFiredDate: isIsoDate(v.lastFiredDate) ? v.lastFiredDate : undefined,
      lastFiredAt: typeof v.lastFiredAt === 'number' ? v.lastFiredAt : undefined,
    };
  } catch {
    return null;
  }
}

/** 某個 epoch 在該時區的本機日期與當日分鐘數(純算術,不用 Intl——見檔頭時區鐵則)。 */
export function localParts(now: number, tzOffsetMinutes: number): { date: string; minutes: number } {
  const shifted = new Date(now - tzOffsetMinutes * 60_000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return {
    date: `${y}-${m}-${d}`,
    minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
  };
}

/** 本機日期 + 當日分鐘數 → epoch ms(`localParts` 的逆運算)。 */
export function localEpoch(date: string, minutes: number, tzOffsetMinutes: number): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return NaN;
  const base = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return base + minutes * 60_000 + tzOffsetMinutes * 60_000;
}

/**
 * 該規則在這一天的佇列項目 id——**決定性**(同一天算出同一個 id)。
 * - threads(預設)沿用 `rule-<YYYY-MM-DD>`(向後相容);
 * - facebook / linkedin 採 `rule-<platform>-<YYYY-MM-DD>`,同日多平台各自獨立冪等。
 */
export function ruleItemId(date: string, platform?: string): string {
  if (!platform || platform === 'threads') return `rule-${date}`;
  return `rule-${platform}-${date}`;
}

/**
 * 這次 cron 是否該為某個本機日期產出一筆;不該產出回 null。
 * 條件:已啟用 && 本機日期晚於 startDate(啟用當天不補發)&& 本機時間已過規則時間 &&
 * 該日尚未產出過。
 */
export function ruleDueDate(rule: PostingRule, now: number): string | null {
  if (!rule.enabled) return null;
  const at = parseHhMm(rule.time);
  if (at === null) return null;
  const { date, minutes } = localParts(now, rule.tzOffsetMinutes);
  if (date <= rule.startDate) return null;
  if (minutes < at) return null;
  if (rule.lastFiredDate === date) return null;
  return date;
}

/** 規則觸發當日的預定發佈時刻(epoch ms)。 */
export function ruleFireAt(rule: PostingRule, date: string): number {
  const at = parseHhMm(rule.time);
  if (at === null) return NaN;
  return localEpoch(date, at, rule.tzOffsetMinutes);
}
