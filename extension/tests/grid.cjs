// CSS Grid → Auto Layout 擷取測試。只需要 Node 22+ 與本機的 Chrome 或 Edge，不需安裝套件。
// 用法：node files/web2figma-pro/tests/grid.cjs   （可用環境變數 W2F_BROWSER 指定瀏覽器執行檔）
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const assert = require('assert');

const exe = [process.env.W2F_BROWSER,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && fs.existsSync(p));

const box = (name, style = '') => `<div style="background:#ddd;height:80px;${style}">${name}</div>`;
const html = `<!DOCTYPE html><meta charset="utf-8"><style>
body{margin:0;font:16px/20px Arial}section{display:grid;width:600px;margin:10px;background:#f4f4f4;position:relative}
</style><body>
<section id="cards" style="grid-template-columns:repeat(3,1fr);gap:20px;padding:10px">${box('卡1')}${box('卡2')}${box('卡3')}<span style="position:absolute;right:0;top:0;width:30px;height:20px;background:red">徽</span></section>
<section id="wrap" style="grid-template-columns:repeat(2,1fr);column-gap:16px;row-gap:12px">${box('甲')}${box('乙')}${box('丙')}${box('丁')}${box('戊')}</section>
<section id="stack" style="gap:8px">${box('上')}${box('下')}</section>
<section id="row" style="grid-template-columns:100px 300px;column-gap:30px;align-items:center">${box('窄', 'height:40px')}${box('寬')}</section>
<section id="uneven" style="grid-template-columns:repeat(3,1fr)">${box('歪1', 'height:30px;margin-top:40px')}${box('歪2')}${box('歪3', 'height:50px;align-self:end')}</section>
<section id="areas" style="grid-template-columns:1fr 1fr">${box('後', 'grid-column:2;grid-row:1')}${box('前', 'grid-column:1;grid-row:1')}</section>
<section id="solo">${box('獨')}</section>`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 依 Figma Auto Layout 的規則重排，回傳每個子層位置
function layout(n) {
  const al = n.autoLayout, p = al.padding, flow = n.children.filter((c) => c.layoutPositioning !== 'ABSOLUTE');
  if (al.mode === 'VERTICAL') {
    let y = p.top;
    return flow.map((c) => {
      const x = al.counterAxisAlign === 'CENTER' ? p.left + (n.width - p.left - p.right - c.width) / 2 : p.left;
      const at = [x, y]; y += c.height + al.itemSpacing; return at;
    });
  }
  const rows = [[]]; let x = p.left;
  for (const c of flow) {
    if (al.wrap && rows[rows.length - 1].length && x + c.width > n.width - p.right + 0.01) { rows.push([]); x = p.left; }
    rows[rows.length - 1].push({ c, x }); x += c.width + al.itemSpacing;
  }
  let y = p.top; const out = [];
  for (const row of rows) {
    const h = al.wrap ? Math.max(...row.map((r) => r.c.height)) : n.height - p.top - p.bottom;
    for (const r of row) {
      const dy = al.counterAxisAlign === 'CENTER' ? (h - r.c.height) / 2 : al.counterAxisAlign === 'MAX' ? h - r.c.height : 0;
      out.push([r.x, y + dy]);
    }
    y += h + (al.counterAxisSpacing || 0);
  }
  return out;
}

(async () => {
  assert(exe, '找不到 Chrome／Edge，請用 W2F_BROWSER 指定');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2f-grid-'));
  fs.writeFileSync(path.join(dir, 'page.html'), html);
  const proc = spawn(exe, ['--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + path.join(dir, 'profile'), '--no-first-run', 'about:blank']);
  try {
    let port;
    for (let i = 0; i < 80 && !port; i++) {
      try { port = fs.readFileSync(path.join(dir, 'profile', 'DevToolsActivePort'), 'utf8').split('\n')[0]; } catch (e) { await sleep(250); }
    }
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const ws = new WebSocket(list.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await new Promise((r) => ws.addEventListener('open', r));
    let id = 0; const pending = new Map();
    ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); if (pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } });
    const send = (method, params = {}) => new Promise((res) => { pending.set(++id, (d) => res(d.result)); ws.send(JSON.stringify({ id, method, params })); });
    const run = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    };
    await send('Page.enable');
    await send('Page.navigate', { url: 'file:///' + path.join(dir, 'page.html').replace(/\\/g, '/') }); await sleep(700);
    await run(fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8'));
    const data = await run('window.__W2F_PRO__.capture({})');
    ws.close();

    const walk = (n, fn) => { fn(n); (n.children || []).forEach((c) => walk(c, fn)); };
    const grids = [];
    walk(data.tree, (n) => { if (n.grid) grids.push(n); });
    const first = (n) => { let t = ''; walk(n, (c) => { if (!t && c.type === 'TEXT') t = c.text.characters; }); return t; };
    const of = (t) => grids.find((g) => first(g) === t);

    for (const [key, mode, wrap] of [['卡1', 'HORIZONTAL', true], ['甲', 'HORIZONTAL', true], ['上', 'VERTICAL', false], ['窄', 'HORIZONTAL', false]]) {
      const g = of(key);
      assert(g && g.autoLayout, '應轉成自動排版：' + key);
      assert.strictEqual(g.autoLayout.mode, mode, key);
      assert.strictEqual(!!g.autoLayout.wrap, wrap, key + ' wrap');
      const flow = g.children.filter((c) => c.layoutPositioning !== 'ABSOLUTE');
      layout(g).forEach(([x, y], i) => assert(Math.abs(x - flow[i].x) <= 1 && Math.abs(y - flow[i].y) <= 1,
        `${key} 第 ${i} 個位置跑掉 ${x},${y} ≠ ${flow[i].x},${flow[i].y}`));
    }
    assert(of('卡1').children.some((c) => c.layoutPositioning === 'ABSOLUTE' && first(c) === '徽'), '絕對定位的角標不參與排列');
    assert.strictEqual(of('卡1').autoLayout.hugCross, true, '可換行的卡片列高度要能自動增加');
    assert.strictEqual(of('上').autoLayout.hugMain, true, '單欄清單高度要能自動增加');
    for (const key of ['歪1', '後', '獨']) {
      const g = grids.find((n) => first(n) === key);
      assert(g && !g.autoLayout, '不整齊、順序與畫面不同或只有一項時維持固定位置：' + key);
    }
    console.log('PASS grid: equal columns, wrapped rows, single column, uneven widths row, absolute child excluded; irregular grids left alone');
  } finally {
    proc.kill();
    await sleep(500);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* 瀏覽器仍鎖住暫存檔時略過 */ }
  }
})().catch((e) => { console.error('FAIL', e.message); process.exitCode = 1; });
