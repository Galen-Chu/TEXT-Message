# CLAUDE.md

TEXT-Message(原文管庫;repo Galen-Chu/TEXT-Message)— 社群媒體每日發文工具。React 19 + TypeScript 7(strict)+ Vite 8,**前端為主、後端輔助(可選)**——後端為 Cloudflare Workers(已上線);未設定後端時產品為完整半自動模式,部署於 GitHub Pages(<https://galen-chu.github.io/TEXT-Message/>,push `main` 自動部署)。

## 常用指令

```bash
npm run dev        # 開發伺服器(localhost:5173)
npm run build      # tsc -b + worker 型別檢查 + vite build
npm test           # 單元測試(vitest,src/** 與 worker/src/** 的 *.test.ts)
npm run test:e2e   # Playwright E2E(serve dist;跑之前先 npm run build)
```

## 架構

- `src/hooks/useAppStore.ts` — 核心 store(單一 hook,元件以 props 接 `store`)
- `src/hooks/useGmail.ts` — Gmail 連線狀態機(`disabled|disconnected|connecting|connected|error`)
- `src/services/gmail/` — Gmail 模組:`gis`(OAuth token model)/`gmailApi`(REST)/`mime`(中文 MIME 解析)/`classify`(規則式分類)/`mapToEmail`/`config`/`errors`;皆純邏輯、DOM-free(node 環境可測)
- `src/services/youtube/` — YouTube 上傳模組(階段二):`gis`(沿用 gmail 的 GIS script 載入、獨立 token client,僅 `youtube.upload` scope)/`uploadApi`(resumable 兩步上傳,XHR 進度)/`video`(metadata 組裝與發佈計畫,UTF-8 bytes 上限,純邏輯)/`config`/`errors`;`src/hooks/useYoutube.ts` 為連線狀態機(鏡像 useGmail)
- `worker/` — 平台代發後端(階段三,Cloudflare Workers + KV,零額外依賴):`src/index.ts`(路由 + 選配 `WORKER_API_KEY` Bearer 保護/FB 系統模式 `Origin` 防護/`/api/*/disconnect` 撤銷 + **每小時整點** cron:UTC 00:00 每日續約巡檢→物化無人值守規則→掃到期發佈→清掃過期終局項目)/`tokens.ts`(統一 Threads/LinkedIn 續約與過期判定)/`alerts/webhook.ts`(選配 `ALERT_WEBHOOK_URL` 終局失敗告警,僅送非敏感中繼資料)/`threads/`(OAuth 交換/刷新 + container 發佈 + `interactions.ts` 留言唯讀代讀,可注入 fetcher 測試)/`store/`(AES-GCM 加密/常數時間比較 + KV 存取)/`queue/`(到期/永久性錯誤分類/退避純邏輯)/`pipeline/`(無人值守,架構 2 / P4:`rule.ts` 週期規則與本機時區純算術、`pool.ts` 內容池一筆一鍵 FIFO;皆純邏輯可測);部署手冊 `docs/BACKEND.md`(§11=無人值守、§12=安全與穩態加固);worker 有獨立 tsconfig,`npm run build` 會一併型別檢查
- `src/services/backend/` + `src/hooks/useThreadsProxy.ts` — 階段三前端串接:`config`(`VITE_API_BASE`,未設=disabled)/`client`(URL 組裝純函式+fetch 可注入,錯誤統一 BackendErrorCode)/`installId`(瀏覽器安裝識別碼,worker 以它對應保管 token);`interactionsSeen`(互動未讀判定,**只落地一個時間戳**);hook 管狀態機、OAuth 回跳偵測(`?threads=`)、雲端佇列與互動唯讀代讀(按下才讀,UI=`ThreadsInteractionsCard` 掛 Social 頁);`publishedBackfill`(P3a:佇列 done 項目回填發文趨勢,決定性 id 冪等);`src/hooks/useCloudPipeline.ts`(無人值守規則與內容池狀態機,鏡像 useThreadsProxy;`loadRule`/`loadPool` **回傳**資料——同一個 async 流程裡讀 state 會讀到舊值)
- `src/services/drive/` + `src/hooks/useDrive.ts` — 雲端列 Drive(`docs/DRIVE-PLAN.md`):`config`(`VITE_DRIVE_CLIENT_ID`,缺時 fallback `VITE_GMAIL_CLIENT_ID`;未設=disabled)/`gis`(沿用 gmail GIS 載入,獨立 token client,僅 `drive.readonly`)/`driveApi`(files 搜尋+Docs 純文字匯出,fetch 可注入,純邏輯可測)/`errors`;hook 鏡像 useYoutube 連線狀態機(token 僅 useRef、401 靜默續約)
- `src/services/family/` — 家族串接(U2–U4,2026-10-12):文管庫 ↔ 媒管庫(`Galen-Chu/MEDIA-Message`)。兩站同源(`galen-chu.github.io`,origin 不看路徑)→ 共用 localStorage,**零後端**;`config`(契約鍵/7 天陳舊判定/上限)/`handoff`(交接佇列,append 不覆蓋)/`feed`(排程摘要,只寫自己、只讀對方);UI=側欄常駐切換連結 + 文庫 `FamilyCard`。**不互讀對方內部鍵**(`text-message:v2` / `media-message:v1`),一律版本化 `family:*` 契約鍵;契約內只有文字與 metadata,**媒體檔/token/Gemini key/emails 絕不進入**。唯一例外:媒管庫唯讀 `text-message:gemini-key`(IA-D8,鍵名與純字串格式由 `rewrite.ts` 的測試釘住,**改動前須與媒管庫協調**)。契約定稿於媒管庫 `docs/IA-PLAN.md` §1/§3.2
- `src/services/library/` + `worker/src/library/` — 文庫雲端備份(方案 A,`docs/BACKEND.md` §9):**零知識設計**——瀏覽器以同步碼衍生金鑰加密(PBKDF2→AES-GCM),worker 僅存密文(`/api/library/save|load`,KV 鍵=同步碼 SHA-256);**emails 與 Gemini key 永不備份**;日記(獨立鍵 `text-message:diary:v1`)自 2026-10-24 隨文庫一併備份(DIARY-PLAN D2,payload 選用欄位——舊備份無此欄=還原不動本機日記),便條(`text-message:notes:v1`)自 2026-11-01 同規(POST-PLAN D2,選用欄位 `notes`);管線設定自 2026-11-02 以**投影欄位** `pipelineSettings` 隨備份(只含設定+素材游標;enabled/queuedThrough/lastFilledAt 屬機器本地狀態刻意排除——佇列按 installId 分帳,還原不跨機帶啟用狀態);未設後端時文庫頁不出現備份卡
- `src/services/gemini/rewrite.ts` — AI 文案(BYOK):語氣改寫/郵件摘要/自訂指令三個入口共用模型降級迴圈;prompt 組裝/回應解析/狀態碼對應為純函式;key 存 localStorage `text-message:gemini-key`(獨立於內容資料的 `text-message:v2`)
- `src/services/diary/` — 寫日記(`docs/DIARY-PLAN.md`):`storage.ts` 獨立鍵 `text-message:diary:v1`;**匯出到 Obsidian vault**(D6/D7,2026-11-01)=`vaultMarkdown.ts`(純函式:檔名/ISO 週標籤/`<!-- text-message:diary -->` 標記區塊組裝/新建筆記/**splice**/增量判定)+ `exportStore.ts`(戳記獨立鍵 `text-message:diary-export:v1`,**不進雲端備份**——機器本地狀態)+ `vaultFs.ts`(File System Access API,唯一碰 DOM 的一支;handle 僅記憶體=重開要再挑資料夾)。落點 `daily/life/YYYY-MM-DD.md`、**只改自己標記之間那段**(vault 紀律「只 append 不改寫」),零後端、資料不出機器
- `src/services/notes/` — 貼便條 Post(`docs/POST-PLAN.md`,2026-11-01):`storage.ts` 獨立鍵 `text-message:notes:v1`(防禦式解析、storage 可注入)+ 純函式 `filterNotesByKind`/`searchNotes`/`parseTagsInput`/`collectTags`/`noteInsertText`;三分類 `note|article|idea`、零後端、不進 `family:*`、**不參與管線選料與文庫使用統計**;隨文庫方案 A 備份(POST-PLAN D2,payload 選用欄位 `notes`)
- `src/components/` — 九頁面 + Sidebar / Modal / PlatformBadge;頁籤命名 v3(2026-09-04 IA 重整 `docs/IA-PLAN.md` D1;2026-09-07 晚「編輯器 Text」更名「編發器 Text」D12;2026-09-08 新增第七頁籤「雲端列 Drive」`docs/DRIVE-PLAN.md`;2026-10-24 新增第八頁籤「寫日記 Diary」`docs/DIARY-PLAN.md`,獨立鍵 `text-message:diary:v1`、零後端;2026-11-01 新增第九頁籤「貼便條 Post」`docs/POST-PLAN.md` 並將「編發器 Text」更名「編發器 Draft」;2026-11-20 回名「編發器 Text」——三庫編輯頁家族統一「編發器+產品英文詞」Text/Media/Voices,決策記錄見 VOICES-Message `docs/V-PLAN.md` D8;2026-11-25 導覽順序 v4:編發器移至定排程之後,維護者指示操作動線較順):**文管 Dashboard / 郵件匣 Gmail / 自媒體 Social / 雲端列 Drive / 貼便條 Post / 寫日記 Diary / 定排程 Task / 編發器 Text(原「草稿撰寫」;2026-11-01 曾更名 Draft、2026-11-20 回名)/ 文庫 Library(舊稱「文管庫」)**;內部識別字(Tab key、資料集名)未隨之改名——編發器的 Tab key 為 `'draft'`,2026-11-01 更名期間曾與標籤一致,2026-11-20 回名後再度分離(家族慣例:顯示名與內部識別字獨立演進)
- `src/data/mockData.ts` — 示範模式假資料(日期相對今天回推,不會過期)
- `src/constants.ts` — 平台定義、分類、語氣規則、`GMAIL_ERROR_COPY`(UI 字串集中於此)
- `vite.config.ts` 的 `base: '/TEXT-Message/'` 為 Pages 子路徑所需,勿移除

## 重要行為(修改時勿破壞)

- `emails` 由 useAppStore 推導:**以 `gmail.status` 判斷、不是長度**——連線後空收件匣不得退回示範資料
- localStorage 持久化僅限 templates / copyTemplates / scheduleItems / publishedHistory(標記已發佈的真實記錄)/ 草稿(draftText、draftPlatforms、draftSourceId;key `text-message:v2`);**emails、Drive 文檔內容與 access token 絕不落地**(token 僅存記憶體,中斷連線即向 Google revoke);日記(DiaryEntry,2026-10-24)是第一方內容,以**獨立鍵 `text-message:diary:v1`** 落地(`services/diary/storage.ts`)——零後端、不進 `family:*`;雲端備份隨文庫方案 A(D2,2026-10-24);便條(Note,2026-11-01)同規,獨立鍵 `text-message:notes:v1`(`services/notes/storage.ts`),`url` 欄位**只存文字、app 絕不抓取或預覽該網址**
- 未設定 `VITE_GMAIL_CLIENT_ID` 的建置=純示範模式(不出現連接按鈕;雲端列 Drive 同規,`VITE_DRIVE_CLIENT_ID` 缺時 fallback 之),且**建置不得失敗**——PR CI 常態驗證此路徑
- YouTube 上傳(階段二)同規:Client ID 沿用 `VITE_YOUTUBE_CLIENT_ID`(缺時 fallback `VITE_GMAIL_CLIENT_ID`),未設定的建置不出現上傳區、建置不得失敗;token 僅存記憶體、中斷即 revoke。未過 Google API 稽核的專案上傳一律鎖私人(UI 已誠實標示);排程用 YouTube 原生 `publishAt`(private+publishAt),**零後端、不經任何第三方**
- 後端資料邊界(階段 3 後端上線後適用;**2026-10-14 修訂**):後端僅接收**排程貼文內容**與平台 token(加密保存、可隨時 revoke);**emails 與 AI key 永遠只留在使用者瀏覽器**,不落地也不上傳。**唯讀代讀例外(2026-10-14)**:worker 得以代管之 token 呼叫平台的**唯讀** API 取得互動資料(目前僅 Threads 留言),**回傳直接轉傳前端、不落地儲存**(不寫 KV、`Cache-Control: no-store`)——後端「存的東西」不變,仍只有加密 token 與排程佇列;未讀狀態只在前端落地一個時間戳(`text-message:threads-seen-at`),互動內容不進 localStorage。未設定後端端點(`VITE_API_BASE`,正式站由 secret `BACKEND_API_BASE` 注入)的建置=完整半自動模式(一鍵複製+平台深連結),建置不得失敗——前端串接 UI(`useThreadsProxy`、編發器 Threads 發佈卡、排程頁雲端佇列)僅在 `BACKEND_ENABLED` 時出現
- 語氣改寫分流:`useAppStore.applyTone` 有 Gemini key → 真實 API(失敗時草稿不動、僅 toast);無 key → 規則示範(`TONE_REWRITES`)。郵件摘要(`convertToDraft`)與自訂指令(`applyCustomInstruction`)同為 BYOK 分流:前者無 key 退回節錄文案,後者無 key 僅提示不動作。**任何路徑都不得影響建置/CI**
- 分類器為規則式關鍵字(非 AI);「活動通知」一律不建議可發文(與示範資料行為一致)
- **郵件功能定位(2026-09-03 決議,紅線)**:Gmail 永遠維持 `gmail.readonly`——**不申請 `gmail.modify`、不自動貼 Gmail 標籤、不做信箱管理**;app 內分類永遠是「建議層」。例行郵件(電子報/帳單)的自動歸檔交給 Gmail 原生篩選器——app 僅提供唯讀輔助:真實 Gmail 標籤作為收件匣第二篩選維度(`listUserLabels`)+「自動分類」深連結以預填 `from:` 搜尋開啟 Gmail(`services/gmail/filterLink.ts`),使用者自行建立篩選器(伺服器端 24/7 生效)

## Gmail 串接設定

- 本機:`.env.local` 填 `VITE_GMAIL_CLIENT_ID`(範本見 `.env.example`)
- 正式:GitHub secret `GMAIL_CLIENT_ID` → `deploy.yml` 寫入 `.env.production`(缺 secret=示範模式部署,不失敗)
- 完整手冊(維護者/驗收測試者/自架者):`docs/SETUP.md`;設計規格:`docs/HANDOFF.md`

## CI/CD

- PR:`.github/workflows/ci.yml`(vitest → 對比度稽核 → 字體規格稽核 → build → Playwright)
- main push:`deploy.yml`(test → 對比度稽核 → 字體規格稽核 → build → E2E → Pages 部署;**E2E 是部署閘門**)
- 對比度稽核=`npm run test:contrast`(`scripts/contrast-audit.mjs`:解析 `src/index.css` token,未達 WCAG AA 4.5:1 即 exit 1)
- 字體規格稽核=`npm run test:typography`(`scripts/typography-audit.mjs`,2026-11-03:元件不得寫 inline 字級/字重/行高字面值、`index.css` 須引用 token、字重只四級;規格與例外見 `docs/UIUX.md` §六)
- E2E 跑在 `npm run preview`(含 base 路徑);CI 環境為示範模式建置,不觸碰 Google 網路

## 現況與下一步(2026-12-17)

> 📎 完整開發時間軸(2026-09-07 ~ 2026-12-13)在 `docs/HISTORY.md`;**新條目 append 到該檔,本節只留現況與下一步**。各計畫檔狀態見 `docs/README.md`。

- **現況**:620 測(+1)/對比度 32 項/字體稽核/建置/E2E 14 全綠;最新一批=三庫家族交接收件匣打通(配合聲管庫 V2:文庫 `FamilyCard` 即時接收聲管庫送來的語音講稿/草稿一鍵帶入編發器)+ 多平台無人值守規則/內容池分帳(P4b)+ Threads 24h 發佈額度唯讀查詢(P5)+ Worker 安全與自動發文穩態加固(2026-12-13)。**worker 累積三批已於 2026-12-17 部署完成**(`docs/DEPLOYS.md` 第 10 列,Version ID `88374022…`,探針 `/api/rule`、`/api/pool`、`/api/threads/disconnect`、`/api/threads/quota` 皆回 `invalid_install_id`)——目前**無待部署**;前端無人值守/額度/中斷連線待實機驗收(清單在第 10 列)
- **已上線主線**:Gmail 唯讀收件匣、Gemini BYOK、YouTube 上傳、Threads/FB/LinkedIn 發佈(worker)、文庫雲端備份、雲端列 Drive、家族串接 U2–U4、寫日記 Diary、貼便條 Post、日記/便條匯出 Obsidian、自動發文管線 P1–P5(含多平台架構 2 無人值守與 Threads 額度查詢)
- **候選(待維護者拍板)**:DIARY P2 管線串接/P3 匯入/P4 二期;POST P2/P3(細節見各 `docs/*-PLAN.md`)

### 架構決策點(2026-09-02 維護者決議;同日收尾歸檔)

- 大方向定案:**前端為主、後端輔助(可選)**——後端漸進式、可退回;未設定後端=完整半自動模式,純前端 CI 路徑不變
- 真實串接以 **YouTube 先行**(影片/Shorts 搭配文字說明;沿用 GIS、零後端);影音編輯等產品整合另案評估,勿自行擴大範圍
- **後端形態定案:Cloudflare Workers + KV 為主,GitHub Actions cron 混合為輔助變體**(比較記錄見 `docs/HANDOFF.md` 決策記錄)
- **2026-09-02 收尾決議:社群串接開發暫停**(時間因素)——`worker/` 骨架歸檔保留(含測試與 `docs/BACKEND.md` 部署手冊),恢復開發時從前端串接開始;**文管庫功能深化提前為現行工作流**(規劃見 `docs/LIBRARY-PLAN.md`)
- LINE 個人動態無公開發文 API,永遠維持手動/深連結輔助

## 慣例

- **文件導覽**:`docs/README.md`(各檔狀態與用途索引);UI/UX 與文案慣例手冊=`docs/UIUX.md`(UI 批動工前先讀);歷史時間軸歸檔=`docs/HISTORY.md`
- 語言:zh-Hant;UI 字串集中放 `constants.ts`,不散落元件
- **串接類開發紀律(2026-09-04/09-07 實測教訓)**:動手寫任何平台 API 串接前,先查**當下**官方文件,端點、HTTP method、參數名、回應值型別逐一對照後再寫碼(不信記憶,文件 URL 註解在 config 常數旁);單元測試須斷言**完整請求形狀**(URL、method、每個欄位名);Meta 系 API 的 id/user_id 可能是 JSON number 且**超過 JS 安全整數**——必須從原始回應文字抽取,`JSON.parse`+`String()` 會失真。方法與案例見 `docs/BACKEND.md` §6
- 新增純邏輯一律配 vitest 單元測試;hooks 測試以 `// @vitest-environment jsdom` 單檔切環境(@testing-library/react),不動全域 node 環境;E2E 維持 smoke 等級,不做完整流程自動化;**hook 測試含非同步 settle 的尾段(尤其 finally 裡的 setState)一律包進 `await act` 再斷言**——act 外 resolve 的 setState 經 React scheduler 排程,可能落在 jsdom 環境拆除之後(react-dom 撈 window 炸 ReferenceError→CI 報 `Errors: 1`、run exit 1;本機快環境不重現。2026-10-24 `3c2f331` 教訓)
- 版本與依賴異動需同步 `package-lock.json`(部署用 `npm ci`)
- 日期格式一律走 `utils/date.ts`

## 地雷(自時間軸蒸餾;經過見 `docs/HISTORY.md`)

- **編碼掃描與 commit 必須同一條 `&&` 鏈、掃描在前**——以 `;` 相接或「只印不擋」會讓閘門失效(2026-10-07、11-03 兩度壞檔上 push)
- **驗部署成敗看線上探針,不看指令跑完**:探測認 bundle 內容字串、不認檔名(CI 注入 env 使 hash ≠ 本地 build);本環境無 `gh` CLI,用公開 API curl
- **worker 部署**:`worker/wrangler.toml.example` 追蹤佔位符、`worker/wrangler.toml` 被 gitignore 並填真實 KV id;`wrangler deploy` 失敗時錯誤只在輸出最後一行、前面看起來像成功;每次部署在 `docs/DEPLOYS.md` 加一列
- **新增平台 hook 時同步補 `useAppStore.test.ts` 的 client mock**;「Tests N passed」不等於 run 成功——要看有無 `Errors:` 行
- vitest 未開 globals → RTL 不自動 cleanup,需 `afterEach(cleanup)`;fake timers 與真實 WebCrypto 並存時,計時器觸發後暫切真實計時器等加密完成再斷言;**fake/真實計時器期間排程的計時器互不相通**(切過去就推不動對面排的那一個)
- **等非同步前置用「等可觀察事件」不用固定秒數**(等 mock 被呼叫,不等 150 ms);**負向斷言配 fake timers 可能是空包彈**——真實 crypto 還沒 settle,`not.toHaveBeenCalled` 必過,錯誤會漏到下一支測試才爆(2026-12-14 CI #114:同一棵樹 #113 綠 #114 紅)
- **state 物件進了 effect 依賴陣列 → 更新時一律「值沒變就回傳同一參照」**:`setX((s) => ({ ...s, f: null }))` 即使 `f` 本來就是 null 也會換新參照 → effect 重掛;若該 effect 會再觸發這個更新就成無限迴圈(2026-12-12 實例:備份成功→每 30 秒無限備份,舊測試看不出來)
- 無人值守管線(worker 規則+內容池)三條鐵則——決定性佇列 id 冪等、**寧漏不重**(先刪池再寫佇列)、時區存 offset 只做純算術——詳 `docs/BACKEND.md` §11
