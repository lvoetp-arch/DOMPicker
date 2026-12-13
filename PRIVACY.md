# DOMPicker 隱私權政策

最後更新：2026-12-13

DOMPicker 沒有自己的伺服器，不收集使用者資料，也沒有分析或追蹤工具。

## 處理哪些資料

在你按下「複製」或「下載」後，擴充功能讀取目前分頁的結構、樣式、文字與圖片，結果只會複製到剪貼簿，或下載成 `.json` 檔。

## 會發出的網路請求

- 擷取時，擴充功能可能向網頁原本引用的網址重新讀取樣式表與圖片。
- 開啟「同時擷取站內連結的頁面」時，會在背景分頁開啟同一網站的其他頁面。這些頁面使用你瀏覽器現有的登入狀態。
- Figma 外掛在你按下匯入時，向原網站或其圖片伺服器下載圖片。

## 會操作網頁的選項

以下選項預設關閉：

- **自動操作彈出層、分頁與摺疊：** 實際點擊網頁上的按鈕。
- **模擬加入購物車：** 實際加入商品再移除。網站可能因此記錄這些操作。

## 本機儲存

以 `localStorage` 記住你勾選的選項。

## 權限用途

| 權限 | 用途 |
|---|---|
| `activeTab` | 點擊圖示時存取目前分頁 |
| `scripting` | 在分頁執行擷取腳本 |
| `clipboardWrite` | 寫入剪貼簿 |
| `debugger` | 選擇指定裝置尺寸時暫時模擬視窗寬度，結束即拆除 |
| 選用主機權限 | 開啟多頁擷取時，針對目前網站詢問 |

## 聯絡方式

請在本專案的 GitHub Issues 提出。

---

# DOMPicker Privacy Policy (English)

Last updated: 2026-12-13

DOMPicker has no server of its own. It collects no user data and contains no analytics or tracking.

**Data processed.** When you press Copy or Download, the extension reads the current tab's structure, styles, text and images. The result goes only to your clipboard or to a `.json` file on your computer.

**Network requests.** During capture the extension may re-fetch stylesheets and images from the addresses the page already uses. With multi-page capture on, it opens other pages of the same site in background tabs, using your browser's existing sign-in. The Figma plugin downloads images from the original hosts when you press Import.

**Options that operate the page** (off by default): *Auto-open overlays, tabs and accordions* clicks buttons on the page. *Simulate add to cart* adds products and then removes them. The website may record these actions.

**Local storage.** Your selected options are kept in `localStorage`.

**Permissions.** `activeTab` (access the current tab when you click the icon), `scripting` (run the capture script), `clipboardWrite` (copy the result), `debugger` (temporarily emulate a viewport width when you pick a device size), optional host permissions (asked per site for multi-page capture).

**Contact.** Please open a GitHub Issue in this repository.
