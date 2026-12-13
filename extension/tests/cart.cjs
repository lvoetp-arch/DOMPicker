// 購物車模擬擷取測試。只需要 Node 22+ 與本機的 Chrome 或 Edge，不需安裝套件。
// 用法：node files/web2figma-pro/tests/cart.cjs   （可用環境變數 W2F_BROWSER 指定瀏覽器執行檔）
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const assert = require('assert');

const exe = [process.env.W2F_BROWSER,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && fs.existsSync(p));

const html = `<!DOCTYPE html><meta charset="utf-8"><style>
body{margin:0;font:16px/20px Arial}
header{height:60px}section{width:700px;margin:20px}
.grid{display:flex;gap:8px}article{width:180px;height:200px;background:#eee}
article.featured{cursor:pointer}
.shade{position:fixed;inset:0;z-index:30;background:rgba(0,0,0,.4)}
.panel{position:absolute;top:0;right:0;bottom:0;width:340px;background:#fff}
.toast{position:fixed;bottom:20px;left:20px;z-index:50;width:220px;height:90px;background:#333;color:#fff}
</style><body>
<header><button aria-label="購物車，共 0 件商品" id="cart">車</button></header>
<section><div role="tablist"><button role="tab" class="active">鮮食</button><button role="tab">玩具</button></div><div class="grid" id="grid"></div></section>
<script>
window.hits={add:[],remove:0,checkout:0};
const data=[['罐頭','肉乾'],['皮球','繩結']];
let items=[]; if(location.hash==='#filled') items=['舊商品'];
const tabs=[...document.querySelectorAll('[role=tab]')];
function add(n){window.hits.add.push(n);items.push(n);const t=document.createElement('div');t.className='toast';t.textContent='已加入';document.body.appendChild(t);setTimeout(()=>t.remove(),1500);}
function show(i){tabs.forEach((t,k)=>t.classList.toggle('active',k===i));const g=document.getElementById('grid');g.innerHTML='';
  data[i].forEach((n,k)=>{const a=document.createElement('article');a.innerHTML='<h3>'+n+'</h3><button aria-label="加入 '+n+' 至購物車">＋</button>';
    a.querySelector('button').onclick=(e)=>{e.stopPropagation();add(n);};
    if(!k){a.className='featured';a.onclick=()=>detail(n);} g.appendChild(a);});}
tabs.forEach((t,i)=>t.onclick=()=>show(i)); show(0);
function detail(n){const s=document.createElement('div');s.className='shade';s.innerHTML='<div class="panel"><button aria-label="關閉">×</button><h2>'+n+' 詳情</h2><button>加入購物車・NT$399</button></div>';document.body.appendChild(s);
  const b=s.querySelectorAll('button');b[0].onclick=()=>s.remove();b[1].onclick=()=>{add(n);s.remove();};}
let drawer=null;
function render(){drawer.innerHTML='<div class="panel"><button aria-label="關閉">×</button><h2>購物車 '+items.length+'</h2>'+(items.length?items.map((n,i)=>'<div><span>'+n+' × 1</span><button data-i="'+i+'">移除</button></div>').join('')+'<button id="pay">前往結帳</button>':'<p>購物車還空空的</p>')+'</div>';
  drawer.querySelector('[aria-label]').onclick=()=>{drawer.remove();drawer=null;};
  drawer.querySelectorAll('[data-i]').forEach(b=>b.onclick=()=>{window.hits.remove++;items.splice(+b.dataset.i,1);render();});
  const pay=drawer.querySelector('#pay'); if(pay) pay.onclick=()=>window.hits.checkout++;}
document.getElementById('cart').onclick=()=>{drawer=document.createElement('div');drawer.className='shade';document.body.appendChild(drawer);render();};
window.cartSize=()=>items.length;
</script>`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  assert(exe, '找不到 Chrome／Edge，請用 W2F_BROWSER 指定');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2f-cart-'));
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
    const url = 'file:///' + path.join(dir, 'page.html').replace(/\\/g, '/');
    const load = async (u) => {
      await send('Page.navigate', { url: 'about:blank' }); await sleep(200);
      await send('Page.navigate', { url: u }); await sleep(700);
      await run(fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8'));
    };
    const walk = (n, fn) => { fn(n); (n.children || []).forEach((c) => walk(c, fn)); };
    const find = (tree, test) => { const out = []; walk(tree, (n) => { if (test(n)) out.push(n); }); return out; };
    const texts = (n) => find(n, (c) => c.type === 'TEXT').map((c) => c.text.characters).join('|');
    const hits = async () => JSON.parse(await run('JSON.stringify({...window.hits,size:window.cartSize()})'));

    await load(url);
    await run('window.__W2F_PRO__.capture({ overlays: true })');
    assert.deepStrictEqual(await hits(), { add: [], remove: 0, checkout: 0, size: 0 }, '未勾選購物車模擬不得加入');

    await load(url + '#filled');
    const filled = await run('window.__W2F_PRO__.capture({ overlays: true, cart: true })');
    assert.deepStrictEqual(await hits(), { add: [], remove: 0, checkout: 0, size: 1 }, '購物車原本有東西時不可加入或移除');
    assert(filled.meta.warnings.some((w) => /購物車/.test(w)), '要說明為何略過');

    await load(url);
    const data = await run('window.__W2F_PRO__.capture({ overlays: true, cart: true })');
    const after = await hits();
    ws.close();

    assert.deepStrictEqual([...after.add].sort(), ['罐頭', '肉乾', '皮球', '繩結'].sort(), '每個商品各加一次 ' + JSON.stringify(data.meta.warnings));
    assert.deepStrictEqual([after.remove, after.checkout, after.size], [4, 0, 0], '只移除自己加的，結束時是空的，不結帳');
    const modals = data.tree.children.filter((c) => c.modal);
    const empty = modals.find((m) => /空空的/.test(texts(m)));
    assert(empty, '空購物車');
    const adds = find(data.tree, (n) => n.opens);
    for (const name of ['罐頭', '肉乾', '皮球', '繩結']) {
      const filledCart = modals.find((m) => texts(m).includes(name + ' × 1'));
      assert(filledCart, '缺少購物車：' + name);
      assert.strictEqual((texts(filledCart).match(/× 1/g) || []).length, 1, '只能有自己這一件：' + name);
      assert(!/已加入/.test(texts(filledCart)), '提示訊息不可混進購物車');
      assert(adds.some((n) => n.opens.modal === filledCart.modal.id && texts(n) === '＋'), '＋ 要開啟該商品的購物車：' + name);
      assert(find(filledCart, (n) => n.opens && n.opens.modal === empty.modal.id && texts(n) === '移除').length === 1, '移除要換成空購物車');
    }
    for (const name of ['罐頭', '皮球']) {
      const detail = modals.find((m) => texts(m).includes(name + ' 詳情'));
      const target = modals.find((m) => texts(m).includes(name + ' × 1'));
      assert(find(detail, (n) => n.opens && n.opens.modal === target.modal.id).length === 1, '詳情的加入按鈕：' + name);
    }
    console.log('PASS cart: opt-in only, skips non-empty cart, one cart per product, ＋ and detail buttons linked, remove -> empty cart, cart left empty, checkout untouched');
  } finally {
    proc.kill();
    await sleep(500);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* 瀏覽器仍鎖住暫存檔時略過 */ }
  }
})().catch((e) => { console.error('FAIL', e.message); process.exitCode = 1; });
