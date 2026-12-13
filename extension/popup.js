'use strict';

/* Web2Figma Pro — popup controller
 * - 注入 content.js 並呼叫 window.__W2F_PRO__.capture(options)
 * - Desktop / Mobile / 全部尺寸：以 chrome.debugger 的 Emulation 暫時模擬視窗寬度（debugger 不能是選用權限，所以是必要權限）
 * - 多頁面：在背景分頁依序開啟站內連結並擷取（需要使用者授權該網站的存取）
 * - 複製 / 下載 JSON
 */

const DEVICES = { current: null, desktop: 1440, mobile: 390, all: 'all' };
const BREAKPOINTS = [
  { key: 'mobile', width: 390 },
  { key: 'tablet', width: 768 },
  { key: 'desktop', width: 1440 },
];
const STORE_KEY = 'w2f-pro-options';
const MAX_PAGES = 8;
const PROBE_TIMEOUT_MS = 45000;

const $ = (id) => document.getElementById(id);
const el = {
  host: $('host'),
  optVars: $('optVars'),
  optFx: $('optFx'),
  optPolish: $('optPolish'),
  optOverlays: $('optOverlays'),
  optCart: $('optCart'),
  optPages: $('optPages'),
  device: $('device'),
  statLayers: $('statLayers'),
  statVars: $('statVars'),
  statFx: $('statFx'),
  progress: $('progress'),
  bar: $('bar'),
  status: $('status'),
  btnCopy: $('btnCopy'),
  btnDownload: $('btnDownload'),
  btnCancel: $('btnCancel'),
};

let tab = null;
let busy = false;
let session = null;
let pass = { index: 0, total: 1 };

class EmulationError extends Error {}
const checkCancelled = () => session?.controller.signal.throwIfAborted();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmt = (n) => Number(n || 0).toLocaleString('en-US');

/* ---------- UI helpers ---------- */

function setStatus(text, kind) {
  el.status.textContent = text;
  el.status.className = kind || '';
}

function setProgress(pct, indeterminate) {
  el.progress.classList.toggle('indeterminate', !!indeterminate);
  const v = Math.max(0, Math.min(100, Math.round(pct)));
  el.bar.style.width = indeterminate ? '' : v + '%';
  el.progress.setAttribute('aria-valuenow', String(v));
}

function setStats(s) {
  el.statLayers.textContent = fmt(s.layers);
  el.statVars.textContent = fmt(s.variables);
  el.statFx.textContent = fmt(s.effects);
}

function setBusy(b) {
  busy = b;
  el.btnCopy.disabled = b;
  el.btnDownload.disabled = b;
  el.btnCancel.hidden = !b;
  el.btnCancel.disabled = !b;
}

function readOptions() {
  return {
    variables: el.optVars.checked,
    effects: el.optFx.checked,
    polish: el.optPolish.checked,
    overlays: el.optOverlays.checked,
    cart: el.optOverlays.checked && el.optCart.checked,
    pages: el.optPages.checked,
    device: el.device.value,
  };
}

function persistOptions() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(readOptions())); } catch (e) { /* ignore */ }
}

function restoreOptions() {
  try {
    const o = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    if (!o) return;
    el.optVars.checked = o.variables !== false;
    el.optFx.checked = o.effects !== false;
    el.optPolish.checked = o.polish !== false;
    el.optOverlays.checked = o.overlays === true;
    el.optCart.checked = o.cart === true;
    el.optPages.checked = o.pages === true;
    if (o.device in DEVICES) el.device.value = o.device;
  } catch (e) { /* ignore */ }
}

function friendlyError(e) {
  const m = String((e && e.message) || e || '未知錯誤');
  if (/cannot access|cannot be scripted|extensions gallery|chrome:\/\/|chrome-extension:\/\//i.test(m)) {
    return '這個頁面不允許擴充功能存取（例如 chrome:// 或 Chrome 線上應用程式商店）。請切換到一般網頁再試。';
  }
  if (/file/i.test(m) && /access/i.test(m)) {
    return '要擷取 file:// 頁面，請先在擴充功能詳細資料中開啟「允許存取檔案網址」。';
  }
  return m;
}

/* ---------- capture ---------- */

