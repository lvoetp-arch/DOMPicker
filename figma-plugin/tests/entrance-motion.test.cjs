const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

let nextId = 0;
const page = { children: [] };
function createNode(type) {
  const node = {
    id: 'fig-' + ++nextId, type, children: [], opacity: 1, tracks: new Map(),
    resize(width, height) { this.width = width; this.height = height; },
    appendChild(child) {
      child.remove();
      this.children.push(child);
      child.parent = this;
    },
    insertChild(index, child) {
      child.remove();
      this.children.splice(index, 0, child);
      child.parent = this;
    },
    remove() {
      this.parent.children = this.parent.children.filter(n => n !== this);
    },
    setPluginData() {},
    get timelines() { return this.timeline ? [this.timeline] : []; },
    applyManualKeyframeTrack(field, track) {
      assert.equal(field.type, 'PROPERTY');
      assert.ok(track.keyframes.length >= 2);
      this.tracks.set(field.name, track);
      let root = this;
      while (root.parent !== page) root = root.parent;
      root.timeline ||= { id: root.id + '-timeline', duration: 0 };
    },
    setTimelineDuration(id, duration) {
      assert.equal(id, this.timeline.id);
      this.timeline.duration = duration;
    },
  };
  page.children.push(node);
  node.parent = page;
  return node;
}
const figma = {
  showUI() {}, clientStorage: {getAsync: async () => null}, ui: {postMessage() {}},
  motion: {}, currentPage: page, createFrame: () => createNode('FRAME'), createRectangle: () => createNode('RECTANGLE'),
};
const ctx = vm.createContext({figma, __html__: '', setTimeout, clearTimeout});
vm.runInContext(fs.readFileSync(path.join(__dirname, '../code.js'), 'utf8') +
  '\nglobalThis.testing = { entranceTracks, buildMotionScenes, newCtx };', ctx);
const { entranceTracks, buildMotionScenes, newCtx } = ctx.testing;
const node = (id, x, y, tag, children) => ({id,name:id,type:children ? 'FRAME' : 'RECTANGLE',x,y,width:400,height:200,tag,children});
function motion(targetId, name, transform, delayMs, source = 'web-animations') {
  return {
    targetId, targetKey: targetId, supportLevel: 'data-only',
    trigger: { kind: source === 'css-keyframes' ? 'unknown' : 'viewport-entry' },
    timing: [{ name, source, durationMs: 1000, delayMs, easing:'ease', keyframes:[
      {offset:0,easing:'ease',opacity:'0',transform},
      {offset:1,easing:'ease',opacity:'1',transform:'translateZ(0px)'},
    ] }],
  };
}
const left = motion('left', 'fadeInLeft', 'translate3d(-100%, 0px, 0px)', 0);
const right = motion('right', 'fadeInRight', 'translate3d(100%, 0px, 0px)', 300);
const down = motion('down', 'fadeInUp', 'translate3d(0px, 100%, 0px)', 100, 'css-keyframes');
const tracks = Object.fromEntries(entranceTracks(right, node('right',0,0)).map(t => [t.field,t.track]));
assert.deepEqual(Array.from(tracks.TRANSLATION_X.keyframes, k => [k.timelinePosition,k.value.value]), [[0,400],[.3,400],[1.3,0]]);
assert.equal(tracks.TRANSLATION_X.keyframes[0].easing.type, 'HOLD');
assert.deepEqual(Array.from(tracks.OPACITY.keyframes, k => k.value.value), [0,0,1]);
assert.equal(entranceTracks(left,node('left',0,0)).find(t => t.field === 'TRANSLATION_X').track.keyframes[0].value.value, -400);
assert.equal(entranceTracks(down,node('down',0,0)).find(t => t.field === 'TRANSLATION_Y').track.keyframes[0].value.value, 200);
assert.equal(entranceTracks({...left,trigger:{kind:'unknown'}},node('left',0,0)).length, 0);

(async () => {
  const tree = node('root',0,0,'html',[node('body',0,0,'body',[
    node('case',0,500,'section',[node('left',20,15),node('right',130,15)]),
    node('other',0,1000,'section',[node('down',0,20)]),
  ])]);
  const main = createNode('FRAME');
  main.name = 'Design';
  const report = newCtx({motion:true});
  const result = await buildMotionScenes([{tree,url:'https://example.test/',width:1440,motion:[left,right,down]}],report,500);
  assert.equal(result.length,2);
  assert.equal(main.tracks.size,0);
  assert.equal(page.children[1].timeline.duration,1.3);
  assert.equal(page.children[2].timeline.duration,1.1);
  assert.equal(report.stats.motionTracks,6);
  const anchored = page.children[1].children[0].children[0];
  assert.equal(anchored.x,20);
  assert.equal(anchored.y,15);
  assert.equal(anchored.children[0].x,0);
  delete figma.motion;
  const unavailable = newCtx({motion:true});
  assert.equal((await buildMotionScenes([{tree,motion:[left]}],unavailable,500)).length,0);
  assert.match(unavailable.warnings.join(' '), /Motion/);
  console.log('PASS native Motion API mock: three directions, fade, delays, top-level timeline duration and unsupported runtime');
})().catch(e => { console.error(e); process.exitCode = 1; });
