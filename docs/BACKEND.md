# 平台代發後端部署手冊(text-message-worker)

階段三後端(Cloudflare Workers + KV,2026-09-02 定案的主形態)。本冊供**維護者與自架者**把 `worker/` 部署到自己的 Cloudflare 帳號;不想用後端的人**完全不需要讀這份**——未設定後端時前端仍是完整的半自動模式(一鍵複製 + 平台深連結)。

## 0. 職責與資料邊界(紅線)

後端只做五件事:**OAuth 代管、token 加密保存、代發文、排程 cron、唯讀代讀**。

- 只接收**排程貼文內容**(文字、預定時間)與平台 token(AES-GCM 加密後存 KV、可隨時透過 `POST /api/*/disconnect` 撤銷清除)
- **絕不接收** emails、Gemini API key 或其他前端資料
- 排程佇列存在 KV(`queue:<installId>:<itemId>`;pending 無 TTL,**done/failed/cancelled 30 天 TTL**——`QUEUE_TERMINAL_TTL_SECONDS`,2026-12-07 PIPELINE-PLAN P3),token 存 `token:threads:<installId>`(加密、90 天 TTL)
- **唯讀代讀(2026-10-14 新增,紅線修訂)**:worker 得以代管之 token 呼叫平台的**唯讀** API 取得互動資料(目前僅 Threads 留言,見 §10),**回應直接轉傳前端、不落地儲存**——不寫 KV、不記 log、`Cache-Control: no-store`。所以後端「存的東西」沒有變:仍只有加密 token 與排程佇列
- **選配告警 Webhook(2026-12-13,見 §12)**:若設定 `ALERT_WEBHOOK_URL`,僅於排程項目進入終局 `failed` 時送出非敏感維運中繼資料(平台/itemId/嘗試次數/截斷錯誤摘要),**絕不送貼文全文、installId 原文或 token**
- 文庫雲端備份另有零知識邊界(§9):worker 只存密文,連同步碼原文都不經手

## 1. 前置需求

1. **Cloudflare 帳號**(免費方案即足夠:每兩分鐘 cron + 10 萬請求/日 + KV 1000 寫/日、**list 1000 次/日**——後者限制了 cron 頻率,見 §5)
2. **Meta 開發者帳號與 App**:建立 App → 加入 Threads 產品 → 取得 Threads API 的 client id/secret
   - App 在開發模式時**只有 App 的測試者/管理者帳號**能完成授權(自用足夠)
   - 要開放給其他使用者需通過 Meta App Review(`threads_basic` + `threads_content_publish`)
   - **FB 粉專串接(2026-09-30)用同一個 App**:另加入 Facebook Login 產品即可,詳見 §7
3. **注意 redirect_uri 限制**:Threads OAuth 對 callback 的 host 有額外規範,且須在 Meta App 後台登錄完整的 redirect URI(`https://<你的-worker-domain>/auth/threads/callback`)。host 若不被接受,Meta 會在 App 設定階段提示——遇到時以後台可接受的方案調整(worker 網址可自訂路由)。

## 2. 部署步驟

```bash
# 1) 安裝 wrangler 並登入(瀏覽器授權;本 repo 慣例改用 API token,見 §2.1)
npx wrangler login

# 2) 建立 KV namespace,記下回傳的 id
npx wrangler kv namespace create QUEUE

# 3) 準備設定檔(repo 只有範本,實檔在 .gitignore 裡——見 §2.2):
cp worker/wrangler.toml.example worker/wrangler.toml
#    然後編輯 worker/wrangler.toml:
#    - 把 QUEUE 的 id 換成上一步的值(已有 namespace 可用 `npx wrangler kv namespace list` 查回)
#    - FRONTEND_URL 指向你的前端完整網址(含路徑)

# 4) 設定三個 secrets(啟用 FB 粉專串接另加兩個,見 §7)
npx wrangler secret put THREADS_CLIENT_ID        # Meta App 的 client id
npx wrangler secret put THREADS_CLIENT_SECRET    # Meta App 的 client secret
npx wrangler secret put TOKEN_ENCRYPTION_KEY     # 32 bytes hex:openssl rand -hex 32

# 5) 部署(在 worker/ 目錄下)
cd worker && npx wrangler deploy
# 6) 部署後在 docs/DEPLOYS.md 加一列紀錄(日期/內容/commit)——2026-10-08 起慣例
```

部署後 `npx wrangler secret list` 應列出三個 secrets;`curl https://<worker-domain>/health` 應回 `{"ok":true,"threadsConfigured":true}`。

### 2.1 Cloudflare API token:取得、使用、用完即刪(2026-09-10 回補)