async function injectAndCapture(tabId, payload) {
  checkCancelled();
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  checkCancelled();
  const active = session;
  if (active) active.tabId = tabId;
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (o) => window.__W2F_PRO__.capture(o),
      args: [{ ...payload, requestId: active?.id }],
    });
    checkCancelled();
    if (res?.result?.cancelled) throw new DOMException('已取消擷取', 'AbortError');
    if (!res || !res.result) throw new Error('頁面沒有回傳資料，請重新整理頁面後再試一次。');
    return res.result;
  } finally {
    if (active) active.tabId = null;
  }
}

async function withEmulation(tabId, fn) {
  const target = { tabId };
  let original;
  try {
    [original] = await chrome.scripting.executeScript({
      target, func: () => ({ x: window.scrollX, y: window.scrollY }),
    });
  } catch (e) { /* The normal capture reports access errors. */ }
  checkCancelled();
  try {
    await chrome.debugger.attach(target, '1.3');
  } catch (e) {
    throw new EmulationError(e && e.message ? e.message : String(e));
  }
  const applyOverride = (width, mobile) => chrome.debugger.sendCommand(target, 'Emulation.setDeviceMetricsOverride', {
    width,
    height: width <= 500 ? 844 : width <= 900 ? 1024 : 900,
    deviceScaleFactor: 1,
    mobile,
  });
  const readWidth = async () => {
    const [r] = await chrome.scripting.executeScript({ target: { tabId }, func: () => window.innerWidth });
    return r && typeof r.result === 'number' ? r.result : -1;
  };
  const setWidth = async (width) => {
    try {
      await applyOverride(width, width <= 500);
      await sleep(900); // 等待版面重排與 RWD 斷點生效
      let got = await readWidth();
      // 沒有 <meta viewport> 的頁面在 mobile 模式會以 980px 排版，改用非 mobile 模式重試
      if (Math.abs(got - width) > 2 && width <= 500) {
        await applyOverride(width, false);
        await sleep(600);
        got = await readWidth();
      }
      if (Math.abs(got - width) > 2) {
        throw new Error('模擬寬度未生效（要求 ' + width + 'px，實際 ' + got + 'px）。請先關閉 DevTools（F12 與裝置工具列）再試一次');
      }
    } catch (e) {
      throw new EmulationError(e && e.message ? e.message : String(e));
    }
  };
  try {
    return await fn(setWidth);
  } finally {
    try { await chrome.debugger.sendCommand(target, 'Emulation.clearDeviceMetricsOverride'); } catch (_) { /* ignore */ }
    try { await chrome.debugger.detach(target); } catch (_) { /* ignore */ }
    if (original?.documentId && original.result) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId, documentIds: [original.documentId] },
          func: o => window.scrollTo({ left: o.x, top: o.y, behavior: 'instant' }),
          args: [original.result],
        });
      } catch (e) { /* The original document may have navigated away. */ }
    }
  }
}

function sumStats(list) {
  const out = {};
  for (const st of list) {
    for (const [k, v] of Object.entries(st)) {
      if (typeof v === 'number') out[k] = (out[k] || 0) + v;
      else if (k === 'components') {
        out.components = out.components || { definitions: 0, instances: 0 };
        out.components.definitions += v.definitions;
        out.components.instances += v.instances;
      }
    }
  }
  return out;
}

/** 把多個斷點的擷取結果合併成一份 JSON：breakpoints[] 各有自己的 tree。 */
function mergeBreakpoints(shots) {
  const desktop = shots[shots.length - 1].r;
  const { captureReport, ...meta } = desktop.meta;
  const fonts = new Map();
  for (const sh of shots) {
    for (const f of sh.r.fonts || []) {
      const cur = fonts.get(f.family) || new Map();
      for (const st of f.styles) cur.set(st.weight + (st.italic ? 'i' : ''), st);
      fonts.set(f.family, cur);
    }
  }
  const merged = {
    meta: Object.assign({}, meta, {
      device: 'all',
      stats: Object.assign({}, desktop.meta.stats, sumStats(shots.map((x) => x.r.meta.stats)), { variables: desktop.meta.stats.variables }),
      warnings: Array.from(new Set([].concat(...shots.map((x) => x.r.meta.warnings || [])))),
    }),
    variables: desktop.variables,
    fonts: Array.from(fonts, ([family, m]) => ({ family, styles: Array.from(m.values()) })),
    breakpoints: shots.map((x) => ({ device: x.bp.key, width: x.bp.width, meta: x.r.meta, tree: x.r.tree, motion: x.r.motion })),
  };
  return merged;
}

