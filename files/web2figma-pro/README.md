# Web2Figma Pro

Chrome 擴充功能（Manifest V3）。在任何網頁點一下圖示，擷取 DOM 結構、CSS 變數與陰影／毛玻璃特效，複製或下載成 `.json`，再由你的 Figma 外掛讀取。

## 檔案結構

```
web2figma-pro/
├── manifest.json     MV3 設定
├── popup.html        深色 UI（320px）
├── popup.js          注入 content.js、進度、複製／下載
├── content.js        擷取引擎（注入網頁執行）
├── icons/            16 / 32 / 48 / 128 px
├── PRIVACY.md        隱私權政策（上架需要）
└── README.md
```

## 本機安裝（自用）

1. 開啟 `chrome://extensions`，右上角打開「開發人員模式」。
2. 按「載入未封裝項目」，選擇 `web2figma-pro` 資料夾。
3. 到任何 http / https 網頁，點工具列的 Web2Figma Pro 圖示。
4. 修改程式碼後，在擴充功能頁按重新整理圖示即可。

## 使用方式

- **擷取 CSS 變數**：掃描 `document.styleSheets` 與 `:root` 的 `--*`，顏色轉成 RGBA 0~1，長度轉成 px。
- **擷取特效**：`box-shadow`、`text-shadow`、`backdrop-filter: blur()`、`filter: blur()`。
- **整理成設計師好接手的檔案**（預設開啟）：
  - 圖層改成語意名稱（`Header`、`Button — 播放`、`Card — 寂靜邊界`、`Image — alt`），合併「沒有外觀、只包一個子節點、尺寸相同」的空殼容器。
  - 擷取 `:hover` 樣式（含 Tailwind 的 `group-hover`）：把規則暫時改寫成屬性選擇器、逐一比較前後 computed style，不需要真的移動滑鼠。底色、邊框、陰影、模糊、透明度、文字顏色、縮放與位移都會記錄，連同 CSS `transition` 的時間與緩動。
  - 標記沒有網址但可點擊的元素（`<button>`、`cursor: pointer`），供 Figma 外掛的「連線」分頁使用。
  - 辨識重複結構（Component）。
- **同時擷取站內連結的頁面**（預設關閉）：先擷取目前頁面，找出同網站的連結（最多 8 頁，略過檔案下載與重複網址），在背景分頁依序開啟、等待渲染、擷取後關閉。第一次會詢問是否允許存取此網站；授權視窗出現時 popup 可能會關閉，授權後再按一次即可。擷取期間請保持 popup 開啟。背景分頁中延遲載入（lazy-load）的圖片可能不會載入。
- **全部尺寸**：一次擷取 390／768／1440 三個寬度，輸出 `breakpoints[]`，外掛會匯入成並排的三個畫面。需要 `debugger` 權限（Chrome 不允許把它設成選用，所以是安裝時的必要權限；只有在擷取期間才會附加，結束就拆除），且擷取前請關掉 DevTools（含 F12 的裝置工具列）。套用寬度後會檢查實際寬度，沒生效就會在 popup 狀態列說明原因，並退回只擷取目前寬度。
- **視窗裝置尺寸**：選 Desktop 1440 或 Mobile 390 時，擷取期間以偵錯工具暫時模擬該寬度，結束後自動還原；模擬失敗會退回目前視窗寬度並說明原因。
- 同一頁、同一組選項下，先按複製再按下載會沿用同一份資料，不會重新擷取。

## JSON 格式（schema 1）

```jsonc
{
  "meta": { "generator", "version", "schema", "url", "title", "capturedAt",
            "viewport", "frame", "device", "options", "stats", "warnings", "durationMs" },
  "variables": {
    "--primary": {
      "name": "--primary", "figmaName": "primary",
      "type": "COLOR | FLOAT | STRING",
      "value": { "r": 0.2, "g": 0.4, "b": 1, "a": 1 },   // FLOAT 為數字（px）
      "unit": "px", "raw": "#3366ff", "scope": ":root",
      "modes": { "@media (prefers-color-scheme: dark) :root": { "...": "..." } }
    }
  },
  "pages": [ { "url": "", "title": "", "meta": {}, "tree": {} } ],  // 只有開啟多頁面時才有；每頁可再帶 breakpoints，此時沒有頂層 tree／breakpoints
  "breakpoints": [ { "device": "mobile", "width": 390, "meta": {}, "tree": {} } ],  // 只有選「全部尺寸」時才有，此時沒有頂層 tree
  "fonts": [ { "family": "Inter", "styles": [ { "weight": 400, "italic": false } ] } ],
  "tree": { /* 根 FRAME，children 遞迴 */ }
}
```

### 節點欄位

