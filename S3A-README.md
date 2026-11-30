# v1.5.0 S3A — 擷取完整性優先
由 S2.1 延伸。Chrome 擴充功能版本 1.5.0；Figma 外掛 S3A 保留 S2.1 重建邏輯，僅改善共用元件命名。

## 安裝
chrome://extensions → 開發人員模式 → 載入未封裝項目 → files/web2figma-pro（先停用舊版）。重新整理測試網頁。Figma Development → Import plugin from manifest → files2/web2figma-figma-plugin/manifest.json。
重新擷取 JSON，不使用舊檔。維持擷取視窗開啟。

## 變更
每次擷取（含各斷點）先有限度分段滾動、等待圖片與字體、回頂部、檢查高度與節點數穩定；finally 恢復原始捲動位置。每次明確操作重新擷取，不沿用舊快取。可存取圖片內嵌 data URL，部分格式轉 PNG；同網址一次下載。JSON meta.preparation、meta.assets、meta.warnings 記錄結果。無法內嵌者保留網址供 Figma 重試。

## 限制
頁面預處理不保證所有動畫狀態（反覆隱藏、內部滾動容器、虛擬列表、無限滾動等）。圖片可能受 CORS、登入、尺寸、逾時限制；SVG 背景仍未支援。跨域專用下載代理尚未實作。內嵌圖片會增加 JSON 大小；每次擷取有 18 MB 的新增唯一圖片資料預算，重複引用會增加序列化大小。S3B 元件模板化與完整 Auto Layout 改造未交付。S1/S2.1 實機功能仍待驗證。

## 實機驗收
履歷頁重新整理後不手動滾動即匯出；另重新整理、手動滾到底後匯出。比較兩份 JSON 與 Figma 匯入結果，檢查缺圖、缺字、原始滾動位置及 meta.preparation/assets/warnings。再用 MiniEats 確認原有畫面與互動無退化。

## 測試
JS syntax PASS；S1/S2.1 現有離線測試 PASS；Chromium synthetic test PASS（用 blob 圖片模擬 IMG 與 CSS 背景，IntersectionObserver 觸發、回復 scroll）。本環境網路導航被管理限制阻擋；真實網站與 Figma Desktop 未執行。測試腳本 files/web2figma-pro/tests/s3-browser.py。
