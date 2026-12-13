// 分頁與摺疊狀態擷取測試。只需要 Node 22+ 與本機的 Chrome 或 Edge，不需安裝套件。
// 用法：node files/web2figma-pro/tests/states.cjs   （可用環境變數 W2F_BROWSER 指定瀏覽器執行檔）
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
section{width:600px;margin:20px}
[role=tab]{width:100px;height:40px}
[role=tab].active{border-bottom:3px solid rgb(255,159,28)}
.grid{display:flex;gap:8px}.grid div{width:120px;height:80px;background:#eee}
.acc>div>button{display:block;width:100%;height:40px}
.acc p{margin:0;height:0;overflow:hidden}
.acc .open p{height:60px}
.shade{position:fixed;inset:0;z-index:30;background:rgba(0,0,0,.4);display:flex;align-items:center;justify-content:center}
.panel{width:400px;background:#fff}
</style><body>
<section id="shop"><div role="tablist"><button role="tab">鮮食</button><button role="tab" class="active">玩具</button><button role="tab">牽繩</button></div><div class="grid" id="grid"></div><p>頁尾說明</p></section>
<section><h2>常見問題</h2><div class="acc" id="faq">
<div class="open"><button>問題甲</button><p>答案甲</p></div><div><button>問題乙</button><p>答案乙</p></div></div></section>
<section><div id="cartrows"><div><button>刪除商品</button><span>一</span></div><div><button>刪除商品</button><span>二</span></div></div></section>
<button id="rules">規則</button>
<script>
window.hits=0;
const data=[['罐頭','肉乾'],['球','不倒翁'],['胸背帶','牽繩組']];
const tabs=[...document.querySelectorAll('[role=tab]')];
function show(i){tabs.forEach((t,k)=>t.classList.toggle('active',k===i));const g=document.getElementById('grid');g.innerHTML=data[i].map(n=>'<div>'+n+'</div>').join('');const card=g.firstElementChild;card.style.cssText='cursor:pointer;width:160px;height:160px';card.onclick=()=>detail(data[i][0]);}
function detail(name){const s=document.createElement('div');s.className='shade';s.innerHTML='<div class="panel"><button aria-label="關閉">×</button><h3>'+name+' 詳情</h3><button class="q">−</button><button class="q">＋</button><button class="q">加入購物車</button></div>';document.body.appendChild(s);s.querySelector('[aria-label]').onclick=()=>s.remove();s.querySelectorAll('.q').forEach(b=>b.onclick=()=>window.hits++);}
tabs.forEach((t,i)=>t.onclick=()=>show(i)); show(1);
function wire(acc){[...acc.children].forEach(item=>item.querySelector('button').onclick=()=>{const was=item.classList.contains('open');[...acc.children].forEach(c=>c.classList.remove('open'));if(!was)item.classList.add('open');});}
wire(document.getElementById('faq'));
document.querySelectorAll('#cartrows button').forEach(b=>b.onclick=()=>window.hits++);
document.getElementById('rules').onclick=()=>{const s=document.createElement('div');s.className='shade';s.innerHTML='<div class="panel"><button aria-label="關閉">×</button><div class="acc">'+['退換貨','免運','會員'].map((n,i)=>'<div class="'+(i?'':'open')+'"><button>'+n+'</button><p>'+n+'內容</p></div>').join('')+'</div></div>';document.body.appendChild(s);s.querySelector('[aria-label]').onclick=()=>s.remove();wire(s.querySelector('.acc'));};
</script>`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  assert(exe, '找不到 Chrome／Edge，請用 W2F_BROWSER 指定');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2f-states-'));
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
    await run(fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8'));

    const walk = (n, fn) => { fn(n); (n.children || []).forEach((c) => walk(c, fn)); };
    const find = (tree, test) => { const out = []; walk(tree, (n) => { if (test(n)) out.push(n); }); return out; };
    const texts = (n, skipStates) => { const t = []; (function w(x) { if (x.type === 'TEXT') t.push(x.text.characters); (x.children || []).filter((c) => !(skipStates && c.viewState != null)).forEach(w); })(n); return t.join('|'); };

    const off = await run('window.__W2F_PRO__.capture({})');
    assert.strictEqual(find(off.tree, (n) => n.states).length, 0, '選項關閉時不得點擊');

    const data = await run('window.__W2F_PRO__.capture({ overlays: true })');
    const state = JSON.parse(await run('JSON.stringify({tab:[...document.querySelectorAll("[role=tab]")].findIndex(t=>t.classList.contains("active")),faq:[...document.getElementById("faq").children].map(c=>c.classList.contains("open")),shade:!!document.querySelector(".shade"),hits:window.hits})'));
    ws.close();

    const groups = find(data.tree, (n) => n.states);
    const variantsOf = (g) => { const v = []; v[g.states.start] = g; g.children.filter((c) => c.viewState != null).forEach((c) => { v[c.viewState] = c; }); return v; };
    const targets = (n) => { const out = []; (function w(x) { if (x.stateTo != null) out.push(x.stateTo); (x.children || []).filter((c) => c.viewState == null).forEach(w); })(n); return out; };
    assert.strictEqual(groups.length, 3, '應有分頁、首頁摺疊、視窗摺疊：' + groups.map((g) => texts(g, true)).join(' / ') + ' ' + JSON.stringify(data.meta.warnings));

    const tabs = groups.find((g) => g.states.kind === 'tabs');
    assert.deepStrictEqual([tabs.states.count, tabs.states.start], [3, 1]);
    const tv = variantsOf(tabs);
    assert.deepStrictEqual(tv.map((v) => texts(v, true)), ['鮮食|玩具|牽繩|罐頭|肉乾|頁尾說明', '鮮食|玩具|牽繩|球|不倒翁|頁尾說明', '鮮食|玩具|牽繩|胸背帶|牽繩組|頁尾說明']);
    tv.forEach((v) => assert.deepStrictEqual(targets(v), [0, 1, 2], '每個狀態的分頁鈕都要能切換'));

    const faq = groups.find((g) => /問題甲/.test(texts(g, true)));
    assert.deepStrictEqual([faq.states.kind, faq.states.count, faq.states.start], ['accordion', 3, 0]);
    const fv = variantsOf(faq);
    assert.deepStrictEqual(fv.map((v) => texts(v, true)), ['問題甲|答案甲|問題乙', '問題甲|問題乙|答案乙', '問題甲|問題乙'], '收合的內容不可留下');
    assert.deepStrictEqual(fv.map(targets), [[2, 1], [0, 2], [0, 1]], '點已展開的項目＝全部收合');

    const modals = data.tree.children.filter((c) => c.modal);
    for (const [i, name] of ['罐頭', '球', '胸背帶'].entries()) {
      const detail = modals.find((m) => texts(m).includes(name + ' 詳情'));
      assert(detail, '缺少商品詳情：' + name);
      const cards = find(tv[i], (n) => n.opens && (i === 1 || true)).filter((n) => texts(n, true).startsWith(name));
      assert(cards.some((n) => n.opens.modal === detail.modal.id), '第 ' + i + ' 個分頁的卡片要能開啟詳情');
    }
    const modal = modals.find((m) => /退換貨/.test(texts(m)));
    const inModal = find(modal, (n) => n.states);
    assert.strictEqual(inModal.length, 1, '視窗內的摺疊');
    assert.deepStrictEqual([inModal[0].states.count, inModal[0].states.start], [4, 0]);
    assert(/免運內容/.test(texts(variantsOf(inModal[0])[1], true)));

    assert.deepStrictEqual(state, { tab: 1, faq: [true, false], shade: false, hits: 0 }, '頁面必須還原，刪除按鈕不得被點');
    console.log('PASS states: tabs, in-page accordion, accordion inside overlay, per-state targets, collapsed content pruned, option off, page restored, risky rows untouched');
  } finally {
    proc.kill();
    await sleep(500);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* 瀏覽器仍鎖住暫存檔時略過 */ }
  }
})().catch((e) => { console.error('FAIL', e.message); process.exitCode = 1; });
