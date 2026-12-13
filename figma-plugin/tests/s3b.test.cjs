const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function scene(type) {
  return {
    type,
    children: [],
    resize(width, height) { Object.assign(this, { width, height }); },
    appendChild(child) { this.children.push(child); },
    setPluginData() {},
  };
}
const figma = {
  showUI() {},
  clientStorage: { getAsync: async () => null },
  ui: { postMessage() {} },
  loadFontAsync: async () => {},
  createImage: bytes => { if (!bytes.length) throw Error('bad PNG'); return { hash: 'png' }; },
  createImageAsync: async () => { throw Error('offline'); },
  base64Decode: s => Buffer.from(s, 'base64'),
  createFrame: () => scene('FRAME'),
  createRectangle: () => scene('RECTANGLE'),
  createText: () => scene('TEXT'),
};
const sandbox = vm.createContext({ figma, __html__: '', setTimeout, clearTimeout });
vm.runInContext(fs.readFileSync(path.join(__dirname, '../code.js'), 'utf8') +
  '\nglobalThis.api = {screensOf, captureReportsOf, newCtx, buildNode};', sandbox);
const { screensOf, captureReportsOf, newCtx, buildNode } = sandbox.api;

async function main() {
  const r = { motion: { captured: 1, observed: 1 }, assets: { embedded: 1 }, media: {} };
  const old = { id: 'root', type: 'FRAME' };
  const motion = [{ targetId: 'n1', supportLevel: 'data-only' }];
  const screens = screensOf({ pages: [
    { url: 'https://fixture.test/a?private=1', breakpoints: [
      { device: 'mobile', width: 390, meta: { captureReport: r }, tree: old, motion },
      { device: 'desktop', width: 1440, meta: {}, tree: old },
    ] },
    { url: 'https://fixture.test/b', tree: old, motion, meta: { device: 'desktop', captureReport: r } },
  ] });
  assert.equal(screens.length, 3);
  assert.equal(screens[0].motion, motion);
  assert.equal(screens[1].motion.length, 0);
  assert.equal(screens[2].motion, motion);
  const reports = captureReportsOf(screens);
  assert.equal(reports[0].path, '/a');
  assert.equal(reports[0].width, 390);
  assert.equal(reports[0].report, r);
  assert.equal(reports[1].report, null);
  assert.equal(reports[2].path, '/b');
  assert.equal(captureReportsOf(screensOf({ tree: old }))[0].report, null);

  const ctx = newCtx({ components: false, hover: false });
  const node = { id: 'n1', type: 'IMAGE', name: 'Video', width: 130, height: 60, x: 0, y: 0 };
  const missing = await buildNode({ ...node, media: {
    kind: 'video', method: 'placeholder', status: 'missing', reason: 'video-frame-unavailable',
  } }, ctx, false);
  assert.equal(missing.width, 130);
  assert.match(missing.name, /video-frame-unavailable/);
  assert.equal(missing.children.length, 1);
  assert.equal(missing.fills[0].type, 'SOLID');

  const url = 'data:image/png;base64,AA==';
  const preview = await buildNode({ ...node, media: { kind: 'video', method: 'video-frame', status: 'preview' },
    image: { src: url }, fills: [{ type: 'IMAGE', url }] }, ctx, false);
  assert.equal(preview.type, 'RECTANGLE');
  assert.equal(preview.fills[0].imageHash, 'png');

  const remote = 'https://fixture.test/pic.png?private=1';
  const fallback = await buildNode({ ...node, media: { kind: 'img', method: 'image', status: 'remote-fallback' },
    image: { src: remote }, fills: [{ type: 'IMAGE', url: remote }] }, ctx, false);
  assert.match(fallback.name, /figma-image-load-failed/);
  assert.ok(!JSON.stringify(ctx.warnings).includes('private'));
  const legacy = await buildNode({ ...node, image: { src: url }, fills: [{ type: 'IMAGE', url }] }, ctx, false);
  assert.equal(legacy.fills[0].imageHash, 'png');
  assert.equal(legacy.name, 'Video');
  const layerName = 'Store cover';
  const bad = await buildNode({
    ...node, name: layerName, type: 'RECTANGLE', id: 'n407',
    fills: [{ type: 'IMAGE', url: 'data:image/png;base64,', captureStatus: 'embedded' }],
  }, ctx, false);
  assert.equal(bad.fills[0].type, 'SOLID');
  assert.ok(ctx.warnings.some(w => w.includes('n407') && w.includes(layerName) && w.includes('figma-image-decode')));
  console.log('PASS schema 1 screen scope, report projection, legacy preview, static PNG, media placeholder and redacted import failure (Figma API mock)');
}

main().catch(e => { console.error(e); process.exitCode = 1; });
