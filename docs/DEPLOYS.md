# Worker 部署紀錄(text-message-worker)

> **慣例(2026-10-08 起)**:每次 `wrangler deploy` 後在本檔**加一列**(日期/內容/當時 commit/備註)。
> Cloudflare 後台的 Deployments 分頁本就有完整版本史(`npx wrangler deployments list` 可查),本檔是人工摘要——回顧不需登入後台,也是開發日誌的一部分。
> 釐清:**「用完即刪」刪的是 API token(憑證),不影響任何部署紀錄**——版本史永遠都在。token 慣例另見 `BACKEND.md` §2.1(2026-10-01 FB token、2026-10-05 CF token 兩次貼入對話的實意外洩後,Roll 重發已是標準動作)。

| # | 日期 | 內容 | 對應 commit(約) | 備註 |
| --- | --- | --- | --- | --- |
| 1 | 2026-09-04 | Threads 初版(OAuth 代管+代發+佇列 cron) | —(worker 骨架) | 首次端到端實測,挖出 5 個 OAuth/發佈 bug |
| 2 | 2026-09-07 | 誤刪復原:重部署+3 secrets 重設(`TOKEN_ENCRYPTION_KEY` 換新) | — | 事故:誤刪 worker 本體(教訓:刪資源前核對名稱) |
| 3 | 2026-09-07 | Threads 5 bug 修復(端點/參數名/數字 id/2^53 精度) | — | 與 #2 同日,1–2 次 |
| 4 | 2026-09-08 | cron 改每小時整點(KV list 免費額度約束) | — | `wrangler.toml` crons 變更,部署才生效 |
| 5 | 2026-10-02 | FB 粉專串接(OAuth 組態+系統模式+`/api/facebook/diag`) | `366c072` | 當日排查 #100/#200 期間 1–2 次 |
| 6 | 2026-10-05 | 文庫雲端備份(`/api/library/save|load`) | `33f7bc6` | 部署後探針驗證 `invalid_code_id` 回應 |
| 7 | 2026-10-08 | LinkedIn 串接(`/auth/linkedin/*`、`/api/linkedin/status|publish`、schedule platform=linkedin) | `711b17c` | secrets:`LINKEDIN_CLIENT_ID`/`LINKEDIN_CLIENT_SECRET`;`/health` 回 `linkedinConfigured:true` |
| 8 | 2026-10-08 | LinkedIn scope 修正(openid+profile+w_member_social——openid 須搭配其他 OIDC scope) | `3cc473f` | 二次 Bummer 後修正,重部署即連接成功、發文驗收通過 |
| 9 | 2026-12-08 | 兩批累積一次部署:①Threads 留言唯讀代讀(`GET /api/threads/interactions`、scope 增 `threads_read_replies`,2026-10-14)②佇列終局項目 30 天 TTL + 舊鍵清掃(PIPELINE-PLAN P3b,2026-12-07) | `f693eea` | Version ID `a8067b13`;探針驗證 `/api/threads/interactions` 回 `invalid_install_id`(無 install)/`not_connected`(假 install),部署前為 `not_found`。**部署後仍需重新連接 Threads 一次**(scope 固定於授權當下,既有 token 不會自動取得 `threads_read_replies`) |
| 10 | 2026-12-17 | 三批累積一次部署:①無人值守發文(P4,2026-12-09)+ 多平台規則/內容池分帳(P4b,2026-12-13)②Worker 安全與自動發文穩態加固(2026-12-13)③Threads 24h 額度查詢(P5,2026-12-13) | `34b5959`(部署時 HEAD `f9025ff`) | Version ID `88374022-8f59-4512-a16d-0930120fa2a1`;wrangler 4.173.1(本次為臨時安裝)。探針驗證(無 install 皆回 `400 invalid_install_id`,部署前為 `not_found`):`GET /api/rule`、`GET /api/pool`、`POST /api/threads/disconnect`、`GET /api/threads/quota`;`/health` 回三平台 `*Configured:true`。cron 仍為 `0 */1 * * *`(每小時整點)。**未新增任何必備 secret、未新增 KV namespace**;選配 `WORKER_API_KEY`/`ALERT_WEBHOOK_URL` 本次**未設定**(維持向後相容,要啟用再 `wrangler secret put`) |

