import { describe, expect, it } from 'vitest';
import {
  POOL_MAX_ADD,
  POOL_MAX_ITEMS,
  parsePoolItem,
  poolKey,
  poolPrefixFor,
  type PoolItem,
} from './pool';

const INSTALL = 'install-12345678';

describe('池金鑰', () => {
  it('前綴只含自己的安裝(列池不會撈到別的安裝)', () => {
    expect(poolPrefixFor(INSTALL)).toBe('pool:install-12345678:');
    expect(poolKey(INSTALL, 1_700_000_000_000, 'a1').startsWith(poolPrefixFor(INSTALL))).toBe(true);
    expect(poolKey('install-87654321', 1, 'a1').startsWith(poolPrefixFor(INSTALL))).toBe(false);
  });

  it('createdAt 補零 → 字典序=時間序(KV list 的順序就是 FIFO)', () => {
    const early = poolKey(INSTALL, 999, 'z');
    const late = poolKey(INSTALL, 1_700_000_000_000, 'a');
    // 不補零的話 '999' > '1700000000000',先補的會排到後面
    expect(early < late).toBe(true);
    expect(poolKey(INSTALL, 999, 'z')).toBe('pool:install-12345678:00000000000999:z');
  });

  it('同一毫秒內多筆靠 id 區分,不互相覆寫', () => {
    expect(poolKey(INSTALL, 5, 'a')).not.toBe(poolKey(INSTALL, 5, 'b'));
  });

  it('多平台分池:threads 沿用 pool:<id>:;facebook/linkedin 用獨立前綴不互相重疊', () => {
    expect(poolPrefixFor(INSTALL, 'threads')).toBe(`pool:${INSTALL}:`);
    expect(poolPrefixFor(INSTALL, 'facebook')).toBe(`pool-facebook:${INSTALL}:`);
    expect(poolPrefixFor(INSTALL, 'linkedin')).toBe(`pool-linkedin:${INSTALL}:`);
    const fbKey = poolKey(INSTALL, 10, 'x', 'facebook');
    expect(fbKey.startsWith(poolPrefixFor(INSTALL, 'threads'))).toBe(false);
    expect(fbKey.startsWith(poolPrefixFor(INSTALL, 'facebook'))).toBe(true);
  });
});

describe('parsePoolItem 防禦式解析', () => {
  it('完整形狀 round-trip(含選用 source)', () => {
    const item: PoolItem = { id: 'a1', text: '貼文', createdAt: 123, source: 'diary-ai' };
    expect(parsePoolItem(JSON.stringify(item))).toEqual(item);
  });

  it('source 形狀壞或缺少 → undefined,其餘照用', () => {
    expect(parsePoolItem(JSON.stringify({ id: 'a1', text: '貼文', createdAt: 123 }))).toEqual({
      id: 'a1',
      text: '貼文',
      createdAt: 123,
      source: undefined,
    });
    expect(parsePoolItem(JSON.stringify({ id: 'a1', text: 'x', createdAt: 1, source: 9 }))?.source)
      .toBeUndefined();
  });

  it('必填欄位壞掉或非 JSON 一律回 null(單筆壞不連坐整個池)', () => {
    expect(parsePoolItem(JSON.stringify({ text: 'x', createdAt: 1 }))).toBeNull();
    expect(parsePoolItem(JSON.stringify({ id: 'a', text: 1, createdAt: 1 }))).toBeNull();
    expect(parsePoolItem(JSON.stringify({ id: 'a', text: 'x', createdAt: '1' }))).toBeNull();
    expect(parsePoolItem('not json')).toBeNull();
    expect(parsePoolItem(null)).toBeNull();
  });
});

describe('上限常數', () => {
  it('單次補池上限不超過池總上限', () => {
    expect(POOL_MAX_ADD).toBeLessThanOrEqual(POOL_MAX_ITEMS);
    expect(POOL_MAX_ITEMS).toBe(120);
    expect(POOL_MAX_ADD).toBe(30);
  });
});
