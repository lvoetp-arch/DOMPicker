// S3B fix7 — tabs/accordion states -> variants with Change-to controls (Figma API mock; NOT a Figma Desktop run).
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
// 摺疊 2 項：狀態 0、1 展開對應項目，2＝全部收合（比較矮）
const rows = (s) => [0, 1].map((k) => frame('h' + s + k, 'Header ' + k, 300, 40, { tag: 'button', stateTo: s === k ? 2 : k, interactive: { label: 'h' + k }, y: k * 40, hover: { changes: [] }, component: { key: 'c_x', main: false } }));
const tree = (complete) => frame('page', 'Page', 1000, 800, { children: [frame('acc', 'Accordion list', 300, 140, {
  states: { kind: 'accordion', count: 3, start: 0 },
  children: rows(0).concat([frame('s1', 'Accordion list', 300, 160, { viewState: 1, children: rows(1) })])
    .concat(complete ? [frame('s2', 'Accordion list', 300, 80, { viewState: 2, children: rows(2) })] : []),
})] });

(async () => {
  const ctx = newCtx({ components: true, hover: true });
  const pageFrame = await buildNode(tree(true), ctx, false);
  assert.equal(made.sets.length, 1, 'only the state set; controls stay plain layers');
  assert.equal(JSON.stringify(made.components.map((c) => c.name)), JSON.stringify(['State=1', 'State=2', 'State=3']));
  assert.ok(made.components.every((c) => c.width === 300 && c.height === 160), 'all variants use the largest size');
  assert.equal(pageFrame.children.length, 1);
  assert.equal(pageFrame.children[0].type, 'INSTANCE');
  assert.equal(pageFrame.children[0].mainComponent, made.components[0]);
  const wiring = made.components.map((c) => c.findAll((n) => n.getPluginData('w2f-state-to') !== '')
    .map((n) => made.components.findIndex((m) => m.id === n.reactions[0]?.actions[0].destinationId)));
  assert.equal(JSON.stringify(wiring), JSON.stringify([[2, 1], [0, 2], [0, 1]]));
  assert.equal(made.components[0].findAll((n) => n.reactions.length)[0].reactions[0].actions[0].navigation, 'CHANGE_TO');
  assert.equal(ctx.stats.stateLinks, 6);
  console.log('PASS states -> 3 variants, same size, per-state Change to, instance on page, controls not componentized');

  made.sets.length = 0; made.components.length = 0;
  const ctx2 = newCtx({ components: true, hover: false });
  const fallback = await buildNode(tree(false), ctx2, false);
  assert.equal(made.sets.length, 0);
  assert.equal(fallback.children[0].type, 'FRAME');
  assert.ok(ctx2.warnings.some((w) => /狀態不完整/.test(JSON.stringify(w))));
  console.log('PASS incomplete states fall back to a single frame with a warning');
})().catch((e) => { console.error(e); process.exitCode = 1; });
