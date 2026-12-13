// S3B fix4 — Modal -> Figma overlay (Figma API mock; NOT a Figma Desktop run).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

let seq = 0;
function scene(type) {
  const n = {
    id: 'f' + (++seq), type, name: '', x: 0, y: 0, width: 0, height: 0, children: [], parent: null,
    reactions: [], _data: {}, fills: [],
    resize(w, h) { this.width = w; this.height = h; },
    resizeWithoutConstraints(w, h) { this.width = w; this.height = h; },
    appendChild(c) {
      if (c.parent) c.parent.children = c.parent.children.filter((k) => k !== c);
      c.parent = this; this.children.push(c);
    },
    remove() { if (this.parent) this.parent.children = this.parent.children.filter((k) => k !== this); this.parent = null; this.removed = true; },
    setPluginData(k, v) { this._data[k] = String(v); },
    getPluginData(k) { return this._data[k] || ''; },
    async setReactionsAsync(r) { this.reactions = r; },
    insertChild(i, c) {
      if (c.parent) c.parent.children = c.parent.children.filter((k) => k !== c);
      c.parent = this; this.children.splice(i, 0, c);
    },
    findAll(test) {
      const out = [];
      (function walk(x) { for (const c of x.children) { if (test(c)) out.push(c); walk(c); } })(this);
      return out;
    },
  };
  // Real Figma (observed on Desktop): these overlay settings are read-only for plugins.
  for (const prop of ['overlayPositionType', 'overlayBackground', 'overlayBackgroundInteraction']) {
    Object.defineProperty(n, prop, { get() { return prop === 'overlayPositionType' ? 'CENTER' : { type: 'NONE' }; }, set() { throw new TypeError('no setter for property'); } });
  }
  return n;
}
const componentAttempts = [];
const page = scene('PAGE');
page.type = 'PAGE';
const figma = {
  showUI() {}, ui: { postMessage() {} }, clientStorage: { getAsync: async () => null },
  loadFontAsync: async () => {}, base64Decode: (s) => Buffer.from(s, 'base64'),
  createComponentFromNode: (node) => { componentAttempts.push(node.name); throw new Error('mock: components not modelled'); },
  createFrame: () => scene('FRAME'), createRectangle: () => scene('RECTANGLE'), createText: () => scene('TEXT'),
  currentPage: page,
};
const sandbox = vm.createContext({ figma, __html__: '', setTimeout, clearTimeout, console });
vm.runInContext(fs.readFileSync(path.join(__dirname, '../code.js'), 'utf8') +
  '\nglobalThis.api = {newCtx, buildNode, resolveLinks, resolveModals, resolveScrolls, verifyGrids};', sandbox);
const { newCtx, buildNode, resolveLinks, resolveModals, resolveScrolls, verifyGrids } = sandbox.api;

const black = [{ type: 'SOLID', color: { r: 0, g: 0, b: 0 }, opacity: 1 }];
const frame = (id, name, w, h, extra = {}) => ({ id, type: 'FRAME', tag: 'div', name, x: 0, y: 0, width: w, height: h, children: [], ...extra });

function captureTree(openerTarget) {
  const closeX = frame('x1', 'Button — Close', 24, 24, { tag: 'button', closes: true, interactive: { label: 'Close' } });
  const header = frame('h1', 'Modal header', 1059, 88, { children: [closeX] });
  const content = frame('c1', 'Modal content', 797, 1400, { y: 0 }); // taller than its scroll body
  const body = frame('b1', 'Modal body', 797, 888, { y: 88, clipsContent: true, children: [content] });
  const closeBtn = frame('x2', 'Button — 關閉', 80, 40, { tag: 'button', closes: true, interactive: { label: '關閉' }, children: [frame('x2t', 'label', 40, 20)] }); // framed button with a label child, like the real one
  const visit = frame('v1', 'Link — 造訪 示範商店', 160, 40, { tag: 'a', link: { href: 'https://store.example.test/' } });
  const footer = frame('ft', 'Modal footer', 1059, 80, { y: 976, children: [closeBtn, visit] });
  const dialog = frame('d1', 'Modal — LIVE PRODUCT', 1059, 1056, { clipsContent: true, children: [header, body, footer] });
  const modal = frame('m1', 'Modal — LIVE PRODUCT', 1185, 1115, { y: 2666, modal: { id: '#modal示範商店' }, children: [dialog] });
  const backdrop = { id: 'bd', type: 'RECTANGLE', tag: 'div', name: 'Modal', x: 0, y: 2666, width: 1185, height: 1115, opacity: 0.72, fills: black, modalBackdrop: true };
  const opener = frame('o1', 'Link — 看 示範商店', 160, 48, { tag: 'a', interactive: { label: '看 示範商店' }, opens: { modal: openerTarget } });
  const other = frame('o2', 'Link — 其他', 120, 48, { tag: 'a', interactive: { label: '其他' }, opens: { modal: '#modalOther' } });
  // second captured modal with its own scrim, and no opener on the page (e.g. inside a collapsed menu)
  const backdrop2 = { ...backdrop, id: 'bd2', opacity: 0.4, y: 2700 };
  const modal2 = frame('m2', 'Modal — SECOND', 1185, 1115, { y: 2700, modal: { id: '#modalSecond' },
    children: [frame('d2', 'Modal — SECOND', 600, 400, { clipsContent: true })] });
  const orphan = { ...backdrop, id: 'bd3', opacity: 0.9, y: 2800 }; // backdrop whose modal was not visible
  return frame('root', 'Page', 1185, 11477, { children: [opener, other, backdrop, modal, backdrop2, modal2, orphan] });
}