async function capture(tabId, opts, canEmulate) {
  const width = DEVICES[opts.device];
  const base = Object.assign({}, opts);
  let note = '';

  if (width && canEmulate && chrome.debugger) {
    try {
      if (width === 'all') {
        const shots = await withEmulation(tabId, async (setWidth) => {
          const out = [];
          for (const bp of BREAKPOINTS) {
            checkCancelled();
            await setWidth(bp.width);
            const r = await injectAndCapture(tabId, Object.assign({}, base, { device: bp.key, deviceWidth: bp.width, pageReused: out.length > 0 }));
            out.push({ bp, r });
            pass.index++;
          }
          return out;
        });
        return { result: mergeBreakpoints(shots), note };
      }
      const result = await withEmulation(tabId, async (setWidth) => {
        await setWidth(width);
        return injectAndCapture(tabId, Object.assign({}, base, { deviceWidth: width }));
      });
      pass.index++;
      return { result, note };
    } catch (e) {
      if (!(e instanceof EmulationError)) throw e;
      note = '無法模擬裝置尺寸（' + e.message + '），已改用目前視窗寬度。';
    }
  } else if (width && !canEmulate) {
    note = '無法使用裝置尺寸模擬，已改用目前視窗寬度。';
  }

  const result = await injectAndCapture(tabId, Object.assign({}, base, { device: 'current', deviceWidth: undefined }));
  if (width) result.meta.deviceFallback = { requested: opts.device, actual: 'current', reason: 'emulation-unavailable' };
  pass.index++;
  return { result, note };
}

/* ---------- multi-page ---------- */

const FILE_EXT = /\.(pdf|zip|rar|png|jpe?g|gif|svg|webp|ico|mp4|mp3|mov|docx?|xlsx?|pptx?)$/i;
const normPage = (u) => {
  try {
    const x = new URL(u);
    const hash = /^#!?\/./.test(x.hash) ? x.hash : ''; // 前端路由的 hash（#/shop）是不同頁面，要保留；「#/」是首頁
    return x.origin + x.pathname.replace(/\/+$/, '') + x.search + hash;
  } catch (e) { return ''; }
};

/** 從擷取結果的連結節點中，找出同網站、尚未擷取的頁面（依出現順序，最多 limit 個）。 */
function collectSameOriginLinks(result, selfUrl, limit) {
  let origin = '';
  try { origin = new URL(selfUrl).origin; } catch (e) { return []; }
  const self = normPage(selfUrl);
  const roots = result.breakpoints ? [result.breakpoints[result.breakpoints.length - 1].tree] : [result.tree];
  const seen = new Set([self]);
  const out = [];
  const walk = (n) => {
    if (out.length >= limit) return;
    if (n.link && n.link.href) {
      const k = normPage(n.link.href);
      let sameOrigin = false;
      try { sameOrigin = new URL(n.link.href).origin === origin; } catch (e) { /* ignore */ }
      if (k && sameOrigin && !seen.has(k) && !FILE_EXT.test(k.split('?')[0])) {
        seen.add(k);
        out.push(n.link.href.split('#')[0]);
      }
    }
    (n.children || []).forEach(walk);
  };
  roots.forEach(walk);
  return out;
}

function waitComplete(tabId, ms) {
  return new Promise((resolve) => {
    let timer = null;
    const signal = session?.controller.signal;
    const done = () => {
      chrome.tabs.onUpdated.removeListener(onUpd);
      signal?.removeEventListener('abort', done);
      clearTimeout(timer);
      resolve();
    };
    const onUpd = (id, info) => { if (id === tabId && info.status === 'complete') done(); };
    chrome.tabs.onUpdated.addListener(onUpd);
    timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
    if (signal?.aborted) done();
    chrome.tabs.get(tabId).then((t) => { if (t && t.status === 'complete') done(); }).catch(() => {});
  });
}

