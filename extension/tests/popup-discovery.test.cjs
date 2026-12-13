// S3B fix4 — multi-page flow: hidden-link scan, background-tab probing when the page has no links, single-page fallback.
// Chrome API mock; NOT a real browser run (the page-side logic is covered by s3b-discover.py in Chromium).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function makeEnv({ scan, probe, onHang }) {
  const controls = new Map();
  const control = (id) => {
    if (!controls.has(id)) controls.set(id, { checked: false, value: 'current', style: {}, classList: { toggle() {} }, setAttribute() {}, addEventListener(n, cb) { this[n] = cb; } });
    return controls.get(id);
  };
  control('optPages').checked = true;
  control('device').value = 'current';
  const home = { id: 31, url: 'https://fixture.test/' };
  const created = [], removed = [], captured = [], listeners = [];
  let exported = null;
  const tabs = new Map([[home.id, { id: home.id, url: home.url, status: 'complete' }]]);
  let nextId = 100;
  const chrome = {
    tabs: {
      query: async () => [home],
      async create({ url, active }) { const t = { id: nextId++, url, status: 'complete', active }; tabs.set(t.id, t); created.push({ url, active }); return t; },
      async get(id) { return tabs.get(id); },
      async remove(id) { removed.push(id); tabs.delete(id); },
      onUpdated: { addListener(fn) { listeners.push(fn); }, removeListener() {} },
    },
    runtime: { onMessage: { addListener() {} } },
    permissions: { request: async () => true },
    scripting: {
      async executeScript(request) {
        if (request.files) return [];
        const src = String(request.func || '');
        if (src.includes('scanLinks')) return [{ result: scan }];
        if (src.includes('discoverRoutes')) { if (probe === 'hang') { onHang?.(control); return new Promise(() => {}); } return [{ result: probe }]; }
        if (src.includes('innerWidth')) return [{ result: 1200 }];
        if (src.includes('scrollX')) return [{ documentId: 'doc', result: { x: 0, y: 0 } }];
        if (request.args && request.args[0] && request.args[0].requestId !== undefined) {
          captured.push(request.target.tabId);
          return [{ result: { meta: { schema: 1, version: '1.5.1', device: 'current', url: tabs.get(request.target.tabId).url, title: 'T' + request.target.tabId, viewport: { width: 1200 }, stats: { variables: { total: 0 }, layers: 1 }, captureReport: {} }, motion: [], tree: { id: 'root', type: 'FRAME', children: [{ id: 'b1', interactive: { label: '商品' } }, { id: 'b2', interactive: { label: '訂閱' } }, { id: 'b3', interactive: { label: '關於 ' }, link: { href: 'https://fixture.test/' } }] } } }];
        }
        return [];
      },
    },
  };
  const document = { getElementById: control, body: { appendChild() {} }, createElement() { return { click() {}, remove() {} }; } };
  const testUrl = class extends URL { static createObjectURL(blob) { exported = blob; return 'blob:x'; } static revokeObjectURL() {} };
  const sandbox = vm.createContext({ document, chrome, Blob, URL: testUrl, AbortController, DOMException, crypto, setTimeout: (fn) => setTimeout(fn, 0), clearTimeout, localStorage: { getItem() { return null; }, setItem() {} } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../popup.js'), 'utf8') + '\nglobalThis.api = {onAction};', sandbox);
  return { sandbox, control, created, removed, captured, home, getExported: () => exported };
}

async function run(opts) {
  const env = makeEnv(opts);
  await new Promise((r) => setImmediate(r));
  await env.sandbox.api.onAction('download');
  const blob = env.getExported();
  assert.ok(blob, env.control('status').textContent);
  const result = JSON.parse(await blob.text());
  return { env, result, status: env.control('status').textContent };
}

(async () => {
  // 1) hidden links exist: used directly, no background probing tab
  let { env, result } = await run({ scan: ['https://fixture.test/shop', 'https://fixture.test/about'], probe: { links: ['https://fixture.test/should-not-be-used'] } });
  assert.equal(result.meta.pages, 3);
  assert.deepEqual(result.pages.map((p) => p.url), ['https://fixture.test/', 'https://fixture.test/shop', 'https://fixture.test/about']);
  assert.equal(env.created.filter((c) => c.url === env.home.url).length, 0, 'no probing copy of the home page');
  assert.equal(JSON.stringify(env.created.map((c) => c.active)), JSON.stringify([false, false]), 'extra pages open in background tabs');

  // 2) no links at all: probe in a background copy, then capture what it found
  ({ env, result } = await run({ scan: [], probe: { links: ['https://fixture.test/products', 'https://fixture.test/about'], notes: ['點擊導覽按鈕找到 2 個站內頁面'] } }));
  assert.equal(result.meta.pages, 3);
  assert.deepEqual(result.pages.map((p) => p.url), ['https://fixture.test/', 'https://fixture.test/products', 'https://fixture.test/about']);
  assert.equal(env.created[0].url, env.home.url, 'probing happens in a copy of the page');
  assert.equal(env.created[0].active, false);
  assert.ok(env.removed.length >= 3, 'every background tab is closed again');

  // buttons that the probe saw navigating get their URL written back (and nothing else is touched)
  ({ env, result } = await run({ scan: [], probe: { links: ['https://fixture.test/shop', 'https://fixture.test/about'],
    probed: [{ label: '商品', url: 'https://fixture.test/shop' }, { label: '關於', url: 'https://fixture.test/about' }] } }));
  const kids = result.pages[0].tree.children;
  assert.equal(kids[0].link.href, 'https://fixture.test/shop', 'button with a probed label is linked');
  assert.equal(kids[1].link, undefined, 'unprobed button untouched');
  assert.equal(kids[2].link.href, 'https://fixture.test/', 'existing link is never overwritten');

  // 3) nothing found anywhere: single page, and the user is told
  ({ env, result } = await run({ scan: [], probe: { links: [], notes: ['點擊了 4 個導覽按鈕，網址都沒有變化'] } }));
  assert.equal(result.pages, undefined, 'single page capture keeps the flat format');
  assert.equal(env.created.length, 1, 'only the probing copy was opened');
  assert.equal(env.removed.length, 1);

  // 4) a probe failure never breaks the capture
  ({ env, result } = await run({ scan: [], probe: null }));
  assert.ok(result.tree, 'single page result still produced');
  // 5) 背景分頁的探索一直沒有回應：逾時後照樣輸出目前這一頁，分頁要關掉
  const within = (p) => Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error('popup 卡住')), 3000))]);
  let status;
  ({ env, result, status } = await within(run({ scan: [], probe: 'hang' })));
  assert.ok(result.tree);
  assert.equal(env.removed.length, 1);
  assert.match(status, /沒有回應/);

  // 6) 探索中按「停止擷取」要能立刻停下
  const stopping = makeEnv({ scan: [], probe: 'hang', onHang: (control) => control('btnCancel').click() });
  await new Promise((r) => setImmediate(r));
  await within(stopping.sandbox.api.onAction('download'));
  assert.equal(stopping.getExported(), null);
  assert.equal(stopping.control('status').textContent, '已取消擷取');
  assert.equal(stopping.removed.length, 1);

  console.log('PASS popup multi-page: hidden links used, background probe only when no links, tabs closed, single-page fallback, hung probe times out and can be cancelled');
})().catch((e) => { console.error(e); process.exitCode = 1; });