(async () => {
  const ctx = newCtx({ components: false, hover: false });
  const root = await buildNode(captureTree('#modal示範商店'), ctx, false);
  page.appendChild(root);
  root.setPluginData('w2f-url', 'https://fixture.test/');
  const roots = [{ node: root, pageIndex: 0, device: '' }];

  await resolveLinks(ctx);
  await resolveModals(ctx, roots);

  const overlay = page.children.find((c) => c.getPluginData('w2f-modal-id') === '#modal示範商店');
  assert.ok(overlay, 'overlay frame created at page level');
  assert.equal(overlay.parent, page);
  assert.equal(overlay.name, 'Overlay — LIVE PRODUCT');
  assert.equal(overlay.width, 1185, 'overlay keeps the full-screen size');
  assert.equal(ctx.warnings.some((w) => /no setter|設定失敗/.test(JSON.stringify(w))), false, 'no attempt to write read-only overlay properties');

  // The scrim is drawn inside the overlay (Figma cannot set overlayBackground): first child, own opacity, click closes.
  const scrim = overlay.children[0];
  assert.equal(scrim.getPluginData('w2f-scrim'), '1');
  assert.equal(scrim.opacity, 0.72);
  assert.equal(scrim.x, 0); assert.equal(scrim.y, 0);
  assert.equal(JSON.stringify(scrim.reactions[0].actions), JSON.stringify([{ type: 'CLOSE' }]));
  assert.equal(scrim.parent, overlay);

  // The home page keeps no modal wrapper or scrim after extraction.
  assert.equal(root.children.some((c) => c.getPluginData('w2f-modal') || c.getPluginData('w2f-modal-backdrop')), false);

  // Opener -> OVERLAY; the opener of a modal that was not captured stays unwired.
  const opener = root.children.find((c) => c.name === 'Link — 看 示範商店');
  const act = opener.reactions[0].actions[0];
  assert.equal(opener.reactions[0].trigger.type, 'ON_CLICK');
  assert.equal(act.type, 'NODE'); assert.equal(act.navigation, 'OVERLAY'); assert.equal(act.destinationId, overlay.id);
  const other = root.children.find((c) => c.name === 'Link — 其他');
  assert.equal(other.reactions.length, 0);
  assert.ok(ctx.warnings.some((w) => /#modalOther/.test(JSON.stringify(w))), 'missing modal reported');

  // Close controls -> CLOSE, wherever they sit inside the panel.
  const closers = overlay.findAll((c) => c.getPluginData('w2f-closes'));
  assert.equal(closers.length, 2);
  for (const c of closers) assert.equal(JSON.stringify(c.reactions[0].actions), JSON.stringify([{ type: 'CLOSE' }]));

  // Framed buttons (frame + text) get a near-transparent hotspot rectangle carrying CLOSE; the structure that works on Desktop.
  const footerClose = overlay.findAll((c) => c.name === 'Button — 關閉' && c.getPluginData('w2f-closes'))[0];
  const hotspot = footerClose.children.find((c) => c.getPluginData('w2f-hotspot'));
  assert.ok(hotspot, 'hotspot rectangle added on top of the framed close button');
  assert.equal(footerClose.children[footerClose.children.length - 1], hotspot, 'hotspot is the top-most child');
  assert.equal(hotspot.width, footerClose.width); assert.equal(hotspot.height, footerClose.height);
  assert.equal(JSON.stringify(hotspot.reactions[0].actions), JSON.stringify([{ type: 'CLOSE' }]));
  assert.equal(hotspot.fills[0].opacity, 0.01);

  // Scrollable body: content taller than the clipped frame.
  const body = overlay.findAll((c) => c.name === 'Modal body')[0];
  assert.equal(body.overflowDirection, 'VERTICAL');

  // External link inside the overlay still becomes an open-URL reaction.
  const visit = overlay.findAll((c) => c.getPluginData('w2f-link'))[0];
  assert.equal(visit.reactions[0].actions[0].type, 'URL');

  const second = page.children.find((c) => c.getPluginData('w2f-modal-id') === '#modalSecond');
  assert.ok(second, 'second modal became its own overlay');
  assert.equal(second.children[0].opacity, 0.4, 'each modal keeps its own scrim');
  assert.equal(overlay.children[0].opacity, 0.72);
  assert.ok(ctx.warnings.some((w) => /#modalSecond/.test(JSON.stringify(w)) && /開啟按鈕/.test(JSON.stringify(w))), 'overlay without opener reported');
  assert.equal(root.children.some((c) => c.getPluginData('w2f-modal-backdrop')), false, 'no scrim rectangle (incl. orphan) stays on the home page');
  assert.equal(ctx.stats.overlays, 2);
  const rep = ctx.modalReport.find((r) => r.id === '#modal示範商店');
  assert.equal(rep.openers, 1); assert.equal(rep.openersWired, 1);
  assert.equal(rep.closers, 2); assert.equal(rep.closersWired, 2);
  assert.equal(rep.position, 'CENTER'); assert.equal(rep.scrim, 1); assert.equal(rep.scrimClose, 1);
  assert.ok(ctx.modalReport.some((r) => r.id === '#modalOther' && r.missing), 'uncaptured modal listed');
  assert.equal(ctx.modalReport.find((r) => r.id === '#modalSecond').openers, 0, 'overlay without opener visible in report');
  assert.equal(ctx.stats.overlayOpens, 1);
  assert.equal(ctx.stats.overlayCloses, 2);
  console.log('PASS modal -> overlay: OVERLAY open, CLOSE x2, in-frame scrim closes on click, scroll body, URL link, warnings, read-only overlay props untouched');

  // Real Figma can reject an individual overlay property; the wiring and cleanup must survive it.
  page.children.length = 0;
  const ctx2 = newCtx({ components: false, hover: false });
  const root2 = await buildNode(captureTree('#modal示範商店'), ctx2, false);
  page.appendChild(root2);
  root2.setPluginData('w2f-url', 'https://fixture.test/');
  const wrapper = root2.children.find((c) => c.getPluginData('w2f-modal') === '#modal示範商店');
  wrapper.insertChild = () => { throw new Error('insert rejected'); };
  // Geometry readback: one close control is pushed outside the clipped dialog (e.g. body grew and shoved the footer out).
  const dialog = wrapper.children[0];
  dialog.absoluteBoundingBox = { x: 0, y: 0, width: 1059, height: 1056 };
  dialog.clipsContent = true;
  const allClosers = wrapper.findAll((c) => c.getPluginData('w2f-closes'));
  allClosers[0].absoluteBoundingBox = { x: 900, y: 20, width: 32, height: 32 };     // inside
  allClosers[1].absoluteBoundingBox = { x: 900, y: 2400, width: 75, height: 48 };   // far below the dialog
  await resolveModals(ctx2, [{ node: root2 }]);
  const survived = page.children.find((c) => c.getPluginData('w2f-modal-id') === '#modal示範商店');
  assert.ok(survived, 'overlay still registered after a step failure');
  assert.equal(root2.children.some((c) => c.getPluginData('w2f-modal') === '#modal示範商店'), false, 'wrapper moved out of the home page');
  const opener2 = root2.children.find((c) => c.name === 'Link — 看 示範商店');
  assert.equal(opener2.reactions[0].actions[0].destinationId, survived.id, 'opener still wired');
  assert.equal(survived.findAll((c) => c.getPluginData('w2f-closes') && c.reactions.length).length, 2, 'close controls still wired');
  assert.ok(ctx2.warnings.some((w) => /遮罩/.test(JSON.stringify(w)) && /insert rejected/.test(JSON.stringify(w))), 'warning names the failing step');
  assert.equal(ctx2.modalReport.find((r) => r.id === '#modal示範商店').scrim, 0, 'report shows the missing scrim');
  const rep2 = ctx2.modalReport.find((r) => r.id === '#modal示範商店');
  assert.equal(rep2.closersUnreachable.length, 1, 'a close control outside the clipped dialog is reported');
  assert.equal(rep2.closersUnreachable[0], allClosers[1].name);
  console.log('PASS overlay survives a failed step and names it in the warning');

  // On Figma Desktop the footer 關閉 button (a component instance with Hover variants) did not close the overlay,
  // while the plain-rectangle × did. Close controls must therefore stay plain layers; opener buttons may keep hover.
  page.children.length = 0;
  componentAttempts.length = 0;
  const hoverTree = captureTree('#modal示範商店');
  const hov = { changes: [{ id: 'x', fills: [{ type: 'SOLID', color: { r: 1, g: 0, b: 0 }, opacity: 1 }] }] };
  const find = (n, id) => (n.id === id ? n : (n.children || []).map((c) => find(c, id)).find(Boolean));
  find(hoverTree, 'o1').hover = hov;                                   // opener keeps its hover component
  find(hoverTree, 'x2').hover = hov;                                   // footer 關閉 button: hover + closes
  find(hoverTree, 'x2').component = { key: 'c_shared', main: false };
  const ctx3 = newCtx({ components: true, hover: true });
  await buildNode(hoverTree, ctx3, false);
  assert.ok(componentAttempts.some((nm) => /看 示範商店/.test(nm)), 'opener still goes through the hover/component path');
  assert.equal(componentAttempts.some((nm) => /關閉/.test(nm)), false, 'close control is not turned into a component instance');
  console.log('PASS close controls stay plain layers (no component/hover variant); openers keep hover');

  // 選單（Overlay）裡的項目開啟另一個 Overlay → SWAP。
  page.children.length = 0;
  const item = frame('i1', 'Button — 訂單查詢', 200, 40, { tag: 'button', opens: { modal: '#order' } });
  const wrap = (id, key, children) => frame(id, 'Modal — ' + key, 800, 600, { modal: { id: key }, children });
  const veil = (id) => ({ id, type: 'RECTANGLE', tag: 'div', name: 'Modal', x: 0, y: 0, width: 800, height: 600, fills: black, modalBackdrop: true });
  const tree = frame('r4', 'Page', 800, 2000, { children: [
    frame('burger', 'Button — 選單', 44, 44, { tag: 'button', opens: { modal: '#menu' } }),
    veil('v1'), wrap('w1', '#menu', [item]), veil('v2'), wrap('w2', '#order', [frame('p', 'panel', 400, 300)]) ] });
  const ctx4 = newCtx({ components: false, hover: false });
  const root4 = await buildNode(tree, ctx4, false);
  page.appendChild(root4);
  root4.setPluginData('w2f-url', 'https://fixture.test/');
  await resolveModals(ctx4, [{ node: root4 }]);
  const byId = (k) => page.children.find((c) => c.getPluginData('w2f-modal-id') === k);
  const first = root4.children.find((c) => c.name === 'Button — 選單').reactions[0].actions[0];
  assert.equal(first.navigation, 'OVERLAY'); assert.equal(first.destinationId, byId('#menu').id);
  const second2 = byId('#menu').findAll((c) => c.name === 'Button — 訂單查詢')[0].reactions[0].actions[0];
  assert.equal(second2.navigation, 'SWAP'); assert.equal(second2.destinationId, byId('#order').id);
  assert.equal(ctx4.warnings.some((w) => /開啟按鈕/.test(JSON.stringify(w))), false);
  const orderReport = ctx4.modalReport.find((r) => r.id === '#order');
  assert.equal(orderReport.openers, 1); assert.equal(orderReport.openersWired, 1);
  console.log('PASS opener inside an overlay swaps to the next overlay');

  // 分頁元件變體裡的卡片也能開啟詳情；捲動按鈕接 Scroll to。
  page.children.length = 0;
  const jumpTree = frame('r5', 'Page', 800, 2000, { children: [
    frame('go', 'Button — 立即逛逛', 160, 48, { tag: 'button', scrollTo: 'an1' }),
    frame('sec', 'Section', 800, 600, { y: 1000, scrollAnchor: 'an1' }),
    veil('v5'), wrap('w5', '#detail', [frame('p5', 'panel', 400, 300)]) ] });
  const ctx5 = newCtx({ components: false, hover: false });
  const root5 = await buildNode(jumpTree, ctx5, false);
  page.appendChild(root5);
  root5.setPluginData('w2f-url', 'https://fixture.test/');
  const variant = await buildNode(frame('var', 'State=2', 800, 600, { children: [frame('card', 'Card', 200, 200, { opens: { modal: '#detail' } })] }), ctx5, false);
  ctx5.stateVariants = [variant];
  await resolveModals(ctx5, [{ node: root5 }]);
  await resolveScrolls(ctx5, [{ node: root5 }]);
  const cardAct = variant.children[0].reactions[0].actions[0];
  assert.equal(cardAct.navigation, 'OVERLAY'); assert.equal(cardAct.destinationId, byId('#detail').id);
  const jump = root5.children.find((c) => c.name === 'Button — 立即逛逛').reactions[0].actions[0];
  assert.equal(jump.navigation, 'SCROLL_TO'); assert.equal(jump.destinationId, root5.children.find((c) => c.name === 'Section').id);
  console.log('PASS card inside a tab variant opens its overlay; scroll button scrolls to its section');

  // Grid 轉來的換行列要用 Hug 高度；一般 flex 換行維持固定。
  const wrapAL = { mode: 'HORIZONTAL', itemSpacing: 10, padding: {}, wrap: true, counterAxisSpacing: 10 };
  const ctx6 = newCtx({ components: false, hover: false });
  const hug = await buildNode(frame('g1', 'Grid', 400, 100, { autoLayout: { ...wrapAL, hugCross: true }, children: [frame('g1a', 'a', 195, 100), frame('g1b', 'b', 195, 100)] }), ctx6, false);
  const fixed = await buildNode(frame('g2', 'Flex', 400, 100, { autoLayout: wrapAL, children: [frame('g2a', 'a', 195, 100)] }), ctx6, false);
  assert.equal(hug.layoutWrap, 'WRAP'); assert.equal(hug.counterAxisSizingMode, 'AUTO'); assert.equal(fixed.counterAxisSizingMode, 'FIXED');
  const column = await buildNode(frame('g3', 'Grid', 400, 210, { autoLayout: { mode: 'VERTICAL', itemSpacing: 10, padding: {}, hugMain: true }, children: [frame('g3a', 'a', 400, 100), frame('g3b', 'b', 400, 100)] }), ctx6, false);
  assert.equal(column.primaryAxisSizingMode, 'AUTO');
  console.log('PASS grid-derived wrap rows hug their height');

  // Figma 實際排出的位置和網頁不同時要退回：先取消換行，仍不符就改回固定座標。
  const tabsData = (id) => frame(id, 'Tabs', 560, 55, { autoLayout: { mode: 'HORIZONTAL', itemSpacing: 0, padding: {}, wrap: true, hugCross: true, fromGrid: true },
    children: [frame(id + 'a', 'a', 280, 54, { x: 0, y: 0 }), frame(id + 'b', 'b', 280, 54, { x: 280, y: 0 })] });
  page.children.length = 0;
  const ctx7 = newCtx({ components: false, hover: false });
  const wraps = await buildNode(tabsData('t1'), ctx7, false);
  const stuck = await buildNode(tabsData('t2'), ctx7, false);
  const fine = await buildNode(tabsData('t3'), ctx7, false);
  for (const f of [wraps, stuck, fine]) { page.appendChild(f); f.children[0].x = 0; f.children[0].y = 0; f.children[1].x = 280; f.children[1].y = 0; }
  for (const f of [wraps, stuck]) { f.children[1].x = 0; f.children[1].y = 54; } // 模擬被擠到下一列
  let wrapValue = wraps.layoutWrap; // 這個框取消換行後就排正確
  Object.defineProperty(wraps, 'layoutWrap', { get: () => wrapValue, set: (v) => { wrapValue = v; if (v === 'NO_WRAP') { wraps.children[1].x = 280; wraps.children[1].y = 0; } } });
  verifyGrids(ctx7);
  assert.equal(wraps.layoutWrap, 'NO_WRAP'); assert.equal(wraps.layoutMode, 'HORIZONTAL'); assert.equal(wraps.counterAxisSizingMode, 'FIXED');
  assert.equal(stuck.layoutMode, 'NONE'); assert.deepEqual([stuck.children[1].x, stuck.children[1].y], [280, 0]);
  assert.equal(fine.layoutWrap, 'WRAP'); assert.equal(fine.layoutMode, 'HORIZONTAL');
  assert.equal(ctx7.warnings.filter((w) => /Tabs/.test(String(w.message || w))).length, 2);
  console.log('PASS grid verification falls back when Figma places items differently');
})().catch((e) => { console.error(e); process.exitCode = 1; });
