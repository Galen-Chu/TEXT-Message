import { describe, expect, it } from 'vitest';
import {
  localEpoch,
  localParts,
  parseHhMm,
  parseRule,
  parseRuleKey,
  ruleDueDate,
  ruleFireAt,
  ruleItemId,
  ruleKey,
  type PostingRule,
} from './rule';

/** 台北(UTC+8)的 getTimezoneOffset() 值。 */
const TPE = -480;

function rule(over: Partial<PostingRule> = {}): PostingRule {
  return {
    installId: 'install-12345678',
    enabled: true,
    platform: 'threads',
    time: '09:00',
    tzOffsetMinutes: TPE,
    startDate: '2026-12-08',
    ...over,
  };
}

describe('規則金鑰', () => {
  it('組與拆對稱（Threads 與省略相容舊格式）', () => {
    expect(ruleKey('install-12345678')).toBe('rule:install-12345678');
    expect(ruleKey('install-12345678', 'threads')).toBe('rule:install-12345678');
    expect(parseRuleKey('rule:install-12345678')).toBe('install-12345678');
  });

  it('非 Threads 平台各自獨立 key（P4b 多平台隔離）', () => {
    expect(ruleKey('install-12345678', 'facebook')).toBe('rule:install-12345678:facebook');
    expect(ruleKey('install-12345678', 'linkedin')).toBe('rule:install-12345678:linkedin');
    expect(parseRuleKey('rule:install-12345678:facebook')).toBe('install-12345678');
    expect(parseRuleKey('rule:install-12345678:linkedin')).toBe('install-12345678');
  });

  it('非規則前綴或空 id 回 null', () => {
    expect(parseRuleKey('queue:install-1:item-1')).toBeNull();
    expect(parseRuleKey('rule:')).toBeNull();
    expect(parseRuleKey('rule::facebook')).toBeNull();
  });
});

describe('parseHhMm', () => {
  it('合法時間回當日分鐘數', () => {
    expect(parseHhMm('00:00')).toBe(0);
    expect(parseHhMm('09:30')).toBe(570);
    expect(parseHhMm('23:59')).toBe(1439);
  });

  it('格式或範圍不符一律回 null(呼叫端視為不觸發,不猜測)', () => {
    for (const bad of ['9:00', '09:0', '0900', '24:00', '09:60', '', 'ab:cd', 9, null, undefined]) {
      expect(parseHhMm(bad)).toBeNull();
    }
  });
});

describe('parseRule 防禦式解析', () => {
  it('完整形狀 round-trip', () => {
    const r = rule({ lastFiredDate: '2026-12-09', lastFiredAt: 1_700_000_000_000 });
    expect(parseRule(JSON.stringify(r))).toEqual(r);
  });

  it('選用欄位缺少或形狀壞 → undefined,其餘照用', () => {
    const parsed = parseRule(JSON.stringify({ ...rule(), lastFiredDate: '12/9', lastFiredAt: 'x' }));
    expect(parsed?.lastFiredDate).toBeUndefined();
    expect(parsed?.lastFiredAt).toBeUndefined();
    expect(parsed?.time).toBe('09:00');
  });

  it('必填欄位壞掉視為不存在(整筆 null)', () => {
    const bads: Array<Record<string, unknown>> = [
      { ...rule(), installId: 1 },
      { ...rule(), enabled: 'yes' },
      { ...rule(), platform: null },
      { ...rule(), time: '9:00' },
      { ...rule(), tzOffsetMinutes: 'x' },
      { ...rule(), tzOffsetMinutes: Number.NaN },
      { ...rule(), tzOffsetMinutes: -900 }, // 超出 UTC−12 ~ UTC+14
      { ...rule(), startDate: '2026/12/08' },
    ];
    for (const bad of bads) expect(parseRule(JSON.stringify(bad))).toBeNull();
    expect(parseRule(null)).toBeNull();
    expect(parseRule('not json')).toBeNull();
  });
});

describe('本機時間純算術(不用 Intl——見模組檔頭時區鐵則)', () => {
  it('UTC 深夜在 UTC+8 已是隔天', () => {
    expect(localParts(Date.UTC(2026, 11, 8, 23, 30), TPE)).toEqual({
      date: '2026-12-09',
      minutes: 7 * 60 + 30,
    });
  });

  it('UTC 清晨在 UTC−5 還是前一天', () => {
    expect(localParts(Date.UTC(2026, 11, 9, 2, 0), 300)).toEqual({
      date: '2026-12-08',
      minutes: 21 * 60,
    });
  });

  it('localEpoch 是 localParts 的逆運算', () => {
    const now = Date.UTC(2026, 11, 8, 23, 30);
    const { date, minutes } = localParts(now, TPE);
    expect(localEpoch(date, minutes, TPE)).toBe(now);
  });

  it('localEpoch 對壞日期回 NaN', () => {
    expect(Number.isNaN(localEpoch('2026/12/08', 0, TPE))).toBe(true);
  });
});

describe('ruleDueDate:這次 cron 該不該產出', () => {
  // 2026-12-09 10:00(台北)= 2026-12-09T02:00Z
  const now = Date.UTC(2026, 11, 9, 2, 0);

  it('已啟用、已過規則時間、日期晚於 startDate → 回本機日期', () => {
    expect(ruleDueDate(rule(), now)).toBe('2026-12-09');
  });

  it('未啟用不觸發', () => {
    expect(ruleDueDate(rule({ enabled: false }), now)).toBeNull();
  });

  it('啟用當天不補發(startDate 當日與之前皆不觸發)', () => {
    expect(ruleDueDate(rule({ startDate: '2026-12-09' }), now)).toBeNull();
    expect(ruleDueDate(rule({ startDate: '2026-12-10' }), now)).toBeNull();
  });

  it('本機時間還沒到規則時間不觸發', () => {
    expect(ruleDueDate(rule({ time: '11:00' }), now)).toBeNull();
  });

  it('同一本機日期已產出過不再觸發', () => {
    expect(ruleDueDate(rule({ lastFiredDate: '2026-12-09' }), now)).toBeNull();
    // 昨天產過的不影響今天
    expect(ruleDueDate(rule({ lastFiredDate: '2026-12-08' }), now)).toBe('2026-12-09');
  });

  it('時間格式壞掉不觸發(不猜測)', () => {
    expect(ruleDueDate({ ...rule(), time: '9:00' }, now)).toBeNull();
  });
});

describe('佇列項目 id 與發佈時刻', () => {
  it('同一天算出同一個 id(決定性=冪等的基礎)', () => {
    expect(ruleItemId('2026-12-09')).toBe('rule-2026-12-09');
    expect(ruleItemId('2026-12-09', 'threads')).toBe('rule-2026-12-09');
    expect(ruleItemId('2026-12-09', 'facebook')).toBe('rule-facebook-2026-12-09');
    expect(ruleItemId('2026-12-09', 'linkedin')).toBe('rule-linkedin-2026-12-09');
    expect(ruleItemId('2026-12-09')).toBe(ruleItemId('2026-12-09'));
    expect(ruleItemId('2026-12-10')).not.toBe(ruleItemId('2026-12-09'));
  });

  it('ruleFireAt=規則時間在該本機日期的 epoch', () => {
    expect(ruleFireAt(rule(), '2026-12-09')).toBe(Date.UTC(2026, 11, 9, 1, 0)); // 台北 09:00
    expect(Number.isNaN(ruleFireAt({ ...rule(), time: 'xx' }, '2026-12-09'))).toBe(true);
  });
});
