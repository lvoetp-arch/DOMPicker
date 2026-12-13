# JSON 格式（schema 1）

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
| `grid` | `display: grid` 的欄列定義。能用 Auto Layout 算出相同位置時，另外輸出 `autoLayout`（含 `fromGrid`、`hugCross`、`hugMain`） |
| `text` | `characters, fontFamily, fontSize, fontWeight, fontStyle, lineHeight, letterSpacing, textAlign, textDecoration, textCase, textAutoResize` |
| `svg` | `<svg>` 的 `outerHTML`（補上 `xmlns`、寬高，外部 `<use>` 目標與 `currentColor` 已內嵌） |
| `image` | `src`（絕對網址）、`alt`、`naturalWidth/Height` |

父節點沒有 `autoLayout` 時，子節點直接用 `x, y` 定位；有 `autoLayout` 時，只有 `layoutPositioning: "ABSOLUTE"` 的子節點才使用 `x, y`。

開啟「自動操作彈出層、分頁與摺疊」時另有：

| 欄位 | 說明 |
|---|---|
| `modalBackdrop` + `modal: { id }` | 根節點下的遮罩與彈出層 |
| `opens: { modal }` / `closes` | 開啟與關閉彈出層的節點 |
| `states: { kind, count, start }`、`viewState`、`stateTo` | 分頁或摺疊的各狀態與控制項 |
| `scrollTo` / `scrollAnchor` | 站內捲動按鈕與目標區塊 |

各畫面的 `meta.captureReport` 保留媒體、資源及動畫摘要。`motion[]` 為獨立畫面的動畫觀測資料。安裝與使用說明見根目錄的 README.md。
