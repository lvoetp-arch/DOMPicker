// 偽元素（::before／::after）擷取測試。只需要 Node 22+ 與本機的 Chrome 或 Edge，不需安裝套件。
// 用法：node files/web2figma-pro/tests/pseudo.cjs   （可用環境變數 W2F_BROWSER 指定瀏覽器執行檔）
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const assert = require('assert');

const exe = [process.env.W2F_BROWSER,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && fs.existsSync(p));

const html = `<!DOCTYPE html><meta charset="utf-8"><style>
body{margin:0;width:800px;height:700px;font:16px/20px Arial}
.at{position:absolute;margin:0}
#star{left:10px;top:10px;width:100px;height:40px}
#star::after{content:"✦";position:absolute;left:60px;top:5px;color:rgb(255,0,0)}
#line{left:10px;top:60px;width:200px;height:30px}
#line em{position:relative;display:inline-block;width:120px}
#line em::after{content:"";position:absolute;left:0;bottom:-2px;width:120px;height:8px;background:rgb(255,219,155)}
#flex{left:10px;top:100px;width:200px;height:20px;display:flex;gap:6px}
#flex::before{content:"";width:12px;height:12px;background:rgb(0,128,0)}
#list{left:10px;top:130px;width:200px}
#list::before{content:"表頭";display:block}
#list::after{content:"表尾";display:block}
#list p{margin:0;color:rgb(1,1,1)}
#list p:first-child{color:rgb(0,0,255)}
#list p:last-child{color:rgb(128,0,128)}
#list p:nth-child(2){color:rgb(0,100,100)}
#none{left:10px;top:260px;width:100px;height:20px}
#none::before{content:"";position:absolute;width:0;height:3px;background:rgb(10,20,30)}
#none::after{content:"看不到";opacity:0}
#clear::after{content:"";display:table;clear:both}
#hidden{left:10px;top:290px;width:100px;height:20px}
#hidden::before{content:"不應出現";display:none}
#fade{left:300px;top:10px;width:200px;height:100px}
#fade::after{content:"";position:absolute;inset:0;background:linear-gradient(90deg,rgb(255,255,255),rgba(255,255,255,0))}
#tilt{left:300px;top:130px;width:100px;height:20px}
#tilt::after{content:"";position:absolute;left:0;top:0;width:100px;height:4px;background:rgb(9,8,7);transform:rotate(-5deg)}
#attr{left:300px;top:170px}
#attr::before{content:attr(data-label) "：";}
#count{left:300px;top:200px;counter-reset:c 3}
#count::before{content:counter(c)}
#host{left:300px;top:230px;width:100px;height:20px}
</style><body>
<div class="at" id="star">星</div>
<p class="at" id="line"><em>日常陪伴</em></p>
<div class="at" id="flex"><span>項目</span></div>
<div class="at" id="list"><p>甲</p><p>乙</p><p>丙</p></div>
<div class="at" id="none">空</div>
<div id="clear"></div>
<div class="at" id="hidden">藏</div>
<div class="at" id="fade"></div>
<div class="at" id="tilt"></div>
<div class="at" id="attr" data-label="屬性">值</div>
<div class="at" id="count">數</div>
<div class="at" id="host"></div>
<script>document.getElementById('host').attachShadow({mode:'open'}).innerHTML='<style>i::before{content:"影子"}</style><i></i>';</script>`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  assert(exe, '找不到 Chrome／Edge，請用 W2F_BROWSER 指定');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2f-pseudo-'));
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
    await send('Page.navigate', { url: 'file:///' + path.join(dir, 'page.html').replace(/\\/g, '/') });
    await sleep(800);
    const snapshot = 'document.documentElement.outerHTML + document.getElementById("host").shadowRoot.innerHTML';
    const before = await run(snapshot);
    await run(fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8'));
    const data = await run('window.__W2F_PRO__.capture({})');
    const after = await run(snapshot);
    ws.close();

    const all = [];
    (function walk(n, ox, oy, parent) {
      const x = ox + n.x, y = oy + n.y;
      all.push({ n, x, y, parent });
      (n.children || []).forEach((c) => walk(c, x, y, n));
    })(data.tree, 0, 0, null);
    const text = (s) => all.find((e) => e.n.type === 'TEXT' && e.n.text.characters === s);
    const filled = (r, g, b) => all.find((e) => e.n.type !== 'TEXT' && (e.n.fills || []).some((f) => f.color && Math.round(f.color.r * 255) === r && Math.round(f.color.g * 255) === g && Math.round(f.color.b * 255) === b));
    const near = (a, b, label) => assert(Math.abs(a - b) <= 2, `${label}: ${a} ≠ ${b}`);

    const star = text('✦'); assert(star, '缺少 ✦'); near(star.x, 70, '✦ x'); near(star.y, 15, '✦ y');
    const line = filled(255, 219, 155); assert(line, '缺少標題底線'); near(line.n.width, 120, '底線寬'); near(line.n.height, 8, '底線高'); near(line.x, 10, '底線 x');
    const dot = filled(0, 128, 0); assert(dot, '缺少 flex 圓點'); near(dot.n.width, 12, '圓點寬');
    assert.strictEqual(dot.parent.children[0], dot.n, '::before 必須排在第一個');
    assert(dot.parent.autoLayout, 'flex 容器維持 Auto Layout');
    assert(text('表頭') && text('表尾'), '缺少區塊偽元素文字');
    assert(text('表頭').y < text('甲').y && text('表尾').y > text('丙').y, '偽元素文字順序');
    const rgb = (s) => { const c = text(s).n.fills[0].color; return [c.r, c.g, c.b].map((v) => Math.round(v * 255)).join(); };
    assert.deepStrictEqual([rgb('甲'), rgb('乙'), rgb('丙')], ['0,0,255', '0,100,100', '128,0,128'], '結構選擇器的樣式不可被擷取過程改變');
    assert(!filled(10, 20, 30), '寬度 0 的線不應輸出');
    assert(!text('看不到') && !text('不應出現'), '隱藏的偽元素不應輸出');
    const fade = all.find((e) => (e.n.fills || []).some((f) => /GRADIENT/.test(f.type))); assert(fade, '缺少漸層遮色'); near(fade.n.width, 200, '遮色寬'); near(fade.x, 300, '遮色 x');
    const tilt = filled(9, 8, 7); assert(tilt && Math.abs(tilt.n.rotation - 5) < 0.1, '旋轉線條');
    near(tilt.n.width, 100, '旋轉線寬');
    assert(text('屬性：'), 'attr() 文字');
    assert(text('影子'), 'shadow root 內的偽元素');
    assert(data.meta.warnings.some((w) => /偽元素/.test(w)), 'counter() 應回報警告');
    assert.strictEqual(after, before, '擷取後 DOM 必須完全還原');
    console.log('PASS pseudo-elements: text, underline, flex order, structural selectors, hidden/zero-size skipped, gradient, rotation, attr(), shadow root, counter warning, DOM restored');
  } finally {
    proc.kill();
    await sleep(500);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* 瀏覽器仍鎖住暫存檔時略過 */ }
  }
})().catch((e) => { console.error('FAIL', e.message); process.exitCode = 1; });
