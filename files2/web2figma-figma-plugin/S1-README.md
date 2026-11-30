# Web2Figma Pro v1.4.0 — S1 Design Tokens

本版只修改 Figma Plugin，Chrome Extension 維持 v1.3.0；相容既有 schema 1 JSON，不需重新擷取、不需 npm install、不需 API 金鑰。

## 安裝與回退
1. 保留原 ZIP 和舊外掛目錄，解壓新 ZIP 到獨立資料夾。
2. Figma Desktop → Plugins → Development → Import plugin from manifest，選擇本目錄 manifest.json。若原本已登錄相同 ID，先移除原開發外掛登錄，再匯入新路徑（勿刪原始檔）。
3. 新建 Figma Design 測試檔，開啟 Web2Figma Pro，載入上一層 web2figma-surge-year-71018159.figma.site-20261130-104810.json。
4. 啟用 Local Variables，保留原本 Auto Layout / Components / Hover 設定，執行匯入。
5. 回退：重新登錄舊目錄 manifest.json；不必改動 Chrome Extension。

## 改動
- 匯入前掃描所有頁面及裝置尺寸的 SOLID fills / strokes、陰影色及 Hover 樣式，依完全相同 RGBA 推導 primitive color tokens；不合併近似色、不猜品牌語意。保留可驗證的原 CSS 變數綁定。
- 依實際等值的正數推導圓角、間距、padding、統一邊框粗細。不同用途分開管理，不改來源數值。既有字級變數優先；重複字體樣式使用 Text Styles。
- 每次匯入新建獨立 Imported Web Tokens collection，避免再次匯入覆寫既有設計；多次匯入會增加 collection 數量。Figma 方案限制或 API 錯誤以警告處理。
- 匯入結果顯示實際建立的推導變數、文字樣式與 API 綁定成功/失敗次數；來源 JSON 的變數數目仍是原始資料。綁定次數不包含繼承的 Instance，也不是最終畫布稽核值。
- 不改元件辨識、Auto Layout 規則、Prototype 或 Chrome 擷取端。本版未新增 gradient stops、SVG 內部色彩、Effect Styles、semantic aliases 或 mode 自動推導。

## 實機驗收（尚未執行）
- 在 Local Variables 找到 Imported Web Tokens；應看到 Primitive/Color、Primitive/spacing、Primitive/radius、Primitive/stroke 等實際存在的分類。
- 選一個橘色按鈕，確認 Fill 是已綁定變數；改該色值，觀察使用同一變數的其他物件。修改後 Undo。相同 primitive 色值可能在不同語意用途共用。
- 選有 Auto Layout 的 Frame 檢查 padding/gap 綁定；修改一個 spacing 變數，確認合理變動並 Undo。
- 選文字確認 Text Style 已套用；修改 style 字級，確認引用文字同步，並 Undo。
- 與 v1.3 匯入畫面比對：文字、透明度、間距、圓角、Hover、頁面跳轉不能明顯退化。
- 再次匯入，確認新 collection 不覆寫舊 collection。記錄匯入完成統計及所有警告。

## 離線測試
在本目錄執行 `node --check code.js` 及 `node tests/s1.test.cjs ../web2figma-surge-year-71018159.figma.site-20261130-104810.json`。
測試採 Node VM / Figma API mock，並以實際 JSON 檢查全站推導及原始視覺值不變；不能替代 Figma Desktop 實機測試。詳見 tests/S1-result.txt。
