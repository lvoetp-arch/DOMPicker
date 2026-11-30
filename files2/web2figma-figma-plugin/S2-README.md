# Web2Figma Pro v1.4.1 S2

沿用 S1 的 JSON、Chrome extension、變數與文字樣式。僅需重新登錄 Figma plugin manifest。使用新的 Figma Design 檔案匯入同一份 JSON，維持 Components、Hover、Variables、Auto Layout 勾選。

## 本次實作
- Default/Hover 變體明確分開位置，擴大集合邊界；集合移入分類元件庫。
- 分類 Buttons、Cards、Navigation、Form Controls、Links、Other；依寬度分列，避免無限長水平列。
- 全站精確結構比對，排除根節點位置及舊局部元件 ID，保留尺寸、文字、外觀、互動與網址。涉及互動的候選依裝置隔離；包含子互動的父容器不合併。非互動且尺寸完全相同者可跨裝置共享。不同文字、尺寸的近似元件不強制合併。
- 可在符合條件的單文字按鈕／連結上建立 Label 文字屬性。複雜元件、圖示替換、Boolean property 尚未完成。
- 支援安全條件下的巢狀共用元件；hover 父容器的子元件不轉成 Instance，以免狀態修改失敗。

## 驗收
1. 元件庫分類可見，選取任一 Component Set，Default/Hover 不重疊。
2. Prototype 下，檢查兩個變體的 hover 反應；實際播放確認。
3. 找相同的共用元件，修改主元件未被覆寫的屬性，觀察 Instance。
4. 選取單文字按鈕的 Instance，確認 Label 屬性可編輯。
5. 檢查畫面、導航及 S1 色彩綁定未退化。S1/S2 離線測試不等同 Figma 實機驗收。

## 離線測試
在本資料夾：
node tests/s1.test.cjs ../web2figma-surge-year-71018159.figma.site-20261130-104810.json
node tests/s2.test.cjs ../web2figma-surge-year-71018159.figma.site-20261130-104810.json

測試為 JSON 分析、幾何及模擬 API 驗證，未執行真實 Figma API。保留舊版以便回退。若匯入失敗請提供外掛報告、畫布及 Dev console 錯誤。
