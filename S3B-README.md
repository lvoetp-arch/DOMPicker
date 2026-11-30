# v1.5.1 S3B｜Round 1 媒體與動畫擷取

Chrome 擷取端保留媒體診斷與動畫觀測資料，Figma 外掛可匯入靜態媒體預覽、帶標籤的佔位圖層，並在摘要顯示各頁面與尺寸的診斷總數。JSON schema 仍為 1。

## 安裝與回退

1. 解壓發行 ZIP。Chrome 開啟 `chrome://extensions`，停用舊版，啟用開發人員模式並載入未封裝的 `files/web2figma-pro`。確認版本 1.5.1。
2. 在 Figma Desktop 的 **Plugins → Development → Import plugin from manifest** 載入 `files2/web2figma-figma-plugin/manifest.json`。若相同開發 ID 已登錄，先移除舊登錄並保留舊檔。
3. 重新整理來源頁，直接擷取新 JSON，保持 popup 開啟。用 Figma 新的空白設計檔匯入。
4. 如需回退，停用 1.5.1，重新載入已保留的 S3A 兩個外掛與舊 JSON。匯入時另開新檔。

## 如何讀取本輪資料

- `meta.media` 記錄預覽與佔位數，以及最多 100 項診斷。影片優先使用 poster，無 poster 時嘗試安全讀取已解碼影格。Canvas 嘗試靜態快照。同源 iframe 嘗試頁面聲明的 `og:image`。跨來源、缺乏標準縮圖、影格未解碼與資源擷取失敗均有原因與可辨識的佔位。
- `meta.assets` 記錄內嵌成功數、失敗數與資源上限，並列出最多 100 項失敗來源。瀏覽器將 CORS 與部分網路錯誤都呈現為失敗的 fetch，這些情況合併記為 `network-or-cors`。逾時、HTTP 失敗和預算有各自的原因。普通圖片保留原來源供 Figma 重試。
- `meta.motion` 記錄透明度與平移的初始、取樣及最終狀態。每筆以 `targetId` 對應同一畫面的 tree。若原節點消失或未匯出，ID 為 null 且計入 `unlinked`。每個畫面最多掃描 12,000 個元素、240 個候選與每個候選 8 筆取樣，初始掃描時間預算 400 ms。
- `viewport-correlated` 表示變化出現在進入 viewport 之後。其餘觸發標為 `unknown`。`timing` 區分瀏覽器動畫與 CSS 宣告，`staggerCandidates` 列出同層已觀測候選中有不同延遲的目標。
- 多頁、多尺寸檔案在每個 `pages[].meta` 或 `breakpoints[].meta` 存放對應報告。各尺寸共用來源頁面的執行狀態，先前擷取已觸發的動畫可能只在第一次出現。要比較乾淨初態，請在每個尺寸各自先重新整理再擷取。
- 本輪輸出靜態預覽與 `data-only` 動畫資料。已完成的動畫、反覆隱藏、巢狀捲動、動畫期間才新增的節點，以及原始樣式未顯示位移或淡入的動畫可能超出取樣範圍。Figma Prototype 的播放、Hover 標籤、外部轉址與「專案詳細」行為仍依現有版本處理。

## 驗證

從儲存庫根目錄執行：

```bash
node --check files/web2figma-pro/content.js
node --check files/web2figma-pro/popup.js
node --check files2/web2figma-figma-plugin/code.js
(
  cd files2/web2figma-figma-plugin
  fixture=../web2figma-surge-year-71018159.figma.site-20261130-104810.json
  node tests/s1.test.cjs "$fixture"
  node tests/s21.test.cjs "$fixture"
)
python3 files/web2figma-pro/tests/s3-browser.py
python3 files/web2figma-pro/tests/s3b-browser.py
```

- PASS：三項 JavaScript 語法檢查及 S1/S2.1 離線 VM 回歸，包含既有 schema 1 JSON。
- PASS：S3 Chromium 的捲動觸發、lazy 圖片與背景圖內嵌、去重與位置還原。
- PASS：S3B Chromium 的左、右、下三向淡入與平移，300 ms easing 和 80 ms 延遲，目標圖層連結、靜態元素排除、影片 poster 和已解碼影格、跨來源 iframe 佔位、網路與逾時診斷、取消後的位置復原。合成案例的動畫摘要為 3 筆觀測、3 筆對應圖層，初始位移分別為 (-40, 0)、(40, 0)、(0, 30)。
- NOT RUN：真實履歷 A03 的媒體類型、原站冷啟動與手動捲動差異、Figma Desktop 新版匯入。雲端代理對履歷站回傳 403。Figma Desktop 實機仍需驗收。

## 履歷頁實機驗收

先重新整理直接擷取一次，再重新整理、手動捲到底後擷取一次。在新的 Figma 設計檔比較兩份資料的畫面、缺圖缺字及 A03。記錄原站 A03 的媒體種類、兩份 JSON 的 `meta.media`、`meta.assets`、`meta.motionSummary` 及 Figma 匯入摘要。提交用於診斷的 JSON 或截圖前先移除私人網址或憑證。含查詢參數的原始圖片連結仍可能出現在 JSON 的圖層資源欄位。