**第 10 次部署的內容明細(2026-12-17 已部署;原「⏳ 待部署」區塊轉存)**:
- **① 無人值守發文(PIPELINE-PLAN 架構 2 / P4,2026-12-09 + P4b 多平台分帳,2026-12-13)**:新端點 `GET|POST /api/rule`、`GET /api/pool`、`POST /api/pool/add|remove`(支援 `platform`=`threads`|`facebook`|`linkedin` 各自獨立規則與內容池),cron 於到期掃描**之前**先跑 `materializeRules`(到點的規則從對應平台池取第一筆寫成當天的 `pending` 佇列項目;跨平台字數超限直接標 `failed` 並移出池);新 KV 金鑰前綴 `rule:` 與 `pool:`/`pool-<platform>:`(**皆刻意無 TTL**)。詳見 `BACKEND.md` §11。
- **② Worker 安全與自動發文穩態加固 + Threads 24h 額度查詢(P5,2026-12-13)**:新端點 `POST /api/{threads,facebook,linkedin}/disconnect`(主動清除 KV token;FB 系統模式回 409 `system_mode_readonly`)、`GET /api/threads/quota`(P5 唯讀查 `threads_publishing_limit`,不寫 KV、`Cache-Control: no-store`)、支援 `X-Install-Id` header 與選配 `WORKER_API_KEY`(Bearer 驗證)、FB 系統工作人員模式強制 `Origin` 驗證(擋無 Origin 匿名 `curl`)、統一立即發佈/互動/額度/cron 的 Token 自動續約(並修正 LinkedIn 刷新補帶 `client_id`/`client_secret`)、每日 UTC 00:00 主動巡檢續約、永久性失敗分類立即轉 `failed`、選配 `ALERT_WEBHOOK_URL` 終局失敗告警。詳見 `BACKEND.md` §12。
- **secrets / KV**:**無新 KV namespace、不需新增必備 secrets**(選配:`WORKER_API_KEY`、`ALERT_WEBHOOK_URL`,未設則完全向後相容;Threads 額度查詢沿用既有 `threads_basic`+`threads_content_publish` 不需重授權)。
- **部署後仍待實機驗收**(前端功能,worker 這端已探針確認):①排程頁管線卡切換 `Threads`/`Facebook`/`LinkedIn` 應各自獨立顯示規則與內容池 ②編發器 Threads 分頁點「查詢 24h 額度」應顯示 `24h 發文額度:已用 X / 250` ③自媒體頁「平台帳號」點「中斷連線」應切回未連線並 toast(FB 系統模式不顯示該鈕) ④(選配)設過 `ALERT_WEBHOOK_URL` 後,一筆未連線的排程到點應立即轉 `failed` 並收到告警。
- **前置提醒**(給下一次):若本機 `worker/wrangler.toml` 不存在(全新 clone 或曾被清掉),先 `cp wrangler.toml.example wrangler.toml` 並填回真實 KV id——見下方第 9 次的踩坑。另:本機若沒裝 wrangler,`npx wrangler deploy` 會先問一次 `Ok to proceed?` 要輸入 `y`(非錯誤)。

**第 9 次部署的踩坑(2026-12-08,值得記住)**:前兩次 `wrangler deploy` 都**失敗**但容易被誤判成成功——上傳與綁定列表都正常印出,錯誤在最後一行:

```
✘ [ERROR] KV namespace 'REPLACE_WITH_YOUR_KV_NAMESPACE_ID' is not valid. [code: 10042]
```

原因=本機 `worker/wrangler.toml` 被 git 操作還原成 repo 裡的**佔位符**(§2.2 刻意讓真實 KV namespace id 只存在本機未提交檔案,代價就是任何 `git checkout`/`reset` 都會清掉它,而 `git status` 乾淨正是症狀)。修法:`npx wrangler kv namespace list` 查回 id(title `QUEUE`)→ 填回本機 `wrangler.toml` → 重新部署。

**事後改制(同日,維護者拍板)**:慣例改為 **`worker/wrangler.toml.example` 範本(追蹤)+ `worker/wrangler.toml` 實檔(`.gitignore`)**,同 `.env.example` 那一套——git 操作再也碰不到實檔,此故障模式消失;全新 clone 需先 `cp wrangler.toml.example wrangler.toml`。詳見 `BACKEND.md` §2.2。

症狀辨識:線上 worker 的新路由回 `not_found`、`/health` 卻正常 → 腳本是舊版本,不是路由寫錯。驗證部署成不成功**看線上探針,不看指令看起來跑完了沒有**。
