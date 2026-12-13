const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const controls = new Map();
const popupTab = { id: 31, url: 'https://fixture.test/' };
const emulation = [];
let width = 900;
let activeCapture;
let injectionStarted;
let exported;
const control = id => {
  if (!controls.has(id)) controls.set(id, {
    checked: false, value: 'all', style: {}, classList: { toggle() {} },
    setAttribute() {}, addEventListener(name, cb) { this[name] = cb; },
  });
  return controls.get(id);
};
const document = {
  getElementById: control,
  body: { appendChild() {} },
  createElement() { return { click() {}, remove() {} }; },
};
const testUrl = class extends URL {
  static createObjectURL(blob) { exported = blob; return 'blob:fixture'; }
  static revokeObjectURL() {}
};
const chrome = {
  tabs: { query: async () => [popupTab] },
  runtime: { onMessage: { addListener() {} } },
  permissions: { request: async () => false },
  debugger: {
    async attach() { emulation.push('attach'); },
    async sendCommand(_, command, options) {
      if (command === 'Emulation.setDeviceMetricsOverride') width = options.width;
      if (command === 'Emulation.clearDeviceMetricsOverride') {
        width = 900;
        emulation.push('clear');
      }
    },
    async detach() { emulation.push('detach'); },
  },
  scripting: {
    async executeScript(request) {
      if (request.files) {
        assert.deepEqual(Array.from(request.files), ['content.js']);
        return [];
      }
      if (!request.args) {
        if (String(request.func).includes('scrollX')) return [{ documentId: 'fixture-document', result: { x: 0, y: 47 } }];
        return [{ result: width }];
      }
      const [arg] = request.args;
      if (request.target.documentIds) {
        assert.deepEqual(Array.from(request.target.documentIds), ['fixture-document']);
        assert.equal(arg.y, 47);
        emulation.push('restore scroll');
        return [];
      }
      if (typeof arg === 'string') {
        assert.equal(arg, activeCapture.id);
        activeCapture.resolve([{ result: { cancelled: true } }]);
        return [];
      }
      if (injectionStarted) {
        return new Promise(resolve => {
          activeCapture = { id: arg.requestId, resolve };
          injectionStarted();
        });
      }
      return [{ result: sheet(arg.device, width, arg.pageReused) }];
    },
  },
};

function sheet(device, width, pageReused) {
  return { meta: {
    schema: 1, version: '1.5.1', device, viewport: { width }, stats: { variables: { total: 0 } },
    captureReport: { motion: { pageReused: !!pageReused } },
  }, motion: [{ fixture: device }], tree: { id: 'root' } };
}

const sandbox = vm.createContext({
  document, chrome, Blob, URL: testUrl, AbortController, DOMException, crypto,
  setTimeout: (fn, delay) => setTimeout(fn, delay > 500 ? 0 : delay),
  clearTimeout,
});
vm.runInContext(fs.readFileSync(path.join(__dirname, '../popup.js'), 'utf8') +
  '\nglobalThis.api = {onAction, buildSiteResult, mergeBreakpoints};', sandbox);

async function main() {
  await new Promise(resolve => setImmediate(resolve));
  const { onAction, buildSiteResult } = sandbox.api;
  await onAction('download');
  assert.ok(exported, control('status').textContent);
  const result = JSON.parse(await exported.text());
  assert.equal(result.meta.schema, 1);
  assert.equal(result.meta.captureReport, undefined);
  assert.deepEqual(result.breakpoints.map(s => s.meta.viewport.width), [390, 768, 1440]);
  assert.deepEqual(result.breakpoints.map(s => s.meta.captureReport.motion.pageReused), [false, true, true]);
  assert.deepEqual(result.breakpoints.map(s => s.motion[0].fixture), ['mobile', 'tablet', 'desktop']);
  assert.deepEqual(emulation, ['attach', 'clear', 'detach', 'restore scroll']);
  const site = buildSiteResult([{ url: popupTab.url, result }, {
    url: popupTab.url + 'second', result: sheet('current', 900, false),
  }]);
  assert.equal(site.pages[0].breakpoints[1].motion[0].fixture, 'tablet');
  assert.equal(site.pages[1].motion[0].fixture, 'current');
  assert.equal(site.pages[1].meta.captureReport.motion.pageReused, false);
  assert.equal(site.meta.captureReport, undefined);

  exported = null;
  const started = new Promise(resolve => { injectionStarted = resolve; });
  const action = onAction('download');
  await started;
  await control('btnCancel').click();
  await action;
  assert.equal(exported, null);
  assert.equal(control('status').textContent, '已取消擷取');
  assert.deepEqual(emulation, ['attach', 'clear', 'detach', 'restore scroll', 'attach', 'clear', 'detach', 'restore scroll']);
  console.log('PASS popup download, page/screen report scoping, reused-document flags, cancellation and debugger teardown (Chrome API mock)');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
