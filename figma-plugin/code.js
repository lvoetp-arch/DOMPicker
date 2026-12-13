/* Web2Figma Pro — Figma plugin main thread (plain JavaScript, no build step)
 *
 * 讀取 Chrome 擴充功能 Web2Figma Pro 匯出的 JSON（schema 1），
 * 在畫布上建立 Frame / Text / SVG / 圖片、Local Variables、Auto Layout 與 Effects。
 */

figma.showUI(__html__, { width: 400, height: 600, themeColors: true });

const COLLECTION_NAME = 'Imported Web Tokens';
const BLUR_SCALE = 2; // Figma 的模糊半徑約為 CSS blur() 的 2 倍；覺得太糊／太淡可以改這裡
const IMAGE_TIMEOUT_MS = 15000;
const IMAGE_CONCURRENCY = 4;
const YIELD_EVERY = 25;
const MAX_HOVER_SETS = 150;
const MAX_WARNINGS = 60;
const PLACEHOLDER = { type: 'SOLID', color: { r: 0.9, g: 0.9, b: 0.9 }, opacity: 1 };

let cancelled = false;
let running = false;

const post = (m) => figma.ui.postMessage(m);
const errMsg = (e) => (e && e.message ? e.message : String(e));
const yieldNow = () => new Promise((r) => setTimeout(r, 0));
const clamp01 = (v) => Math.min(1, Math.max(0, Number(v) || 0));

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('逾時（' + ms / 1000 + ' 秒）')), ms);
    promise.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); }
    );
  });
}

/* ------------------------------------------------------------------ */
/* messaging                                                           */
/* ------------------------------------------------------------------ */

figma.clientStorage.getAsync('w2f-options').then((o) => post({ type: 'init', options: o || null })).catch(() => post({ type: 'init', options: null }));

figma.ui.onmessage = async (msg) => {
  if (!msg) return;
  if (msg.type === 'cancel') { cancelled = true; return; }
  if (msg.type === 'saveOptions') {
    try { await figma.clientStorage.setAsync('w2f-options', msg.options); } catch (e) { /* ignore */ }
    return;
  }
  if (msg.type === 'scanFlow') {
    try { await scanFlow(); } catch (e) { post({ type: 'flowError', message: errMsg(e) }); }
    return;
  }
  if (msg.type === 'setLink') {
    try { await setLink(msg.id, msg.dest || ''); post({ type: 'linkSet', id: msg.id, dest: msg.dest || '' }); } catch (e) { post({ type: 'flowError', message: errMsg(e) }); }
    return;
  }
  if (msg.type === 'focus') {
    try {
      const n = await figma.getNodeByIdAsync(msg.id);
      if (n && n.type !== 'PAGE' && n.type !== 'DOCUMENT') {
        figma.currentPage.selection = [n];
        figma.viewport.scrollAndZoomIntoView([n]);
      }
    } catch (e) { /* ignore */ }
    return;
  }
  if (msg.type === 'import') {
    if (running) return;
    running = true;
    cancelled = false;
    try {
      await runImport(msg.data, msg.options || {});
    } catch (e) {
      post({ type: 'error', message: errMsg(e) });
    } finally {
      running = false;
    }
  }
};

/* ------------------------------------------------------------------ */
/* context / helpers                                                   */
/* ------------------------------------------------------------------ */

function newCtx(options) {
  return {
    run: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
    options: {
      variables: options.variables !== false,
      autoLayout: options.autoLayout !== false,
      components: options.components !== false,
      hover: options.hover !== false,
      motion: options.motion !== false,
      entrance: options.entrance !== false,
    },
    builtNodes: new Map(), // 擷取節點 -> 實際建立的 Figma 圖層（首頁進場動畫用）
    components: new Map(), // component key -> { comp }
    holder: null,
    categories: new Map(), componentPlan: new Map(), screenRoots: new Set(),
    hoverCount: 0,
    vars: new Map(), // css var name -> Figma Variable
    textStyles: new Map(),
    textStyleCounts: new Map(),
    tokenNamespace: "",
    fontCache: new Map(),
    fontFallbacks: new Set(),
    imageCache: new Map(),
    imageFailures: new Map(),
    imagesDone: 0,
    imagesTotal: 0,
    nodesTotal: 1,
    nodesDone: 0,
    root: null,
    warnings: [],
    stats: {
      variablesCreated: 0, variablesUpdated: 0, inferredColors: 0, inferredNumbers: 0, textStylesCreated: 0, textStylesApplied: 0, bindingFailures: 0, layers: 0, texts: 0, svgs: 0,
      imagesOk: 0, imagesFailed: 0, bound: 0, cancelled: false,
      componentDefs: 0, instances: 0, sharedGroups: 0, sharedCandidates: 0, textProperties: 0, categoryCount: 0, links: 0, linksNavigate: 0, linksUrl: 0,
      hoverSets: 0, hoverSkipped: 0, interactive: 0, screens: 0, flows: 0, motionTracks: 0,
    },
  };
}

function warn(ctx, text) {
  if (ctx.warnings.length < MAX_WARNINGS) ctx.warnings.push(text);
}

function progress(text, pct) {
  post({ type: 'progress', text, pct: Math.max(0, Math.min(100, Math.round(pct))) });
}

