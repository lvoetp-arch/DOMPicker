// S3B fix4 — carousel states -> component set with Change-to controls (Figma API mock; NOT a Figma Desktop run).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

let seq = 0;
function scene(type) {
  return {
    id: 'f' + (++seq), type, name: '', x: 0, y: 0, width: 0, height: 0, children: [], parent: null, reactions: [], _data: {}, fills: [],
    resize(w, h) { this.width = w; this.height = h; }, resizeWithoutConstraints(w, h) { this.width = w; this.height = h; },
    appendChild(c) { if (c.parent) c.parent.children = c.parent.children.filter((k) => k !== c); c.parent = this; this.children.push(c); },
    insertChild(i, c) { this.appendChild(c); },
    remove() { if (this.parent) this.parent.children = this.parent.children.filter((k) => k !== this); this.parent = null; },
    setPluginData(k, v) { this._data[k] = String(v); }, getPluginData(k) { return this._data[k] || ''; },
    async setReactionsAsync(r) { this.reactions = r; },
    findAll(t) { const o = []; (function w(x) { for (const c of x.children) { if (t(c)) o.push(c); w(c); } })(this); return o; },
  };
}
const page = scene('PAGE');
const made = { components: [], sets: [], instances: [] };
const figma = {
  showUI() {}, ui: { postMessage() {} }, clientStorage: { getAsync: async () => null }, loadFontAsync: async () => {},
  base64Decode: (s) => Buffer.from(s, 'base64'),
  createFrame: () => scene('FRAME'), createRectangle: () => scene('RECTANGLE'), createText: () => scene('TEXT'),
  createComponentFromNode(node) {
    node.type = 'COMPONENT'; made.components.push(node);
    node.createInstance = () => { const i = scene('INSTANCE'); i.mainComponent = node; made.instances.push(i); return i; };
    return node;
  },
  combineAsVariants(comps, parent) { const set = scene('COMPONENT_SET'); for (const c of comps) set.appendChild(c); parent.appendChild(set); made.sets.push(set); return set; },
  currentPage: page,
};
const sandbox = vm.createContext({ figma, __html__: '', setTimeout, clearTimeout, console });
vm.runInContext(fs.readFileSync(path.join(__dirname, '../code.js'), 'utf8') + '\nglobalThis.api = {newCtx, buildNode};', sandbox);
const { newCtx, buildNode } = sandbox.api;

const frame = (id, name, w, h, extra = {}) => ({ id, type: 'FRAME', tag: 'div', name, x: 0, y: 0, width: w, height: h, children: [], ...extra });
function slide(label, active) {
  return [
    frame('c' + label, 'Slide content ' + label, 800, 300),
    frame('p' + label, 'Button — 上一張', 60, 300, { tag: 'button', slide: 'prev', interactive: { label: '上一張' } }),
    frame('n' + label, 'Button — 下一張', 60, 300, { tag: 'button', slide: 'next', interactive: { label: '下一張' }, x: 740 }),
    frame('d' + label, 'Indicators', 120, 20, { y: 280, children: [0, 1, 2].map((k) => frame('dot' + label + k, 'Dot ' + k, 16, 4, { tag: 'button', slideTo: k, interactive: { label: 'dot' + k }, x: k * 30, name: 'Dot ' + k + (k === active ? ' active' : '') })) }),
  ];
}
function carouselTree(withAllStates, meta) {
  const states = [1, 2].filter((i) => withAllStates || i === 1).map((i) => frame('st' + i, 'Carousel', 800, 300, { carouselState: i, children: slide(String(i), i) }));
  const root = frame('car', 'Carousel', 800, 300, { carousel: Object.assign({ count: 3, start: 0 }, meta || {}), children: slide('0', 0).concat(states) });
  return frame('page', 'Page', 1000, 800, { children: [root] });
}