`wrangler login` 的 `localhost:8976` 回呼在某些環境會被瀏覽器/安全軟體攔(§6.2 #4);本 repo 慣例是**全程以 API token 認證**,不依賴 `wrangler login`:

1. **取得**:<https://dash.cloudflare.com> → 右上角頭像 → **My Profile → API Tokens → Create Token** → 選範本 **Edit Cloudflare Workers**(涵蓋 Workers Scripts 與 KV 編輯權限,足夠 deploy、secret 與 KV 管理)→ 建立後**立刻複製(只顯示一次)**
2. **使用**:以環境變數傳入,所有 wrangler 指令比照,例:`CLOUDFLARE_API_TOKEN=<token> npx wrangler deploy`(務必在 `worker/` 目錄執行)
3. **用完即刪**:部署與日常維運不需要常駐 token——做完回同一頁面 **Roll** 或 **Delete**,下次部署再重建一枚
4. **紀律(2026-09 教訓)**:token 不寫進 repo、不貼進任何對話或文件、不存 shell 設定檔;一旦出現在任何非預期場所,即視同外洩,立即 Roll;跨設備傳遞走密碼管理器

> 前端手冊 `docs/SETUP.md` 開頭「前置:Cloudflare API token」為同流程簡版,供只需部署後端的人快速查閱。

### 2.2 KV namespace id:`wrangler.toml.example` 範本 + 本機實檔(2026-12-08 改制)

**現行慣例**(與 `.env.example` / `.env` 同一套):

| 檔案 | git | 內容 |
| --- | --- | --- |
| `worker/wrangler.toml.example` | **追蹤** | 範本,KV id 為佔位符 `REPLACE_WITH_YOUR_KV_NAMESPACE_ID` |
| `worker/wrangler.toml` | **`.gitignore`** | wrangler 實際讀的檔案,填真實 namespace id |

全新 clone(或自架者)**部署前先 `cp wrangler.toml.example wrangler.toml`** 再填自己的 id;已有 namespace 可用 `npx wrangler kv namespace list` 查回(title `QUEUE`)。namespace id **非機密**,此慣例不是為了保密,而是為了讓 repo 範本對自架者永遠是「待填」狀態——若 repo 直接寫入維護者的真實 id,自架者會拿到一個指向別人帳號、看起來卻很正常的值,失敗訊息比佔位符難懂得多。沒有任何自動化流程讀這個檔(CI、`npm run build`、worker 型別檢查都不碰),只有手動 `wrangler deploy` 會讀。

**改制原因(2026-12-08,第 9 次部署實際踩到)**:舊慣例是「repo 追蹤 `wrangler.toml` 並保持佔位符、真實 id 只存在本機已修改但不提交的同一個檔案」,代價是**任何 `git checkout` / `git reset` 都會把本機填的 id 還原成佔位符**,而 `git status` 顯示乾淨正是這個狀態的指紋(不是「一切正常」)。改為 gitignore 實檔後,git 操作再也碰不到它,這個故障模式消失。

下面這段故障描述**保留作為辨識參考**(自架者忘記步驟 0、或拿到的實檔仍是佔位符時,症狀一模一樣):`wrangler deploy` 會失敗,但**輸出長得很像成功**——`Total Upload`、bindings 列表、`env.QUEUE (REPLACE_WITH_...)` 都照印,錯誤只在最後一行:

```
✘ [ERROR] A request to the Cloudflare API (/accounts/<id>/workers/scripts/text-message-worker/versions) failed.
  KV namespace 'REPLACE_WITH_YOUR_KV_NAMESPACE_ID' is not valid. [code: 10042]
```

- **症狀辨識**:線上 worker 的新路由回 `not_found`、`/health` 卻一切正常 → 部署的是舊版本腳本,不是路由寫錯。**驗部署成敗一律看線上探針,不看指令有沒有跑完**(錯誤訊息裡有 account id,容易誤判成「部署到別的帳號」——`wrangler.toml` 沒有 `account_id`,確實有這個可能,但先排除本項)。
- **修法**:`npx wrangler kv namespace list` 查回 id(title 為 `QUEUE`)→ 填進本機 `worker/wrangler.toml`(沒有這個檔就先從 `.example` 複製一份)→ 重新部署。
- 部署成功的樣子:最後會印 `Uploaded` / `Deployed ... triggers` / 網址 / `Current Version ID`。

## 3. 本機開發與驗收

```bash
cd worker && npx wrangler dev      # http://localhost:8787
```

- `wrangler dev` 使用本機模擬的 KV(secrets 會提示輸入或用 `.dev.vars` 檔,該檔**勿提交**)
- 純邏輯測試跑在主專案 `npm test`(已涵蓋:加解密、state 簽章、OAuth 請求組裝、container 發佈流程、佇列到期/退避)
- 端到端驗收:瀏覽器開 `http://localhost:8787/auth/threads/start?install=<自訂8-64字英數>` → 完成 Meta 授權 → 回前端網址帶 `threads=connected` → `curl -X POST .../api/threads/publish -d '{"installId":"...","text":"測試"}'`(注意 CORS:非瀏覽器 curl 不帶 Origin 會放行,便於驗收)

## 4. API 一覽

| 方法 | 路徑 | 說明 |
| --- | --- | --- |
| GET | `/health` | 狀態檢查 |
| GET | `/auth/threads/start?install=<id>` | 302 至 Threads 授權頁(state 已簽章) |
| GET | `/auth/threads/callback` | 交換長效 token、加密存 KV、302 回前端 |
| GET | `/auth/facebook/start?install=<id>` | 302 至 Facebook 授權頁(2026-09-30,見 §7) |
| GET | `/auth/facebook/callback` | 換長效 user token → `/me/accounts` 取首個粉專 page token、加密存 KV |
| GET | `/api/threads/status?install=<id>` | 是否已連線(僅回 true/false,不揭露 token) |
| GET | `/api/facebook/status?install=<id>` | 是否已連線 + 粉專名稱(不揭露 token) |
| GET | `/api/threads/interactions?install=<id>` | 互動唯讀代讀(2026-10-14):掃最近 5 篇自己的貼文取收到的留言 → `{items, scanned}`;**不寫 KV**、`Cache-Control: no-store`;權限不足回 **403** `scope_required`(見 §10) |
| GET | `/api/threads/quota?install=<id>` | Threads 24 小時發佈額度唯讀查詢(P5,2026-12-13):呼叫官方 `GET /{user-id}/threads_publishing_limit?fields=quota_usage,config` → `{quotaUsage, quotaTotal, quotaDuration, remaining}`;**不寫 KV**、`Cache-Control: no-store` |
| GET | `/api/facebook/diag?install=<id>` | 系統工作人員模式限定:token 權限清單+粉專任務(維運排查用,見 §7.3) |
| POST | `/api/threads/publish` | 立即代發 `{installId, text}`(含到期前自動續約;已過期無法續約回 401 `token_expired`) |
| POST | `/api/threads/disconnect` | 撤銷並清除 KV 內的加密 Threads token `{installId}`(2026-12-13) |
| POST | `/api/facebook/publish` | FB 粉專立即發佈 `{installId, text}`(系統模式強制 `Origin` 或 `WORKER_API_KEY` 驗證) |
| POST | `/api/facebook/disconnect` | 撤銷並清除 KV 內的加密 FB page token `{installId}`;系統模式回 409 `system_mode_readonly` |
| GET | `/api/linkedin/status?install=<id>` | LinkedIn 是否已連線 + 會員名稱(不揭露 token) |
| POST | `/api/linkedin/publish` | LinkedIn 個人檔案立即發佈 `{installId, text}`(含自動續約) |
| POST | `/api/linkedin/disconnect` | 撤銷並清除 KV 內的加密 LinkedIn token `{installId}` |
| POST | `/api/schedule` | 加入排程 `{installId, text, publishAt(ms), platform?}`(`platform`:`threads`(預設)/`facebook`/`linkedin`;限未來 90 天內) |
| GET | `/api/queue?install=<id>` | 檢視該安裝的佇列(亦支援 `X-Install-Id` header) |
| POST | `/api/library/save` | 文庫雲端備份:存瀏覽器加密之密文 `{codeId, data, iv, savedAt}`(方案 A,見 §9;worker 不解析內容) |
| POST | `/api/library/load` | 取回密文 blob `{codeId}` → `{v, data, iv, savedAt}` |
| POST | `/api/queue/cancel` | 取消未發佈項目 `{installId, itemId}` |
| GET | `/api/rule?install=<id>&platform=<p>` | 無人值守週期規則(架構 2 / P4 + P4b 多平台分帳)→ `{rule}`(未設定=`null`;`platform` 預設 `threads`,見 §11) |
| POST | `/api/rule` | 設定規則 `{installId, enabled, platform?, time, tzOffsetMinutes}`;各平台(`threads`/`facebook`/`linkedin`)各自獨立保存規則;`time` 非 `HH:MM` 回 400 `invalid_time`、時區偏移超出 ±14 小時回 400 `invalid_timezone` |
| GET | `/api/pool?install=<id>&platform=<p>` | 內容池 → `{items, size, limit}`;**FIFO**:`items[0]` 就是下次到點要發的那篇(各平台獨立池,`platform` 預設 `threads`) |
| POST | `/api/pool/add` | 補池 `{installId, texts[], platform?, source?}` → `{added, size, limit}`;池滿回 409 `pool_full`、單次超過 30 筆回 400 `too_many`;單筆超出平台字數上限會被跳過(故 `added` 可能小於 `texts.length`) |
| POST | `/api/pool/remove` | 刪一筆或清空 `{installId, itemId, platform?}` / `{installId, all:true, platform?}` → `{removed, size}` |
| cron | 每小時整點(`0 */1 * * *`,2026-09-08 維護者調整) | ⓪**UTC 00:00 每日主動巡檢續約**即將到期的 Threads/LinkedIn token(每日僅增 2 次 KV list)①**物化無人值守規則**(2026-12-09 + P4b 多平台):到點的規則從對應平台池取第一筆寫成當天 `pending` 佇列項目(跨平台字數超限直接標 `failed` 並移出池)②發佈到期項目(整點批次);暫時性失敗指數退避(60s→2m→4m,上限 3 次)、永久性失敗(未連線/token 過期/OAuth 190/字數超限)立即轉 `failed` 並觸發選配 `ALERT_WEBHOOK_URL` 告警③清掃過期終局項目(30 天 TTL 上線前的舊鍵)。**勿改回每分鐘**:KV 免費方案 list 上限 1,000 次/日,每分鐘掃描(1,440/日)會超額,隔夜排程將失敗;若需分鐘級精度改「佇列旗標鍵」設計 |

## 與前端對接(2026-09-03 前端串接已完成)

- 前端設定:本機 `VITE_API_BASE`(如 `.env.local`);正式站 = repo secret **`BACKEND_API_BASE`**(deploy.yml 會寫入 `.env.production`;未設定=半自動模式建置,不失敗)
- 前端功能:草稿頁「🧵 Threads 代發」卡(連線/立即代發/排程代發)、排程頁「雲端佇列」卡(狀態/取消);installId 存前端 localStorage(`text-message:install-id`),對應 worker 保管 token 的 KV key

CORS:僅放行 `FRONTEND_URL` 的 origin。`installId` 為前端產生並持久化的識別碼(8–64 字英數、`-`、`_`)。

## 5. 已知限制(誠實清單)

- **Meta App 審核**:開發模式僅限測試者帳號;正式開放需 App Review(每個 `threads_*` scope 約 2–7 個工作天,首輪退件率不低)
- **KV 為最終一致性**:剛寫入的排程項目在其他邊緣節點可能要數秒才可見——對「分鐘級排程」無實害,但代表 cron 掃描與立即寫入之間有短暫窗口
- **cron 每小時整點觸發(2026-09-08 維護者調整)**:排程發佈為整點批次,精確度約 ±60 分;頻率受 KV 免費方案 list 額度(1,000 次/日)約束,若未來需要分鐘級精度可改「佇列有項目時才 list」的旗標鍵設計
- **平台(Threads、FB 粉專)**:IG(需商業帳號)與 X(量計費)為後續增量;LINE 個人動態無 API,永不支援代發
- **真實代發已驗收(2026-09-07)**:立即代發 `/api/threads/publish` 端到端成功(見 §6.1 #5 user_id 精度修正);排程 cron 路徑由單元測試覆蓋,如需實測可排一筆 2 分鐘後的短測試文觀察佇列狀態流轉

## 6. 首次端到端實測:偵錯紀錄與檢討(2026-09-04)

**結果**:OAuth 全線貫通(authorize → callback → 短效換發 → 長效交換 → 加密入 KV → `/api/threads/status` 回 `connected:true`)。過程挖出 4 個潛藏 bug(皆已修正並補測試)與多個平台端關卡。

### 6.1 挖出的 bug(共同根因:憑記憶寫 API 串接,未對照當下官方文件)

| # | bug | 修正 |
| --- | --- | --- |
| 1 | code 交換表單欄位寫 `clientSecret`(camelCase),Meta 要求 `client_secret` | 改 snake_case;測試逐一斷言欄位名 |
| 2 | 長效交換打 `/oauth/access_token`;正確端點是 **`/access_token`**(無 `/oauth`) | `config.ts` 增 `THREADS_EXCHANGE_URL` |
| 3 | 刷新打 code 交換端點;正確是獨立的 **`/refresh_access_token`**(GET,僅 `grant_type`+`access_token`) | `config.ts` 增 `THREADS_REFRESH_URL` |
| 4 | Meta 回 `user_id` 為 **JSON number**,寫入未轉字串,讀取端型別檢查靜默回 null | 寫入 `String()`;讀取容錯數字舊值(`store/kv.ts`) |
| 5(2026-09-07)| `user_id` 數值**超過 JS 安全整數(2^53-1)**,`JSON.parse` 靜默進位失真(尾數差 2),發佈時 Meta 回「Object does not exist」——`String()` 補在 parse 之後救不回 | 從**原始回應文字**正則抽取完整位數字串(`oauth.ts` exchangeCode),勿經 JSON.parse |
| 6(2026-09-07)| 代發中文亂碼——**根因在驗收工具而非程式**:zh-TW Windows 上 Git Bash 把命令列中的中文參數傳給原生 curl.exe 時轉為 CP950 位元組,worker 忠實轉發壞位元組(先前「Meta 以 Latin-1 解碼表單」的推測**不成立**,已驗證乾淨輸入下管線正常) | 驗收含中文的請求一律 `curl -d @檔案`(UTF-8 檔案位元組原樣上線);發佈參數改走 URL 查詢字串保留為防禦性強化(Graph API 官方支援) |
| 7(2026-10-02)| FB 粉專 API 誤用**粉專網址**的數字 id(`profile.php?id=`,global id)→ `#100 The global id ... is not allowed for this call`。新版粉專網址 id ≠ API 用的粉專 id | API 用的 id 以商業後台「資產 → 粉絲專頁」為準;OAuth 模式由 `/me/accounts` 自動取得,天然免疫 |
| 8(2026-10-02)| FB 系統工作人員 token 發文全線 `#200`:token 帳面權限齊(`/me/permissions` 三項)、粉專任務齊(`MANAGE`/`CREATE_CONTENT`)、App 層級權限開通、token 重產——**仍拒**。此 App 世代(商家版導向、無標準版 Facebook Login、組態型錄被限縮)對系統用戶發文有無法關閉的閘門 | 定案改走 **OAuth 組態模式**(App 層級先開權限 → 組態勾三項 → `config_id` 授權,使用者實際同意)一次通關;排查方法:worker 診斷端點 `/api/facebook/diag`(權限/任務一覽)+ curl 直打端點看 `detail` 的 Meta 原始錯誤 |

單元測試當時沒抓到的原因:注入 fetcher 可測試只斷言了部分欄位(`grant_type`/`code`),**「與真實 API 的契約」(端點 URL、完整欄位名、回應值型別)不在測試裡**。已補:完整欄位名斷言、端點 URL 斷言、數字 id 轉型測試(`oauth.test.ts`)與 KV 讀取容錯測試(`store/kv.test.ts`)。

### 6.2 為什麼這段流程難解(結構性原因)

1. **三方帳號、失敗都長得一樣**:Meta(授權/憑證)、Cloudflare(部署/secret/KV)、worker 程式碼——任何一站失敗,使用者端一律只看到 `?threads=error`,無從分層。
2. **錯誤被吞**:catch-all 只回 error、無 log,看不到 Meta 的真正拒絕理由。加上 `console.error` + `wrangler tail` 後,每個 bug 都是 log 一行就定位。
3. **Meta 後台知識碎片化**:redirect URI 在「使用案例 → 存取 Threads API → 設定」而非基本設定頁;兩組憑證(App ID/Secret 與 **Threads App ID/Secret**,OAuth 用後者)標籤易誤導;開發模式的測試邀請要在 **Threads 手機 App**(設定→帳號→網站權限→邀請)接受,不在開發者後台;表單儲存有已知 bug(換無痕視窗重試通常可解)。
4. **工具鏈陷阱**:`wrangler login` 的 `localhost:8976` 回呼可能被瀏覽器/安全軟體擋(API token 認證可完全繞過);`wrangler deploy` 在錯誤目錄執行會 silently 偵測成 Vite 前端專案而失敗(**务必在 `worker/` 下執行**);`wrangler kv key get` 預設讀本機模擬,**加 `--remote`** 才是線上資料;worker 讀 KV 有最終一致性(約 60 秒內)。

### 6.3 可複用的偵錯方法(本次實證有效,依序使用)

1. **假憑證探測(bogus probe)**——最快分層定位,不需要使用者重跑流程:
   ```bash
   curl -s -X POST https://graph.threads.net/oauth/access_token \
     -d client_id=<id> -d client_secret=<secret> -d grant_type=authorization_code \
     -d redirect_uri=<uri> -d code=BOGUS
   ```
   判讀:「Invalid verification code」=憑證與 redirect_uri 都正確,只差真 code;「Missing required field: X」=請求缺欄位;「Invalid client_id」=憑證組合錯。GET/POST 各測一次可分辨 HTTP method 限制。
2. **`wrangler tail` 邊測邊看**:`npx wrangler tail text-message-worker` 掛著,維護者跑一次流程,每個請求與 `console.error` 即時可見。
3. **暫時性 debugStage**:懷疑讀取路徑時,在端點暫時加階段回報(`no-payload`/`decrypt-failed`/`bad-shape`),同一請求內對照「手動讀」與「正式路徑」的差異;驗證後移除。
4. **`wrangler kv key get <key> --namespace-id <id> --remote`**:直接看線上 KV 原始內容,繞過 worker 讀取邏輯,分辨「沒寫入」vs「讀取/解密壞了」。
5. **catch 不留空白**:至少 `console.error`;開發期可把錯誤原因附在 redirect 查詢參數(如 `threads=error&reason=...`),上線前移除以免洩漏內部資訊。
6. **含非 ASCII 的 curl 驗收一律用 `-d @檔案`**:zh-TW Windows 的 Git Bash 會把命令列中文參數轉為 CP950 再傳給 curl.exe(shell 內建指令如 printf 仍為 UTF-8,以其驗證會誤判)——亂碼先懷疑驗收工具,再懷疑程式。

### 6.4 下一次串接(IG/X)會遇到類似問題嗎?

會,且可以預測:

- **IG**:同一 Meta 生態——同樣的後台結構、App Review 流程(還需商業帳號);token 端點在 `graph.instagram.com`,有專屬 grant(`ig_exchange_token`)與自己的參數集。**§6.1 bug #2/#3 的端點混淆風險完全同型**。
- **X**:OAuth 2.0 PKCE + 付費層,體系不同但失敗模式同型:redirect URI 註冊、scope 審核、文件與實際 API 漂移。

**預防清單(串接任何平台 API 前)**:

1. 寫碼前先抓**當下**官方文件,端點、method、參數名逐一對照,不信記憶(文件 URL 可註解在 `config.ts` 常數旁)。
2. 單元測試斷言**完整請求形狀**:URL(含路徑)、method、每個欄位名與值。
3. Meta 系 API 的 id/user_id 可能是 JSON number,且**可能超過 JS 安全整數(2^53-1)**——`String()` 不夠,必須從原始回應文字抽取(見 §6.1 #5)。
4. e2e 前掛 `wrangler tail`;先用 bogus probe 驗憑證層。
5. 狀態端點優先做成可獨立驗證(本次 `/api/threads/status` 讓 KV 問題得以隔離)。

## 7. Facebook 粉專串接(2026-09-30 實作;2026-10-02 端到端驗收通過:OAuth 組態模式)

鏡像 Threads 模組(`worker/src/facebook/`),發佈目標為**粉絲專頁**(非個人檔案)。依 §6.4 預防清單實作:寫碼前已對照當下官方文件(URL 註解於 `worker/src/config.ts` 常數旁),單元測試斷言完整請求形狀,page id 與貼文 id 從原始回應文字抽取。

### 7.1 與 Threads 的差異(OAuth 模式;即現行採用的模式)

| | Threads | Facebook 粉專 |
| --- | --- | --- |
| OAuth 對話框 | `threads.net/oauth/authorize` | `www.facebook.com/<v>/dialog/oauth`(版本固定 v25.0) |
| 換 token | `graph.threads.net`,Threads 專屬 grant | `graph.facebook.com/<v>/oauth/access_token`:`code` 交換與 `grant_type=fb_exchange_token` 短換長共用端點 |
| 保管物 | user token(60 天,需刷新) | **page token**(`/me/accounts` 取得,每粉專一枚;不隨時間過期,**無刷新邏輯**,失效即重新授權) |
| 發佈 | 兩步 container | 單步 `POST /{page-id}/feed`(`message`) |
| KV key | `token:threads:<installId>`(90 天 TTL) | `token:facebook:<installId>`(無 TTL) |
| 授權帳號需求 | Threads 帳號 | 授權帳號需具粉專管理權(單粉專場景取 `/me/accounts` 第一個;多粉專選擇 UI 為後續增量) |

### 7.2 啟用檢查表:OAuth 組態模式(現行;2026-10-02 端到端驗收通過)

1. **Meta App 端**(與 Threads 同一個 App):
   - 「應用程式審核 → 權限與功能」:`pages_manage_posts`/`pages_read_engagement` 已可選(**2026-10-02 於此開通後,組態的權限型錄才出現這兩項**——此前僅四項商業權限,見 §6.1 #8);
   - 「商家專用 Facebook 登入 → 組態」:建立組態(用戶存取權杖),勾 `pages_show_list`、`pages_read_engagement`、`pages_manage_posts`,記下**組態 ID**;
   - 「商家專用 Facebook 登入 → 設定」:有效的 OAuth 重新導向 URI 已含 `https://<worker-domain>/auth/facebook/callback`。
2. **Worker secrets(三個;⚠ 勿設 `FACEBOOK_PAGE_TOKEN`/`FACEBOOK_PAGE_ID`——設了會切系統模式,此 App 不可用)**:
   ```bash
   cd worker
   npx wrangler secret put FACEBOOK_CLIENT_ID        # = App ID(同 THREADS_CLIENT_ID)
   npx wrangler secret put FACEBOOK_CLIENT_SECRET    # = App Secret(同 THREADS_CLIENT_SECRET)
   npx wrangler secret put FACEBOOK_LOGIN_CONFIG_ID  # 組態 ID
   ```
   (secrets 即時生效,免重新部署)
3. **驗收**:正式站 → 編發器勾 Facebook → 「連接 Facebook 粉專」→ 授權頁**實際列出三個 pages 權限**並同意 → 返回後「已連線 · 粉專『<名稱〉」」→ 立即發佈/排程發佈。token 為 per-install 加密保管於 KV(`token:facebook:<installId>`),重新授權即覆寫。

### 7.3 系統工作人員模式(2026-10-01 嘗試;此 App 驗證不可用,程式碼保留)

商業組合「系統工作人員」token 直接作為 secret 的單租戶模式(`FACEBOOK_PAGE_TOKEN`+`FACEBOOK_PAGE_ID`,兩 secret 齊備即啟用)。實測結論:**token 權限齊(`/me/permissions` 三項)、粉專任務齊(`MANAGE`/`CREATE_CONTENT`)、App 層級權限開通、token 重產——發文仍 `#200`**(完整排查記錄見 §6.1 #8):此 App 世代(商家版導向)對系統用戶發文存在無法關閉的閘門;若日後改用標準版 App 可重試。診斷專用端點 `/api/facebook/diag`(回報 token 權限清單與粉專任務)僅此模式可用。⚠ 紀律:系統工作人員 token 永不過期,貼進任何對話即視同外洩——撤銷重發,新 token 只進 `wrangler secret put`。

### 7.4 已知限制(誠實清單)

- 多粉專時固定取 `/me/accounts` 第一個;需要指定粉專時再做選擇 UI;
- page token 失效(改密碼/收回權限/組態異動)不自動修復——排程項目重試耗盡轉 `failed`,重新授權即覆寫;
- App 開發模式僅 App 角色帳號可授權(自用足夠);對外開放需 App Review;
- 商家版 App:標準版 Facebook Login 不可加;組態權限型錄隨 App 層級權限動態變化(§6.1 #8)。

## 8. 串接實錄:定案架構與問題總表(Threads + FB 粉專;2026-10-02 彙整)

> 一站式總覽,供日後 IG/X 等新平台串接前複習。細節:Threads 見 §6,FB 見 §7 與 §6.1 #7/#8。

### 8.1 定案架構(現行上線中)

| | Threads | Facebook 粉專 |
| --- | --- | --- |
| 授權方式 | OAuth(`threads.net/oauth/authorize`,scope=`threads_basic,threads_content_publish`) | **OAuth 組態模式**(`facebook.com/<v>/dialog/oauth` 帶 `config_id`,不帶 scope——商家版 App 權限綁在組態上) |
| 授權前提(App 後台) | Threads 產品 + redirect URI | 商家版 Facebook Login + redirect URI + **App 層級先開 pages 權限**(應用程式審核→權限與功能)→ 組態勾三項 |
| worker 保管 | 長效 user token(60 天,到期前 7 天自動刷新) | page token(`/me/accounts` 於 callback 取得;不隨時間過期,無刷新) |
| KV key | `token:threads:<installId>`(加密,90 天 TTL) | `token:facebook:<installId>`(加密,無 TTL) |
| 發佈端點 | 兩步 container(`POST /{user}/threads` → `threads_publish`) | 單步 `POST /{page-id}/feed`(message 走 URL 查詢字串,中文安全) |
| 排程 | 共用佇列 `/api/schedule`(`platform` 欄位)+ 每小時 cron 依平台分派,失敗指數退避 | 同左(`platform=facebook`) |
| worker secrets | `THREADS_CLIENT_ID`、`THREADS_CLIENT_SECRET` | `FACEBOOK_CLIENT_ID`、`FACEBOOK_CLIENT_SECRET`、`FACEBOOK_LOGIN_CONFIG_ID`(同 App 的 id/secret + 組態 ID) |
| 撤銷 | 前端重新授權即覆寫;或 Meta 後台移除 App 授權 | 同左;組態/權限異動後重新授權 |
| 版本 | Threads API v1.0 | Graph **v25.0**(刻意釘版,升級改 `worker/src/config.ts`) |

### 8.2 Threads 踩坑總表(2026-09-04/07;詳 §6.1 #1–#6、§6.2)

- **端點與參數**:code 交換欄位須 snake_case;長效交換/刷新是**獨立端點**(`/access_token`、`/refresh_access_token`,非 `/oauth/access_token`);
- **id 精度**:`user_id` 為 JSON number 且**超過 2^53**,`JSON.parse` 靜默失真——一律從原始回應文字正則抽取;
- **驗收工具編碼**:zh-TW Windows 的 Git Bash 把命令列中文轉 CP950 傳給 curl.exe——含 CJK 的請求一律 `-d @檔案`;
- **Meta 後台碎片化**:redirect URI 在「使用案例→存取 Threads API→設定」;OAuth 憑證用 Threads App ID/Secret(非 App ID);開發模式測試邀請要在 Threads 手機 App 接受;表單儲存卡住換無痕視窗。

### 8.3 Facebook 粉專踩坑全記錄(2026-09-30 ~ 10-02,依時序)

1. **此 App 無標準版 Facebook Login 可加**(新增產品頁僅 Webhooks/Threads Webhooks;Meta 對此 App 世代僅留商家版)→ 只能以商家版 Facebook Login 為載體。
2. **商家版的授權參數不同**:權限綁「組態」、dialog 吃 `config_id` 不吃 `scope`——若沿用 Threads 式 scope 流程,會**靜默拿到無粉專權限的 token**(連線看似成功、發佈才爆)。
3. **組態權限型錄會動態變化**:初期僅四項商業權限(business_management/pages_manage_metadata/pages_messaging/pages_show_list),**沒有 pages 發文權限**——須先至「應用程式審核→權限與功能」於 App 層級開通 `pages_manage_posts`/`pages_read_engagement`,組態選單才會出現這兩項。
4. **redirect URI 設定地雷**:設定頁頂端是「檢查工具」(只能驗證);真正輸入處在同頁下方的「有效的 OAuth 重新導向 URI」;URI 須逐字一致;表單儲存無反應→換無痕視窗。
5. **系統工作人員路線(嘗試後證明此 App 不可行)**:
   - 建立系統工作人員(新版介面名;舊稱系統用戶)需**指派 App 資產(角色:開發人員)**,否則產生權杖時「沒有可用權限」;
   - 粉專 API 不可用網址上的數字 id(`profile.php?id=` 的 global id,`#100`)——API id 以商業後台資產頁或 `/me/accounts` 為準(§6.1 #7);
   - token 權限、粉專任務、App 權限、重產 token **全部驗證通過仍 `#200`**(§6.1 #8)——此 App 世代對系統用戶發文存在無法關閉的閘門;診斷利器=worker `/api/facebook/diag`+curl 直打端點看 `detail`;
   - ⚠ 紀律:系統工作人員 token 永不過期,**貼進任何對話即視同外洩**——撤銷重發,新 token 只進 `wrangler secret put`。
6. **定案(2026-10-02 驗收通關)**:App 層級開權限 → 組態勾三項(pages_show_list/pages_read_engagement/pages_manage_posts)→ worker 以 `config_id` 走 OAuth → 使用者在授權頁**實際同意**權限 → page token 加密入 KV → 發文成功。教訓:**「帳面權限」≠「有效授權」,標準消費者授權流程(真人按同意)才是 Graph 的正門**。

### 8.4 新平台串接前複習清單(IG/X 適用,續 §6.4)

1. 先確認 App 的**產品與權限型錄**能支援目標 API(加不了產品=換 App,別硬繞);
2. 授權模式先定型:標準 scope / 組態 config_id / 系統用戶——**逐一實測最小樣本**,別信帳面;
3. 所有 id 從原始回應文字抽取;所有含 CJK 的請求以 URL 查詢字串或 `-d @檔案` 送;
4. 上線前備妥分層診斷:狀態端點、探針 curl、必要時診斷端點;
5. 不可過期的憑證(系統用戶 token 等)一律不進對話,只進 secret。

## 9. 文庫雲端備份(方案 A,2026-10-05)

**零知識設計**:備份內容由瀏覽器以「同步碼 → PBKDF2(150,000 次,固定鹽)→ AES-GCM」加密後上傳;worker 僅保管密文 blob,**不解析內容、不經手同步碼原文**——請求只帶 `codeId`(同步碼的 SHA-256 hex)作為 KV 鍵(`library:<codeId>`)。金鑰與解密能力只在使用者瀏覽器,**同步碼遺失即無法還原**(UI 已誠實標示);固定鹽為單人產品取捨,強度由同步碼本身承擔。

- 端點:`/api/library/save`、`/api/library/load`——**皆 POST**(codeId 不進 URL 日誌);blob 上限 512KB(資料+IV);
- 備份範圍:`text-message:v2` 全部使用者內容(範本/排程/發佈記錄/草稿/AI 偏好/Drive 樣本中繼資料)+ 日記(`diary`,2026-10-24)+ 便條(`notes`,2026-11-01)+ 管線設定投影(`pipelineSettings`,2026-11-02——只含設定與素材游標;`enabled`/`queuedThrough`/`lastFilledAt` 屬機器本地狀態**刻意排除**:佇列按 installId 分帳,啟用狀態跨機還原會雙機各自補糧=同日重複發文);**emails 與 Gemini key 永不備份**(紅線);
- 衝突策略:一律 last-write-wins(備份覆蓋雲端、還原覆蓋本機——還原前有確認 Modal 顯示雲端備份時間);
- 部署:**無需新增 secrets**——既有 worker 部署即含此功能;前端備份卡僅在 `VITE_API_BASE` 已設時出現;
- 已知限制(誠實清單):知道 codeId 者可覆寫該 blob(無鑑別;單人自用可接受,codeId 由同步碼單向雜湊而來);無備份版本歷史(僅最新一版)。

## 10. 互動唯讀代讀(NOTIFY 二期,2026-10-14)

**定位**:讓使用者在 Social 頁看到「別人在我的 Threads 貼文下留了什麼」。Threads 不提供任何瀏覽器可直接呼叫的路徑(無 CORS、需 access token),所以必須經 worker——但這是**代讀,不是代管**。

### 10.1 架構:讀通(read-through)、零儲存

```
前端(按下「重新讀取」)
  → GET /api/threads/interactions?install=<id>
      → worker 取出加密 token(既有 token:threads:<installId>)
      → GET /{threads-user-id}/threads?fields=id,text,permalink,timestamp&limit=5
      → 每篇 GET /{media-id}/replies?fields=...
      → 合併、濾掉自己的回覆、依時間排序、截 20 筆
  ← { items, scanned }   ← 直接轉傳,Cache-Control: no-store
```

- **不寫 KV**:互動內容在 worker 記憶體中存在的時間就是這個請求的生命週期(KV 寫入額度也因此完全不受影響);
- **不自動讀**:刻意沒有 cron 輪詢——每次讀都是真的打平台 API,背景輪詢等於無人在看時燒平台額度(也是 §5 的 KV list 教訓的延伸);
- **未讀狀態在前端**:後端不儲存,所以「未讀」只能由前端判斷。前端只落地**一個時間戳**(`text-message:threads-seen-at`,`services/backend/interactionsSeen.ts`),互動內容與留言者帳號一律不進 localStorage;
- **不代回覆**:scope 刻意**不含** `threads_manage_replies`;UI 的「在 Threads 回覆」是 permalink 深連結,回覆一律在平台原生介面進行。

### 10.2 平台事實(2026-10-14 依當下官方文件查證,串接紀律)

| 事實 | 說明 |
| --- | --- |
| `GET /{threads-user-id}/replies` **不是**「我收到的回覆」 | 它回的是**我自己發出的**回覆。要取「收到的留言」只能:先 `GET /{threads-user-id}/threads` 列自己的貼文,再逐篇 `GET /{media-id}/replies`。這是本次最容易寫錯的地方,已註解在 `worker/src/threads/interactions.ts` 檔頭 |
| 需要 `threads_read_replies` scope | 唯讀權限。**scope 在授權當下就固定**——既有 token 不會自動獲得新權限,維護者必須**重新連接 Threads 一次**;在那之前端點回 `scope_required` |
| 回覆物件有 `is_reply_owned_by_me` | 用它濾掉自己的回覆,否則自己的回覆會變成「收到的互動」 |
| Webhooks 已存在(`replies`/`mentions`/`delete`/`publish`) | 但需 App Review Advanced Access + 商家驗證,且要一個常駐可接收 POST 的公開端點。對單人自用的成本遠高於收益 → **本次不採用**(NOTIFY-PLAN §4 原「方案 A:cron 輪詢 + KV」亦因此被取代) |
| Base URL | `https://graph.threads.net/v1.0`(與 FB Graph 不同網域) |

### 10.3 錯誤碼對應

| 情形 | HTTP | body |
| --- | --- | --- |
| 未連線(KV 無 token) | 404 | `{error:'not_connected'}` |
| 權限不足(scope 未授權/token 過期) | **403** | `{error:'scope_required'}` |
| 平台回錯或非 JSON | 502 | `{error:'read_failed', detail}` |

> 403 是刻意的:前端 `services/backend/client.ts` 會把**所有 5xx 收斂成 `unknown`**,用 5xx 會讓「需要重新連接」這個**可行動**的狀態消失在通用錯誤裡。新增錯誤碼時先確認 client 的收斂規則。

### 10.4 啟用檢查表(維護者)

1. Meta App 後台 → Threads 產品的權限加入 **`threads_read_replies`**(唯讀,開發模式自用無需審核);
2. `cd worker && npx wrangler deploy`(**無新增 secrets**;本批有改 `worker/`,部署後在 `docs/DEPLOYS.md` 加一列);
3. 前端 Social 頁 →「💬 Threads 留言」卡 → 若顯示「需要重新連接」即點該鈕**重新授權一次**(補 scope);
4. 驗收:在自己的 Threads 貼文下用另一個帳號留言 → 按「重新讀取」應出現該留言,且顯示「已掃描最近 N 篇貼文」。

## 11. 無人值守發文(PIPELINE 架構 2 / P4,2026-12-09)

**定位**:架構 1(前端預排)要開站才會把貼文排進佇列;架構 2 把「哪天該發」交給 worker 側的**週期規則**,貼文則先存在**內容池**裡,cron 到點自己取一篇。**前端兩個模式並存且互斥**(`autoPipeline.mode`:`'prefill' | 'cloud-rule'`),切換只改前端設定、不動 worker 資料。

> **紅線零修訂,但要講清楚界線**:池裡存的是**瀏覽器已生成好的貼文成品文字**,落在「後端僅接收排程貼文內容與平台 token」之內。Gemini 金鑰永遠不離開瀏覽器 → worker **不能生成內容** → 架構 2 是「無人**發佈**」而不是「無人生成」:**池見底還是得開站補池**,UI 必須誠實講這一點。

### 11.1 架構:cron 只「物化」,不直接發佈

```
瀏覽器(補池)
  → POST /api/pool/add {installId, texts[], platform, source}
      → KV pool:<installId>:<createdAt 補零 14 位>:<id>

cron(每小時整點)
  → materializeRules(env, now)
      → listRules()                       KV rule:*
      → ruleDueDate(rule, now)            到點且今天還沒產過?
      → loadQueueItem(installId, 'rule-<YYYY-MM-DD>')   已存在 → 跳過(冪等)
      → listPoolEntries() → entries[0]    FIFO:先補的先發(池空 → 今天跳過)
      → deletePoolKey(next.key)           ① 先刪池
      → saveQueueItem({id:'rule-<date>', status:'pending', publishAt: 當日規則時刻})  ② 再寫佇列
      → saveRule({...rule, lastFiredDate, lastFiredAt})
  → (接著跑既有到期掃描,把剛物化的這筆發出去)
```

**cron 刻意不直接呼叫平台 API**,而是物化成一筆 `pending` 佇列項目交給既有到期掃描。這樣免費繼承:token 刷新、指數退避重試(60s→2m→4m)、`applySuccess/applyFailure`、終局項目 30 天 TTL、前端「雲端佇列」卡的可見性與取消、以及 P3a 的 `publishedHistory` 回填。若 cron 自己發,以上每一項都得重寫一遍。

### 11.2 三條鐵則(改這段程式前先讀)

| 鐵則 | 為什麼 |
| --- | --- |
| **冪等靠決定性佇列 id**(`rule-<YYYY-MM-DD>`),不靠 `lastFiredDate` | 同一天重算出同一個 id,物化前先讀該鍵、存在即跳過。存在性檢查**不看 status**——已 `done` 的項目絕不會被覆寫回 `pending`(那正是重複發文的路徑)。`lastFiredDate` 只是顯示與快速跳過;寫它失敗不影響正確性(下一輪會由存在性檢查擋住,並補記一次) |
| **順序:先刪池、再寫佇列**(寧漏不重) | 兩個 KV 寫入之間若中斷:先刪後寫=那篇掉了(漏一天),先寫後刪=那篇還在池裡、明天會再被取一次(**重複發同一篇**)。對發文產品而言漏發可補,重複發是公開的事故 |
| **池空時不標記 `lastFiredDate`** | 當天補了池,下一個整點仍會把「今天這篇」發出去 |

### 11.3 時區:存 offset,worker 只做純算術

規則時間是**使用者本機**的 `HH:mm`,但 worker 跑在 UTC。Workers 有 `Intl`,然而 **Cloudflare 不公布 tzdata 版本**(且有第三方報告指其落後 IANA 數月),故刻意**不**在 worker 端做 IANA 時區換算:規則儲存前端 `Date.prototype.getTimezoneOffset()` 的值(UTC−本機,分鐘;台灣 UTC+8 = `-480`),worker 只用 `localParts`/`localEpoch` 兩個純算術函式。

- **代價**:有 DST 的時區每年會偏一小時——落在產品本來就宣告的 **±60 分**精度內(cron 整點批次),故不建議把規則時間設在午夜前後一小時;台灣無 DST,無此問題。
- **自動校正**:offset 由前端每次開站寫回規則。
- `startDate` = 啟用當日的本機日期,**當天刻意不補發**,從隔天起算(人審窗口,同架構 1 的「從明天起」);已啟用中只改時間或平台會保留原 `startDate`,不必再等一天。

### 11.4 錯誤碼對應

| 情形 | HTTP | body |
| --- | --- | --- |
| `time` 非 `HH:MM` | 400 | `{error:'invalid_time'}` |
| `tzOffsetMinutes` 非數字或超出 ±14 小時 | 400 | `{error:'invalid_timezone'}` |
| 池已達 120 筆上限 | **409** | `{error:'pool_full', size}` |
| 單次 `add` 超過 30 筆 | 400 | `{error:'too_many'}` |
| `remove` 找不到該筆 | 404 | `{error:'not_found'}` |

> 同 §10 的理由:`pool_full` 與 `invalid_time` 都是**可行動**的狀態,刻意不用 5xx(client 會把 5xx 收斂成 `unknown`),前端據此給專屬提示而非通用失敗。

### 11.5 KV 用量與保留期

- **多平台分帳(P4b,2026-12-13,完全向後相容)**:
  - `threads`(預設):沿用既有 `rule:<installId>`、`pool:<installId>:<ts>:<id>` 與 `rule-<YYYY-MM-DD>`(零遷移);
  - `facebook` / `linkedin`:獨立儲存於 `rule:<installId>:<platform>`、`pool-<platform>:<installId>:<ts>:<id>` 與 `rule-<platform>-<YYYY-MM-DD>`(前綴 `pool-facebook:`/`pool-linkedin:` 與 `pool:` 零重疊),同一安裝可同時啟用多平台無人值守而不互蓋。
- 每個平台內容池上限各自為 **120** 筆(約三個月量,防誤按連補)。
- **兩者刻意都不設 TTL**:規則是長期設定,池裡是還沒發的成品(TTL 會把還沒輪到的貼文清掉)。池只由使用者刪除或 cron 取用而減少。
- cron 的 list 次數仍遠低於每日 1,000 次上限(見 §5)。

### 11.6 啟用檢查表(維護者)

1. `cd worker && npx wrangler deploy`(**無新增 secrets、無新 KV namespace**;本批有改 `worker/`,部署後在 `docs/DEPLOYS.md` 加一列);
2. 前端排程頁 →「⚙️ 自動發文管線」卡 → 選擇發佈平台(`Threads` / `Facebook` / `LinkedIn`)並將交付方式切「無人值守(worker 自動發)」;
3. 先按「補糧進池」把該平台池填起來(需 Gemini 金鑰 + 該平台已連線),確認池列表出現項目;
4. 按「啟用無人值守」設定規則 → 規則摘要應顯示每日時間與「從隔天起算」;
5. 驗收:隔天該時間過後的整點,排程頁「雲端佇列」應出現一筆 id 為 `rule-<日期>`(或 `rule-<platform>-<日期>`)的項目並轉為 `done`,同時池少一筆。

## 12. 安全與自動發文穩態加固、多平台分帳與 Threads 額度預檢(2026-12-13)

本批針對個人品牌正式長期營運前的「存取控制、Token 續命、錯誤可觀測性、無人值守多平台分帳與發佈額度可見性」進行系統級加固,皆為**向後相容**(未設新選配 secret 時既有部署零中斷)。

### 12.1 存取保護與主動撤銷

| 項目 | 行為 | 備註 |
| --- | --- | --- |
| 選配 `WORKER_API_KEY` | 設定此 secret 後,所有 `/api/*` 皆須帶 `Authorization: Bearer <key>`(常數時間比較 `timingSafeEqualStr`),否則回 `401 unauthorized` | 前端可透過 `VITE_API_KEY`(CI secret `BACKEND_API_KEY`)注入。**誠實標示**:公開 GitHub Pages 的前端 bundle 內嵌值屬於「防匿名腳本濫用」門檻而非機密;真正機密保護請在 worker 前掛 Cloudflare Access 或私有託管 |
| FB 系統模式 `Origin` 防線 | 未設 `WORKER_API_KEY` 且啟用 `facebookSystemUserMode` 時,`/api/facebook/publish`、`/api/facebook/diag`、以及 FB 的 `/api/schedule` / `/api/rule` **強制要求 `Origin` 等於 `FRONTEND_URL`** | 封住無 Origin 的匿名 `curl` 繞過 CORS 直接以系統工作人員 token 代發粉專 |
| `X-Install-Id` header | `/api/*` 優先讀 `X-Install-Id` header,回溯相容 query `?install=` 與 JSON body `installId` | 便於 CLI / 未來前端避免將識別碼留在 URL 日誌 |
| `POST /api/{threads,facebook,linkedin}/disconnect` | 清除 KV 中對應的加密 token(FB 系統模式回 `409 system_mode_readonly`,撤銷須至 Meta 商業組合後台) | 前端自媒體頁「平台帳號」卡已接上「中斷連線」鈕 |

### 12.2 統一 Token 續約與每日主動巡檢

- `worker/src/tokens.ts` 抽出 `resolveThreadsToken` 與 `resolveLinkedInToken`,讓**立即發佈**、**Threads 唯讀互動/額度查詢**與 **cron 排程**全部共用到期前 7 天自動續約邏輯,並補齊 `refreshLinkedInToken` 必帶的 `client_id` / `client_secret` 參數。
- **韌性降級**:刷新暫時失敗時,若原 token 尚未過期(`expiresAt > now`)先沿用不中斷發佈;已明確過期且無法續約則拋 `TokenExpiredError`,即時端點回 `401 token_expired`(前端直接引導重新連接),cron 則標記為永久性失敗。
- **每日主動巡檢**:`scheduled()` 於 **UTC 00:00**(台北 08:00)執行一次 `refreshExpiringTokens`,主動續約所有即將到期的 Threads / LinkedIn token(每日僅增 2 次 KV list,遠低於 1,000 次/日免費上限),防止無排程閒置滿 60 天時靜默過期。

### 12.3 永久性錯誤分類、前端透傳、選配失敗告警與 Threads 24h 額度查詢(P5)

- **永久性失敗立即終結(`worker/src/queue/due.ts`)**:`isPermanentPublishError` 辨識 `not_connected`、`token_expired`、OAuth code 190 / HTTP 401(`REVOKED_ACCESS_TOKEN` / `EXPIRED_ACCESS_TOKEN`)與字數超限,立即轉 `failed` 而不白等 3 小時重試;暫時性 5xx / 網路錯維持原本指數退避。
- **跨平台內容池防呆**:`materializeRules` 從池取文後會先驗證目標平台字數上限(避免補池後切回字數較嚴的平台如 Threads);超限項目先刪池並直接寫成 `failed`(佇列可見、不卡死後續池項目)。
- **前端結構化錯誤透傳**:`src/services/backend/client.ts` 改為優先辨識 worker 明確回傳的 JSON error code(含 HTTP 502 的 `publish_failed` / `read_failed`),非 JSON 5xx 仍安全收斂為 `unknown`。
- **選配失敗告警 Webhook(`worker/src/alerts/webhook.ts`)**:
  - 以 `npx wrangler secret put ALERT_WEBHOOK_URL` 設定 `https://` 網址(相容 Discord `content` 與 Slack/通用 `text`)。
  - 只在佇列項目進入終局 `failed` 時送出(不因暫時性重試狂噴),且**僅含非敏感維運中繼資料**(平台、`itemId`、嘗試次數、截斷後錯誤摘要、UTC 時間戳),**絕不送貼文全文、installId 原文或 token**。
- **Threads 24h 發佈額度唯讀查詢(P5,`worker/src/threads/quota.ts`)**:
  - 端點 `GET /api/threads/quota?install=<id>`(read-through、不寫 KV、`Cache-Control: no-store`),呼叫官方 `GET https://graph.threads.net/v1.0/{user-id}/threads_publishing_limit?fields=quota_usage,config`(沿用既有 `threads_basic` + `threads_content_publish`,**不需重新授權**)。
  - 回傳 `{ quotaUsage, quotaTotal, quotaDuration, remaining }`(從回應 `config.quota_total` 動態讀取,缺省退 250 / 86400)。前端編發器 Threads 發佈卡提供「按下才查」按鈕,不自動輪詢燒額度。

### 12.4 啟用與驗收檢查表(維護者)

1. `cd worker && npx wrangler deploy`(本批與 §11 P4 合併計入 `docs/DEPLOYS.md` 第 10 列;**無新增必備 secrets**)。
2. 探針驗證:
   - `curl -s -X POST https://<worker-domain>/api/threads/disconnect -H "Content-Type: application/json" -d '{}'` → 應回 `400 {"error":"invalid_install_id"}`(部署前 `404 not_found`)。
   - `curl -s https://<worker-domain>/api/threads/quota` → 應回 `400 {"error":"invalid_install_id"}`(部署前 `404 not_found`)。
3. 前端自媒體頁 →「🔗 平台帳號」→ 已連線的 OAuth 平台應出現「中斷連線」鈕,點擊後切為未連線並顯示 toast。
4. 前端編發器 → Threads 分頁(已連線)→ 按「查詢 24 小時額度」應顯示 `已用 X / 250 篇(剩餘 Y 篇)`。
5. 前端排程頁 →「⚙️ 自動發文管線」→ 切換發佈平台(`Threads`/`Facebook`/`LinkedIn`),應各自獨立顯示該平台規則與內容池。
6. (選配)若需背景排程失敗通知:`cd worker && npx wrangler secret put ALERT_WEBHOOK_URL` 貼上 Discord/Slack Webhook URL(僅接受 `https://`)。
