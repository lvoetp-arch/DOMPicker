// S3B fix4 — in-page entrance: section -> multi-state component (Default / Hidden / Step n / Done), Mouse enter chain.
// Figma API mock; NOT a Figma Desktop run. The Mouse-enter + after-delay chain itself was verified on Desktop by the lab plugin.
const assert = require('node:assert/strict');
const fs = require('fs'), vm = require('vm'), path = require('path');
let seq = 0;
function scene(type) {
  const n = { id: 'f' + (++seq), type, name: '', x: 0, y: 0, width: 0, height: 0, opacity: 1, children: [], parent: null, reactions: [], _d: {}, fills: [],
    resize(w, h) { this.width = w; this.height = h; }, resizeWithoutConstraints(w, h) { this.width = w; this.height = h; },
    appendChild(c) { if (c.parent) c.parent.children = c.parent.children.filter((k) => k !== c); c.parent = this; this.children.push(c); },
    insertChild(i, c) { if (c.parent) c.parent.children = c.parent.children.filter((k) => k !== c); c.parent = this; this.children.splice(i, 0, c); },
    remove() { if (this.parent) this.parent.children = this.parent.children.filter((k) => k !== this); this.parent = null; },
    setPluginData(k, v) { this._d[k] = String(v); }, getPluginData(k) { return this._d[k] || ''; }, async setReactionsAsync(r) { this.reactions = r; },
    findAll(t) { const o = []; (function w(x) { for (const c of x.children) { if (t(c)) o.push(c); w(c); } })(this); return o; },
    clone() {
      const copy = (src) => { const c = scene(src.type); for (const k of ['name', 'x', 'y', 'width', 'height', 'opacity', 'layoutMode', 'layoutPositioning', 'layoutAlign', 'layoutGrow']) if (src[k] !== undefined) c[k] = src[k];
        c._d = Object.assign({}, src._d); c.reactions = JSON.parse(JSON.stringify(src.reactions)); c.fills = src.fills.slice();
        for (const k of src.children) { const kc = copy(k); kc.parent = c; c.children.push(kc); } return c; };
      const c = copy(this);
      if (this.parent) { const i = this.parent.children.indexOf(this); this.parent.children.splice(i + 1, 0, c); c.parent = this.parent; }
      return c;
    } };
  return n;
}
const page = scene('PAGE'); const made = { sets: [], comps: [] };
const figma = { showUI() {}, ui: { postMessage() {} }, clientStorage: { getAsync: async () => null }, loadFontAsync: async () => {}, base64Decode: (s) => Buffer.from(s, 'base64'),
  createFrame: () => scene('FRAME'), createRectangle: () => scene('RECTANGLE'), createText: () => scene('TEXT'),
  createComponentFromNode(node) { node.type = 'COMPONENT'; made.comps.push(node); node.createInstance = () => { const i = scene('INSTANCE'); i.mainComponent = node; return i; }; return node; },
  combineAsVariants(comps, parent) { const s = scene('COMPONENT_SET'); for (const c of comps) s.appendChild(c); parent.appendChild(s); made.sets.push(s); return s; }, currentPage: page };
const sb = vm.createContext({ figma, __html__: '', setTimeout, clearTimeout, console });
vm.runInContext(fs.readFileSync(path.join(__dirname, '../code.js'), 'utf8') + '\nglobalThis.api={newCtx,buildNode,buildPageEntrances,motionSections,motionTiming,applyHidden};', sb);
const { newCtx, buildNode, buildPageEntrances, motionTiming, applyHidden } = sb.api;

const frame = (id, name, x, y, w, h, extra = {}) => ({ id, type: 'FRAME', tag: 'div', name, x, y, width: w, height: h, children: [], ...extra });
const fade = (id, delayMs, fromX) => ({ targetId: id, trigger: { kind: 'viewport-entry' }, timing: [{ durationMs: 1000, delayMs, easing: 'ease', keyframes: [
  { offset: 0, opacity: 0, transform: `translate3d(${fromX}%,0,0)` }, { offset: 1, opacity: 1, transform: 'translateZ(0)' }] }] });

function sectionTree() {
  const steps = [1, 2, 3, 4].map((i) => frame('S' + i, 'Group', 340, (i - 1) * 70, 500, 56));   // identical names on purpose
  const left = frame('L', 'Group', 20, 20, 300, 260);
  const right = frame('RC', 'Right column', 0, 0, 900, 300, { children: steps });
  const section = frame('SEC', 'Section — CASE / DEMO', 0, 0, 1000, 400, { tag: 'section', children: [left, right] });
  const root = frame('root', 'Page', 0, 0, 1000, 1200, { children: [frame('top', 'Hero', 0, 0, 1000, 300), section, frame('bottom', 'Footer', 0, 700, 1000, 200)] });
  const motion = [fade('L', 0, -100), fade('S1', 0, 100), fade('S2', 100, 100), fade('S3', 200, 100), fade('S4', 300, 100)];
  return { tree: root, motion };
}

