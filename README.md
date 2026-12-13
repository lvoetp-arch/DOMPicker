# DOMPicker

**English** | [繁體中文](README.zh-TW.md)

Turn a web page into an editable, clickable Figma design. It has two parts:

| Part | Folder | What it does |
|---|---|---|
| Chrome extension | `extension/` | Captures the current page as `.json` |
| Figma plugin | `figma-plugin/` | Rebuilds the layers in Figma from that `.json` |

Both are plain JavaScript: **no packages to install and no build step**. Works on the free Figma plan.

> **The interface is in Traditional Chinese.** The tables below show the on-screen labels next to their English meaning.

## Requirements

- Google Chrome 111 or later (other Chromium browsers may work but are untested)
- **Figma desktop app** (the web version cannot load local plugins)

## Installation

### 0. Download

On GitHub choose **Code → Download ZIP** and unzip it to a permanent location, or use `git clone`.

> Do not move or delete the folder afterwards. Chrome and Figma read the files from it directly.

### 1. Chrome extension

1. Type `chrome://extensions` in the address bar.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select the `extension` folder (the one that contains `manifest.json`).
4. Click the puzzle icon next to the address bar and **pin DOMPicker**.

### 2. Figma plugin

1. Open the Figma desktop app and any design file.
2. Menu **Plugins → Development → Import plugin from manifest…**
3. Select `figma-plugin/manifest.json`.
4. Run it from **Plugins → Development → DOMPicker — v1.5.1 Motion Beta**.

Drag in `figma-plugin/sample.json` first. If it imports, the installation works.

### Updating

Download the new version over the old folder, then:

- **Chrome:** click reload on the DOMPicker card in `chrome://extensions`, then reload the page you want to capture.
- **Figma:** close the plugin window and run it again.

## Usage

1. Open the page to capture in Chrome (`chrome://` pages and the Chrome Web Store cannot be captured).
2. Click the DOMPicker icon and choose your options.
3. Press **下載 .json 設計檔** (Download .json) or **一鍵複製設計資料** (Copy to clipboard). **Do not click outside the popup** while capturing: if it closes, the result is lost.
4. In Figma, run the plugin, drop the `.json` in (or use **貼上 JSON**, Paste JSON) and press **匯入到畫布** (Import to canvas).
5. Press Play in Figma to try the interactions.

### Extension options

| Label on screen | Meaning | Default | Notes |
|---|---|---|---|
| 擷取 CSS 變數 | Capture CSS variables | On | Colors, spacing, radii |
| 擷取陰影與毛玻璃特效 | Capture shadows and blur | On | |
| 同時擷取站內連結的頁面 | Also capture linked pages | Off | Up to 8 pages; asks for site access. Leave off for single-URL sites |
| 整理成設計師好接手的檔案 | Clean up for designers | On | Layer names, fewer wrappers, hover, components |
| 自動操作彈出層、分頁與摺疊 | Auto-open overlays, tabs and accordions | Off | **Actually clicks buttons on the page**; never submits forms |
| 模擬加入購物車 | Simulate add to cart | Off | Needs the option above. **Actually adds to the cart**, then removes |
| 選擇視窗裝置尺寸 | Viewport size | Current width | 1440, 390 or all sizes. Close DevTools first |

### Before turning on auto-operation

- Use it only on **your own site or a test environment**, never on a signed-in account with real orders, payments or important data. The extension decides which buttons are unsafe from their text and appearance, and cannot be right on every site.
- Cart simulation runs only if the cart starts empty, and never presses checkout. If something unexpected happens it stops with a warning; reload the page and check the cart.

## What it can and cannot do

| Can | Cannot |
|---|---|
| Text, layers, images, shadows, gradients, pseudo-element decoration | Type text, submit forms, sign in |
| Flexbox and regular CSS Grid as Auto Layout | Place real orders, take payments, track stock |
| Click-through menus, popups, tabs, accordions, in-page scrolling | Accumulate cart items, change quantities |
| Product detail and single-item cart screens | Guarantee a pixel-identical copy of the page |

Other limitations:

- Containers converted from Grid grow with their content, but the sections below do not move; child widths are fixed.
- Sites that change pages with JavaScript buttons have no destination URL; set those links by hand in the plugin's **連線** (Links) tab.
- Cross-origin stylesheets or images may be unreadable; they are listed in the warnings.
- At most 30,000 layers per page.

## Status

- Work in progress. The extension reads `1.5.1 S3B fix 11`; the plugin reads `v1.5.1 Motion Beta`.
- The Grid position check (the plugin falls back when Figma places items differently) has passed simulated tests only and **has not been confirmed in Figma**.
- The interactive capture features were verified mainly on one test site; other sites may miss items or shift layout.

## Development and tests

Tests need Node.js 22 or later. The extension page tests also need a local Chrome or Edge (override with the `W2F_BROWSER` environment variable).

Extension:

```powershell
Get-ChildItem extension/tests/*.cjs | ForEach-Object { node $_.FullName }
```

Figma plugin (simulated environment; it does not reproduce Figma's layout engine):

```powershell
Get-ChildItem figma-plugin/tests/*.cjs | ForEach-Object { node $_.FullName }
```

File format: [docs/json-format.md](docs/json-format.md) (Chinese). Release notes: [CHANGELOG.md](CHANGELOG.md) (Chinese).

## Privacy

Captured data stays on your computer. See [PRIVACY.md](PRIVACY.md).

The exported `.json` contains the text and images visible on the page. If you capture while signed in it may include personal data, so check it before sharing.
