import { describe, expect, it } from 'vitest';
import { backupFileName } from './localFile';

describe('backupFileName', () => {
  it('日期 + 時分,個位數補零(同一天多份不互相覆蓋)', () => {
    expect(backupFileName(new Date(2026, 11, 12, 9, 5))).toBe(
      'text-message-backup-2026-12-12-0905.json',
    );
  });

  it('月/日/時/分皆兩位數時原樣輸出', () => {
    expect(backupFileName(new Date(2026, 10, 25, 23, 59))).toBe(
      'text-message-backup-2026-11-25-2359.json',
    );
  });

  it('同一天不同分鐘 = 不同檔名', () => {
    const a = backupFileName(new Date(2026, 11, 12, 10, 0));
    const b = backupFileName(new Date(2026, 11, 12, 10, 1));
    expect(a).not.toBe(b);
  });
});
