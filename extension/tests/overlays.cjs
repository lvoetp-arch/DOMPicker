// 通用彈出層（選單、視窗、側欄）擷取測試。只需要 Node 22+ 與本機的 Chrome 或 Edge，不需安裝套件。
// 用法：node files/web2figma-pro/tests/overlays.cjs   （可用環境變數 W2F_BROWSER 指定瀏覽器執行檔）
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const assert = require('assert');

const exe = [process.env.W2F_BROWSER,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && fs.existsSync(p));

const html = `<!DOCTYPE html><meta charset="utf-8"><style>
body{margin:0;height:1600px;font:16px/20px Arial}
header{position:relative;height:60px;display:flex;gap:8px;justify-content:flex-end}
header button{width:44px;height:44px}
.menu{position:absolute;top:60px;right:0;width:300px;background:#fff;box-shadow:0 4px 20px rgba(0,0,0,.2)}
.menu button{display:block;width:100%;height:40px}
.shade{position:fixed;inset:0;z-index:30;background:rgba(0,0,0,.4);display:flex;align-items:center;justify-content:center}
.panel{width:400px;height:240px;background:#fff}
.scrim{position:fixed;inset:0;z-index:30;background:rgba(0,0,0,.3)}
.drawer{position:fixed;top:0;bottom:0;right:0;width:320px;z-index:31;background:#fafafa;transform:translateX(100%);visibility:hidden;transition:transform .2s}
.drawer.open{transform:none;visibility:visible}
</style><body>
<header><button aria-label="購物車" id="cart">車</button><button aria-label="開啟選單" id="burger">≡</button></header>
<main><div style="position:absolute;top:900px;left:40px;width:200px;height:150px;background:#c96">插圖</div>
  <div id="tabs"><button>分頁一</button><button>分頁二</button><button>分頁三</button></div>
  <button id="add">加入購物車</button><button id="shopnow" onclick="document.getElementById('goods').scrollIntoView({behavior:'smooth'})">立即逛逛</button>
  <section id="goods" style="position:absolute;top:1000px;left:0;width:100%;height:600px;background:#eef">商品區</section>
  <form onsubmit="return false"><input type="email"><button>訂閱</button></form>
  <div><input type="text"><button id="loose">送出資料</button></div>
</main>
<aside class="drawer" id="drawer"><h2>購物車內容</h2><button id="dclose" style="position:absolute;top:16px;right:16px;width:36px;height:36px"><svg width="16" height="16"><path d="M0 0L16 16M16 0L0 16" stroke="black"/></svg></button><button>前往結帳</button></aside>
<script>
window.hits={};
const hit=(k)=>hits[k]=(hits[k]||0)+1;
document.querySelectorAll('#tabs button').forEach(b=>b.onclick=()=>hit('tab'));
document.getElementById('add').onclick=()=>hit('add');
document.querySelector('form button').onclick=()=>hit('subscribe');
document.getElementById('loose').onclick=()=>hit('loose');
const drawer=document.getElementById('drawer'); let scrim=null;
function openDrawer(){drawer.classList.add('open');scrim=document.createElement('div');scrim.className='scrim';document.body.appendChild(scrim);scrim.onclick=closeDrawer;}
function closeDrawer(){drawer.classList.remove('open');if(scrim){scrim.remove();scrim=null;}}
document.getElementById('cart').onclick=openDrawer;
document.getElementById('dclose').onclick=closeDrawer;
let menu=null;
function closeMenu(){if(menu){menu.remove();menu=null;}}
function openModal(title,body){const s=document.createElement('div');s.className='shade';s.innerHTML='<div class="panel" role="dialog"><button aria-label="關閉">×</button><h2>'+title+'</h2>'+body+'</div>';document.body.appendChild(s);s.querySelector('button').onclick=()=>s.remove();s.querySelectorAll('.inner').forEach(b=>b.onclick=()=>hit('inner'));}
document.getElementById('burger').onclick=()=>{
  if(menu){closeMenu();return;}
  menu=document.createElement('nav');menu.className='menu';
  for(const [label,fn] of [['關於我們',()=>scrollTo({top:700,behavior:'smooth'})],['購物車清單',openDrawer],['訂單查詢',()=>openModal('訂單查詢','<form onsubmit="return false"><input><button class="inner">查詢訂單</button></form>')],['相關規則',()=>openModal('相關規則','<button class="inner">退換貨政策</button><p>內容</p>')]]){
    const b=document.createElement('button');b.textContent=label;b.onclick=()=>{closeMenu();fn();};menu.appendChild(b);
  }
  document.querySelector('header').appendChild(menu);
};
</script>`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  assert(exe, '找不到 Chrome／Edge，請用 W2F_BROWSER 指定');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2f-overlay-'));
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
    const reset = 'JSON.stringify({menu:!!document.querySelector(".menu"),shade:!!document.querySelector(".shade"),scrim:!!document.querySelector(".scrim"),drawer:document.getElementById("drawer").classList.contains("open"),y:scrollY,hits:window.hits})';
    await run(fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8'));
    const off = await run('window.__W2F_PRO__.capture({})');
    assert.deepStrictEqual(off.tree.children.filter((c) => c.modal), [], '選項關閉時不得點擊');
    const data = await run('window.__W2F_PRO__.capture({ overlays: true })');
    const state = JSON.parse(await run(reset));
    ws.close();

    const walk = (n, fn) => { fn(n); (n.children || []).forEach((c) => walk(c, fn)); };
    const texts = (n) => { const t = []; walk(n, (c) => { if (c.type === 'TEXT') t.push(c.text.characters); }); return t.join('|'); };
    const top = data.tree.children;
    const modals = top.filter((c) => c.modal);
    const by = (re) => modals.find((m) => re.test(texts(m)));
    const menu = by(/關於我們/), cart = by(/購物車內容/), order = by(/查詢訂單/), rules = by(/退換貨政策/);
    assert.strictEqual(modals.length, 4, '應有 4 個彈出層：' + modals.map(texts).join(' / ') + ' ' + JSON.stringify(data.meta.warnings));
    assert(menu && cart && order && rules);
    for (const m of modals) {
      const at = top.indexOf(m);
      assert(top[at - 1].modalBackdrop, '每個面板前面要有遮罩');
      assert.strictEqual(m.width, data.meta.viewport.width);
      assert.strictEqual(m.height, data.meta.viewport.height);
    }
    const alpha = (m) => top[top.indexOf(m) - 1].fills[0].opacity;
    assert(Math.abs(alpha(order) - 0.4) < 0.01, '視窗遮罩顏色');
    assert(Math.abs(alpha(cart) - 0.3) < 0.01, '側欄遮罩顏色');
    assert(alpha(menu) < 0.01, '選單沒有遮罩時用近乎透明的點擊區');
    // 遮罩不可留在面板內（否則點面板也會關閉，或擋住點外側關閉）
    for (const m of modals) walk(m, (n) => { if (n !== m) assert(!(n.width >= m.width && n.height >= m.height && n.fills), '面板內殘留全螢幕遮罩'); });
    const openers = [];
    walk(data.tree, (n) => { if (n.opens) openers.push([texts(n), n.opens.modal]); });
    const opens = (re, m) => openers.some(([t, id]) => re.test(t) && id === m.modal.id);
    assert(opens(/≡/, menu), '漢堡按鈕開啟選單');
    assert(opens(/車/, cart), '購物車按鈕開啟側欄');
    assert(opens(/購物車清單/, cart), '選單項目開啟同一個側欄');
    assert(opens(/訂單查詢/, order), '選單項目開啟訂單視窗');
    assert(opens(/相關規則/, rules), '選單項目開啟規則視窗');
    for (const m of [cart, order, rules]) { let n = 0; walk(m, (c) => { if (c.closes) n++; }); assert.strictEqual(n, 1, '關閉鈕'); }
    let jump, anchor;
    walk(data.tree, (n) => { if (n.scrollTo) jump = n; if (n.scrollAnchor) anchor = n; });
    assert(jump && /立即逛逛/.test(texts(jump)), '捲動按鈕要記錄目標');
    assert(anchor && /商品區/.test(texts(anchor)) && jump.scrollTo === anchor.scrollAnchor, '目標區塊要有對應標記');
    assert.deepStrictEqual(state, { menu: false, shade: false, scrim: false, drawer: false, y: 0, hits: {} }, '頁面必須還原，危險按鈕與分頁不得被點');
    console.log('PASS overlays: menu, drawer, two modals via menu items, backdrops, openers/closers, option off, no risky clicks, page restored');
  } finally {
    proc.kill();
    await sleep(500);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* 瀏覽器仍鎖住暫存檔時略過 */ }
  }
})().catch((e) => { console.error('FAIL', e.message); process.exitCode = 1; });
