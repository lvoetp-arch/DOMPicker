# Web2Figma Pro — NORTH STAR
版本基準：v1.5.0 S3A｜交接日期：2026-11-30｜狀態：持續開發，非正式產品驗收

## 產品使命
將受支援的已發布網頁，一鍵轉換成 UI/UX 設計師可直接接手、修改、擴充、維護及展示的 Figma Design 原生設計稿，而非只生成截圖或 DOM 複製品。使用者不必提供 React 原始碼、不必懂程式、不必手動滾到底、不必另外貼 JS 指令。

## 五層品質（依序建立，不可犧牲前層）
1. Visual：完整內容、圖片、文字、色彩、版面與媒體預覽。
2. Structure：合理圖層命名、原生文字與向量、可編輯 Auto Layout、Hug/Fill/Fixed、RWD。
3. Design System：共用 Components/Instances、Variants、Properties、Variables/Styles、語意分類。
4. Interaction：Hover、點擊、頁面跳轉、可安全重建的 Tab/FAQ/Menu/Modal。
5. Motion Design：保存進場方向、透明度、位移、時間、延遲、easing、觸發與順序；能原生播放者重建，不能者明確標示近似或僅保留資料。

## 不可妥協的限制
- 保留 Chrome MV3 Extension → JSON → Figma Plugin 的現有架構；原生 JS 即可，不因競品使用 React 而重寫。
- 本地執行，無必須的後端、資料庫、付費 LLM API、MCP 或多 Agent；不把擷取資料傳往第三方 AI。
- 不以 MiniEats 特化；使用多種網站及合成 fixtures 驗證。免費 Figma 方案優先，利用同頁分區避免依賴額外頁數。
- 不為減少元件數量而遺失內容、樣式、字型、圖示、尺寸或跳轉；不確定則保留獨立元件並報告。
- 不假裝可完整逆向任意 JavaScript。Figma Design Prototype 與 Figma Sites/Make 網頁不同；滾動進入 viewport 的觸發、視差與 scroll-linked 動畫目前按未證實支援處理。開發前查官方 Plugin API；無證據不得宣稱原生還原。
- 動畫近似不得污染主要可編輯畫面；主畫面保持可閱讀，另建 Motion Lab 或選配展示流程。不可用全頁定時動畫冒充滾動觸發。
- 不自動提交表單、付款、刪除、登出；尊重網站權限，不繞過認證與安全限制；限制擷取時間、記憶體與檔案大小，支援停止及清理。

## 完成定義
以設計師操作驗收，而非只有紫色圖層或藍色連線：改主色同步更新、改主元件不破壞各實例內容、改文字與容器寬度能正常排版、可找到元件並新增實例、播放 Prototype 可正確互動、動態內容有可追溯的狀態與限制報告。重大缺圖缺字、錯誤跳轉、錯誤合併均阻擋發版。無法支援的媒體須有明確來源與原因，不能靜默空白。

## 治理
使用者為 Product Owner，決定範圍及實機批准；GPT 協助需求與成果審查；Codex/Cursor 等本地工程 Agent 實作與測試。工具可互換。每輪只交付該輪範圍，未經批准不進下一輪；不必開遠端 repo，本地 Git 或不可變 ZIP 皆可。
