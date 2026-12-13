# DOMPicker

[English](README.md) | **繁體中文**

把網頁轉成可編輯、可點擊展示的 Figma 設計稿。分成兩個部分：

| 部分 | 資料夾 | 作用 |
|---|---|---|
| Chrome 擴充功能 | `extension/` | 擷取目前網頁，輸出 `.json` |
| Figma 外掛 | `figma-plugin/` | 讀取 `.json`，在 Figma 重建圖層 |

兩者都是原生 JavaScript，**不需要安裝套件，也不需要打包**。Figma 免費方案可以使用。

## 需要的環境

- Google Chrome 111 以上（Edge 等 Chromium 瀏覽器理論上可用，未測試）
- **Figma 桌面版**（網頁版無法載入本機外掛）

## 安裝

### 0. 下載

在 GitHub 頁面按 **Code → Download ZIP**，解壓縮到固定位置；或使用 `git clone`。

> 安裝後不要搬移或刪除這個資料夾，Chrome 和 Figma 都是直接讀取裡面的檔案。

### 1. Chrome 擴充功能

1. 網址列輸入 `chrome://extensions`。
2. 打開右上角的「**開發人員模式**」。
3. 按「**載入未封裝項目**」，選擇 `extension` 資料夾（裡面要直接看得到 `manifest.json`）。
4. 按網址列右邊的拼圖圖示，把 **DOMPicker 釘選**起來。不釘選容易找不到。

### 2. Figma 外掛

1. 開啟 Figma 桌面版，進入任一設計檔。
2. 選單 **Plugins → Development → Import plugin from manifest…**
3. 選擇 `figma-plugin/manifest.json`。
4. 之後從 **Plugins → Development → DOMPicker — v1.5.1 Motion Beta** 執行。

先拖入 `figma-plugin/sample.json`，能匯入就代表安裝成功。

### 更新版本

下載新版並覆蓋原資料夾後：

- **Chrome：** 在 `chrome://extensions` 按 DOMPicker 卡片上的重新載入，再重新整理要擷取的網頁。
- **Figma：** 關掉外掛視窗再重新執行。

## 使用方式

1. 在 Chrome 開啟要擷取的網頁（`chrome://` 頁面與 Chrome 線上應用程式商店無法擷取）。
2. 點 DOMPicker 圖示，選好選項。
3. 按「**下載 .json 設計檔**」或「**一鍵複製設計資料**」。擷取期間**不要點視窗外面**，彈出視窗關閉會讓結果遺失。
4. 在 Figma 執行外掛，拖入 `.json`（或用「貼上 JSON」），按「**匯入到畫布**」。
5. 按 Figma 右上角的播放鈕試互動。

### 擴充功能選項

| 選項 | 預設 | 說明 |
|---|---|---|
| 擷取 CSS 變數 | 開 | 顏色、間距、圓角等 |
| 擷取陰影與毛玻璃特效 | 開 | |
| 同時擷取站內連結的頁面 | 關 | 最多 8 頁，需授權該網站。只有一個網址的網站請保持關閉 |
| 整理成設計師好接手的檔案 | 開 | 圖層命名、合併空殼容器、Hover、Component |
| 自動操作彈出層、分頁與摺疊 | 關 | **會實際點擊網頁上的按鈕**，不送出表單 |
| 模擬加入購物車 | 關 | 需同時開啟上一項。**會實際按加入購物車**，擷取後移除 |
| 選擇視窗裝置尺寸 | 目前寬度 | 也可選 1440、390 或全部尺寸。擷取前請關閉 DevTools |

### 開啟「自動操作」前請注意

- 只在**自己的網站或測試環境**開啟，不要用在有真實訂單、付款或重要資料的已登入帳號上。外掛靠文字和外觀判斷哪些按鈕不能按，無法保證每個網站都判斷正確。
- 購物車模擬只在開始時購物車是空的才執行，不會按結帳。和預期不符時會停止並顯示警告，請重新整理網頁確認購物車。

## 可以做到與做不到

| 可以 | 做不到 |
|---|---|
| 文字、圖層、圖片、陰影、漸層、偽元素裝飾 | 輸入文字、送出表單、登入 |
| Flexbox 與整齊的 CSS Grid 轉 Auto Layout | 真正下單、付款、庫存 |
| 選單、彈出視窗、分頁、摺疊、站內捲動的點擊切換 | 購物車多件累加、數量加減 |
| 商品詳情與單件購物車畫面 | 保證和原網頁完全一致 |

其他限制：

- Grid 轉出的容器會隨內容長高，但下方區塊不會跟著移動；子層寬度固定。
- 以 JavaScript 按鈕換頁的網站沒有目的地網址，需在外掛的「連線」分頁手動指定。
- 跨網域的樣式表或圖片可能讀不到，會列在警告裡。
- 單頁最多 30,000 個圖層。

## 目前狀態

- 開發中版本。擴充功能標示 `1.5.1 S3B fix 11`，Figma 外掛標示 `v1.5.1 Motion Beta`。
- Grid 位置核對（匯入後發現位置不符就退回）只通過模擬測試，**尚未在 Figma 實機確認**。
- 新增的互動擷取功能主要用單一測試網站驗證，其他網站可能漏抓或跑版。

## 開發與測試

測試需要 Node.js 22 以上；擴充功能的頁面測試另需本機安裝 Chrome 或 Edge（可用環境變數 `W2F_BROWSER` 指定）。

擴充功能：

```powershell
Get-ChildItem extension/tests/*.cjs | ForEach-Object { node $_.FullName }
```

Figma 外掛（模擬環境，不能代表 Figma 實際排版）：

```powershell
Get-ChildItem figma-plugin/tests/*.cjs | ForEach-Object { node $_.FullName }
```

匯出檔格式見 [docs/json-format.md](docs/json-format.md)。版本紀錄見 [CHANGELOG.md](CHANGELOG.md)。

## 隱私

擷取資料只留在你的電腦。詳見 [PRIVACY.md](PRIVACY.md)。

匯出的 `.json` 包含網頁上看得到的文字與圖片，若是在登入狀態下擷取，可能含有個人資料，分享前請先檢查。
