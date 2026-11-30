# Web2Figma Pro — Figma 外掛

匯入 Chrome 擴充功能 Web2Figma Pro 匯出的 JSON，在 Figma 重建可編輯的圖層、Local Variables、Auto Layout 與 Effects。

純 JavaScript、無打包、無依賴：`manifest.json` + `code.js` + `ui.html` 三個檔案就能跑。

## 檔案

```
web2figma-figma-plugin/
├── manifest.json   外掛設定
├── code.js         主執行緒：建立變數、圖層、特效
├── ui.html         介面：拖曳上傳／貼上、選項、進度、統計
├── sample.json         測試用範例：含 3 張重複卡片（Components）與連結
├── sample-page2.json   第二頁範例：與 sample.json 互相連結，用來測 Prototype 跳轉
├── sample-breakpoints.json  手機＋桌面兩個尺寸的範例
├── sample-site.json    三頁網站範例（首頁、關於、價格），用來測頁面之間的連線與 Flow 起點
└── README.md
```

## 本機測試（不用打包、不用任何指令）

1. 安裝 Figma **桌面版**（網頁版無法載入本機外掛）。
2. 開任意設計檔 → 選單 **Plugins → Development → Import plugin from manifest…**，選 `manifest.json`。
3. **Plugins → Development → Web2Figma Pro** 執行。
4. 先拖入 `sample.json` 確認外掛本身正常，再換成擴充功能匯出的檔案。
5. 改完 `code.js` 或 `ui.html`，重新執行外掛即可，不需要重新匯入。
6. 除錯：**Plugins → Development → Open console**（快捷鍵 Cmd/Ctrl+Alt+I）。

## 這一版的重點（給設計師的交接）

- **Component 整理**：主元件集中放在畫布右側的「Components」區，版面裡全部是 Instance。
- **Hover 效果**：有 hover 的元素會建立 `State=Default`、`State=Hover` 兩個變體，Default 上加好 While hovering → Change to，動畫是 Smart Animate，時間與緩動取自網站的 CSS transition。互動設在主元件上，所有 Instance 自動繼承。
- **連線分頁**：沒有網址的按鈕與卡片會列在「連線」分頁，每一列選一個目標畫面就建立 Navigate to；同一種卡片只需設一次。點列表上的文字會在畫布上選取該元素。
- **全部尺寸**：匯入 `breakpoints` 時，手機、平板、桌面由左到右並排，連結會優先連到同一種尺寸的目標畫面。

## 多頁面網站

擴充功能選「同時擷取站內連結的頁面」時，會輸出 `pages[]`。外掛會：
- 每一頁一列（同一頁的不同尺寸由左到右），圖層以網址路徑命名，例如 `/about — 關於我們`。
- 導覽列等 `<a href>` 自動連到對應頁面（Navigate to），不再經過 Figma 的「離開 Figma」確認頁。
- 每一頁建立一個 Flow 起點，可直接從任一頁按播放鈕。
- 試法：匯入 `sample-site.json`，選首頁，Prototype 分頁會看到連到另外兩頁的藍線。

## 測試 Components 與 Prototype 連線

1. 匯入 `sample.json`：底部 3 張卡片是 Instance，文字與圖片各自不同；畫布右側多一個 Components 區，裡面有 State=Default／State=Hover 兩個變體。
2. 切到 Figma 右側 **Prototype** 分頁，選一張卡片，會看到 On click → Open link。
3. 再匯入 `sample-page2.json`：第一頁的 button 會自動連到第二頁（Navigate to），第二頁的按鈕連回第一頁。匯入順序不影響結果。
4. 按右上角播放鈕：游標移到卡片上，底色、陰影與標題顏色會用 Smart Animate 變化。
5. 切到外掛的「連線」分頁：會看到「更多資訊」按鈕，從下拉選單選第二頁，就建立了跳轉。
6. 匯入 `sample-breakpoints.json`：手機與桌面兩個畫面並排。

## 已知限制（連結）

- 「開啟網址」類型的連線，在 Figma 原型裡會先跳到 `figma.com/exit?url=…` 的確認頁，使用者要再點一次才會前往，這是 Figma 的安全機制，外掛無法略過。要避免，就把目標頁面也擷取並匯入，連結會自動變成頁面之間的 Navigate to。

## 已知限制（Hover）

- 縮放與位移：卡片本身的 `hover:scale-*` 會還原成「內容以中心縮放、卡片尺寸不變」，不會推擠周圍版面；卡片內部、位於 Auto Layout 裡的縮放與位移無法無損還原，會略過並在「詳細訊息」記錄。
- 單頁最多建立 150 組 Hover 變體，超過的略過。
- Figma 的互動我只能在模擬環境測試，第一次請務必在真實 Figma 裡按播放確認。

## 行為重點

- **Components**：擷取端把「樣式相同、只有文字或圖片不同」的結構標成重複。第一個建成 Component，其餘建成 Instance，並覆寫文字與圖片。只標最外層，至少要 2 個、含 3 個以上子節點。
- **連線**：只有網頁裡真正的 `<a href>` 才會產生連線。目標網址是畫布上已匯入的另一頁 → Navigate to；其他網址 → 開啟網址。以 `<button>` 加 JavaScript 導覽的網站，頁面裡沒有網址，無法自動連線。

- 變數集合名稱固定為 **Imported Web Tokens**，只使用預設單一 Mode。重複匯入會更新同名變數，不會產生重複。
- 顏色變數用 `setBoundVariableForPaint`／`setBoundVariableForEffect` 綁定；圓角、間距、邊框、字級用 `setBoundVariable`。漸層色標不綁定。
- 字體找不到時依序嘗試同字體的 Bold／Regular，最後用 Inter，不會拋出例外。
- 圖片用 `figma.createImageAsync`，4 張並行、每張 15 秒逾時；失敗改填淺灰色並繼續。SVG 背景圖無法作為填色，會略過並記錄。
- 新匯入的根 Frame 放在畫布現有內容右側，完成後自動縮放並選取。
- 模糊半徑換算係數在 `code.js` 頂端的 `BLUR_SCALE`（預設 2），覺得毛玻璃太糊或太淡就改這個數字。

## 上架 Figma Community

沒有打包指令，直接在 Figma 發佈。

1. 帳號需開啟兩步驟驗證。
2. 桌面版：**Plugins → Manage plugins… → 你的外掛 → Publish**。
3. 準備：外掛圖示 128×128、封面圖 1920×1080、名稱、簡短標語、說明文字、至少 1 張截圖。
4. `manifest.json` 的 `id` 目前是占位值，首次發佈時 Figma 會配發正式 id，之後把它寫回 manifest。
5. `networkAccess` 設為 `["*"]` 並寫了 `reasoning`（JSON 不能放註解，所以理由寫在這個欄位）。審核可能會要求你說明為何需要全網域，答案是：圖片來自任意網站，且只在使用者按下匯入時才下載。
6. 審核約需數天；被退回時依信件修改後重新送審。

## 選用：編輯器自動補全

```
npm i -D @figma/plugin-typings
```
VS Code 會依 `jsconfig.json` 對 `code.js` 提供 Figma API 提示。
