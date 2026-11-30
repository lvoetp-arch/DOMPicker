# ROADMAP — 剩餘開發與驗收
基準 v1.5.0 S3A；下一輪 v1.5.1。僅以下三輪，不自動新增大型工程。完成每輪需使用者批准。

## 已有證據／未解決事項
| ID | 現況 | 證據與狀態 |
|---|---|---|
| A01 | 不手動滾動即可取得下方履歷內容 | 使用者確認重新整理後直接分析，S3A 圖片/區塊明顯改善；核心 PASS |
| A02 | 一般照片 | S3A 截圖可見首頁、關於我等圖片；部分 PASS，非全部圖片 |
| A03 | 媒體空白 | 履歷 MiniEats 案例白區、政壇風暴案例灰區；來源種類待定位，OPEN |
| A04 | 滾動動畫 | 使用者播放 Prototype：Hover 有，左右/下方進場消失；OPEN |
| A05 | Variables/Text Styles | 截圖可見 styles；實際變數綁定/同步未驗收，OPEN |
| A06 | Variants 排列與分類 | S2/S2.1 截圖顯示分開、紫線與 Buttons/Cards 標題，結構 PASS |
| A07 | 模板化 | 相似文章與能力卡片仍各自建立 Default/Hover；按鈕多份，OPEN |
| A08 | 文字對比/空白 | 橘綠按鈕部分文字不清，原因待定位，OPEN |
| A09 | 命名/分類 | Buttons / s2-1 等內部 ID、部分純文字誤列按鈕，OPEN |
| A10 | 互動 | Hover 實機確認；各連結、跨尺寸、properties、共用 master 更新仍待實測 |
| A11 | 原始 scroll 恢復及前後一致性 | 合成測試歷史 PASS；真實履歷雙次比對未完成 |

## Round 1 — v1.5.1 / S3B：媒體及動畫擷取
**本次 Codex 唯一授權實作範圍**。先 baseline 檢查，不重構模板引擎。
- R1-01 定位 A03：取得同一履歷新擷取 JSON、原 DOM 媒體清單及 console/匯入 warnings；辨識實際是 video、iframe、圖片或其他。無法訪問時先用 fixtures，標為待實機。
- R1-02 媒體與圖片：video poster/影格、iframe 可合法取得縮圖/來源、圖片 CORS/timeout/budget 診斷；原始 source 與方法、錯誤報告；Figma 可直接使用靜態預覽，未知以可辨識佔位，非靜默灰白。不可宣稱影片播放已還原。
- R1-03 動畫擷取：乾淨頁面初始狀態→滾動取樣→最終狀態，至少左右/下方位移+fade；可取得時保存 duration/delay/easing/trigger，識別 stagger。元件 final tree 保持完整；無證據記未知。此輪只儲存 motion 資料，不承諾 Figma scroll 播放。
- R1-04 報告：每頁每尺寸的成功/失敗/未支援、資源上限、動畫捕獲數與可信狀態；保持舊 JSON 可匯入。新資料可被後續 Builder 讀取。
- 驗收：合成測試有初始 opacity=0 及三方向 translate，最終可見且參數可核對；普通靜態元素不誤判；測試 video/iframe fallback、lazy img/background、CORS/timeout、取消/scroll 恢復；舊 JSON 正常、S1/S2.1 不退化。履歷乾淨 reload 不手動滾動與手動滾到底兩份資料/畫布比較，扣除真正動態資料；A03 可見媒體有預覽或清楚原因；提供 motion JSON 摘要。不能在本機取得的真實素材請使用者提供，不阻塞合成開發但不得判 PASS。
- 交付：完整 ZIP（兩外掛）、改動清單、測試命令/輸出、失敗診斷、實機操作說明、未支援列表。

## Round 2 — v1.6.0 / S3C：設計稿重建
須 Round 1 批准後執行。
- P0 修正 hover 空白/低對比文字，對照來源 computed style 與實機；不要自行改原網站設計。
- P0 Button / Article Card / Feature Card 模板：語意分類、結構樣式內容分離、共用主元件與個別連結；可保留多行標題、摘要、編號、分類、圖片、icon、色彩；支援原生 properties/安全 overrides；不相容回退。
- P0 Auto Layout：依 CSS 證據及實際尺寸推導 Hug/Fill/Fixed、padding/gap、wrap、min/max；絕對定位及裁切不可破壞。跨 mobile/tablet/desktop 共用相容 core；不同 breakpoint 排版可獨立。
- P1 人類可讀命名（如 Button/Primary、Card/Article）、Badge/Tag/Text Link/Icon Button 分類；保留原本可見分類與 variants 間距，不再單純美化畫布。
- 驗收：同一模板六個不同文章在相容條件下共用，保留各自內容、icon、跳轉；按鈕跨寬度共用，修改 master 同步未覆寫屬性；修改長文字/縮窄容器/加刪卡片排版仍合理；不以強制合併數量為 KPI。測變數與文字樣式同步、hover 前後文字可讀、手機及桌面正確跳轉；三網站對照視覺無明顯退化。

## Round 3 — v1.7.0 / S4：互動與動態設計重建
須 Round 2 批准後執行。
- 驗證最新 Figma Design Plugin API 的 trigger/action/transition 契約；以實機小樣本確認可用能力，再寫 builder。
- 依觀測證據支援 Menu/FAQ/Tab/Modal 與錨點，原生可行者使用 variants/overlay/scroll-to；安全操作探索，不點擊有副作用的元素。
- 依 Round 1 motion 資料建初始/最終狀態及原生或近似進場效果；主設計稿可見，獨立 Motion Lab 展示。不支援 viewport-enter/parallax 時明確 data-only 或近似，禁止冒充真正滾動動畫。
- 驗收：使用者實際播放 hover、跨頁跳轉、四類互動；動畫方向/透明度/時間與可觀測原始值相符；近似清楚區別、未支援可查；取消/錯誤不留壞元件；整體可供設計師接手。

## 共通測試矩陣
| 測試來源 | 用途 |
|---|---|
| https://surge-year-71018159.figma.site/ | 已發布 MiniEats；多頁/RWD/卡片/連結。不要誤當最初同學作品集。 |
| https://stalwart-sunburst-5badbc.netlify.app/ | 個人履歷；長頁、lazy/reveal、圖片及媒體、進場動畫 |
| 最初標準 Figma 設計稿（evidence/reference-*.png） | 設計組織及 prototype 呈現參考；原始發布 URL 未提供，不假造 |
| 合成 HTML fixtures | 可控的正負案例：圖片、動畫、不同狀態、佈局、互動、安全與上限 |
| 既有 MiniEats JSON 與 sample*.json | schema 1 回歸、離線算法、匯入兼容 |

每輪記錄 source URL、時間、viewport、版本、選項、是否冷啟動、操作、預期/實際、證據檔及 PASS/FAIL/NOT RUN。截圖只證明呈現，不能代替點擊、屬性與同步測試。若素材或 Figma runtime 不可用，標記 NOT RUN，請使用者實機操作。不得新增無依據的成熟度分數。