(async () => {
  const ctx = newCtx({ components: true, hover: false });
  const pageFrame = await buildNode(carouselTree(true), ctx, false);
  page.appendChild(pageFrame);

  assert.equal(made.sets.length, 1, 'one component set');
  assert.equal(JSON.stringify(made.components.map((c) => c.name)), JSON.stringify(['Slide=1', 'Slide=2', 'Slide=3']));
  assert.ok(/^Carousel/.test(made.sets[0].name));
  assert.equal(pageFrame.children.length, 1);
  assert.equal(pageFrame.children[0].type, 'INSTANCE', 'home page holds an instance of the first slide');
  assert.equal(pageFrame.children[0].mainComponent, made.components[0]);

  const [c1, c2, c3] = made.components;
  const dest = (comp, kind) => comp.findAll((n) => n.getPluginData('w2f-slide') === kind)[0].reactions[0].actions[0];
  assert.equal(dest(c1, 'next').destinationId, c2.id); assert.equal(dest(c1, 'prev').destinationId, c3.id);
  assert.equal(dest(c2, 'next').destinationId, c3.id); assert.equal(dest(c2, 'prev').destinationId, c1.id);
  assert.equal(dest(c3, 'next').destinationId, c1.id); assert.equal(dest(c3, 'prev').destinationId, c2.id);
  assert.equal(dest(c1, 'next').navigation, 'CHANGE_TO');
  // dots jump to their slide; the dot of the current slide stays unwired
  const dot = (comp, k) => comp.findAll((n) => n.getPluginData('w2f-slide-to') === String(k))[0];
  assert.equal(dot(c1, 2).reactions[0].actions[0].destinationId, c3.id);
  assert.equal(dot(c2, 0).reactions[0].actions[0].destinationId, c1.id);
  assert.equal(dot(c2, 1).reactions.length, 0);
  assert.equal(ctx.stats.carouselLinks, 12);
  assert.equal(ctx.stats.carousels, 1);
  assert.equal(c1.findAll((n) => n.name === 'Carousel').length, 0, 'no state subtree leaked into slide 1');

  assert.ok(!c1.reactions.length && !c2.reactions.length && !c3.reactions.length, 'manual carousel: no timed reactions');

  // autoplay: each slide advances to the next after its own interval, wrapping around
  made.components.length = 0; made.sets.length = 0; page.children.length = 0;
  const ctxA = newCtx({ components: true, hover: false });
  await buildNode(carouselTree(true, { autoplay: true, wrap: true, intervals: [4000, 5000, 6000] }), ctxA, false);
  const [a1, a2, a3] = made.components;
  const timer = (c) => c.reactions[0];
  assert.equal(timer(a1).trigger.type, 'AFTER_TIMEOUT'); assert.equal(timer(a1).trigger.timeout, 4);
  assert.equal(timer(a2).trigger.timeout, 5); assert.equal(timer(a3).trigger.timeout, 6);
  assert.equal(timer(a1).actions[0].destinationId, a2.id); assert.equal(timer(a2).actions[0].destinationId, a3.id);
  assert.equal(timer(a3).actions[0].destinationId, a1.id, 'last slide wraps to the first');
  assert.equal(ctxA.stats.carouselAutoplay, 3);

  // autoplay without wrapping: the last slide stays
  made.components.length = 0; made.sets.length = 0; page.children.length = 0;
  const ctxB = newCtx({ components: true, hover: false });
  await buildNode(carouselTree(true, { autoplay: true, wrap: false, intervals: [3000, 3000, 3000] }), ctxB, false);
  assert.equal(made.components[2].reactions.length, 0, 'no timer on the last slide when wrap is off');
  assert.equal(made.components[1].reactions[0].actions[0].destinationId, made.components[2].id);

  // incomplete states: keep the single captured slide and report it
  made.components.length = 0; made.sets.length = 0; page.children.length = 0;
  const ctx2 = newCtx({ components: true, hover: false });
  const partial = await buildNode(carouselTree(false), ctx2, false);
  assert.equal(made.sets.length, 0, 'no component set from an incomplete carousel');
  assert.equal(partial.children[0].type, 'FRAME', 'single slide frame kept');
  assert.ok(ctx2.warnings.some((w) => /狀態不完整/.test(JSON.stringify(w))));
  console.log('PASS carousel -> 3-variant component set; next/prev wrap; dots jump; autoplay timers (wrap / no-wrap); incomplete carousel falls back with a warning');
})().catch((e) => { console.error(e); process.exitCode = 1; });