/** 在背景分頁開啟網址、等待載入與前端渲染，擷取後關閉分頁。 */
async function captureUrl(url, opts, canEmulate) {
  const t = await chrome.tabs.create({ url, active: false });
  try {
    await waitComplete(t.id, 25000);
    checkCancelled();
    await sleep(1500);
    return await capture(t.id, opts, canEmulate);
  } finally {
    try { await chrome.tabs.remove(t.id); } catch (e) { /* ignore */ }
  }
}

/** 目前分頁：只讀掃描整份 DOM 的站內連結（包含收在選單裡、看不到的）。 */
async function scanHiddenLinks(tabId) {
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId }, func: () => window.__W2F_PRO__.scanLinks() });
    return Array.isArray(res?.result) ? res.result : [];
  } catch (e) { return []; }
}

/** 探測知道「哪個按鈕通到哪個網址」：寫回第一頁同名的按鈕，匯入 Figma 時就會自動接成頁面跳轉。 */
function annotateProbedLinks(result, probed) {
  const norm = (t) => String(t || '').replace(/\s+/g, ' ').trim();
  const byLabel = new Map();
  for (const p of probed || []) if (p && p.label && p.url && !byLabel.has(norm(p.label))) byLabel.set(norm(p.label), p.url);
  if (!byLabel.size) return 0;
  let n = 0;
  const walk = (node) => {
    if (node.interactive && !node.link) {
      const url = byLabel.get(norm(node.interactive.label));
      if (url) { node.link = { href: url }; n++; }
    }
    (node.children || []).forEach(walk);
  };
  const trees = result.breakpoints ? result.breakpoints.map((b) => b.tree) : [result.tree];
  trees.filter(Boolean).forEach(walk);
  return n;
}

/** 背景分頁的指令不保證會回來（分頁被瀏覽器凍結、頁面跳出對話框等），所以要能逾時、也要能取消。 */
function withDeadline(promise, ms) {
  return new Promise((resolve, reject) => {
    const signal = session?.controller.signal;
    const finish = (fn, value) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => finish(reject, new DOMException('已取消擷取', 'AbortError'));
    const timer = setTimeout(() => finish(reject, new Error(Math.round(ms / 1000) + ' 秒內沒有回應')), ms);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    promise.then((v) => finish(resolve, v), (e) => finish(reject, e));
  });
}

/** 找不到任何連結時：在背景分頁的「副本」裡展開導覽並點擊按鈕探測網址（不碰使用者正在看的分頁）。 */
async function probeSiteRoutes(url) {
  const t = await chrome.tabs.create({ url, active: false });
  try {
    await waitComplete(t.id, 25000);
    checkCancelled();
    await sleep(1500);
    const [res] = await withDeadline((async () => {
      await chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['content.js'] });
      return chrome.scripting.executeScript({ target: { tabId: t.id }, func: () => window.__W2F_PRO__.discoverRoutes() });
    })(), PROBE_TIMEOUT_MS);
    return res?.result || { links: [], notes: [] };
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    return { links: [], notes: ['導覽探索失敗：' + (e && e.message ? e.message : e)] };
  } finally {
    try { await chrome.tabs.remove(t.id); } catch (e) { /* ignore */ }
  }
}

/** 多頁面結果：pages[]，每頁各自帶 tree 或 breakpoints；變數與字體取聯集。 */
function buildSiteResult(pages) {
  const variables = Object.assign({}, ...pages.map((p) => p.result.variables || {}));
  const vals = Object.values(variables);
  const fonts = new Map();
  for (const p of pages) {
    for (const f of p.result.fonts || []) {
      const cur = fonts.get(f.family) || new Map();
      for (const st of f.styles) cur.set(st.weight + (st.italic ? 'i' : ''), st);
      fonts.set(f.family, cur);
    }
  }
  const { captureReport, ...firstMeta } = pages[0].result.meta;
  return {
    meta: Object.assign({}, firstMeta, {
      pages: pages.length,
      stats: Object.assign({}, sumStats(pages.map((p) => p.result.meta.stats)), {
        variables: {
          total: vals.length,
          colors: vals.filter((v) => v.type === 'COLOR').length,
          numbers: vals.filter((v) => v.type === 'FLOAT').length,
          strings: vals.filter((v) => v.type === 'STRING').length,
        },
      }),
      warnings: Array.from(new Set([].concat(...pages.map((p) => p.result.meta.warnings || [])))),
    }),
    variables,
    fonts: Array.from(fonts, ([family, m]) => ({ family, styles: Array.from(m.values()) })),
    pages: pages.map((p) => {
      const r = p.result;
      const out = { url: p.url, title: r.meta.title, meta: r.meta };
      if (r.breakpoints) out.breakpoints = r.breakpoints;
      else { out.tree = r.tree; out.motion = r.motion; }
      return out;
    }),
  };
}