(async () => {
  // unit: timing from keyframes (with and without the leading HOLD keyframe)
  const t1 = motionTiming([{ field: 'OPACITY', track: { baseValue: { value: 1 }, keyframes: [{ timelinePosition: 0, easing: { type: 'HOLD' }, value: { value: 0 } }, { timelinePosition: 0.3, value: { value: 0 } }, { timelinePosition: 1.3, value: { value: 1 } }] } }]);
  assert.equal(t1.delay, 0.3); assert.equal(Math.round(t1.duration * 100) / 100, 1);
  const t2 = motionTiming([{ field: 'OPACITY', track: { baseValue: { value: 1 }, keyframes: [{ timelinePosition: 0, value: { value: 0 } }, { timelinePosition: 1, value: { value: 1 } }] } }]);
  assert.equal(t2.delay, 0); assert.equal(t2.duration, 1);
  // unit: hidden state fades and slides; inside auto layout it only fades
  const free = scene('FRAME'); free.x = 50; free.y = 5; free.parent = scene('FRAME');
  assert.equal(applyHidden(free, { OPACITY: { from: 0, to: 1 }, TRANSLATION_X: { from: 100, to: 0 } }), false);
  assert.equal(free.opacity, 0); assert.equal(free.x, 150);
  const inAL = scene('FRAME'); inAL.x = 50; inAL.parent = scene('FRAME'); inAL.parent.layoutMode = 'VERTICAL';
  assert.equal(applyHidden(inAL, { OPACITY: { from: 0, to: 1 }, TRANSLATION_X: { from: 100, to: 0 } }), true);
  assert.equal(inAL.opacity, 0); assert.equal(inAL.x, 50, 'no move inside auto layout');

  // end to end
  const { tree, motion } = sectionTree();
  const screen = { tree, motion, pageIndex: 0, width: 1000 };
  const ctx = newCtx({ components: true, hover: false, entrance: true });
  const root = await buildNode(tree, ctx, false);
  page.appendChild(root);
  const sec0 = root.children.find((c) => c.name === 'Section — CASE / DEMO');
  const rc = sec0.children.find((c) => c.name === 'Right column');
  rc.layoutMode = 'VERTICAL';                       // the four steps sit in an auto-layout column
  const index = root.children.indexOf(sec0), x0 = sec0.x, y0 = sec0.y;
  await buildPageEntrances([screen], ctx);

  const set = made.sets.find((s) => /^Entrance/.test(s.name));
  assert.ok(set, 'entrance component set created');
  assert.equal(JSON.stringify(set.children.map((c) => c.name)), JSON.stringify(['State=Default', 'State=Hidden', 'State=Step 1', 'State=Step 2', 'State=Step 3', 'State=Done']));
  const [dflt, hidden, s1, s2, s3, done] = set.children;
  const anim = (comp) => comp.findAll((n) => / · anim\d+$/.test(n.name));
  assert.equal(anim(dflt).length, 5);
  assert.equal(new Set(anim(dflt).map((n) => n.name)).size, 5, 'animated layers get unique names for Smart Animate');
  assert.ok(anim(dflt).every((n) => n.opacity === 1), 'Default keeps the complete design');
  assert.ok(anim(hidden).every((n) => n.opacity === 0), 'Hidden hides every target');
  const vis = (c) => anim(c).filter((n) => n.opacity === 1).length;
  assert.equal(JSON.stringify([vis(hidden), vis(s1), vis(s2), vis(s3), vis(done)]), JSON.stringify([0, 2, 3, 4, 5]), 'left + step 1 first, then one step per 100 ms');
  const leftHidden = anim(hidden).find((n) => / · anim1$/.test(n.name));
  assert.equal(leftHidden.x, 20 - 300, 'left block starts 100% to the left');
  const stepHidden = anim(hidden).find((n) => / · anim2$/.test(n.name));
  assert.equal(stepHidden.x, 340, 'steps inside auto layout only fade');
  assert.equal(ctx.stats.entranceSkippedMoves, 4);

  const r = (c) => c.reactions[0];
  assert.equal(r(dflt).trigger.type, 'AFTER_TIMEOUT'); assert.equal(r(dflt).trigger.timeout, 0.01); assert.equal(r(dflt).actions[0].transition, null);
  assert.equal(r(dflt).actions[0].destinationId, hidden.id);
  assert.equal(r(hidden).trigger.type, 'MOUSE_ENTER'); assert.equal(r(hidden).trigger.delay, 0);
  assert.equal('deprecatedVersion' in r(hidden).trigger, false, 'Figma Desktop rejects deprecatedVersion');
  assert.equal(r(hidden).actions[0].destinationId, s1.id);
  assert.equal(r(hidden).actions[0].transition.type, 'SMART_ANIMATE'); assert.equal(r(hidden).actions[0].transition.duration, 1);
  for (const [a, b] of [[s1, s2], [s2, s3], [s3, done]]) {
    assert.equal(r(a).trigger.type, 'AFTER_TIMEOUT'); assert.equal(r(a).trigger.timeout, 0.1); assert.equal(r(a).actions[0].destinationId, b.id);
  }
  assert.equal(done.reactions.length, 0, 'Done stays put: no way back to hidden');

  const inst = root.children[index];
  assert.equal(inst.type, 'INSTANCE'); assert.equal(inst.mainComponent, dflt);
  assert.equal(inst.name, 'Section — CASE / DEMO');
  assert.equal(inst.x, x0); assert.equal(inst.y, y0);
  assert.equal(root.children.length, 3, 'siblings untouched');
  assert.equal(ctx.stats.entrances, 1);

  // option off: nothing is converted
  made.sets.length = 0; page.children.length = 0;
  const off = newCtx({ components: true, hover: false, entrance: false });
  const root2 = await buildNode(sectionTree().tree, off, false);
  page.appendChild(root2);
  await buildPageEntrances([{ ...sectionTree(), pageIndex: 0, width: 1000 }], off);
  assert.equal(made.sets.length, 0, 'entrance option off: no component set');
  console.log('PASS in-page entrance: 6-state chain (Default/Hidden/Step n/Done), Mouse enter -> after-delay steps, fade-only inside auto layout, option off');
})().catch((e) => { console.error(e); process.exitCode = 1; });
