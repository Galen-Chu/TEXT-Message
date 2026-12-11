/**
 * 壞字元閘門(2026-11-03 事故後的鐵律):掃出 U+FFFD(含逐位元組展開型 EF BF BD)。
 * 必須與 commit 以同一條 && 鏈相接、掃描在前——命中即 exit 1,絕不只印不擋。
 * 用法:node scripts/fffd-scan.mjs <file>...
 *
 * 待掃的字元刻意以 charCode 組出來(不寫字面值):否則這支腳本自己就會被自己掃到。
 */
import { readFileSync } from 'node:fs';

const NEEDLE = String.fromCharCode(0xfffd);
const files = process.argv.slice(2);
let bad = 0;
for (const f of files) {
  let text;
  try {
    text = readFileSync(f, 'utf8');
  } catch {
    continue; // 已刪除的檔案不掃
  }
  text.split(/\r?\n/).forEach((line, i) => {
    if (line.includes(NEEDLE)) {
      bad += 1;
      console.error(`x ${f}:${i + 1} 含壞字元 -> ${line.trim().slice(0, 80)}`);
    }
  });
}
if (bad > 0) {
  console.error(`壞字元掃描:${bad} 處命中,中止`);
  process.exit(1);
}
console.log(`壞字元掃描:${files.length} 個檔案全數乾淨 ✅`);