/* ---------- output ---------- */

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0;left:-9999px';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (!ok) throw new Error('無法寫入剪貼簿');
  }
}

function fileName() {
  let host = 'page';
  try { host = new URL(tab.url).hostname.replace(/[^a-z0-9.-]/gi, '_') || 'page'; } catch (e) { /* ignore */ }
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `web2figma-${host}-${stamp}.json`;
}

function download(json, name) {
  const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

const mb = (s) => (s.length / 1048576).toFixed(s.length > 1048576 ? 1 : 2) + ' MB';

/* ---------- main action ---------- */

async function onAction(kind) {
  if (busy || !tab) return;
  const opts = readOptions();
  persistOptions();

  // 站台存取授權必須在使用者點擊後第一時間詢問。
  let pagesGranted = false;
  if (opts.pages) {
    try {
      const origin = new URL(tab.url).origin;
      pagesGranted = await chrome.permissions.request({ origins: [origin + '/*'] });
    } catch (e) { pagesGranted = false; }
  }
  const canEmulate = !!chrome.debugger;

  session = { id: crypto.randomUUID(), controller: new AbortController(), tabId: null };
  setBusy(true);
  el.status.title = '';
  setStatus('開始擷取…');
  setProgress(4, true);

  try {
    if (!/^(https?|file):/i.test(tab.url || '')) throw new Error('cannot access this page');
    const notes = [];
    const failures = [];
    const perPage = DEVICES[opts.device] === 'all' ? BREAKPOINTS.length : 1;
    pass = { index: 0, total: perPage };
    const first = await capture(tab.id, opts, canEmulate);
    if (first.note) notes.push(first.note);
    const pages = [{ url: tab.url, result: first.result }];

    if (opts.pages && !pagesGranted) {
      failures.push({ reason: 'site-permission-not-granted' });
      notes.push('未授權此網站的存取，只擷取了目前這一頁。');
    } else if (opts.pages) {
      let links = collectSameOriginLinks(first.result, tab.url, MAX_PAGES);
      const known = new Set([normPage(tab.url)].concat(links.map(normPage)));
      for (const u of await scanHiddenLinks(tab.id)) {
        if (links.length >= MAX_PAGES) break;
        if (!known.has(normPage(u))) { known.add(normPage(u)); links.push(u); }
      }
      if (!links.length) {
        setStatus('這一頁沒有連結，嘗試從導覽按鈕探索其他頁面（最久約 1 分鐘）…');
        const found = await probeSiteRoutes(tab.url);
        checkCancelled();
        links = (found.links || []).slice(0, MAX_PAGES);
        const wired = annotateProbedLinks(first.result, found.probed);
        if (found.notes && found.notes.length) notes.push(found.notes.join('；') + '。');
        if (wired) notes.push('已把 ' + wired + ' 個按鈕對應到頁面網址，匯入時會自動接成頁面跳轉。');
      }
      const done = first.result.breakpoints ? first.result.breakpoints.length : 1;
      pass.total = done * (1 + links.length);
      for (let i = 0; i < links.length; i++) {
        checkCancelled();
        setStatus('擷取第 ' + (i + 2) + ' / ' + (links.length + 1) + ' 頁…請保持此視窗開啟');
        try {
          const r = await captureUrl(links[i], opts, canEmulate);
          pages.push({ url: links[i], result: r.result });
        } catch (e) {
          checkCancelled();
          const url = new URL(links[i]);
          failures.push({ source: url.origin + url.pathname, device: opts.device, reason: 'page-capture-failed' });
          pass.index += done;
        }
      }
      if (!links.length) notes.push('這一頁沒有找到可擷取的站內連結。');
      if (failures.length) notes.push(failures.length + ' 頁擷取失敗，原因見 JSON。');
    }
    checkCancelled();
    const result = pages.length > 1 ? buildSiteResult(pages) : first.result;
    if (failures.length) result.meta.captureFailures = failures;
    const firstScreens = first.result.breakpoints || [first.result];
    if (firstScreens.some(screen => screen.meta.preparation?.skippedReason === 'open-modal')) {
      notes.push('此檔含已開啟的 Modal 快照，背景頁面未完整預載。');
    }
    const note = notes.join(' ');

    const s = result.meta.stats;
    setStats({ layers: s.layers, variables: s.variables.total, effects: s.effects });
    setProgress(100, false);

    const json = JSON.stringify(result);
    const pageInfo = result.pages ? '（' + result.pages.length + ' 頁）' : '';
    if (kind === 'copy') {
      await copyText(json);
      setStatus('已複製 ' + mb(json) + pageInfo + ' 到剪貼簿' + (note ? '。' + note : ''), note ? '' : 'ok');
    } else {
      const name = fileName();
      download(json, name);
      setStatus('已下載 ' + name + '（' + mb(json) + '）' + pageInfo + (note ? '。' + note : ''), note ? '' : 'ok');
    }
    if (result.meta.warnings && result.meta.warnings.length) {
      el.status.title = result.meta.warnings.join('\n');
    }
  } catch (e) {
    setProgress(0, false);
    const stopped = session?.controller.signal.aborted || e?.name === 'AbortError';
    setStatus(stopped ? '已取消擷取' : friendlyError(e), stopped ? '' : 'error');
  } finally {
    session = null;
    setBusy(false);
  }
}

/* ---------- wiring ---------- */

chrome.runtime.onMessage.addListener((msg) => {
  if (!session || session.controller.signal.aborted || !msg || msg.type !== 'W2F_PROGRESS') return;
  setStats({ layers: msg.layers, variables: msg.variables, effects: msg.effects });
  if (msg.phase === 'prepare') {
    setStatus('自動滾動並等待網頁資源載入…');
  } else if (msg.phase === 'assets') {
    setStatus('正在將圖片內嵌至 JSON…');
  } else if (msg.phase === 'variables') {
    setStatus('掃描 CSS 變數…');
    setProgress(8, true);
  } else if (msg.phase === 'hover') {
    setStatus('擷取 Hover 效果與整理圖層…' + (pass.total > 1 ? '（' + (pass.index + 1) + '/' + pass.total + '）' : ''));
    setProgress(((pass.index + 0.9) / pass.total) * 100, false);
  } else if (msg.phase === 'layers') {
    const ratio = msg.total ? Math.min(1, msg.done / msg.total) : 0;
    const label = pass.total > 1 ? '（' + (pass.index + 1) + '/' + pass.total + '）' : '';
    setStatus('解析圖層 ' + fmt(msg.done) + ' / ' + fmt(msg.total) + label);
    setProgress(((pass.index + (0.1 + ratio * 0.8)) / pass.total) * 100, false);
  }
});

el.btnCancel.addEventListener('click', async () => {
  if (!session) return;
  const { id, tabId, controller } = session;
  controller.abort(new DOMException('已取消擷取', 'AbortError'));
  el.btnCancel.disabled = true;
  setStatus('正在停止並恢復網頁捲動位置…');
  if (tabId == null) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (requestId) => window.__W2F_PRO__?.cancel(requestId),
      args: [id],
    });
  } catch (e) { /* The capture may already have ended or its tab may have navigated. */ }
});
el.btnCopy.addEventListener('click', () => onAction('copy'));
el.btnDownload.addEventListener('click', () => onAction('download'));
[el.optVars, el.optFx, el.optPolish, el.optOverlays, el.optCart, el.optPages, el.device].forEach((n) => n.addEventListener('change', persistOptions));

(async function init() {
  restoreOptions();
  try {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    let host = '';
    try { host = new URL(tab.url).hostname; } catch (e) { /* ignore */ }
    el.host.textContent = host || '此分頁無法擷取';
    if (!/^(https?|file):/i.test(tab.url || '')) {
      setStatus('請在一般網頁（http / https）上使用。', 'error');
    }
  } catch (e) {
    el.host.textContent = '無法讀取分頁';
    setStatus(friendlyError(e), 'error');
  }
})();
