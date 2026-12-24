# TEXT-Message 文管庫

個人自媒體經營者用的每日社群發文工具。核心流程:**Gmail 內容 / 文庫常用內容 / 過去社群貼文 → 貼文草稿 → 跨平台排程**。

🔗 **線上 Demo**:<https://galen-chu.github.io/TEXT-Message/>

依設計交接規格書(見 [`docs/HANDOFF.md`](docs/HANDOFF.md))以 **React 19 + TypeScript 7 + Vite 8** 實作。架構為**前端為主、後端輔助(可選)**:未設定後端時是完整的半自動模式(一鍵複製 + 平台深連結)。

家族產品:[媒管庫 MEDIA-Message](https://github.com/Galen-Chu/MEDIA-Message)(圖片/影片發佈)、[聲管庫 VOICES-Message](https://github.com/Galen-Chu/VOICES-Message)(錄音與講稿),三庫可互相交接文案。

## 開發

```bash
npm install
npm run dev      # 開發伺服器
npm run build    # 型別檢查(含 worker)+ 產出 dist/
npm run preview  # 預覽建置結果
npm test         # 單元測試(vitest)
npm run test:contrast    # WCAG AA 對比度稽核
npm run test:typography  # 字體規格稽核
npm run test:e2e # E2E smoke(Playwright,serve dist;需先 npm run build)
```

本機要連真實 Gmail:依 [`docs/SETUP.md`](docs/SETUP.md) §5,複製 `.env.example` 為 `.env.local` 並填入 `VITE_GMAIL_CLIENT_ID`。

## 部署(GitHub Pages 自動部署)

push 到 `main` 即觸發 `.github/workflows/deploy.yml`:安裝依賴 → 單元測試 → WCAG AA 對比度稽核 → 字體規格稽核 → 型別檢查 + 建置 → E2E smoke(部署閘門)→ 發佈到 GitHub Pages(`https://galen-chu.github.io/TEXT-Message/`)。PR 另有 CI 檢查(`.github/workflows/ci.yml`)。

首次啟用需到 repo **Settings → Pages → Source** 選擇「**GitHub Actions**」。

若 repo secret `GMAIL_CLIENT_ID` 已設定,建置時會注入,正式站即可連接真實 Gmail(設定教學見 [`docs/SETUP.md`](docs/SETUP.md) §6);未設定則部署為**純示範模式**(不出現連接按鈕),建置不會失敗。

選用的後端(`worker/`,Cloudflare Workers + KV)需另行手動部署,再以 repo secret `BACKEND_API_BASE` 接上前端,步驟見 [`docs/BACKEND.md`](docs/BACKEND.md)。

> 隱私說明:郵件、Drive 文檔與 AI key **永不送往本專案後端**。Gmail 功能採瀏覽器端 Google OAuth(**唯讀**範圍):access token 僅存記憶體、中斷連線即撤銷,郵件解析與分類都在使用者瀏覽器內完成,不經本專案後端;AI 功能採 BYOK——Gemini API key 僅存各自瀏覽器,使用時由瀏覽器把相關文字直接送往 Google。未連線時的郵件與社群發文歷史仍為示範假資料(`src/data/mockData.ts`);自行新增的範本、排程、已發佈記錄、草稿、日記與便條存於**各自瀏覽器的 localStorage**(重新整理不消失,清除瀏覽器資料即重置)。詳見 [`docs/SETUP.md`](docs/SETUP.md) §9。
>
> 啟用後端時,它只保存三類資料:平台 token(加密,可隨時中斷連線)、雲端佇列與無人值守內容池中的貼文,以及你主動建立的文庫備份(先在瀏覽器以同步碼加密,後端只有密文)。Threads 留言為按下才讀,後端不留存。

## 功能一覽(依側邊欄導覽順序)

| 頁面 | 說明 |
| --- | --- |
| 文管 Dashboard | 本週統計卡、近期排程、來自 Gmail 的靈感,一鍵轉草稿;發文趨勢精簡版(近 30 天平台計數與連續天數,累積 5 筆真實記錄後出現) |
| 郵件匣 Gmail | **連接真實 Gmail(瀏覽器端唯讀 OAuth)**:近 7 天郵件、搜尋 / 標籤篩選(規則式分類)、**Gmail 使用者標籤第二篩選維度**、「自動分類」一鍵開 Gmail 建立原生篩選器(唯讀輔助)、建議可發文標示、轉為草稿、載入更多與前景自動刷新;未連線時為示範模式 |
| 雲端列 Drive | **連接 Google Drive(唯讀)**:搜尋自己儲存的 Docs/純文字文章、純文字預覽、引用到編發器作為素材([`docs/DRIVE-PLAN.md`](docs/DRIVE-PLAN.md);可作為 AI 行文風格參照,或存為範本);未連線時為示範文檔 |
| 自媒體 Social | 各平台已發佈貼文歷史,平台篩選,可作為草稿內容來源;在排程頁「標記已發佈」後即為真實記錄(無記錄時為示範資料);單筆記錄可「存為範本」進文庫;**發文趨勢**(近 30/90 天平台計數、時段分佈、連續天數——僅計真實記錄);設定後端時可唯讀查看 Threads 留言 |
| 貼便條 Post | 筆記/好文章/靈感三分類的便條,可搜尋、加標籤、插入編發器;可匯出到 Obsidian vault([`docs/POST-PLAN.md`](docs/POST-PLAN.md)) |
| 寫日記 Diary | 每日日記,存於各自瀏覽器;可匯出到 Obsidian vault(只改寫自己標記的段落),也可作為自動發文的素材([`docs/DIARY-PLAN.md`](docs/DIARY-PLAN.md)) |
| 編發器 Text | 來源參考(郵件 / 社群歷史)、AI 語氣改寫與自訂指令、AI 郵件摘要、**AI 產生平台版本**(依勾選平台生成各版,可編輯後附加或存為範本)與**建議標籤**、文庫插入(含 `{{變數}}` 填值)、社群媒體挑選、多平台預覽與字數上限檢查;**YouTube 影片/Shorts 直接上傳**(草稿作為標題與說明,支援原生預約發佈);草稿自動保存於瀏覽器,可捨棄重來 |
| 定排程 Task | 週曆檢視、排程新增 / 編輯 / 刪除;狀態流轉(草稿 / 已確認 / 逾期 / 已發佈)與逾期提示;發佈輔助:一鍵複製 + 開啟平台(Threads 可預填文字);設定後端時另有**雲端佇列**(Threads/Facebook 粉專/LinkedIn 到點自動發佈,可取消)與**自動發文管線**(批次預排,或以週期規則+內容池無人值守發佈;[`docs/PIPELINE-PLAN.md`](docs/PIPELINE-PLAN.md)) |
| 文庫 Library | 三分頁:**訊息管理**(通用文字片段)與**文案管理**(完整貼文範本),分類 / 搜尋 / 排序(最常用 / 最近使用)/ 套用 / 複製(含變數填值)/ 新增 / 編輯 / 刪除,卡片顯示使用統計,**平台變體**:同一範本可存各平台專屬版本;**草稿管理**(IA Phase 2):編輯器「儲存草稿」的保存成果,依更新時間排序,可開啟至編發器 / 複製 / 刪除。另有**家族卡**(與媒管庫、聲管庫交接文案、互看排程);設定後端時可做**加密雲端備份**與跨裝置還原 |

> 介面支援窄視窗:720px 以下側邊欄自動收合為圖示列,統計卡與主要卡片區塊改為單欄排版。亦支援深色模式(依系統 `prefers-color-scheme` 自動切換)。

### v2 相對 v1 的主要變更

- 原「罐頭訊息庫」重構為「**文管庫**」,拆分為訊息管理 + 文案管理兩個分頁(各自獨立的分類與搜尋)
- 新增「**社群媒體**」發文歷史頁,草稿撰寫可直接從歷史貼文挑選內容
- 側邊欄導覽順序調整為:首頁總覽 → Gmail 郵件匣 → 社群媒體 → 排程管理 → 草稿撰寫 → 文管庫
- 「Gmail 收件匣」更名為「Gmail 郵件匣」

### IA 重整紀錄(2026-09-04 啟動,五期已於 2026-09-07 完成)

> 以下為當時的紀錄;現行頁籤與順序以上方「功能一覽」為準,完整時間軸見 [`docs/HISTORY.md`](docs/HISTORY.md)。

- **Phase 1(2026-09-04)**:六頁籤雙語更名與順序 v3——**文管 Dashboard → 郵件匣 Gmail → 自媒體 Social → 編發器 Text → 定排程 Task → 文庫 Library**(編發器與定排程對調);品牌字串與 `<title>` 改為 **TEXT-Message**;Dashboard 移除「從 Gmail 建立草稿」按鈕(決策記錄見 [`docs/IA-PLAN.md`](docs/IA-PLAN.md))
- **Phase 2(2026-09-07)**:三大類文檔模型——文庫新增「草稿管理」分頁(編輯器「儲存草稿」的成果,可開啟/複製/刪除),舊草稿自動遷移
- **Phase 3(2026-09-07)**:編輯器「文檔類型」chips(草稿/文案/訊息)——AI 語氣改寫與自訂指令依類型分流生成文體,儲存草稿依類型歸類
- **Phase 4(2026-09-07)**:排程對應三大類——排程列類別徽章與篩選(全部/草稿/文案/訊息),新增/編輯可選類型,編輯器加入排程自動帶入當前類型
- **雲端列 Drive（2026-09-08，一、二期同日完成）**：第七頁籤，Google Drive 唯讀串接——搜尋、純文字預覽、引用到編發器；二期：**AI 風格參照**（至多 3 篇樣本，生成模仿你的行文；樣本僅存中繼資料，內容不落地）與**存為範本**寫入文庫三大類。見 [`docs/DRIVE-PLAN.md`](docs/DRIVE-PLAN.md)
- **UX 優化(2026-09-07 晚,D12)**:文庫「套用到草稿」改「套用編發器」、「代發」用語全面改「發佈」、「編輯器 Text」更名**編發器 Text**、草稿管理內建預設電子郵件範本 3 組、OAuth 授權分頁完成後自動返回原分頁
- **Phase 5 一期(2026-09-07)**:Gmail 互動通知分類——郵件匣新增「互動通知」類別(平台留言/提及/追蹤通知信),自媒體頁「📬 最新互動」卡([`docs/NOTIFY-PLAN.md`](docs/NOTIFY-PLAN.md):二期 Threads 輪詢等方案待拍板)

## 專案結構

```
src/
  components/     # 九個頁面 + Sidebar、Modal、PlatformBadge、共用元件
  hooks/          # useAppStore(核心狀態)與各平台連線狀態機
  services/       # gmail、drive、youtube、gemini、backend、library、family、diary、notes
  data/           # 示範用假資料(mock)
  utils/          # 日期、排程、變數、趨勢等純函式
  constants.ts    # 平台定義、篩選分類、UI 字串
  types.ts        # 共用型別
worker/           # 選用後端(Cloudflare Workers + KV):平台代發、佇列、無人值守、加密備份
e2e/              # Playwright smoke
docs/             # 文件索引見 docs/README.md
```

## 範圍與已知限制

- **Gmail API 已串接**(瀏覽器端唯讀 OAuth,設定與驗收見 [`docs/SETUP.md`](docs/SETUP.md));分類標籤與「建議可發文」為**本機關鍵字規則**,非 AI,誤判屬已知限制
- **AI 文案功能已上線(BYOK)**:於「AI 設定」輸入自己的 Gemini API key(僅存各自瀏覽器)後,語氣改寫、郵件摘要與自訂指令走真實 Gemini;未設 key 時語氣改寫為規則示範
- **Gmail 永遠唯讀**:不自動貼標籤、不做信箱管理
- **社群媒體發文歷史**:來自「標記已發佈」與雲端佇列的發佈結果,不會讀取各平台的既有貼文
- **資料儲存**:預設只在各自瀏覽器;跨裝置需設定後端並使用文庫加密備份,屬手動備份/還原,非即時同步
- **平台自動發佈**:需設定後端,支援 Threads、Facebook 粉專、LinkedIn;Instagram 與 LINE 為一鍵複製 + 開啟平台(LINE 個人動態無公開發文 API)
- **YouTube 上傳已上線**(瀏覽器端 OAuth,僅 `youtube.upload` 範圍,設定見 [`docs/SETUP.md`](docs/SETUP.md) §11):未完成 Google API 稽核的專案,上傳影片會被鎖定為私人(可至 YouTube Studio 手動公開);YouTube 社群貼文(純文字)無公開 API

## 發展路線

**已上線**:

- Gmail 唯讀收件匣、Drive 唯讀文檔庫、Gemini BYOK 文案、YouTube 影片/Shorts 上傳
- Threads/Facebook 粉專/LinkedIn 發佈與雲端佇列(選用後端)
- 自動發文管線 P1–P5,含多平台無人值守與 Threads 額度查詢(2026-12-17 後端部署完成;前端實機驗收待完成)
- 文庫加密備份、三庫家族交接、寫日記與貼便條(含 Obsidian 匯出)

**候選(待拍板)**:寫日記與貼便條的後續分期,見 [`docs/DIARY-PLAN.md`](docs/DIARY-PLAN.md) 與 [`docs/POST-PLAN.md`](docs/POST-PLAN.md)。

## 文件導覽

- [`docs/README.md`](docs/README.md) — 全部文件的索引與狀態
- [`docs/SETUP.md`](docs/SETUP.md) — Gmail/YouTube/Drive 串接設定與驗收手冊
- [`docs/BACKEND.md`](docs/BACKEND.md) — 選用後端的部署與啟用手冊
- [`docs/HANDOFF.md`](docs/HANDOFF.md) — 早期設計交接規格書(歷史文件)
- `docs/prototype.html` — 高保真互動原型(參考用,非正式程式碼)

## 授權

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.