| 欄位 | 說明 |
|---|---|
| `type` | `FRAME` / `RECTANGLE` / `TEXT` / `IMAGE` / `SVG` |
| `x, y, width, height` | 相對於父節點（px） |
| `rotation` | 已換成 Figma 慣例（逆時針為正）。`x, y, width, height` 是未旋轉的方框，Figma 以左上角為軸心，外掛端需自行補償 |
| `fills` | `SOLID`（`color`、`opacity`）、`GRADIENT_LINEAR`（`angle` 為 CSS 角度，0 = 向上、順時針）、`GRADIENT_RADIAL`、`GRADIENT_ANGULAR`、`IMAGE`（`url` 為絕對網址） |
| `boundVariableName` | 顏色與 `variables` 的某個變數同色時自動標記，出現在 fill、stop、stroke、shadow 上 |
| `boundVariableNames` | 數值綁定，例如 `{ "cornerRadius": "--radius", "paddingTop": "--space-4" }`。名稱要含 radius / space / gap / font / border 等關鍵字才會綁定，避免 16px 字級被綁到 `--gap` |
| `strokes`, `strokeWeight`, `individualStrokeWeights`, `strokeAlign` | 邊框 |
| `cornerRadius` 或 `cornerRadii` | `[左上, 右上, 右下, 左下]` |
| `effects` | `DROP_SHADOW` / `INNER_SHADOW`（`x, y, blur, spread, color`）、`BACKGROUND_BLUR`、`LAYER_BLUR`（`radius` 為 CSS px） |
| `autoLayout` | `mode`、`itemSpacing`、`padding`、`primaryAxisAlign`、`counterAxisAlign`、`wrap`、`reversed` |
| `layoutGrow`, `layoutAlign`, `layoutPositioning` | 作為 flex 子項目時的屬性 |
| `component` | `{ key, main }`：重複結構。`main: true` 是第一個（主元件），其餘為實例 |
| `hover` | `{ duration, easing, changes: [{ id, fills?, strokes?, effects?, opacity?, scale?, translate?, textDecoration? }] }`，`id` 指向該節點子樹內的節點 |
| `interactive` | `{ label }`：沒有網址但可點擊的元素 |
| `link` | `{ href }`：`<a href>` 的絕對網址（略過 `#` 錨點與 `javascript:`） |
| `grid` | `display: grid` 只輸出欄列定義，子節點沿用 `x, y` |
| `text` | `characters, fontFamily, fontSize, fontWeight, fontStyle, lineHeight, letterSpacing, textAlign, textDecoration, textCase, textAutoResize` |
| `svg` | `<svg>` 的 `outerHTML`（補上 `xmlns`、寬高，外部 `<use>` 目標與 `currentColor` 已內嵌） |
| `image` | `src`（絕對網址）、`alt`、`naturalWidth/Height` |

父節點沒有 `autoLayout` 時，子節點直接用 `x, y` 定位；有 `autoLayout` 時，只有 `layoutPositioning: "ABSOLUTE"` 的子節點才使用 `x, y`。

## 已知限制

- 以 `<button>` 加 JavaScript 導覽的網站（多數 React SPA、Figma Make 輸出），頁面裡沒有目的地網址，`link` 會是空的。

- `::before` / `::after` 偽元素內容、圖示字型的字元不會輸出。
- 同一段文字裡混用粗體等多種樣式，會拆成多個 TEXT 圖層。
- 跨域 iframe 只輸出為矩形並帶 `iframeSrc`；`scale()` 變形不處理（只處理旋轉）。
- 跨域樣式表若讀不到規則，會嘗試 `fetch` 補抓變數名稱，失敗就略過，並在 `meta.warnings` 說明。
- Hover 的縮放與位移只在 Figma 外掛端部分還原（見外掛 README）。
- 單頁最多輸出 30,000 個圖層，超過會截斷並記錄在 `meta.warnings`。
- 模擬 Mobile 只改視窗寬度與 mobile 視埠行為，不會更換 User-Agent；依 UA 判斷版型的網站不會切換。

## 上架 Chrome Web Store 檢查清單

1. 把 `web2figma-pro` 資料夾內的檔案（不含外層資料夾）壓成 zip，上傳到開發人員資訊主頁。
2. 準備素材：128×128 圖示（已附）、至少 1 張 1280×800 截圖、小型宣傳圖 440×280。
3. 填寫「單一用途」：*擷取目前網頁的結構與設計變數，匯出成 JSON 供 Figma 使用。*
4. 權限理由（審核會逐項問）：
   - `activeTab`：只在使用者點擊圖示時，讀取目前分頁。
   - `scripting`：把擷取腳本注入目前分頁。
   - `clipboardWrite`：把擷取結果複製到剪貼簿。
   - `debugger`：只在使用者選 Desktop／Mobile／全部尺寸時，暫時模擬視窗寬度，結束即還原。Chrome 不允許 `debugger` 作為選用權限，所以是必要權限，審核時會被特別檢查，請在理由欄寫清楚。
   - 選用主機權限（`optional_host_permissions`）：只有使用者開啟「同時擷取站內連結的頁面」時，才會針對目前網站詢問，用來在背景分頁擷取同站其他頁面。
5. 隱私權政策：把 `PRIVACY.md` 的內容放到一個公開網址，貼在隱私權欄位。
6. 資料使用揭露：全部勾選「不收集」。
7. 第一次送審若不想被問 `debugger`，可先移除 `optional_permissions` 與 popup 裡的模擬流程，之後再加回來。