function imageSourceLabel(url) {
  const value = String(url || '');
  if (/^(data|blob|file):/i.test(value)) return value.split(':')[0] + ':';
  return value.split(/[?#]/)[0].replace(/^(https?:\/\/)[^/]*@/i, '$1').slice(0, 100);
}

const isSvgUrl = (u) => /^data:image\/svg\+xml/i.test(u || '') || /\.svg(\?|#|$)/i.test(u || '');

function walk(n, fn) {
  fn(n);
  if (n.children) for (const c of n.children) walk(c, fn);
}

/* ------------------------------------------------------------------ */
/* fonts                                                               */
/* ------------------------------------------------------------------ */

const WEIGHT_NAMES = { 100: 'Thin', 200: 'ExtraLight', 300: 'Light', 400: 'Regular', 500: 'Medium', 600: 'SemiBold', 700: 'Bold', 800: 'ExtraBold', 900: 'Black' };
const GENERIC_FAMILIES = /^(system-ui|ui-sans-serif|ui-serif|ui-monospace|ui-rounded|-apple-system|blinkmacsystemfont|sans-serif|serif|monospace|cursive|fantasy|inherit|initial)$/i;

function weightName(w) {
  const k = Math.min(900, Math.max(100, Math.round((Number(w) || 400) / 100) * 100));
  return WEIGHT_NAMES[k];
}

function styleVariants(weight, italic) {
  const base = weightName(weight);
  const names = [base];
  const spaced = base.replace(/(Extra|Semi)(Light|Bold)/, '$1 $2');
  if (spaced !== base) names.push(spaced);
  if (!italic) return names;
  return names.map((s) => (s === 'Regular' ? 'Italic' : s + ' Italic'));
}

async function tryLoad(family, style) {
  try {
    await figma.loadFontAsync({ family, style });
    return { family, style };
  } catch (e) {
    return null;
  }
}

/** 先試網頁字體，找不到就降級為 Inter（Regular / Bold），永不拋出例外。 */
async function resolveFont(family, weight, fontStyle, ctx) {
  const italic = fontStyle === 'italic';
  const key = [family, weight, italic].join('|');
  if (ctx.fontCache.has(key)) return ctx.fontCache.get(key);

  let found = null;
  if (family && !GENERIC_FAMILIES.test(family)) {
    const variants = styleVariants(weight, italic);
    for (const s of variants) { found = await tryLoad(family, s); if (found) break; }
    if (!found) {
      const alt = Number(weight) >= 600 ? 'Bold' : 'Regular';
      found = await tryLoad(family, italic ? (alt === 'Regular' ? 'Italic' : alt + ' Italic') : alt);
    }
    if (!found) {
      ctx.fontFallbacks.add(family);
    }
  }
  if (!found) {
    const heavy = Number(weight) >= 600;
    for (const s of styleVariants(heavy ? 700 : (weight || 400), italic)) { found = await tryLoad('Inter', s); if (found) break; }
    if (!found) found = await tryLoad('Inter', heavy ? 'Bold' : 'Regular');
    if (!found) found = { family: 'Inter', style: 'Regular' }; // 已於一開始預載
  }
  ctx.fontCache.set(key, found);
  return found;
}

/* ------------------------------------------------------------------ */
/* variables                                                           */
/* ------------------------------------------------------------------ */

const sanitizeName = (s) => String(s).replace(/[.{}]/g, '_').replace(/\/{2,}/g, '/').replace(/^\/|\/$/g, '').trim();

// S1: infer exact-value primitive tokens across every captured screen.
// Never merge near colours, guess semantic roles or modify captured visual values.
function rgbaValue(color, alpha) {
  if (!color || !['r','g','b'].every(k => typeof color[k] === 'number' && Number.isFinite(color[k]) && color[k] >= 0 && color[k] <= 1)) return null;
  const a = alpha == null ? 1 : alpha;
  if (typeof a !== 'number' || !Number.isFinite(a) || a < 0 || a > 1) return null;
  return { r: color.r, g: color.g, b: color.b, a };
}
const colorKey = c => [c.r,c.g,c.b,c.a].join('|');
const hexColor = c => [c.r,c.g,c.b,c.a].map(v => Math.round(v*255).toString(16).padStart(2,'0')).join('').toUpperCase();
function textStyleKey(t) {
  return JSON.stringify([t.fontFamily || '', t.fontWeight || 400, t.fontStyle || 'normal', Math.max(1,Number(t.fontSize)||14), t.lineHeight && t.lineHeight.unit === 'PIXELS' ? Math.max(1,t.lineHeight.value) : 'AUTO', t.letterSpacing || 0, t.textDecoration || 'NONE', t.textCase || 'ORIGINAL']);
}
function prepareTokens(data, screens, ctx) {
  const vars = Object.assign(Object.create(null), data.variables || {});
  const groups = new Map();
  const add = (kind, value, obj, field, current) => {
    const isColor = kind === 'color';
    if (isColor ? !value : typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      if (current) delete obj[field];
      return;
    }
    const key = kind + '|' + (isColor ? colorKey(value) : String(value));
    const type = isColor ? 'COLOR' : 'FLOAT';
    const old = current && vars[current];
    const oldColor = old && old.type === 'COLOR' && rgbaValue(old.value, old.value && old.value.a);
    const valid = old && old.type === type && (isColor ? oldColor && colorKey(oldColor) === colorKey(value) : old.value === value);
    // Exported CSS names can conflict across breakpoints. Only trust equal values.
    if (current && !valid) delete obj[field];
    if (!groups.has(key)) groups.set(key, {kind,value,type,refs:[],existing:new Set()});
    const g = groups.get(key);
    g.refs.push({obj,field});
    if (valid) g.existing.add(current);
  };
  const paints = list => { for (const f of list || []) if (f.type === 'SOLID') add('color',rgbaValue(f.color,f.opacity),f,'boundVariableName',f.boundVariableName); };
  const effects = list => { for (const e of list || []) if (e.type === 'DROP_SHADOW' || e.type === 'INNER_SHADOW') add('color',rgbaValue(e.color,e.color && e.color.a),e,'boundVariableName',e.boundVariableName); };
  const visual = n => { paints(n.fills); paints(n.strokes); effects(n.effects); };
  for (const sc of screens) walk(sc.tree,n => {
    visual(n);
    for (const ch of (n.hover && n.hover.changes) || []) visual(ch);
    const bn = n.boundVariableNames || (n.boundVariableNames = {});
    const num = (kind,field,value) => add(kind,value,bn,field,bn[field]);
    if (n.type !== 'TEXT' && n.cornerRadius != null) num('radius','cornerRadius',n.cornerRadius);
    if (n.type !== 'TEXT' && n.strokes && n.strokes.length && n.strokeWeight != null) num('stroke','strokeWeight',n.strokeWeight);
    if (ctx.options.autoLayout && n.type === 'FRAME' && n.autoLayout && n.children && n.children.length) {
      const al=n.autoLayout, p=al.padding || {};
      num('spacing','itemSpacing',al.itemSpacing);
      for (const side of ['Top','Right','Bottom','Left']) num('spacing','padding'+side,p[side.toLowerCase()]);
    }
    // Retain exact explicit font bindings; typography inference uses Text Styles instead.
    if (n.type === 'TEXT' && n.text) {
      if (bn.fontSize) {
        const v=vars[bn.fontSize];
        if (!v || v.type !== 'FLOAT' || v.value !== n.text.fontSize) delete bn.fontSize;
      }
      const k=textStyleKey(n.text);
      ctx.textStyleCounts.set(k,(ctx.textStyleCounts.get(k)||0)+1);
    }
  });
  const usedNames = new Set(Object.values(vars).map(v=>v && v.figmaName).filter(Boolean));
  for (const [key,g] of groups) {
    if (g.refs.length < 2 && !g.existing.size) continue;
    if (g.refs.every(r => r.obj[r.field])) continue;
    // Keep different explicitly named tokens distinct even if they share a value.
    let name = g.existing.size === 1 ? Array.from(g.existing)[0] : null;
    if (!name) {
      name = '--w2f-inferred-' + key;
      while (Object.prototype.hasOwnProperty.call(vars,name)) name += '_';
      const base = g.kind === 'color' ? 'Primitive/Color/' + hexColor(g.value) : 'Primitive/' + g.kind + '/' + String(g.value).replace(/\./g,'_') + 'px';
      let figmaName=base, i=2;
      while(usedNames.has(figmaName)) figmaName=base+'_'+i++;
      usedNames.add(figmaName);
      vars[name]={name,figmaName,type:g.type,value:g.value,inferred:true};
    }
    for (const r of g.refs) if (!r.obj[r.field]) r.obj[r.field]=name;
  }
  return vars;
}

async function createVariables(data, ctx) {
  const entries = Object.values(data.variables || {}).filter(v=>v && v.value != null && (v.type==='COLOR' || v.type==='FLOAT'));
  if (!entries.length) return;
  // Isolate each import so a new website or repeated import cannot alter prior designs.
  const collections = await figma.variables.getLocalVariableCollectionsAsync();
  const names = new Set(collections.map(c=>c.name));
  let title=COLLECTION_NAME, suffix=2;
  while(names.has(title)) title=COLLECTION_NAME+' '+suffix++;
  const collection=figma.variables.createVariableCollection(title);
  ctx.tokenNamespace=title;
  const modeId=collection.modes[0].modeId;
  const used=new Set();
  let i=0;
  for (const v of entries) {
    if(cancelled) break;
    const type=v.type;
    const base=sanitizeName(v.figmaName || String(v.name||'').replace(/^--/,'').replace(/-+/g,'/'));
    if(!base) continue;
    let name=base,k=2;
    while(used.has(name)) name=base+'_'+k++;
    used.add(name);
    let variable;
    try {
      variable=figma.variables.createVariable(name,collection,type);
      if(type==='COLOR') variable.setValueForMode(modeId,{r:clamp01(v.value.r),g:clamp01(v.value.g),b:clamp01(v.value.b),a:clamp01(v.value.a==null?1:v.value.a)});
      else variable.setValueForMode(modeId,Number(v.value)||0);
      ctx.vars.set(v.name,variable);
      ctx.stats.variablesCreated++;
      if(v.inferred) ctx.stats[type==='COLOR'?'inferredColors':'inferredNumbers']++;
    } catch(e) {
      if(variable) try { variable.remove(); } catch (_) {}
      warn(ctx,'變數 '+v.name+' 建立失敗：'+errMsg(e));
    }
    if(++i%40===0) await yieldNow();
  }
}

async function applyTextStyle(node,t,n,ctx) {
  if(!ctx.options.variables || (n.boundVariableNames && n.boundVariableNames.fontSize)) return;
  const key=textStyleKey(t);
  if((ctx.textStyleCounts.get(key)||0)<2) return;
  try {
    let style=ctx.textStyles.get(key);
    if(!style) {
      style=figma.createTextStyle();
      try {
        style.name=(ctx.tokenNamespace || COLLECTION_NAME)+'/Typography/'+node.fontName.family+'/'+node.fontName.style+'/'+node.fontSize+'px/'+(ctx.textStyles.size+1);
        style.fontName=node.fontName; style.fontSize=node.fontSize;
        style.lineHeight=node.lineHeight; style.letterSpacing=node.letterSpacing;
        style.textCase=node.textCase; style.textDecoration=node.textDecoration;
        ctx.textStyles.set(key,style); ctx.stats.textStylesCreated++;
      } catch(e) { try {style.remove();} catch(_){} throw e; }
    }
    await node.setTextStyleIdAsync(style.id);
    ctx.stats.textStylesApplied++;
  } catch(e) { warn(ctx,'文字樣式建立或套用失敗：'+errMsg(e)); }
}

/* ------------------------------------------------------------------ */
/* images                                                              */
/* ------------------------------------------------------------------ */

async function loadImage(url, ctx) {
  if (!url) return null;
  if (ctx.imageCache.has(url)) return ctx.imageCache.get(url);
  const p = (async () => {
    let failureReason = 'unsupported-image-url';
    try {
      let img;
      if (/^data:image\/(png|jpe?g|gif|webp);base64,/i.test(url)) {
        const base64 = url.slice(url.indexOf(',') + 1);
        failureReason = base64.startsWith('REMOVED_') ? 'diagnostic-image-bytes-removed' : 'figma-image-decode';
        if (failureReason === 'diagnostic-image-bytes-removed') throw new Error(failureReason);
        img = figma.createImage(figma.base64Decode(base64));
      } else if (/^https?:/i.test(url)) {
        failureReason = 'figma-remote-image-load';
        img = await withTimeout(figma.createImageAsync(url), IMAGE_TIMEOUT_MS);
      } else {
        throw new Error('不支援的圖片網址');
      }
      ctx.stats.imagesOk++;
      return img;
    } catch (e) {
      ctx.stats.imagesFailed++;
      ctx.imageFailures.set(url, failureReason);
      warn(ctx, 'Figma 圖片載入失敗：' + imageSourceLabel(url) + ' · ' + failureReason);
      return null;
    } finally {
      ctx.imagesDone++;
      progress('正在下載圖片 ' + ctx.imagesDone + '/' + ctx.imagesTotal + '…', 10 + (ctx.imagesDone / Math.max(1, ctx.imagesTotal)) * 30);
    }
  })();
  ctx.imageCache.set(url, p);
  return p;
}

async function prefetchImages(urls, ctx) {
  ctx.imagesTotal = urls.length;
  if (!urls.length) return;
  let idx = 0;
  const worker = async () => {
    while (idx < urls.length && !cancelled) await loadImage(urls[idx++], ctx);
  };
  await Promise.all(Array.from({ length: Math.min(IMAGE_CONCURRENCY, urls.length) }, worker));
}

function utf8Decode(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length;) {
    const c = bytes[i++];
    if (c < 0x80) out += String.fromCharCode(c);
    else if (c < 0xe0) out += String.fromCharCode(((c & 0x1f) << 6) | (bytes[i++] & 0x3f));
    else if (c < 0xf0) out += String.fromCharCode(((c & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f));
    else {
      const cp = ((c & 0x07) << 18) | ((bytes[i++] & 0x3f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f);
      const s = cp - 0x10000;
      out += String.fromCharCode(0xd800 + (s >> 10), 0xdc00 + (s & 0x3ff));
    }
  }
  return out;
}

async function loadSvgText(src) {
  try {
    if (/^data:image\/svg\+xml/i.test(src)) {
      const comma = src.indexOf(',');
      const head = src.slice(0, comma);
      const body = src.slice(comma + 1);
      return /;base64/i.test(head) ? utf8Decode(figma.base64Decode(body)) : decodeURIComponent(body);
    }
    if (/^https?:/i.test(src) && typeof fetch === 'function') {
      const res = await withTimeout(fetch(src, { credentials: 'omit', referrerPolicy: 'no-referrer' }), IMAGE_TIMEOUT_MS);
      return await res.text();
    }
  } catch (e) { /* fall through */ }
  return null;
}

/* ------------------------------------------------------------------ */
/* paints / effects                                                    */
/* ------------------------------------------------------------------ */

/** CSS 角度（0 = 向上、順時針）→ Figma gradientTransform（反矩陣）。 */
function linearGradientTransform(angleDeg, w, h) {
  w = w || 1; h = h || 1;
  const th = (angleDeg * Math.PI) / 180;
  const dx = Math.sin(th);
  const dy = -Math.cos(th);
  const L = Math.abs(w * Math.sin(th)) + Math.abs(h * Math.cos(th));
  const p0x = w / 2 - (dx * L) / 2;
  const p0y = h / 2 - (dy * L) / 2;
  const a = (dx * L) / w;
  const b = (dy * L) / h;
  const c = (-dy * L) / w;
  const d = (dx * L) / h;
  const e = p0x / w - 0.5 * c;
  const f = p0y / h - 0.5 * d;
  const det = a * d - b * c || 1;
  return [
    [d / det, -c / det, (c * f - d * e) / det],
    [-b / det, a / det, (b * e - a * f) / det],
  ];
}

const gradStops = (stops) => (stops || []).map((s) => ({
  position: clamp01(s.position),
  color: { r: clamp01(s.color.r), g: clamp01(s.color.g), b: clamp01(s.color.b), a: clamp01(s.color.a == null ? 1 : s.color.a) },
}));

function bindPaint(paint, name, ctx) {
  const v = name && ctx.vars.get(name);
  if (!v) return paint;
  try {
    const bound = figma.variables.setBoundVariableForPaint(paint, 'color', v);
    ctx.stats.bound++;
    return Object.assign({}, bound, { opacity: 1 }); // 變數本身已含 alpha
  } catch (e) {
    ctx.stats.bindingFailures++;
    warn(ctx, '顏色變數綁定失敗：' + errMsg(e));
    return paint;
  }
}

async function toPaints(fills, n, ctx, skipImages) {
  const paints = [];
  for (const f of fills || []) {
    try {
      if (f.type === 'SOLID') {
        const p = { type: 'SOLID', color: { r: clamp01(f.color.r), g: clamp01(f.color.g), b: clamp01(f.color.b) }, opacity: clamp01(f.opacity == null ? 1 : f.opacity) };
        paints.push(bindPaint(p, f.boundVariableName, ctx));
      } else if (f.type === 'GRADIENT_LINEAR' && f.stops && f.stops.length >= 2) {
        paints.push({ type: 'GRADIENT_LINEAR', gradientTransform: linearGradientTransform(f.angle || 0, n.width, n.height), gradientStops: gradStops(f.stops) });
      } else if ((f.type === 'GRADIENT_RADIAL' || f.type === 'GRADIENT_ANGULAR') && f.stops && f.stops.length >= 2) {
        paints.push({ type: f.type, gradientTransform: [[1, 0, 0], [0, 1, 0]], gradientStops: gradStops(f.stops) });
      } else if (f.type === 'IMAGE' && !skipImages) {
        if (!f.url && f.captureStatus) {
          if (!n.media) paints.push(PLACEHOLDER);
          continue;
        }
        if (isSvgUrl(f.url)) {
          warn(ctx, 'SVG 背景圖無法作為填色：' + imageSourceLabel(f.url));
          if (f.captureStatus && !n.media) paints.push(PLACEHOLDER);
          continue;
        }
        const img = await loadImage(f.url, ctx);
        if (img) {
          const mode = f.scaleMode === 'FIT' ? 'FIT' : f.scaleMode === 'TILE' ? 'TILE' : 'FILL';
          paints.push({ type: 'IMAGE', imageHash: img.hash, scaleMode: mode });
        } else {
          if (n.type === 'IMAGE' || f.captureStatus) paints.push(PLACEHOLDER);
          const failure = ctx.imageFailures.get(f.url);
          if (failure) warn(ctx, '圖片填色缺失 · ' + (n.id || '?') + ' · ' + (n.name || n.type) + ' · ' + failure);
        }
      }
    } catch (e) {
      warn(ctx, '填色轉換失敗（' + n.name + '）：' + errMsg(e));
    }
  }
  return paints;
}

function toEffects(list, ctx) {
  const out = [];
  for (const e of list || []) {
    try {
      if (e.type === 'DROP_SHADOW' || e.type === 'INNER_SHADOW') {
        let eff = {
          type: e.type,
          color: { r: clamp01(e.color.r), g: clamp01(e.color.g), b: clamp01(e.color.b), a: clamp01(e.color.a == null ? 1 : e.color.a) },
          offset: { x: Number(e.x) || 0, y: Number(e.y) || 0 },
          radius: Math.max(0, Number(e.blur) || 0),
          spread: Number(e.spread) || 0,
          visible: true,
          blendMode: 'NORMAL',
        };
        if (e.type === 'DROP_SHADOW') eff.showShadowBehindNode = false;
        const v = e.boundVariableName && ctx.vars.get(e.boundVariableName);
        if (v) {
          try { eff = figma.variables.setBoundVariableForEffect(eff, 'color', v); ctx.stats.bound++; } catch (err) { ctx.stats.bindingFailures++; warn(ctx, "陰影變數綁定失敗："+errMsg(err)); }
        }
        out.push(eff);
      } else if (e.type === 'BACKGROUND_BLUR' || e.type === 'LAYER_BLUR') {
        out.push({ type: e.type, radius: Math.max(0, (Number(e.radius) || 0) * BLUR_SCALE), visible: true });
      }
    } catch (err) {
      warn(ctx, '特效轉換失敗：' + errMsg(err));
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* node building                                                       */
/* ------------------------------------------------------------------ */

function bindNumbers(node, n, ctx) {
  const bn = n.boundVariableNames;
  if (!bn) return;
  const bind = (fields, name) => {
    const v = ctx.vars.get(name);
    if (!v) return;
    for (const field of [].concat(fields)) {
      try { node.setBoundVariable(field, v); ctx.stats.bound++; } catch (e) { ctx.stats.bindingFailures++; warn(ctx, "數值變數綁定失敗（"+field+"）："+errMsg(e)); }
    }
  };
  const isAL = node.layoutMode && node.layoutMode !== 'NONE';
  for (const key of Object.keys(bn)) {
    if (key === 'cornerRadius') bind(['topLeftRadius', 'topRightRadius', 'bottomLeftRadius', 'bottomRightRadius'], bn[key]);
    else if (key === 'strokeWeight') bind(['strokeTopWeight', 'strokeRightWeight', 'strokeBottomWeight', 'strokeLeftWeight'], bn[key]);
    else if (key === 'fontSize') bind('fontSize', bn[key]);
    else if ((key === 'itemSpacing' || /^padding/.test(key)) && isAL) bind(key, bn[key]);
  }
}

async function applyVisuals(node, n, ctx, skipImageFills) {
  // fills
  if (n.type !== 'SVG' || (n.fills && n.fills.length)) {
    let paints = await toPaints(n.fills, n, ctx, skipImageFills);
    if (!paints.length && n.type === 'IMAGE' && !skipImageFills) paints = [PLACEHOLDER];
    node.fills = paints;
  }

  // strokes
  if (n.strokes && n.strokes.length && n.type !== 'TEXT') {
    try {
      node.strokes = await toPaints(n.strokes, n, ctx, true);
      node.strokeAlign = 'INSIDE';
      const w = n.strokeWeight || 1;
      if (n.strokeWeight) node.strokeWeight = n.strokeWeight;
      else if (n.individualStrokeWeights) {
        const s = n.individualStrokeWeights;
        node.strokeTopWeight = s.top || 0;
        node.strokeRightWeight = s.right || 0;
        node.strokeBottomWeight = s.bottom || 0;
        node.strokeLeftWeight = s.left || 0;
      }
      if (n.strokeStyle === 'dashed') node.dashPattern = [w * 3, w * 3];
      else if (n.strokeStyle === 'dotted') node.dashPattern = [w, w * 2];
    } catch (e) { warn(ctx, '邊框設定失敗（' + n.name + '）：' + errMsg(e)); }
  }

  // corner radius
  if (n.type !== 'TEXT' && 'topLeftRadius' in node) {
    try {
      if (n.cornerRadius != null) node.cornerRadius = n.cornerRadius;
      else if (n.cornerRadii) {
        node.topLeftRadius = n.cornerRadii[0];
        node.topRightRadius = n.cornerRadii[1];
        node.bottomRightRadius = n.cornerRadii[2];
        node.bottomLeftRadius = n.cornerRadii[3];
      }
    } catch (e) { /* ignore */ }
  }

  if (n.opacity != null) node.opacity = clamp01(n.opacity);
  if (n.blendMode) { try { node.blendMode = n.blendMode; } catch (e) { /* unsupported blend mode */ } }
  if (node.type === 'FRAME' && n.type === 'FRAME') node.clipsContent = !!n.clipsContent;

  if (n.effects && n.effects.length) {
    try { node.effects = toEffects(n.effects, ctx); } catch (e) { warn(ctx, '特效設定失敗（' + n.name + '）：' + errMsg(e)); }
  }
  bindNumbers(node, n, ctx);
}

async function buildText(n, ctx, parentIsAL) {
  const t = n.text || {};
  const node = figma.createText();
  const font = await resolveFont(t.fontFamily, t.fontWeight, t.fontStyle, ctx);
  node.fontName = font;
  node.characters = t.characters || '';
  node.fontSize = Math.max(1, Number(t.fontSize) || 14);
  if (t.lineHeight && t.lineHeight.unit === 'PIXELS') node.lineHeight = { unit: 'PIXELS', value: Math.max(1, t.lineHeight.value) };
  else node.lineHeight = { unit: 'AUTO' };
  if (t.letterSpacing) node.letterSpacing = { unit: 'PIXELS', value: t.letterSpacing };
  node.textAlignHorizontal = t.textAlign || 'LEFT';
  if (t.textDecoration && t.textDecoration !== 'NONE') node.textDecoration = t.textDecoration;
  if (t.textCase && t.textCase !== 'ORIGINAL') node.textCase = t.textCase;

  await applyTextStyle(node, t, n, ctx);
  n._dx = 0;
  if ((t.lineCount || 1) > 1 || t.textAutoResize === 'HEIGHT') {
    node.textAutoResize = 'HEIGHT';
    node.resize(Math.max(1, n.width), node.height);
  } else {
    node.textAutoResize = 'WIDTH_AND_HEIGHT';
    const shift = n.width - node.width;
    if (t.textAlign === 'CENTER') n._dx = shift / 2;
    else if (t.textAlign === 'RIGHT') n._dx = shift;
  }
  ctx.stats.texts++;
  return node;
}

function buildSvg(n, ctx) {
  try {
    const f = figma.createNodeFromSvg(n.svg);
    if (n.width > 0 && Math.abs(f.width - n.width) > 1) {
      try { f.rescale(n.width / f.width); } catch (e) { /* ignore */ }
    }
    ctx.stats.svgs++;
    return f;
  } catch (e) {
    warn(ctx, 'SVG 解析失敗（' + n.name + '），已用灰色矩形取代：' + errMsg(e));
    const r = figma.createRectangle();
    r.resize(Math.max(1, n.width), Math.max(1, n.height));
    r.fills = [PLACEHOLDER];
    return r;
  }
}

async function buildImage(n, ctx) {
  const src = n.image && n.image.src;
  if (src && isSvgUrl(src)) {
    const text = await loadSvgText(src);
    if (text) {
      try {
        const f = figma.createNodeFromSvg(text);
        if (n.width > 0 && Math.abs(f.width - n.width) > 1) { try { f.rescale(n.width / f.width); } catch (e) { /* ignore */ } }
        ctx.stats.svgs++;
        return { node: f, skipImageFills: true };
      } catch (e) { /* fall back to placeholder */ }
    }
    warn(ctx, 'SVG 圖片無法載入，已使用灰色佔位：' + imageSourceLabel(src));
    const ph = figma.createRectangle();
    ph.resize(Math.max(1, n.width), Math.max(1, n.height));
    return { node: ph, skipImageFills: true, placeholder: true };
  }
  return { node: figma.createRectangle(), skipImageFills: false };
}

function applyRotation(node, n) {
  const phi = (-n.rotation * Math.PI) / 180; // JSON 為 Figma 慣例（逆時針為正），換回順時針弧度
  const w = node.width;
  const h = node.height;
  const cx = n.x + n.width / 2;
  const cy = n.y + n.height / 2;
  const cos = Math.cos(phi);
  const sin = Math.sin(phi);
  const tx = cx + (-w / 2) * cos - (-h / 2) * sin;
  const ty = cy + (-w / 2) * sin + (-h / 2) * cos;
  node.relativeTransform = [[cos, -sin, tx], [sin, cos, ty]];
}

function place(node, n, parentIsAL) {
  if (parentIsAL) {
    if (n.layoutPositioning === 'ABSOLUTE') {
      node.layoutPositioning = 'ABSOLUTE';
      node.x = n.x;
      node.y = n.y;
    } else {
      if (n.layoutGrow) node.layoutGrow = 1;
      if (n.layoutAlign === 'STRETCH') node.layoutAlign = 'STRETCH';
    }
  } else if (n.rotation) {
    applyRotation(node, n);
  } else {
    node.x = n.x + (n._dx || 0);
    node.y = n.y;
  }
}

function applyAutoLayout(node, n, ctx) {
  const al = n.autoLayout;
  node.layoutMode = al.mode === 'VERTICAL' ? 'VERTICAL' : 'HORIZONTAL';
  node.primaryAxisSizingMode = 'FIXED';
  node.counterAxisSizingMode = 'FIXED';
  node.itemSpacing = al.itemSpacing || 0;
  const p = al.padding || {};
  node.paddingTop = p.top || 0;
  node.paddingRight = p.right || 0;
  node.paddingBottom = p.bottom || 0;
  node.paddingLeft = p.left || 0;
  node.primaryAxisAlignItems = al.primaryAxisAlign || 'MIN';
  try { node.counterAxisAlignItems = al.counterAxisAlign || 'MIN'; } catch (e) { node.counterAxisAlignItems = 'MIN'; }
  if (al.wrap && node.layoutMode === 'HORIZONTAL') {
    try { node.layoutWrap = 'WRAP'; node.counterAxisSpacing = al.counterAxisSpacing || 0; } catch (e) { /* ignore */ }
  }
  node.resize(Math.max(1, n.width), Math.max(1, n.height)); // 還原被 layoutMode 改動的尺寸
  // Grid 轉來的換行列：高度跟著內容，增加項目時容器會長高
  if (al.hugCross && node.layoutWrap === 'WRAP') {
    try { node.counterAxisSizingMode = 'AUTO'; } catch (e) { /* 保持固定高度 */ }
  }
  // Grid 轉來的框記下網頁上的位置，匯入完成後由 verifyGrids 核對 Figma 實際排版
  if (al.fromGrid) {
    const at = (n.children || []).filter((c) => c.layoutPositioning !== 'ABSOLUTE' && c.viewState == null && c.carouselState == null).map((c) => [c.x, c.y]);
    node.setPluginData('w2f-grid', JSON.stringify({ run: ctx.run, w: n.width, h: n.height, at }));
    ctx.gridFrames = (ctx.gridFrames || 0) + 1;
  }
  if (al.hugMain && node.layoutMode === 'VERTICAL') {
    try { node.primaryAxisSizingMode = 'AUTO'; } catch (e) { /* 保持固定高度 */ }
  }
}

/* ------------------------------------------------------------------ */
/* components + hover variants                                         */
/* ------------------------------------------------------------------ */

// S2: compare actual captured structure, never merge on appearance alone.
function categoryOf(n) {
  const tag=String(n.tag||'').toLowerCase(), name=String(n.name||'');
  const kids=n.children||[], text=[]; let images=0;
  walk(n,j=>{if(j.type==='TEXT') text.push(j); if(j.type==='SVG'||j.type==='IMAGE') images++;});
  const decorated=(n.fills||[]).length>0 || (n.strokes||[]).length>0;
  if (/^(input|select|textarea|label)$/.test(tag)) return '04 / Form Controls';
  if (tag==='nav'|| /^(Nav|Header|Footer)(\b| —)/i.test(name)) return '03 / Navigation';
  if (tag==='article'|| /Card|Article/i.test(name) || (tag==='a' && text.length>=2 && n.height>=64 && decorated)) return '02 / Cards';
  if (tag==='button'|| (tag==='a' && decorated && text.length===1 && n.height<=80)) return '01 / Buttons';
  if (tag==='a' && images && !text.length) return '07 / Brand & Icons';
  if (tag==='a'||n.link) return '05 / Links';
  return '06 / Other Components';
}
// Only centered single-line buttons with measured Auto Layout evidence may share widths.
function flexibleButton(n) {
  const a=n.autoLayout, c=(n.children||[])[0], t=c&&c.text;
  return categoryOf(n)==='01 / Buttons' && a && a.mode==='HORIZONTAL' && a.primaryAxisAlign==='CENTER' && a.counterAxisAlign==='CENTER' && !a.wrap && n.children.length===1 && c.type==='TEXT' && t && (t.lineCount||1)===1 && t.textAutoResize!=='HEIGHT' && c.layoutPositioning!=='ABSOLUTE' && !(n.hover&&n.hover.changes.some(x=>x.scale||x.id!==n.id));
}
// Infer Hug only when intrinsic content plus padding matches the captured box.
// Shared masters retain FIXED axes so differently sized instances can be resized.
function inferButtonSizing(n) {
  if(!flexibleButton(n)) return {width:'FIXED',height:'FIXED'};
  const c=n.children[0], p=n.autoLayout.padding||{};
  return {width: n.layoutAlign!=='STRETCH' && !n.layoutGrow && Math.abs(n.width-c.width-(p.left||0)-(p.right||0))<=1 ? 'HUG':'FIXED', height:Math.abs(n.height-c.height-(p.top||0)-(p.bottom||0))<=1?'HUG':'FIXED'};
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) out[k] = canonical(value[k]);
    return out;
  }
  return value;
}
function componentSignature(n, device) {
  const ids = new Map(); let nested=false;
  const flex=flexibleButton(n), cat=categoryOf(n);
  const textTemplate=cat==='02 / Cards' || cat==='01 / Buttons' || cat==='05 / Links';
  function index(j,path) { ids.set(j.id,path); if(j!==n&&(j.link||j.interactive)) nested=true; (j.children||[]).forEach((c,i)=>index(c,path+'.'+i)); }
  index(n,'0');
  function project(j,root) {
    const out={};
    for(const k of Object.keys(j)) {
      if(['id','name','component','children','hover','_dx'].includes(k) || (root&&['x','y','layoutAlign','layoutGrow','layoutPositioning'].includes(k))) continue;
      if(root&&!nested&&(k==='link'||k==='interactive')) { out[k]=k==='link'?!!j.link.href:true; continue; }
      if(flex&&((root&&k==='width')||(!root&&['width','x','y'].includes(k)))) continue;
      if(k==='text'&&textTemplate) {out.text={...j.text}; if((j.text.lineCount||1)===1 && j.text.textAutoResize!=='HEIGHT') delete out.text.characters; if(flex) delete out.text.width; continue;}
      out[k]=j[k];
    }
    if(j.hover) out.hover={...j.hover,changes:(j.hover.changes||[]).map(c=>({...c,id:ids.get(c.id)||'?'}))};
    out.children=(j.children||[]).map(c=>project(c,false)); return out;
  }
  return JSON.stringify(canonical([cat,nested?device:'',project(n,true)]));
}
function markStateSubtree(n) {
  n._st = true;
  for (const c of n.children || []) markStateSubtree(c);
}

function planComponents(screens,ctx) {
  const groups = new Map();
  for (const sc of screens) {
    walk(sc.tree, (n) => { if (n.carouselState != null || n.viewState != null) markStateSubtree(n); }); // 輪播各張狀態不參與共用元件分組
    walk(sc.tree,n=>{
      if (n._st) return;
      if (n === sc.tree || n.type !== 'FRAME' || !(n.children || []).length) return;
      const cat=categoryOf(n);
      // Nested link reactions depend on the screen; retain independent parent frames.
      let nestedLink=false; for (const c of n.children || []) walk(c,j=>{if(j.link || j.interactive || j.opens || j.scrollTo) nestedLink=true;});
      if (nestedLink) return;
      if (n.states || n.stateTo != null) return; // 分頁／摺疊的容器與控制項不併入共用元件
      if (n.closes) return; // 關閉控制保持單純圖層：元件實例加 Hover 變體時，實機上點擊 CLOSE 會失靈
      if (!n.component && !n.hover && cat === '06 / Other Components') return;
      // Parent states that modify nested children must not introduce nested instances.
      const sig=componentSignature(n,sc.device || 'current') + (!ctx.options.autoLayout ? JSON.stringify([n.width,n.children]) : '');
      if (!groups.has(sig)) groups.set(sig,[]);
      groups.get(sig).push(n);
    });
  }
  for (const members of groups.values()) if (members.length > 1) {
    const key='s2-'+(++ctx.stats.sharedGroups);
    ctx.stats.sharedCandidates += members.length;
    for (const n of members) ctx.componentPlan.set(n,key);
  }
}
function stackFrame(name,mode,gap,padding) {
  const f=figma.createFrame(); f.name=name; f.fills=[]; f.clipsContent=false;
  f.layoutMode=mode; f.primaryAxisSizingMode='AUTO'; f.counterAxisSizingMode='AUTO';
  f.itemSpacing=gap; f.paddingTop=f.paddingBottom=f.paddingLeft=f.paddingRight=padding;
  return f;
}
function getHolder(ctx) {
  if (!ctx.holder) ctx.holder=stackFrame('Components', 'VERTICAL', 56, 32);
  return ctx.holder;
}
function getCategory(ctx,n) {
  const key=categoryOf(n);
  if (!ctx.categories.has(key)) {
    const f=stackFrame(key,'VERTICAL',24,24); getHolder(ctx).appendChild(f);
    try { const label=figma.createText(); label.fontName={family:'Inter',style:'Bold'}; label.characters=key; label.fontSize=24; label.fills=[{type:'SOLID',color:{r:.45,g:.30,b:.65}}]; f.appendChild(label); } catch(e) { warn(ctx,'Category label: '+errMsg(e)); }
    ctx.categories.set(key,{frame:f,row:null,width:0}); ctx.stats.categoryCount++;
  }
  return ctx.categories.get(key);
}
function addLibraryItem(ctx,n,item) {
  const cat=getCategory(ctx,n);
  if (!cat.row || cat.width+item.width+32>1600) {
    cat.row=stackFrame('Row','HORIZONTAL',32,0); cat.frame.appendChild(cat.row); cat.width=0;
  }
  cat.row.appendChild(item); cat.width+=item.width+32;
}
function arrangeVariants(set,comp,hv) {
  set.layoutMode='NONE'; set.clipsContent=false;
  comp.x=24; comp.y=24; hv.x=comp.width+88; hv.y=24;
  set.resizeWithoutConstraints(Math.max(1,hv.x+hv.width+24),Math.max(comp.height,hv.height)+48);
}
function textPaths(node,path=[],out=[]) {
  if(node.type==='TEXT') out.push({node,path});
  else if(node.type!=='INSTANCE') (node.children||[]).forEach((c,i)=>textPaths(c,path.concat(i),out));
  return out;
}
function exposeTextProperties(owner, variants, ctx, n) {
  const lists=variants.map(v=>textPaths(v));
  if(!lists.length || lists.some(l=>l.length!==lists[0].length)) return;
  for(let i=0;i<lists[0].length;i++) {
    const first=lists[0][i];
    if(lists.some(l=>JSON.stringify(l[i].path)!==JSON.stringify(first.path))) continue;
    const name=lists[0].length===1?'Label':(/^[0-9]+$/.test(first.node.characters)?'Number':'Text')+' '+(i+1);
    const key=owner.addComponentProperty(name,'TEXT',first.node.characters);
    for(const l of lists) l[i].node.componentPropertyReferences={...l[i].node.componentPropertyReferences,characters:key};
    ctx.stats.textProperties++;
  }
}
function exposeLabel(comp,ctx,propertyName) { exposeTextProperties(comp,[comp],ctx,{}); }

function toEasing(css) {
  const c = String(css || 'ease').trim();
  const m = c.match(/^cubic-bezier\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\)/);
  if (m) return { type: 'CUSTOM_CUBIC_BEZIER', easingFunctionCubicBezier: { x1: +m[1], y1: +m[2], x2: +m[3], y2: +m[4] } };
  if (c === 'linear') return { type: 'LINEAR' };
  if (c === 'ease-in') return { type: 'EASE_IN' };
  if (c === 'ease-out') return { type: 'EASE_OUT' };
  return { type: 'EASE_IN_AND_OUT' };
}

function toTransition(hover) {
  const d = Math.min(2, Math.max(0.05, Number(hover.duration) || 0.15));
  return { type: 'SMART_ANIMATE', easing: toEasing(hover.easing), duration: d };
}

function scaleContents(frame, s) {
  // 以中心為基準縮放內容，frame 本身尺寸不變，所以不會推擠到周圍的版面
  const W = frame.width;
  const H = frame.height;
  if (frame.layoutMode && frame.layoutMode !== 'NONE') frame.layoutMode = 'NONE';
  try { frame.clipsContent = false; } catch (e) { /* ignore */ }
  for (const c of frame.children || []) {
    const cx = c.x + c.width / 2;
    const cy = c.y + c.height / 2;
    const nx = W / 2 + (cx - W / 2) * s;
    const ny = H / 2 + (cy - H / 2) * s;
    c.rescale(s);
    c.x = nx - c.width / 2;
    c.y = ny - c.height / 2;
  }
}

async function applyChange(target, ch, isRoot, ctx, name) {
  const ref = { width: target.width, height: target.height, type: target.type === 'TEXT' ? 'TEXT' : 'FRAME', name };
  if (ch.fills && 'fills' in target) target.fills = await toPaints(ch.fills, ref, ctx, false);
  if (ch.strokes !== undefined && 'strokes' in target) target.strokes = await toPaints(ch.strokes, ref, ctx, true);
  if (ch.effects && 'effects' in target) target.effects = toEffects(ch.effects, ctx);
  if (ch.opacity != null) target.opacity = clamp01(ch.opacity);
  if (ch.textDecoration && target.type === 'TEXT') target.textDecoration = ch.textDecoration;
  const hasMove = (ch.scale && Math.abs(ch.scale - 1) > 0.001) || ch.translate;
  if (hasMove) {
    const p = target.parent;
    const inAL = p && p.layoutMode && p.layoutMode !== 'NONE' && target.layoutPositioning !== 'ABSOLUTE';
    try {
      if (isRoot) {
        if (ch.scale) scaleContents(target, ch.scale);
        else { ctx.stats.hoverSkipped++; }
      } else if (inAL) {
        ctx.stats.hoverSkipped++;
        warn(ctx, 'Hover 的縮放／位移在 Auto Layout 內無法無損還原，已略過：' + name);
      } else {
        const w = target.width;
        const h = target.height;
        if (ch.scale) {
          target.rescale(ch.scale);
          target.x -= (target.width - w) / 2;
          target.y -= (target.height - h) / 2;
        }
        if (ch.translate) { target.x += ch.translate.x; target.y += ch.translate.y; }
      }
    } catch (e) {
      ctx.stats.hoverSkipped++;
    }
  }
}

/** 依 JSON 與變體的相同結構逐層對應，把 hover 差異套用到「Hover」變體。 */
async function applyHover(hv, n, ctx) {
  const map = new Map();
  let ok = true;
  (function pair(j, f) {
    map.set(j.id, { f, name: j.name });
    const jc = j.children || [];
    const fc = f.children || [];
    if (jc.length !== fc.length) { ok = false; return; }
    for (let k = 0; k < jc.length; k++) pair(jc[k], fc[k]);
  })(n, hv);
  if (!ok) warn(ctx, 'Hover 結構對應不一致，部分效果可能缺漏：' + n.name);
  for (const ch of n.hover.changes) {
    const hit = map.get(ch.id);
    if (!hit) continue;
    try {
      await applyChange(hit.f, ch, ch.id === n.id, ctx, hit.name);
    } catch (e) {
      warn(ctx, 'Hover 套用失敗（' + hit.name + '）：' + errMsg(e));
    }
  }
}

/**
 * 把節點轉成 Component，主元件集中放到「Components」區，版面裡放 Instance。
 * 有 hover 時建立 State=Default / State=Hover 兩個變體，並在 Default 上加 While hovering → Change to。
 * 主元件上的互動會被所有 Instance 繼承。
 */
async function makeComponent(node, n, ctx, withHover) {
  const holder = getHolder(ctx);
  const baseName = ctx.componentPlan.has(n) ? String(n.name || categoryOf(n).split(' / ')[1])+' / Shared '+ctx.componentPlan.get(n).replace('s2-','') : node.name;
  const comp = figma.createComponentFromNode(node);

  if (withHover) {
    comp.name = 'State=Default';
    const hv = comp.clone();
    hv.name = 'State=Hover';
    await applyHover(hv, n, ctx);
    const set = figma.combineAsVariants([comp, hv], holder);
    set.name = baseName;
    arrangeVariants(set,comp,hv);
    addLibraryItem(ctx,n,set);
    try { exposeTextProperties(set,[comp,hv],ctx,n); } catch(e) { warn(ctx,'Text properties: '+errMsg(e)); }
    try {
      await comp.setReactionsAsync([{
        trigger: { type: 'ON_HOVER' },
        actions: [{ type: 'NODE', destinationId: hv.id, navigation: 'CHANGE_TO', transition: toTransition(n.hover), preserveScrollPosition: false }],
      }]);
    } catch (e) {
      warn(ctx, 'Hover 互動建立失敗（' + baseName + '）：' + errMsg(e));
    }
    ctx.hoverCount++;
    ctx.stats.hoverSets++;
  } else {
    comp.name = baseName;
    addLibraryItem(ctx,n,comp);
    try { exposeTextProperties(comp,[comp],ctx,n); } catch(e) { warn(ctx,'Text properties: '+errMsg(e)); }
  }

  const key=ctx.componentPlan.get(n);
  if (key) ctx.components.set(key, { comp });
  (ctx.componentRoots = ctx.componentRoots || []).push(comp);
  if (withHover && comp.parent && comp.parent.type === 'COMPONENT_SET') ctx.componentRoots.push(...comp.parent.children.filter((c) => c !== comp));
  ctx.stats.componentDefs++;
  const inst = comp.createInstance();
  inst.name = baseName;
  return inst;
}

function arrangeRow(set, comps) {
  try { set.layoutMode = 'NONE'; set.clipsContent = false; } catch (e) { /* keep default */ }
  let x = 24, h = 0;
  for (const c of comps) { c.x = x; c.y = 24; x += (c.width || 0) + 64; h = Math.max(h, c.height || 0); }
  set.resizeWithoutConstraints(Math.max(1, x - 64 + 24), h + 48);
}

/**
 * 把「輪播本體＋其他張的狀態」轉成一個元件集：每張一個變體（Slide=1…N）。
 * 上一張／下一張與圓點在每個變體內接 Change to 對應變體，首頁放目前那一張的 Instance。
 * 任何一張建不出來就不轉換，保留單一畫面並回報。
 */
async function makeCarousel(node, n, ctx) {
  const total = n.carousel.count;
  const start = n.carousel.start || 0;
  const frames = new Array(total).fill(null);
  frames[start] = node;
  for (const st of (n.children || []).filter((c) => c.carouselState != null)) {
    const f = await buildNode(st, ctx, false, true);
    if (f && st.carouselState >= 0 && st.carouselState < total) frames[st.carouselState] = f;
  }
  if (frames.some((f) => !f)) {
    for (const f of frames) { if (f && f !== node) { try { f.remove(); } catch (e) { /* ignore */ } } }
    warn(ctx, '幻燈片 ' + n.name + ' 的狀態不完整，只匯入目前這一張');
    return node;
  }
  const comps = [];
  for (let i = 0; i < total; i++) {
    const c = figma.createComponentFromNode(frames[i]);
    c.name = 'Slide=' + (i + 1);
    comps.push(c);
  }
  const set = figma.combineAsVariants(comps, getHolder(ctx));
  set.name = 'Carousel / ' + String(n.name || 'Carousel').slice(0, 40);
  arrangeRow(set, comps);
  addLibraryItem(ctx, n, set);

  const go = (dest) => ({
    type: 'NODE', destinationId: dest.id, navigation: 'CHANGE_TO',
    transition: { type: 'DISSOLVE', easing: { type: 'EASE_OUT' }, duration: 0.35 }, preserveScrollPosition: false,
  });
  for (let i = 0; i < total; i++) {
    const controls = descendants(comps[i], (c) => c.getPluginData && (c.getPluginData('w2f-slide') || c.getPluginData('w2f-slide-to') !== ''));
    for (const ctl of controls) {
      const dir = ctl.getPluginData('w2f-slide');
      let target = null;
      if (dir === 'next') target = comps[(i + 1) % total];
      else if (dir === 'prev') target = comps[(i - 1 + total) % total];
      else { const k = Number(ctl.getPluginData('w2f-slide-to')); if (k >= 0 && k < total) target = comps[k]; }
      if (!target || target === comps[i]) continue;
      try {
        await ctl.setReactionsAsync(withClick(ctl, { trigger: { type: 'ON_CLICK' }, actions: [go(target)] }));
        ctx.stats.carouselLinks = (ctx.stats.carouselLinks || 0) + 1;
      } catch (e) { warn(ctx, '幻燈片按鈕連線失敗（' + ctl.name + '）：' + errMsg(e)); }
    }
  }
  // 網站有自動輪播：每個變體在該張的間隔後自動切到下一張（元件上的互動由所有 Instance 繼承）。
  if (n.carousel.autoplay) {
    for (let i = 0; i < total; i++) {
      if (n.carousel.wrap === false && i === total - 1) continue; // 不循環：最後一張停住
      const ms = Number((n.carousel.intervals || [])[i]) > 0 ? Number(n.carousel.intervals[i]) : 5000;
      try {
        await comps[i].setReactionsAsync([{ trigger: { type: 'AFTER_TIMEOUT', timeout: Math.max(0.5, ms / 1000) }, actions: [go(comps[(i + 1) % total])] }]);
        ctx.stats.carouselAutoplay = (ctx.stats.carouselAutoplay || 0) + 1;
      } catch (e) { warn(ctx, '幻燈片自動輪播設定失敗（' + comps[i].name + '）：' + errMsg(e)); }
    }
  }
  const inst = comps[start].createInstance();
  inst.name = String(n.name || 'Carousel');
  ctx.stats.carousels = (ctx.stats.carousels || 0) + 1;
  return inst;
}

/**
 * 分頁／摺疊：容器的每個狀態一個變體（State=1…N），控制項在每個變體內接 Change to。
 * 所有變體固定用最大的寬高，切換時周圍版面不會跳動。任一狀態建不出來就保留單一畫面。
 */
async function makeViewStates(node, n, ctx) {
  const total = n.states.count;
  const start = n.states.start || 0;
  const label = n.states.kind === 'accordion' ? 'Accordion' : 'Tabs';
  const frames = new Array(total).fill(null);
  frames[start] = node;
  for (const st of (n.children || []).filter((c) => c.viewState != null)) {
    const f = await buildNode(st, ctx, false, true);
    if (f && st.viewState >= 0 && st.viewState < total) {
      tagNode(f, st, ctx);
      frames[st.viewState] = f;
    }
  }
  if (frames.some((f) => !f)) {
    for (const f of frames) { if (f && f !== node) { try { f.remove(); } catch (e) { /* ignore */ } } }
    warn(ctx, label + ' ' + n.name + ' 的狀態不完整，只匯入目前狀態');
    return node;
  }
  const width = Math.max(...frames.map((f) => f.width || 1));
  const height = Math.max(...frames.map((f) => f.height || 1));
  const comps = [];
  for (let i = 0; i < total; i++) {
    frames[i].resize(width, height);
    const c = figma.createComponentFromNode(frames[i]);
    c.name = 'State=' + (i + 1);
    comps.push(c);
  }
  const set = figma.combineAsVariants(comps, getHolder(ctx));
  set.name = label + ' / ' + String(n.name || label).slice(0, 40);
  arrangeRow(set, comps);
  addLibraryItem(ctx, n, set);

  for (let i = 0; i < total; i++) {
    for (const ctl of descendants(comps[i], (c) => c.getPluginData && c.getPluginData('w2f-state-to') !== '')) {
      const target = comps[Number(ctl.getPluginData('w2f-state-to'))];
      if (!target || target === comps[i]) continue;
      try {
        await ctl.setReactionsAsync(withClick(ctl, { trigger: { type: 'ON_CLICK' }, actions: [{
          type: 'NODE', destinationId: target.id, navigation: 'CHANGE_TO',
          transition: { type: 'DISSOLVE', easing: { type: 'EASE_OUT' }, duration: 0.2 }, preserveScrollPosition: false,
        }] }));
        ctx.stats.stateLinks = (ctx.stats.stateLinks || 0) + 1;
      } catch (e) { warn(ctx, label + ' 切換連線失敗（' + ctl.name + '）：' + errMsg(e)); }
    }
  }
  (ctx.stateVariants = ctx.stateVariants || []).push(...comps);
  const inst = comps[start].createInstance();
  inst.name = String(n.name || label);
  ctx.stats.stateGroups = (ctx.stats.stateGroups || 0) + 1;
  return inst;
}

function countNodes(n) {
  let c = 1;
  if (n.children) for (const k of n.children) c += countNodes(k);
  return c;
}

function tagLink(node, n) {
  if (n.link && n.link.href) {
    try { node.setPluginData('w2f-link', String(n.link.href)); return true; } catch (e) { /* ignore */ }
  }
  return false;
}

/** 在圖層上記錄連結網址與「可點擊」標記，供連線解析與「連線」面板使用。 */
function tagNode(node, n, ctx) {
  if (tagLink(node, n)) ctx.stats.links++; else if(node.type==='INSTANCE') node.setPluginData('w2f-link','');
  try {
    if (n.opens && n.opens.modal) node.setPluginData('w2f-opens', String(n.opens.modal).slice(0, 80));
    if (n.closes) node.setPluginData('w2f-closes', '1');
    if (n.modal && n.modal.id) node.setPluginData('w2f-modal', String(n.modal.id).slice(0, 80));
    if (n.modalBackdrop) node.setPluginData('w2f-modal-backdrop', '1');
    if (n.slide) node.setPluginData('w2f-slide', String(n.slide));
    if (n.slideTo != null) node.setPluginData('w2f-slide-to', String(n.slideTo));
    if (n.stateTo != null) node.setPluginData('w2f-state-to', String(n.stateTo));
    if (n.scrollTo) node.setPluginData('w2f-scroll-to', String(n.scrollTo));
    if (n.scrollAnchor) node.setPluginData('w2f-anchor', String(n.scrollAnchor));
  } catch (e) { /* ignore */ }
  if (n.interactive && !n.link) {
    try {
      node.setPluginData('w2f-int', String(n.interactive.label || n.name || 'item').slice(0, 60));
      ctx.stats.interactive++;
    } catch (e) { /* ignore */ }
  }
}

/** 依 JSON 與實例的相同結構逐層覆寫：文字內容、圖片填色。 */
async function applyOverrides(inst, j, ctx) {
  try {
    if (j.type === 'TEXT' && inst.type === 'TEXT' && j.text && inst.characters !== j.text.characters) {
      try {
        await figma.loadFontAsync(inst.fontName);
        inst.characters = j.text.characters;
      } catch (e) { /* 保留主元件文字 */ }
    }
    if (j.fills && j.fills.some((f) => f.type === 'IMAGE') && 'fills' in inst) {
      let paints = await toPaints(j.fills, j, ctx, false);
      if (!paints.length && j.type === 'IMAGE') paints = [PLACEHOLDER];
      if (paints.length) inst.fills = paints;
    }
  } catch (e) {
    warn(ctx, '實例內容覆寫失敗（' + j.name + '）：' + errMsg(e));
  }
  const jc = j.children || [];
  const ic = inst.children || [];
  for (let k = 0; k < jc.length && k < ic.length; k++) await applyOverrides(ic[k], jc[k], ctx);
}

async function buildInstance(n, ctx) {
  const entry = ctx.components.get(ctx.componentPlan.get(n));
  const inst = entry.comp.createInstance();
  inst.name = String(n.name || 'instance').slice(0, 80);
  const props={};
  function collect(f,j) {
    if(f.type==='TEXT'&&j.text) { const key=f.componentPropertyReferences && f.componentPropertyReferences.characters; if(key) props[key]=j.text.characters||''; }
    (j.children||[]).forEach((c,i)=>{if((f.children||[])[i]) collect(f.children[i],c);});
  }
  try { collect(entry.comp,n); if(Object.keys(props).length) inst.setProperties(props); } catch(e) { warn(ctx,'Instance properties: '+errMsg(e)); }
  await applyOverrides(inst, n, ctx);
  if(ctx.options.autoLayout && flexibleButton(n)) inst.resize(Math.max(1,n.width),Math.max(1,n.height));
  const total = countNodes(n);
  ctx.stats.layers += total;
  ctx.nodesDone += total;
  ctx.stats.instances++;
  tagNode(inst, n, ctx);
  return inst;
}

const MEDIA_LABELS = { img: '圖片', video: '影片', iframe: '嵌入內容', canvas: 'Canvas', object: '物件', embed: '嵌入媒體', audio: '音訊' };

async function markMissingMedia(node, n, reason, ctx) {
  const label = (MEDIA_LABELS[n.media.kind] || '媒體') + '預覽缺失';
  node.name = label + ' — ' + String(reason).slice(0, 56);
  node.fills = [{ type: 'SOLID', color: { r: .91, g: .87, b: .77 }, opacity: 1 }];
  warn(ctx, node.name + (n.media.source ? '（' + imageSourceLabel(n.media.source) + '）' : ''));
  if (node.type !== 'FRAME' || node.width < 72 || node.height < 28) return;
  const font = await tryLoad('Inter', 'Regular');
  if (!font) return;
  let text;
  try {
    text = figma.createText();
    text.fontName = { family: 'Inter', style: 'Regular' };
    text.fontSize = 11;
    text.characters = label;
    text.fills = [{ type: 'SOLID', color: { r: .27, g: .21, b: .12 }, opacity: 1 }];
    text.textAutoResize = 'HEIGHT';
    text.resize(node.width - 12, 14);
    node.appendChild(text);
    text.x = 6;
    text.y = Math.max(4, (node.height - text.height) / 2);
    node.clipsContent = true;
  } catch (e) {
    text?.remove?.();
  }
}

async function buildNode(n, ctx, parentIsAL, suppressComponents = false) {
  if (cancelled) { ctx.stats.cancelled = true; return null; }
  if (!n || typeof n !== 'object') return null;

  // 重複結構的第 2 個以後：直接建立實例並覆寫內容，不重畫整棵子樹
  const key=ctx.componentPlan.get(n);
  if (!suppressComponents && ctx.options.components && key && ctx.components.has(key)) {
    try { return await buildInstance(n, ctx); } catch (e) { warn(ctx, 'Instance 建立失敗，改用一般圖層（' + n.name + '）：' + errMsg(e)); }
  }

  ctx.nodesDone++;
  if (ctx.nodesDone % YIELD_EVERY === 0) {
    progress('正在建立圖層 ' + ctx.nodesDone + '/' + ctx.nodesTotal + '…', 40 + (ctx.nodesDone / ctx.nodesTotal) * 60);
    await yieldNow();
  }

  let node;
  let skipImageFills = false;
  let mediaFailure = n.media?.method === 'placeholder' ? (n.media.reason || 'preview-unavailable') : null;
  try {
    if (mediaFailure) node = figma.createFrame();
    else switch (n.type) {
      case 'TEXT':
        node = await buildText(n, ctx, parentIsAL);
        break;
      case 'SVG':
        node = buildSvg(n, ctx);
        break;
      case 'IMAGE': {
        const r = await buildImage(n, ctx);
        node = r.node;
        skipImageFills = r.skipImageFills;
        if (r.placeholder) {
          node.fills = [PLACEHOLDER];
          if (n.media) mediaFailure = 'figma-image-load-failed';
        }
        break;
      }
      case 'RECTANGLE':
        node = figma.createRectangle();
        break;
      default:
        node = figma.createFrame();
    }
    node.name = String(n.name || n.tag || n.type).slice(0, 80);
    // TEXT 與 SVG 來源（已 rescale / 已設定尺寸）不再 resize
    if (n.type !== 'TEXT' && n.type !== 'SVG' && !(n.type === 'IMAGE' && skipImageFills)) {
      node.resize(Math.max(0.01, n.width), Math.max(0.01, n.height));
    }
    ctx.stats.layers++;

    const hasKids = n.children && n.children.length;
    const useAL = ctx.options.autoLayout && n.type === 'FRAME' && n.autoLayout && hasKids;
    if (useAL) applyAutoLayout(node, n, ctx);

    await applyVisuals(node, n, ctx, skipImageFills);
    if (n.media && !mediaFailure && !skipImageFills && !(n.image?.src && await loadImage(n.image.src, ctx))) {
      mediaFailure = 'figma-image-load-failed';
    }
    if (mediaFailure) await markMissingMedia(node, n, mediaFailure, ctx);

    if (hasKids && node.type === 'FRAME') {
      for (const c of n.children) {
        if (c.carouselState != null) continue; // 輪播其他張的狀態，由 makeCarousel 另外建立
        if (c.viewState != null) continue; // 分頁／摺疊的其他狀態，由 makeViewStates 另外建立
        const child = await buildNode(c, ctx, !!useAL, suppressComponents || !!(ctx.options.hover && n.hover && n.hover.changes && n.hover.changes.length));
        if (!child) continue;
        node.appendChild(child);
        place(child, c, !!useAL);
      }
    }

    if(useAL && !key && !n.hover && !ctx.screenRoots.has(n)) {
      const sizing=inferButtonSizing(n);
      try { if(sizing.width==='HUG' && Math.abs(node.width-n.width)<=1 && Math.abs(node.children[0].width-n.children[0].width)<=1) node.primaryAxisSizingMode='AUTO';
        if(sizing.height==='HUG' && Math.abs(node.height-n.height)<=1 && Math.abs(node.children[0].height-n.children[0].height)<=1) node.counterAxisSizingMode='AUTO'; }
      catch(e) { warn(ctx,'Hug sizing: '+errMsg(e)); }
    }
    // 元件化：重複結構的第一個（主元件），或有 hover 效果的互動元素
    const wantMain = !suppressComponents && ctx.options.components && !!key && !n.closes && !n.states && n.stateTo == null;
    const wantHover = !n.closes && !n.states && n.stateTo == null && !ctx.screenRoots.has(n) && !suppressComponents && ctx.options.hover && n.hover && n.hover.changes && n.hover.changes.length && ctx.hoverCount < MAX_HOVER_SETS;
    let result = node;
    const hasStates = !!(n.carousel && (n.children || []).some((c) => c.carouselState != null));
    if (hasStates && !ctx.motionNodes && ctx.options.components) {
      try {
        result = await makeCarousel(node, n, ctx);
      } catch (e) {
        warn(ctx, '幻燈片轉換失敗（' + n.name + '）：' + errMsg(e));
        result = node;
      }
    } else if (n.states && !ctx.motionNodes && ctx.options.components) {
      try {
        result = await makeViewStates(node, n, ctx);
      } catch (e) {
        warn(ctx, '分頁／摺疊轉換失敗（' + n.name + '）：' + errMsg(e));
        result = node;
      }
    } else if (wantMain || wantHover) {
      try {
        result = await makeComponent(node, n, ctx, !!wantHover);
      } catch (e) {
        warn(ctx, 'Component 建立失敗（' + n.name + '）：' + errMsg(e));
        result = node;
      }
    }
    if (ctx.motionNodes) ctx.motionNodes.set(n, result);
    else { tagNode(result, n, ctx); ctx.builtNodes.set(n, result); }
    return result;
  } catch (e) {
    warn(ctx, '圖層建立失敗（' + (n && n.name) + '）：' + errMsg(e));
    if (node) { try { node.remove(); } catch (err) { /* ignore */ } }
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* prototype connections                                               */
/* ------------------------------------------------------------------ */

// 不依賴 URL 物件（Figma 外掛沙盒不保證提供），用正規表示式正規化網址
function normUrl(u) {
  const m = String(u || '').match(/^(https?):\/\/([^\/?#]+)([^?#]*)(\?[^#]*)?/i);
  if (!m) return '';
  const route = String(u).match(/#(!?\/.+)$/); // 前端路由的 hash（#/shop）是不同頁面，保留；一般錨點不算
  return m[1].toLowerCase() + '://' + m[2].toLowerCase() + m[3].replace(/\/+$/, '') + (m[4] || '') + (route ? '#' + route[1] : '');
}

function topFrameOf(node) {
  let cur = node;
  while (cur && cur.parent && cur.parent.type !== 'PAGE') cur = cur.parent;
  return cur;
}

const DEVICE_LABEL = { mobile: 'Mobile', tablet: 'Tablet', desktop: 'Desktop' };

/** 保留節點上既有的非點擊反應（例如繼承來的 hover），再加上新的點擊反應。 */
function withClick(node, click) {
  let keep = [];
  try { keep = (node.reactions || []).filter((r) => !r.trigger || r.trigger.type !== 'ON_CLICK'); } catch (e) { keep = []; }
  return click ? keep.concat([click]) : keep;
}

/**
 * 把記錄在圖層上的連結轉成 Prototype 反應：
 * - 目標網址剛好是畫布上另一個已匯入的頁面（優先同一種裝置尺寸）→ Navigate to
 * - 其他 http(s) 連結 → 開啟網址
 * 每次匯入後都會重新掃描整個頁面，所以匯入順序不影響結果。
 */
async function resolveLinks(ctx) {
  let tagged;
  try {
    tagged = figma.currentPage.findAllWithCriteria({ pluginData: { keys: ['w2f-link'] } });
  } catch (e) {
    tagged = figma.currentPage.findAll((n) => !!n.getPluginData('w2f-link'));
  }
  if (!tagged.length) return;

  const byUrlDev = new Map();
  const byUrl = new Map();
  for (const c of figma.currentPage.children) {
    const u = c.getPluginData('w2f-url');
    if (!u) continue;
    const k = normUrl(u);
    byUrlDev.set(k + '|' + c.getPluginData('w2f-device'), c);
    byUrl.set(k, c);
  }

  let nav = 0;
  let ext = 0;
  for (const node of tagged) {
    const href = node.getPluginData('w2f-link');
    if (!/^https?:/i.test(href)) continue;
    const top = topFrameOf(node);
    const ownerUrl = top ? (top.getPluginData('w2f-url') || top.getPluginData('w2f-overlay')) : '';
    if (top && !ownerUrl) continue; // never wire library masters
    const selfKey = top ? normUrl(ownerUrl) : '';
    const key = normUrl(href);
    if (!key || key === selfKey) continue; // 指向自己（含 #錨點）不建立連線
    const dev = top ? top.getPluginData('w2f-device') : '';
    const dest = byUrlDev.get(key + '|' + dev) || byUrl.get(key);
    let action;
    if (dest && (!top || dest.id !== top.id)) {
      action = { type: 'NODE', destinationId: dest.id, navigation: 'NAVIGATE', transition: null, preserveScrollPosition: false };
    } else {
      action = { type: 'URL', url: href, openInNewTab: true };
    }
    try {
      await node.setReactionsAsync(withClick(node, { trigger: { type: 'ON_CLICK' }, actions: [action] }));
      if (action.type === 'NODE') nav++; else ext++;
    } catch (e) {
      warn(ctx, '連線建立失敗（' + node.name + '）：' + errMsg(e));
    }
  }
  ctx.stats.linksNavigate = nav;
  ctx.stats.linksUrl = ext;
}

/** Figma 的排版結果可能和網頁不同（例如剛好滿寬的列被擠到下一列）：先取消換行，仍不符就改回固定座標。 */
function verifyGrids(ctx) {
  if (!ctx.gridFrames) return;
  const frames = descendants(figma.currentPage, (c) => c.getPluginData && c.getPluginData('w2f-grid') && c.type !== 'INSTANCE' && String(c.id)[0] !== 'I');
  for (const frame of frames) {
    try {
      const saved = JSON.parse(frame.getPluginData('w2f-grid'));
      if (saved.run !== ctx.run || frame.layoutMode === 'NONE') continue; // 只核對這次匯入的框
      const flow = () => frame.children.filter((c) => c.layoutPositioning !== 'ABSOLUTE');
      if (flow().length !== saved.at.length) continue;
      const off = () => flow().some((c, i) => Math.abs(c.x - saved.at[i][0]) > 2 || Math.abs(c.y - saved.at[i][1]) > 2);
      if (!off()) continue;
      const detail = '寬 ' + Math.round(frame.width * 100) / 100 + '，子層寬 ' + flow().map((c) => Math.round(c.width * 100) / 100).join('/');
      let result = '改為固定座標';
      if (frame.layoutWrap === 'WRAP') {
        frame.layoutWrap = 'NO_WRAP';
        frame.counterAxisSizingMode = 'FIXED';
        frame.resize(Math.max(1, saved.w), Math.max(1, saved.h));
        if (!off()) result = '改為不換行';
      }
      if (off()) {
        const children = flow();
        frame.layoutMode = 'NONE';
        frame.resize(Math.max(1, saved.w), Math.max(1, saved.h));
        children.forEach((c, i) => { c.x = saved.at[i][0]; c.y = saved.at[i][1]; });
      }
      warn(ctx, 'Grid「' + frame.name + '」在 Figma 排出的位置和網頁不同，已' + result + '（' + detail + '）');
    } catch (e) { warn(ctx, 'Grid 位置核對失敗（' + frame.name + '）：' + errMsg(e)); }
  }
}

/** 站內捲動按鈕（例如「立即逛逛」）→ Scroll to 同一畫面裡的目標區塊。 */
async function resolveScrolls(ctx, roots) {
  for (const root of roots.map((r) => r.node || r)) {
    const anchors = new Map(descendants(root, (c) => c.getPluginData && c.getPluginData('w2f-anchor')).map((c) => [c.getPluginData('w2f-anchor'), c]));
    for (const button of descendants(root, (c) => c.getPluginData && c.getPluginData('w2f-scroll-to'))) {
      const target = anchors.get(button.getPluginData('w2f-scroll-to'));
      if (!target) continue;
      try {
        await button.setReactionsAsync(withClick(button, { trigger: { type: 'ON_CLICK' }, actions: [{
          type: 'NODE', destinationId: target.id, navigation: 'SCROLL_TO',
          transition: { type: 'SCROLL_ANIMATE', easing: { type: 'EASE_IN_AND_OUT' }, duration: 0.5 }, preserveScrollPosition: false,
        }] }));
        ctx.stats.scrollLinks = (ctx.stats.scrollLinks || 0) + 1;
      } catch (e) { warn(ctx, '捲動連線失敗（' + button.name + '）：' + errMsg(e)); }
    }
  }
}

/* ------------------------------------------------------------------ */
/* Modal → Figma overlay                                               */
/* ------------------------------------------------------------------ */

function descendants(node, test, out) {
  out = out || [];
  for (const c of node.children || []) {
    if (test(c)) out.push(c);
    descendants(c, test, out);
  }
  return out;
}

/** 面板內可捲動的內文：裁切的 Frame，且子層延伸超出自身高度。 */
function markScrollBody(panel) {
  let found = 0;
  const frames = descendants(panel, (c) => c.type === 'FRAME' && c.clipsContent);
  if (panel.type === 'FRAME' && panel.clipsContent) frames.unshift(panel);
  for (const f of frames) {
    let bottom = 0;
    for (const c of f.children || []) bottom = Math.max(bottom, (c.y || 0) + (c.height || 0));
    if (bottom > f.height + 1) {
      try { f.overflowDirection = 'VERTICAL'; found++; } catch (e) { /* ignore */ }
    }
  }
  return found;
}

/**
 * 把擷取到的 Bootstrap Modal 抽成獨立的 Figma overlay 畫面，再接上開關：
 * - 開啟按鈕（w2f-opens）→ 開啟對應 overlay，遮罩取自原頁 backdrop。
 * - 面板內的關閉控制（w2f-closes）→ Close overlay；點遮罩也會關閉。
 * Overlay 不改動首頁畫面，所以關閉後回到原本的瀏覽位置。
 * 沒有擷取到面板（Modal 當時是關著的）時不猜測，只回報。
 */
async function resolveModals(ctx, roots) {
  const page = figma.currentPage;
  const overlays = new Map();
  const sourceRoots = roots.map((r) => r.node || r);
  let nextY = 0;
  let nextX = 0;
  for (const c of page.children) nextX = Math.max(nextX, c.x + c.width);
  nextX += 160;

  for (const root of sourceRoots) {
    const modals = (root.children || []).filter((c) => c.getPluginData && c.getPluginData('w2f-modal'));
    for (const m of modals) {
      const id = m.getPluginData('w2f-modal');
      if (overlays.has(id)) continue;
      // 每個 Modal 配「緊接在它前面」的遮罩（擷取時先遮罩、後面板）
      const siblings = root.children || [];
      const at = siblings.indexOf(m);
      let bd = null;
      for (let i = at - 1; i >= 0; i--) {
        if (siblings[i].getPluginData('w2f-modal-backdrop')) { bd = siblings[i]; break; }
        if (siblings[i].getPluginData('w2f-modal')) break;
      }
      const url = root.getPluginData('w2f-url') || '';
      // Figma 外掛 API 不允許寫入 overlayPositionType／overlayBackground／overlayBackgroundInteraction
      // （實測：no setter for property）。所以遮罩與「點外側關閉」改在 Overlay 畫面裡自己畫：
      // 全螢幕包裝（原 .modal）＋ 遮罩矩形（點擊 → 關閉）＋ 面板。位置沿用 Figma 預設（置中）。
      // 搬到頁面頂層是必要步驟；其餘設定各自獨立，單項失敗不能讓開關連線跟著消失。
      try {
        page.appendChild(m);
      } catch (e) {
        warn(ctx, 'Modal ' + id + ' 無法搬成獨立畫面：' + errMsg(e));
        continue;
      }
      const failed = [];
      const attempt = (label, fn) => { try { fn(); } catch (e) { failed.push(label + '（' + errMsg(e) + '）'); } };
      attempt('位置', () => { m.x = nextX; m.y = nextY; });
      nextY += (m.height || 0) + 120;
      attempt('名稱', () => { m.name = 'Overlay — ' + String(m.name || id).replace(/^Modal — /, '').slice(0, 40); });
      attempt('標記', () => { m.setPluginData('w2f-overlay', url || '#'); m.setPluginData('w2f-modal-id', id); });
      attempt('遮罩', () => {
        if (!bd) return;
        m.insertChild(0, bd);
        try { bd.layoutPositioning = 'ABSOLUTE'; } catch (e) { /* not in an auto-layout frame */ }
        bd.x = 0; bd.y = 0;
        try { bd.resize(m.width, m.height); } catch (e) { /* keep captured size */ }
        bd.setPluginData('w2f-scrim', '1');
      });
      attempt('可捲動內文', () => { ctx.stats.overlayScrollBodies = (ctx.stats.overlayScrollBodies || 0) + markScrollBody(m); });
      overlays.set(id, m);
      (ctx.overlayFrames = ctx.overlayFrames || []).push(m);
      if (failed.length) warn(ctx, 'Modal ' + id + ' 的 Overlay 有 ' + failed.length + ' 項設定失敗，請在 Prototype 面板手動確認：' + failed.join('；'));
    }
  }

  // 沒有對應面板的遮罩（面板當時不可見）不留在首頁，否則會變成一塊黑色矩形蓋住畫面。
  for (const root of sourceRoots) {
    for (const c of (root.children || []).slice()) {
      if (c.getPluginData && c.getPluginData('w2f-modal-backdrop')) { try { c.remove(); } catch (e) { /* ignore */ } }
    }
  }

  for (const [, panel] of overlays) {
    // 點遮罩（面板外側）關閉
    for (const sc of descendants(panel, (c) => c.getPluginData && c.getPluginData('w2f-scrim'))) {
      try {
        await sc.setReactionsAsync(withClick(sc, { trigger: { type: 'ON_CLICK' }, actions: [{ type: 'CLOSE' }] }));
        ctx.stats.overlayScrimCloses = (ctx.stats.overlayScrimCloses || 0) + 1;
      } catch (e) { warn(ctx, 'Modal 遮罩關閉連線失敗（' + panel.name + '）：' + errMsg(e)); }
    }
    const closers = descendants(panel, (c) => c.getPluginData && c.getPluginData('w2f-closes'));
    for (const c of closers) {
      try {
        await c.setReactionsAsync(withClick(c, { trigger: { type: 'ON_CLICK' }, actions: [{ type: 'CLOSE' }] }));
        ctx.stats.overlayCloses = (ctx.stats.overlayCloses || 0) + 1;
        // 實機：單純矩形的 ×、遮罩可關閉，但「框＋文字」的按鈕即使有 CLOSE 也關不掉（原因未明）。
        // 在按鈕上方蓋一個幾乎透明的矩形熱區，CLOSE 也接在熱區上，沿用已證實可用的結構。
        if (c.type === 'FRAME' && (c.children || []).length) {
          const hs = figma.createRectangle();
          hs.name = 'Hotspot — 關閉';
          hs.resize(Math.max(1, c.width), Math.max(1, c.height));
          hs.fills = [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 }, opacity: 0.01 }];
          c.appendChild(hs);
          try { hs.layoutPositioning = 'ABSOLUTE'; } catch (e) { /* not an auto-layout parent */ }
          hs.x = 0; hs.y = 0;
          hs.setPluginData('w2f-hotspot', '1');
          await hs.setReactionsAsync([{ trigger: { type: 'ON_CLICK' }, actions: [{ type: 'CLOSE' }] }]);
          ctx.stats.overlayHotspots = (ctx.stats.overlayHotspots || 0) + 1;
        }
      } catch (e) { warn(ctx, 'Modal 關閉連線失敗（' + c.name + '）：' + errMsg(e)); }
    }
  }

  const missing = new Set();
  // 開啟按鈕可能在首頁，也可能在另一個 Overlay 裡（例如選單項目開啟視窗）；後者用 Swap 取代目前的 Overlay。
  const openerRoots = sourceRoots.concat(Array.from(overlays.values()), ctx.stateVariants || [], ctx.componentRoots || []);
  for (const root of openerRoots) {
    const inOverlay = Array.from(overlays.values()).includes(root);
    const openers = descendants(root, (c) => c.getPluginData && c.getPluginData('w2f-opens'));
    for (const o of openers) {
      const id = o.getPluginData('w2f-opens');
      const panel = overlays.get(id);
      if (!panel) { missing.add(id); continue; }
      try {
        await o.setReactionsAsync(withClick(o, { trigger: { type: 'ON_CLICK' }, actions: [{
          type: 'NODE', destinationId: panel.id, navigation: inOverlay ? 'SWAP' : 'OVERLAY',
          transition: { type: 'DISSOLVE', easing: { type: 'EASE_OUT' }, duration: 0.2 },
          preserveScrollPosition: false,
        }] }));
        ctx.stats.overlayOpens = (ctx.stats.overlayOpens || 0) + 1;
      } catch (e) { warn(ctx, 'Modal 開啟連線失敗（' + o.name + '）：' + errMsg(e)); }
    }
  }
  for (const [id, panel] of overlays) {
    const wired = openerRoots.some((root) => descendants(root, (c) => c.getPluginData && c.getPluginData('w2f-opens') === id).length);
    if (!wired) warn(ctx, 'Modal ' + id + ' 已轉成 Overlay（' + panel.name + '），但首頁沒有找到可見的開啟按鈕（可能在折疊選單內），需手動接線。');
  }
  for (const id of missing) {
    warn(ctx, '找到開啟 ' + id + ' 的按鈕，但這次擷取沒有該 Modal 面板。請先開啟該 Modal 再擷取，按鈕目前沒有連線。');
  }
  ctx.stats.overlays = overlays.size;

  // 回讀 Figma 實際存下來的設定（不是我們以為設了的），給使用者一份看得懂的結果。
  const report = [];
  for (const [id, panel] of overlays) {
    let position;
    try { position = panel.overlayPositionType; } catch (e) { /* read-only info */ }
    const openers = [];
    for (const root of openerRoots) openers.push(...descendants(root, (c) => c.getPluginData && c.getPluginData('w2f-opens') === id));
    const reacts = (n) => { try { return (n.reactions || []).flatMap((r) => r.actions || (r.action ? [r.action] : [])); } catch (e) { return []; } };
    const closers = descendants(panel, (c) => c.getPluginData && c.getPluginData('w2f-closes'));
    // 關閉控制在 Figma 裡是否真的看得到：大小為 0，或中心點落在某個「裁切內容」的上層框外，都算看不到。
    const boxOf = (n) => { try { return n.absoluteBoundingBox || null; } catch (e) { return null; } };
    const unreachable = closers.filter((c) => {
      const b = boxOf(c);
      if (!b) return false; // 讀不到座標時不下判斷
      if (b.width < 1 || b.height < 1) return true;
      const cx = b.x + b.width / 2, cy = b.y + b.height / 2;
      for (let a = c.parent; a && a !== page; a = a.parent) {
        if (a.clipsContent) {
          const ab = boxOf(a);
          if (ab && (cx < ab.x || cx > ab.x + ab.width || cy < ab.y || cy > ab.y + ab.height)) return true;
        }
        if (a === panel) break;
      }
      return false;
    }).map((c) => c.name);
    report.push({
      id, name: String(panel.name || ''),
      openers: openers.length,
      openersWired: openers.filter((o) => reacts(o).some((a) => (a.navigation === 'OVERLAY' || a.navigation === 'SWAP') && a.destinationId === panel.id)).length,
      closers: closers.length,
      closersUnreachable: unreachable,
      closersWired: closers.filter((c) => reacts(c).some((a) => a.type === 'CLOSE')).length,
      position: position || '',
      scrim: descendants(panel, (c) => c.getPluginData && c.getPluginData('w2f-scrim')).length,
      scrimClose: descendants(panel, (c) => c.getPluginData && c.getPluginData('w2f-scrim') && reacts(c).some((x) => x.type === 'CLOSE')).length,
    });
  }
  for (const id of missing) report.push({ id, name: '', missing: true });
  ctx.modalReport = report;
}

/* ------------------------------------------------------------------ */
/* flow panel: wire buttons that have no URL                           */
/* ------------------------------------------------------------------ */

async function scanFlow() {
  const roots = figma.currentPage.children.filter((c) => c.getPluginData && c.getPluginData('w2f-url'));
  const screens = roots.map((r) => ({ id: r.id, name: r.name }));
  let tagged;
  try {
    tagged = figma.currentPage.findAllWithCriteria({ pluginData: { keys: ['w2f-int'] } });
  } catch (e) {
    tagged = figma.currentPage.findAll((n) => !!n.getPluginData('w2f-int'));
  }
  const rows = [];
  const seen = new Map();
  for (const node of tagged) {
    let target = node;
    if (node.type === 'INSTANCE') {
      try { const main = await node.getMainComponentAsync(); if (main) target = main; } catch (e) { /* use instance */ }
    }
    if (seen.has(target.id)) { seen.get(target.id).count++; continue; }
    const top = topFrameOf(node);
    let dest = '';
    try {
      const r = (target.reactions || []).find((x) => x.trigger && x.trigger.type === 'ON_CLICK');
      const a = r && (r.actions ? r.actions[0] : r.action);
      if (a && a.type === 'NODE') dest = a.destinationId || '';
    } catch (e) { /* ignore */ }
    const row = {
      id: target.id,
      label: node.getPluginData('w2f-int') || node.name,
      screenId: top ? top.id : '',
      screenName: top ? top.name : '',
      count: 1,
      dest,
    };
    seen.set(target.id, row);
    rows.push(row);
    if (rows.length >= 300) break;
  }
  post({ type: 'flow', screens, rows });
}

async function setLink(id, destId) {
  const node = await figma.getNodeByIdAsync(id);
  if (!node) throw new Error('找不到圖層（可能已被刪除）');
  const click = destId
    ? { trigger: { type: 'ON_CLICK' }, actions: [{ type: 'NODE', destinationId: destId, navigation: 'NAVIGATE', transition: { type: 'SMART_ANIMATE', easing: { type: 'EASE_IN_AND_OUT' }, duration: 0.3 }, preserveScrollPosition: false }] }
    : null;
  await node.setReactionsAsync(withClick(node, click));
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */

/** 把匯出資料展開成「畫面」清單：單頁、單頁多尺寸（breakpoints）、多頁（pages）都支援。 */
function screensOf(data) {
  const out = [];
  const addPage = (pg, pageIndex, multi) => {
    const list = Array.isArray(pg.breakpoints) && pg.breakpoints.length
      ? pg.breakpoints.filter((b) => b && b.tree)
      : (pg.tree && typeof pg.tree === 'object' ? [{ device: (pg.meta && pg.meta.device) || 'current', tree: pg.tree, meta: pg.meta, motion: pg.motion }] : []);
    list.forEach((b) => out.push({
      device: b.device,
      tree: b.tree,
      meta: b.meta || pg.meta || {},
      width: (b.meta || pg.meta)?.viewport?.width || b.width,
      motion: Array.isArray(b.motion) ? b.motion : [],
      url: pg.url || (b.meta && b.meta.url) || (pg.meta && pg.meta.url) || '',
      title: pg.title || (b.meta && b.meta.title) || '',
      pageIndex,
      multi,
    }));
  };
  if (data && Array.isArray(data.pages) && data.pages.length) data.pages.forEach((pg, i) => { if (pg) addPage(pg, i, true); });
  else if (data) addPage(data, 0, false);
  return out;
}

/* Native Figma Motion clips. Web viewport triggers stay source metadata. */
function motionTranslation(transform, width, height) {
  if (transform === 'none' || transform == null) return [0, 0];
  const match = String(transform).trim().match(/^(translate3d|translateX|translateY|translateZ|translate|matrix)\(([^()]+)\)$/);
  if (!match) return null;
  const parts = match[2].trim().split(/\s*,\s*|\s+/);
  const [type] = match.slice(1);
  const length = (raw, size) => {
    const m = String(raw).match(/^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(px|%)?$/);
    if (!m || (!m[2] && Number(m[1]) !== 0)) return NaN;
    return Number(m[1]) * (m[2] === '%' ? size / 100 : 1);
  };
  if (type === 'matrix') {
    const v = parts.map(Number);
    return v.length === 6 && v.every(Number.isFinite) &&
      v[0] === 1 && v[1] === 0 && v[2] === 0 && v[3] === 1 ? v.slice(4) : null;
  }
  if (type === 'translateZ') return parts.length === 1 && /^(?:0(?:px)?)$/.test(parts[0]) ? [0, 0] : null;
  if (type === 'translateX' || type === 'translateY') {
    if (parts.length !== 1) return null;
    return type === 'translateX' ? [length(parts[0], width), 0] : [0, length(parts[0], height)];
  }
  if (type === 'translate3d' && (parts.length !== 3 || !/^(?:0(?:px)?)$/.test(parts[2]))) return null;
  if (type === 'translate' && parts.length > 2) return null;
  return [length(parts[0], width), length(parts[1] || '0', height)];
}

function entranceTracks(motion, source) {
  const entrance = motion.trigger?.kind === 'viewport-entry';
  const tracks = new Map();
  for (const timing of Array.isArray(motion.timing) ? motion.timing : []) {
    if (!timing || timing.scrollTimeline || (!entrance && timing.source !== 'css-keyframes')) continue;
    if (!Number.isFinite(timing.durationMs) || timing.durationMs <= 0 || timing.durationMs > 5000 ||
        !Number.isFinite(timing.delayMs) || timing.delayMs < 0 || timing.delayMs > 5000) continue;
    const duration = timing.durationMs / 1000;
    const delay = timing.delayMs / 1000;
    let frames = timing.keyframes;
    if ((!frames || frames.length < 2) && motion.initial && motion.final && timing.property) {
      frames = [motion.initial, motion.final].map((state, offset) => ({
        offset,
        opacity: timing.property === 'opacity' ? state.opacity : undefined,
        translation: ['transform', 'translate'].includes(timing.property) ? state.translate : undefined,
      }));
    }
    if (!Array.isArray(frames) || frames.length < 2 || frames.length > 24 || frames.some(f => !f || typeof f !== 'object') ||
        frames[0].offset !== 0 || frames[frames.length - 1].offset !== 1 ||
        frames.some((f, i) => !Number.isFinite(f.offset) || (i && f.offset <= frames[i - 1].offset))) continue;
    const mapping = {};
    if (frames.every(f => f.opacity != null && f.opacity !== '' && Number.isFinite(Number(f.opacity)))) {
      const values = frames.map(f => Number(f.opacity));
      if (values.at(-1) > values[0] && values.every(v => v >= 0 && v <= 1)) mapping.OPACITY = values;
    }
    if (frames.every(f => f.translation || f.transform != null || f.translate != null)) {
      const positions = frames.map(f => f.translation ||
        motionTranslation(f.transform ?? (f.translate === 'none' ? 'none' :
          f.translate != null ? 'translate(' + f.translate + ')' : null), source.width, source.height));
      if (positions.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite))) {
        for (const [i, name] of ['TRANSLATION_X', 'TRANSLATION_Y'].entries()) {
          const final = positions.at(-1)[i];
          const values = positions.map(p => p[i] - final);
          if (values.some(v => Math.abs(v) > .01) && values.every(v => Math.abs(v) < 20000)) mapping[name] = values;
        }
      }
    }
    if (!Object.keys(mapping).length) continue;
    for (const [field, values] of Object.entries(mapping)) {
      if (tracks.has(field)) continue;
      const keyframes = frames.map((f, i) => ({
        timelinePosition: delay + duration * f.offset,
        easing: toEasing((f.easing || timing.easing) === 'ease' ? 'cubic-bezier(0.25,0.1,0.25,1)' : f.easing || timing.easing),
        value: { type: 'FLOAT', value: values[i] },
      }));
      if (delay > 0) keyframes.unshift({ timelinePosition: 0, easing: { type: 'HOLD' }, value: keyframes[0].value });
      tracks.set(field, { field, track: { baseValue: { type: 'FLOAT', value: values.at(-1) }, keyframes } });
    }
  }
  return Array.from(tracks.values());
}

function motionSections(screen) {
  const lookup = new Map();
  function index(node, section) {
    const active = node.tag === 'section' ? node : section;
    lookup.set(node.id, { node, section: active });
    for (const child of node.children || []) index(child, active);
  }
  index(screen.tree, null);
  const grouped = new Map();
  for (const motion of screen.motion) {
    if (!motion || typeof motion !== 'object') continue;
    const match = lookup.get(motion.targetId);
    if (!match || match.node === screen.tree || !match.node.width || !match.node.height) continue;
    const tracks = entranceTracks(motion, match.node);
    if (!tracks.length) continue;
    const section = match.section || match.node;
    if (!grouped.has(section)) grouped.set(section, new Map());
    const targets = grouped.get(section);
    if (!targets.has(match.node)) targets.set(match.node, tracks);
  }
  return Array.from(grouped).sort(([a], [b]) =>
    Number(/CASE\s*\//i.test(b.name)) - Number(/CASE\s*\//i.test(a.name)));
}

function anchorMotionTarget(target) {
  if (!target.x && !target.y) return;
  const parent = target.parent;
  const index = parent.children.indexOf(target);
  const { x, y } = target;
  const anchor = figma.createFrame();
  parent.insertChild(index, anchor);
  anchor.name = target.name + ' · Position';
  anchor.resize(Math.max(1, target.width), Math.max(1, target.height));
  anchor.x = x;
  anchor.y = y;
  anchor.clipsContent = false;
  anchor.fills = [];
  anchor.appendChild(target);
  target.x = 0;
  target.y = 0;
}

// ---------------------------------------------------------------------------
// 首頁區塊進場動畫（滑鼠觸發）。Figma 沒有「捲動進入視窗」觸發器，這是實測可行的替代：
// 區塊做成多狀態元件：Default（設計檢視看到的完整內容）→ 播放一開始瞬間切到 Hidden（動畫目標隱藏）
// → 滑鼠移到區塊（Mouse enter）→ 依網站的延遲分批顯現 → Done（停在完整內容，不會退回）。
// ---------------------------------------------------------------------------

function motionTiming(tracks) {
  let delay = Infinity, end = 0;
  const from = {};
  for (const { field, track } of tracks) {
    const kf = track.keyframes;
    const hold = kf.length > 2 && kf[0].timelinePosition === 0 && kf[0].easing && kf[0].easing.type === 'HOLD';
    const first = hold ? kf[1] : kf[0];
    delay = Math.min(delay, first.timelinePosition);
    end = Math.max(end, kf[kf.length - 1].timelinePosition);
    from[field] = { from: first.value.value, to: track.baseValue.value };
  }
  return { delay: delay === Infinity ? 0 : delay, duration: Math.max(0.05, end - (delay === Infinity ? 0 : delay)), from };
}

function nodePath(root, node) {
  const path = [];
  let cur = node;
  while (cur && cur !== root) {
    const p = cur.parent;
    if (!p || !p.children) return null;
    path.unshift(p.children.indexOf(cur));
    cur = p;
  }
  return cur === root ? path : null;
}

function followPath(root, path) {
  let cur = root;
  for (const i of path) { cur = cur && cur.children && cur.children[i]; if (!cur) return null; }
  return cur;
}

/** 把動畫目標改成「進場前」的樣子。位移在 Auto Layout 子層無法設定，只保留淡入。 */
function applyHidden(node, from) {
  let skippedMove = false;
  if (from.OPACITY) {
    const to = from.OPACITY.to || 1;
    const base = typeof node.opacity === 'number' ? node.opacity : 1;
    node.opacity = Math.max(0, Math.min(1, base * (from.OPACITY.from / to)));
  }
  const tx = from.TRANSLATION_X ? from.TRANSLATION_X.from : 0;
  const ty = from.TRANSLATION_Y ? from.TRANSLATION_Y.from : 0;
  if (tx || ty) {
    const par = node.parent;
    const inAL = par && par.layoutMode && par.layoutMode !== 'NONE' && node.layoutPositioning !== 'ABSOLUTE';
    if (inAL) skippedMove = true;
    else { node.x += tx; node.y += ty; }
  }
  return skippedMove;
}

async function entranceInPage(ctx, section, sources) {
  const main = ctx.builtNodes.get(section);
  if (!main || !main.parent) return 'no-node';
  if (main.type === 'INSTANCE' || main.type === 'COMPONENT') return 'already-component';
  if (countNodes(section) > 600) return 'too-big';
  const plan = [];
  for (const [src, tracks] of sources) {
    const node = ctx.builtNodes.get(src);
    const path = node && node !== main ? nodePath(main, node) : null;
    if (!path || !path.length) continue;
    plan.push(Object.assign({ node, path }, motionTiming(tracks)));
  }
  if (!plan.length) return 'no-targets';
  const round = (v) => Math.round(v * 100) / 100;
  const delays = Array.from(new Set(plan.map((p) => round(p.delay)))).sort((a, b) => a - b);
  if (delays.length > 8) return 'too-many-steps';
  const groups = delays.map((d) => ({ delay: d, duration: 0 }));
  for (const p of plan) {
    p.group = delays.indexOf(round(p.delay));
    groups[p.group].duration = Math.max(groups[p.group].duration, p.duration);
  }
  // Smart Animate 靠圖層名稱配對：讓動畫目標的名稱唯一
  plan.forEach((p, i) => { try { p.node.name = String(p.node.name) + ' · anim' + (i + 1); } catch (e) { /* keep name */ } });

  const parent = main.parent;
  const index = parent.children.indexOf(main);
  const keep = { x: main.x, y: main.y, layoutAlign: main.layoutAlign, layoutGrow: main.layoutGrow, layoutPositioning: main.layoutPositioning, name: main.name };
  // 先複製（還原用的狀態），再動 main
  const clones = [];
  for (let r = 0; r <= groups.length; r++) clones.push(main.clone());
  const skippedTargets = new Set();
  clones.forEach((clone, r) => {
    for (const p of plan) {
      if (p.group < r) continue; // 這一批已經顯現
      const target = followPath(clone, p.path);
      if (target && applyHidden(target, p.from)) skippedTargets.add(p);
    }
  });
  const skippedMoves = skippedTargets.size;

  const compDefault = figma.createComponentFromNode(main);
  compDefault.name = 'State=Default';
  const compClones = clones.map((c, r) => {
    const comp = figma.createComponentFromNode(c);
    comp.name = r === 0 ? 'State=Hidden' : (r === groups.length ? 'State=Done' : 'State=Step ' + r);
    return comp;
  });
  const comps = [compDefault].concat(compClones);
  const set = figma.combineAsVariants(comps, getHolder(ctx));
  set.name = 'Entrance / ' + String(keep.name || 'Section').slice(0, 40);
  arrangeRow(set, comps);
  addLibraryItem(ctx, section, set);

  const go = (dest, duration) => ({
    type: 'NODE', destinationId: dest.id, navigation: 'CHANGE_TO',
    transition: { type: 'SMART_ANIMATE', easing: { type: 'EASE_OUT' }, duration }, preserveScrollPosition: false,
  });
  // 播放一開始瞬間隱藏（沒有轉場）。若 Figma 沒有觸發這一步，區塊就維持完整內容，不會壞掉。
  await compDefault.setReactionsAsync([{ trigger: { type: 'AFTER_TIMEOUT', timeout: 0.01 },
    actions: [{ type: 'NODE', destinationId: compClones[0].id, navigation: 'CHANGE_TO', transition: null, preserveScrollPosition: false }] }]);
  for (let r = 0; r < groups.length; r++) {
    const trigger = r === 0 ? { type: 'MOUSE_ENTER', delay: groups[0].delay }
      : { type: 'AFTER_TIMEOUT', timeout: Math.max(0.01, Math.round((groups[r].delay - groups[r - 1].delay) * 1000) / 1000) };
    await compClones[r].setReactionsAsync([{ trigger, actions: [go(compClones[r + 1], groups[r].duration)] }]);
  }
  const inst = compDefault.createInstance();
  parent.insertChild(index, inst);
  inst.name = keep.name;
  try { inst.layoutPositioning = keep.layoutPositioning; } catch (e) { /* not applicable */ }
  try { inst.layoutAlign = keep.layoutAlign; inst.layoutGrow = keep.layoutGrow; } catch (e) { /* not in auto layout */ }
  if (!keep.layoutPositioning || keep.layoutPositioning === 'ABSOLUTE' || !(parent.layoutMode && parent.layoutMode !== 'NONE')) { inst.x = keep.x; inst.y = keep.y; }
  ctx.stats.entrances = (ctx.stats.entrances || 0) + 1;
  ctx.stats.entranceTargets = (ctx.stats.entranceTargets || 0) + plan.length;
  ctx.stats.entranceSkippedMoves = (ctx.stats.entranceSkippedMoves || 0) + skippedMoves;
  return 'ok';
}

async function buildPageEntrances(screens, ctx) {
  if (!ctx.options.entrance || !screens.some((sc) => sc.motion && sc.motion.length)) return;
  const selected = new Map();
  for (const sc of screens) {
    if (!sc.motion || !sc.motion.length) continue;
    const prior = selected.get(sc.pageIndex);
    if (!prior || (sc.width || 0) > (prior.width || 0)) selected.set(sc.pageIndex, sc);
  }
  let done = 0;
  for (const sc of selected.values()) {
    for (const [section, sources] of motionSections(sc)) {
      if (cancelled || done >= 12) return;
      try {
        const result = await entranceInPage(ctx, section, sources);
        if (result === 'ok') done++;
        else if (result === 'too-big' || result === 'too-many-steps') warn(ctx, '首頁進場動畫略過 · ' + (section.name || 'section') + ' · ' + (result === 'too-big' ? '區塊太大（超過 600 個圖層）' : '延遲分批超過 8 批'));
      } catch (e) {
        warn(ctx, '首頁進場動畫建立失敗 · ' + (section.name || 'section') + ' · ' + errMsg(e));
      }
    }
  }
}

async function buildMotionScenes(screens, ctx, x) {
  if (!ctx.options.motion || !screens.some(sc => sc.motion?.length)) return [];
  try {
    if (!figma.motion) throw new Error('Motion API 不可用');
  } catch (e) {
    warn(ctx, '目前的 Figma 環境無法建立原生 Motion 時間軸：' + errMsg(e));
    return [];
  }
  const selected = new Map();
  for (const sc of screens) {
    if (!sc.motion?.length) continue;
    const prior = selected.get(sc.pageIndex);
    if (!prior || (sc.width || 0) > (prior.width || 0)) selected.set(sc.pageIndex, sc);
  }
  const scenes = [];
  let y = 0;
  for (const sc of selected.values()) {
    for (const [section, sources] of motionSections(sc)) {
      if (cancelled || scenes.length >= 24) return scenes;
      const copy = newCtx({ autoLayout: false, components: false, hover: false });
      copy.motionNodes = new Map();
      copy.nodesTotal = countNodes(section);
      copy.imageCache = ctx.imageCache;
      copy.imageFailures = ctx.imageFailures;
      copy.fontCache = ctx.fontCache;
      const frame = figma.createFrame();
      frame.name = 'Motion — ' + (section.name || 'Entrance').slice(0, 60);
      frame.resize(Math.max(1, section.width), Math.max(1, section.height));
      frame.clipsContent = true;
      frame.fills = [];
      try {
        const shape = await buildNode(section, copy, false, true);
        if (!shape || cancelled) { frame.remove(); return scenes; }
        frame.appendChild(shape);
        let trackCount = 0;
        let end = 0;
        for (const [source, tracks] of sources) {
          const target = copy.motionNodes.get(source);
          if (!target || typeof target.applyManualKeyframeTrack !== 'function') throw new Error('Motion 目標圖層不可用');
          if (tracks.some(({ field }) => field.startsWith('TRANSLATION_'))) anchorMotionTarget(target);
          for (const { field, track } of tracks) {
            target.applyManualKeyframeTrack({ type: 'PROPERTY', name: field }, track);
            trackCount++;
            end = Math.max(end, track.keyframes.at(-1).timelinePosition);
          }
        }
        const timeline = frame.timelines?.[0];
        if (!timeline) throw new Error('Figma 未回傳此畫面的 Motion 時間軸');
        frame.setTimelineDuration(timeline.id, end);
        frame.x = x;
        frame.y = y;
        y += frame.height + 120;
        scenes.push({ id: frame.id, name: frame.name, duration: end, tracks: trackCount });
        ctx.stats.motionTracks += trackCount;
      } catch (e) {
        const label = frame.name;
        frame.remove();
        warn(ctx, 'Motion 畫面建立失敗 · ' + label + ' · ' + errMsg(e));
      }
    }
  }
  if (!scenes.length && !cancelled) warn(ctx, '沒有建立可播放的 Motion 畫面，請查看上述 Motion 訊息與擷取報告');
  return scenes;
}

function pathLabel(url) {
  const m = String(url || '').match(/^https?:\/\/[^\/?#]+([^?#]*)/i);
  const p = m ? m[1].replace(/\/+$/, '') : '';
  return p || '/';
}

function captureReportsOf(screens) {
  return screens.map(sc => ({
    path: pathLabel(sc.url), device: sc.device || 'current', width: sc.width || null,
    preparation: sc.meta.preparation || null, truncated: sc.meta.stats?.truncated === true,
    deviceFallback: sc.meta.deviceFallback || null,
    report: sc.meta.captureReport || null,
  }));
}

async function runImport(data, options) {
  // 支援單頁、單頁多尺寸（breakpoints）、多頁（pages）
  const screens = screensOf(data);
  if (!screens.length) throw new Error('這不是 Web2Figma Pro 匯出的 JSON（找不到 tree）。');

  const ctx = newCtx(options);
  const meta = data.meta || {};
  ctx.screenRoots = new Set(screens.map(sc=>sc.tree));
  const captureReports = captureReportsOf(screens);
  const captureFailures = Array.isArray(meta.captureFailures) ? meta.captureFailures : [];


  // 預掃描：節點數、圖片網址、字體
  const urls = new Set();
  const fonts = new Map();
  ctx.nodesTotal = 0;
  for (const sc of screens) {
    walk(sc.tree, (n) => {
      ctx.nodesTotal++;
      for (const f of n.fills || []) if (f.type === 'IMAGE' && f.url && !isSvgUrl(f.url)) urls.add(f.url);
      if (n.hover && n.hover.changes) {
        for (const ch of n.hover.changes) for (const f of ch.fills || []) if (f.type === 'IMAGE' && f.url && !isSvgUrl(f.url)) urls.add(f.url);
      }
      if (n.type === 'TEXT' && n.text) {
        const t = n.text;
        fonts.set([t.fontFamily, t.fontWeight, t.fontStyle].join('|'), t);
      }
    });
  }

  progress('正在準備字體…', 1);
  await tryLoad('Inter', 'Regular');
  await tryLoad('Inter', 'Bold');

  if (ctx.options.variables) {
    progress('正在建立變數…', 2);
    try {
      const variables = prepareTokens(data, screens, ctx);
      await createVariables({variables}, ctx);
    } catch (e) {
      warn(ctx, '無法建立 Local Variables，已改為不綁定變數繼續匯入：' + errMsg(e));
      ctx.vars.clear();
    }
  }

  if (ctx.options.components) planComponents(screens,ctx);
  progress('正在載入字體…', 10);
  for (const t of fonts.values()) {
    if (cancelled) break;
    await resolveFont(t.fontFamily, t.fontWeight, t.fontStyle, ctx);
  }

  await prefetchImages(Array.from(urls), ctx);

  progress('正在建立圖層…', 40);

  // 放在現有內容的右側，避免重疊
  let cursor = 0;
  const others = figma.currentPage.children.slice();
  others.forEach((c) => { cursor = Math.max(cursor, c.x + c.width); });
  if (others.length) cursor += 120;

  const roots = [];
  const multiPage = screens.some((x) => x.multi);
  let x = cursor;
  let y = 0;
  let rowH = 0;
  let maxRight = cursor;
  let lastPage = -1;
  for (const sc of screens) {
    if (cancelled) { ctx.stats.cancelled = true; break; }
    const root = await buildNode(sc.tree, ctx, false);
    if (!root) continue;
    if (sc.pageIndex !== lastPage) {
      if (lastPage !== -1) y += rowH + 200; // 每一頁一列，不同尺寸由左到右
      x = cursor;
      rowH = 0;
      lastPage = sc.pageIndex;
    }
    root.x = x;
    root.y = y;
    x += root.width + 160;
    maxRight = Math.max(maxRight, x);
    rowH = Math.max(rowH, root.height);

    const dev = sc.device && sc.device !== 'current' ? sc.device : '';
    const sameFrames = screens.filter((o) => o.pageIndex === sc.pageIndex).length;
    if (multiPage) root.name = pathLabel(sc.url) + (sc.title ? ' — ' + String(sc.title).slice(0, 40) : '');
    if (dev && sameFrames > 1) root.name = root.name + ' — ' + (DEVICE_LABEL[dev] || dev) + ' ' + Math.round(root.width);
    else if (!multiPage && (dev === 'mobile' || dev === 'desktop')) root.name = root.name + ' — ' + (DEVICE_LABEL[dev] || dev);
    try {
      root.setPluginData('w2f-url', String(sc.url || (sc.meta && sc.meta.url) || meta.url || ''));
      root.setPluginData('w2f-device', dev || 'current');
    } catch (e) { /* ignore */ }
    roots.push({ node: root, pageIndex: sc.pageIndex, device: dev });
    ctx.stats.screens++;
  }

  if (ctx.holder) {
    if (ctx.holder.children.length) {
      ctx.holder.x = maxRight;
      ctx.holder.y = 0;
      for (const [i,cat] of Array.from(ctx.categories.entries()).sort((a,b)=>a[0].localeCompare(b[0])).map((v,i)=>[i,v[1]])) ctx.holder.insertChild(i,cat.frame);
      ctx.holder.name = 'Component Library — ' + String((roots[0] && roots[0].node.name) || meta.title || 'import').slice(0, 40);
    } else {
      try { ctx.holder.remove(); } catch (e) { /* ignore */ }
    }
  }

  if (!roots.length) {
    if (cancelled) { post({ type: 'done', stats: ctx.stats, warnings: ctx.warnings, fontFallbacks: [], captureReports, captureFailures, cancelled: true }); return; }
    throw new Error('根圖層建立失敗。');
  }

  try {
    progress('正在建立 Prototype 連線…', 98);
    await resolveLinks(ctx);
  } catch (e) {
    warn(ctx, '連線處理失敗：' + errMsg(e));
  }
  try {
    await resolveModals(ctx, roots);
    await resolveScrolls(ctx, roots);
    verifyGrids(ctx);
  } catch (e) {
    warn(ctx, 'Modal 處理失敗：' + errMsg(e));
  }

  // 多頁匯入：每一頁建立一個 Prototype Flow 起點（優先桌面尺寸）
  if (multiPage) {
    try {
      const existing = Array.from(figma.currentPage.flowStartingPoints || []);
      const have = new Set(existing.map((f) => f.nodeId));
      const byPage = new Map();
      for (const r of roots) {
        const cur = byPage.get(r.pageIndex);
        if (!cur || r.device === 'desktop') byPage.set(r.pageIndex, r);
      }
      const add = [];
      for (const r of byPage.values()) {
        if (!have.has(r.node.id)) add.push({ nodeId: r.node.id, name: String(r.node.name).slice(0, 40) });
      }
      if (add.length) {
        figma.currentPage.flowStartingPoints = existing.concat(add);
        ctx.stats.flows = add.length;
      }
    } catch (e) {
      warn(ctx, 'Flow 起點建立失敗：' + errMsg(e));
    }
  }

  await buildPageEntrances(screens, ctx);
  let motionX = Math.max(maxRight, ctx.holder?.parent ? ctx.holder.x + ctx.holder.width + 160 : maxRight);
  if (ctx.overlayFrames && ctx.overlayFrames.length) {
    // 本次匯入的 Modal Overlay 排在元件庫右側；Motion 片段再往右排，避免兩者疊在一起
    const rightEdge = ctx.overlayFrames.reduce((m, f) => Math.max(m, f.x + f.width), 0);
    motionX = Math.max(motionX, rightEdge + 160);
  }
  const motionScenes = await buildMotionScenes(screens, ctx, motionX);
  const rootNodes = roots.map((r) => r.node);
  figma.currentPage.selection = rootNodes;
  figma.viewport.scrollAndZoomIntoView(rootNodes);

  progress('完成', 100);
  post({
    type: 'done',
    stats: ctx.stats,
    warnings: ctx.warnings,
    modalReport: ctx.modalReport || [],
    fontFallbacks: Array.from(ctx.fontFallbacks),
    imagesTotal: ctx.imagesTotal,
    motionScenes,
    captureReports,
    captureFailures,
    cancelled: ctx.stats.cancelled,
  });
  figma.notify('已匯入：' + ctx.stats.layers + ' 個圖層、' + (ctx.stats.variablesCreated + ctx.stats.variablesUpdated) + ' 個變數');
}
