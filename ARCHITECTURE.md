# ARCHITECTURE — 現況與演進契約
基準：隨包原始碼 v1.5.0 S3A。以下現況來自實際檔案檢視；未實作方案明確標示為目標。

## 現況目錄與入口
| 路徑（相對本根目錄） | 責任 |
|---|---|
| files/web2figma-pro/manifest.json | MV3，Chrome >=111，版本 1.5.0；activeTab、scripting、clipboardWrite、debugger；HTTP(S) optional host permissions |
| files/web2figma-pro/popup.html / popup.js | UI、injectAndCapture、withEmulation、mergeBreakpoints、captureUrl、buildSiteResult、下載 JSON；多尺寸與站內頁面協調 |
| files/web2figma-pro/content.js | DOM/CSS 擷取、圖層、hover、命名、簡化、元件標記、預載與圖片內嵌；入口 window.__W2F_PRO__.capture(options) |
| files2/web2figma-figma-plugin/manifest.json | Figma Design、dynamic-page、code.js / ui.html；目前允許圖片網域 *；開發 ID 為 placeholder，發布前另行確認 |
| files2/web2figma-figma-plugin/ui.html | JSON 匯入、選項、進度、統計與連線介面 |
| files2/web2figma-figma-plugin/code.js | screensOf、runImport、prepareTokens、createVariables、loadImage、buildNode、planComponents、makeComponent、applyOverrides、buildInstance、resolveLinks 等 |
| files2/web2figma-surge-year-71018159.figma.site-20261130-104810.json | 歷史 MiniEats 5 頁／15 screens／2562 nodes 基準；非 S3A 新擷取資料 |
| 各外掛 tests/、S1-README.md、S2-README.md、S21-README.md、根 S3A-README.md | 歷史實作、限制、測試與安裝依據 |

## 現有資料流
Chrome popup 注入 content.js → capture → preparePage → visit DOM → captureHover/simplify/renameAll/markComponents → stripPrivate → embedAssets → JSON → popup 合併單頁/多尺寸/多頁 → Figma screensOf → 預掃描字體/圖片/變數 → planComponents → buildNode/Instances/Variants → resolveLinks → 統計。

### schema 1（相容契約）
- 單頁：{meta, variables, fonts, tree}。
- 多尺寸：{meta, variables, fonts, breakpoints:[{device,width,meta,tree}]}。
- 多頁：{meta, variables, fonts, pages:[{url,title,meta,tree 或 breakpoints}]}。
- tree 節點含 id/type/name/tag/x/y/width/height/children，依類型另有 text/fills/strokes/effects/autoLayout/link/interactive/hover/component 等；請以實際 JSON 與程式確認可選欄位。hover.changes 使用節點 ID 指向修改目標。
- ID 可能跨 screen 重複；任何新增狀態關聯使用 screen scope + 穩定來源鍵，不以單一全站 id 查找。DOM 節點與簡化後輸出節點須可追蹤。
- meta.preparation 記錄 steps/reachedBottom/stable/pendingImages；meta.assets 記錄 unique/embedded/failed/bytes；meta.warnings 為警告。多尺寸及多頁報告應保留各 screen 資料，不可只看頂層複製的 meta。
- 舊 schema 1 必須仍可匯入；新增欄位採 optional，若將來改 schema 須提供明確 migration、版本檢查及 fixtures。不得讓舊 JSON 虛構動畫資料。

## 已知實作細節與風險
- preparePage：18 秒／60 步上限，分段滾動、等待圖片字體、回頂端與高度/節點數穩定檢查；capture finally 恢復 scrollX/Y。只證實一次性 reveal，不保證反覆隱藏、巢狀 scroll、虛擬列表或無限滾動。原始動畫起點目前未保存。
- embedAssets：掃描 fills 及 image.src；fetch credentials omit；每資源 3.5 秒、8 MB，整體約20秒／18 MB data URL 預算；部分格式轉 PNG，失敗保留原 URL。重複下載去重但 JSON 重複引用仍膨脹；跨域專用代理未有、SVG 背景未完成。檢查 hover 資源也是否被覆蓋；不可把 fetch 成功等同 Figma 可用。
- S1：精確 RGBA primitive tokens、數值與文字樣式；未推測品牌語意，未完成 gradient stops/SVG 色彩/Effect Styles。多次匯入會建新 collection；實機綁定同步未驗收。
- S2.1：categoryOf、componentSignature、planComponents 依結構/樣式等保守比對；有 nestedLink 的父元件不進全站共用計畫；flexibleButton 僅部分單行置中按鈕，inferButtonSizing 有限。多文字 properties 已有初步邏輯但不同多行文字、SVG、fill 等仍限制共用。不能把候選組數當實際主元件數。部分名稱仍為內部 ID；畫布分類與 variants 分開已由截圖確認。
- Prototype：resolveLinks 與手動補線主要處理 URL；hover 有實機播放證據；其他互動正確性未全面測試。獨立實例跳轉不得因共用而改錯。

## 目標擴充（尚未實作；先 spike 驗證）
### Media Capture
建議 optional node.media 或 screen-level asset manifest，包含 kind、source URL（必要時遮蔽 query/token）、poster/frame、capture method、status、reason；圖片引用與來源分離。優先 video poster→可合法取得的影格→可用縮圖→明確佔位。iframe 同源可讀、跨源受限則保留網址與縮圖或標示。禁止繞過 CORS/登入；必要時以使用者明確授權的 extension host 權限驗證下載路徑。Canvas/WebGL 為可選靜態 fallback，非可編輯承諾。
### Animation Capture
在 preparePage 滾動前拍初始狀態，滾動中觀察候選節點，結束後記錄最終狀態；CSS transition/keyframes、Web Animations API（可取得時）、computed transform/opacity 與 bounding geometry、時間序列；不能將普通 scroll 位移誤當 transform。維持有界取樣，使用來源鍵連結到 final tree，記錄觀測/推導/未知及觸發證據。建議 optional screen.motion[]，包含 targetKey、initial/final、observedSamples（必要才留）、trigger、duration/delay/easing（未知 null）、confidence、supportLevel、reason。不可任意補值或從最終狀態虛構起點；需乾淨 reload fixture 比較。若動畫已播放且無法復原，回報缺證據。
### Template Engine
先分結構、樣式、內容槽、layout constraints、互動語意；候選 → 相容檢查 → master/variants → instance overrides → 原始內容/尺寸/互動回驗 → 不相容回退。Button 與 Card 先做，不全站強制模板化。多行文字/圖片/圖示/色彩差異用原生屬性或受驗證的 override；不能安全處理則獨立。Prototype 目的地屬 screen/instance，不因 master 合併污染；先實機證明 API 可支援。
### Motion Builder
L1 native exact（有原生 trigger 與狀態證據）；L2 approximation（如獨立示範 frame 的 Smart Animate/After Delay，清楚告知觸發不同）；L3 data-only（原始狀態與參數、原因）。主設計稿使用可見最終狀態。不得稱 L2/L3 為真正 scroll reveal；官方 API 支援須於開發時驗證。
