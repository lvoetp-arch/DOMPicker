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
    options: {
      variables: options.variables !== false,
      autoLayout: options.autoLayout !== false,
      components: options.components !== false,
      hover: options.hover !== false,
    },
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
      hoverSets: 0, hoverSkipped: 0, interactive: 0, screens: 0, flows: 0,
    },
  };
}

function warn(ctx, text) {
  if (ctx.warnings.length < MAX_WARNINGS) ctx.warnings.push(text);
}

function progress(text, pct) {
  post({ type: 'progress', text, pct: Math.max(0, Math.min(100, Math.round(pct))) });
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
    try {
      let img;
      if (/^data:image\/(png|jpe?g|gif|webp);base64,/i.test(url)) {
        img = figma.createImage(figma.base64Decode(url.slice(url.indexOf(',') + 1)));
      } else if (/^https?:/i.test(url)) {
        img = await withTimeout(figma.createImageAsync(url), IMAGE_TIMEOUT_MS);
      } else {
        throw new Error('不支援的圖片網址');
      }
      ctx.stats.imagesOk++;
      return img;
    } catch (e) {
      ctx.stats.imagesFailed++;
      warn(ctx, '圖片載入失敗，已使用灰色佔位：' + String(url).slice(0, 80) + '（' + errMsg(e) + '）');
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
      const res = await withTimeout(fetch(src), IMAGE_TIMEOUT_MS);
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
        if (isSvgUrl(f.url)) { warn(ctx, 'SVG 背景圖無法作為填色，已略過：' + String(f.url).slice(0, 60)); continue; }
        const img = await loadImage(f.url, ctx);
        if (img) {
          const mode = f.scaleMode === 'FIT' ? 'FIT' : f.scaleMode === 'TILE' ? 'TILE' : 'FILL';
          paints.push({ type: 'IMAGE', imageHash: img.hash, scaleMode: mode });
        } else if (n.type === 'IMAGE') {
          paints.push(PLACEHOLDER);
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
    warn(ctx, 'SVG 圖片無法載入，已使用灰色佔位：' + String(src).slice(0, 60));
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
function planComponents(screens,ctx) {
  const groups = new Map();
  for (const sc of screens) {
    walk(sc.tree,n=>{
      if (n === sc.tree || n.type !== 'FRAME' || !(n.children || []).length) return;
      const cat=categoryOf(n);
      // Nested link reactions depend on the screen; retain independent parent frames.
      let nestedLink=false; for (const c of n.children || []) walk(c,j=>{if(j.link || j.interactive) nestedLink=true;});
      if (nestedLink) return;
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
  ctx.stats.componentDefs++;
  const inst = comp.createInstance();
  inst.name = baseName;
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
  try {
    switch (n.type) {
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
        if (r.placeholder) node.fills = [PLACEHOLDER];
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

    if (hasKids && node.type === 'FRAME') {
      for (const c of n.children) {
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
    const wantMain = !suppressComponents && ctx.options.components && !!key;
    const wantHover = !ctx.screenRoots.has(n) && !suppressComponents && ctx.options.hover && n.hover && n.hover.changes && n.hover.changes.length && ctx.hoverCount < MAX_HOVER_SETS;
    let result = node;
    if (wantMain || wantHover) {
      try {
        result = await makeComponent(node, n, ctx, !!wantHover);
      } catch (e) {
        warn(ctx, 'Component 建立失敗（' + n.name + '）：' + errMsg(e));
        result = node;
      }
    }
    tagNode(result, n, ctx);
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
  return m[1].toLowerCase() + '://' + m[2].toLowerCase() + m[3].replace(/\/+$/, '') + (m[4] || '');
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
    if (top && !top.getPluginData('w2f-url')) continue; // never wire library masters
    const selfKey = top ? normUrl(top.getPluginData('w2f-url')) : '';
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
      : (pg.tree && typeof pg.tree === 'object' ? [{ device: (pg.meta && pg.meta.device) || 'current', tree: pg.tree, meta: pg.meta }] : []);
    list.forEach((b) => out.push({
      device: b.device,
      tree: b.tree,
      meta: b.meta || pg.meta || {},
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

function pathLabel(url) {
  const m = String(url || '').match(/^https?:\/\/[^\/?#]+([^?#]*)/i);
  const p = m ? m[1].replace(/\/+$/, '') : '';
  return p || '/';
}

async function runImport(data, options) {
  // 支援單頁、單頁多尺寸（breakpoints）、多頁（pages）
  const screens = screensOf(data);
  if (!screens.length) throw new Error('這不是 Web2Figma Pro 匯出的 JSON（找不到 tree）。');

  const ctx = newCtx(options);
  const meta = data.meta || {};
  ctx.screenRoots = new Set(screens.map(sc=>sc.tree));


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
    if (cancelled) { post({ type: 'done', stats: ctx.stats, warnings: ctx.warnings, fontFallbacks: [], cancelled: true }); return; }
    throw new Error('根圖層建立失敗。');
  }

  try {
    progress('正在建立 Prototype 連線…', 98);
    await resolveLinks(ctx);
  } catch (e) {
    warn(ctx, '連線處理失敗：' + errMsg(e));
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

  const rootNodes = roots.map((r) => r.node);
  figma.currentPage.selection = rootNodes;
  figma.viewport.scrollAndZoomIntoView(rootNodes);

  progress('完成', 100);
  post({
    type: 'done',
    stats: ctx.stats,
    warnings: ctx.warnings,
    fontFallbacks: Array.from(ctx.fontFallbacks),
    imagesTotal: ctx.imagesTotal,
    cancelled: ctx.stats.cancelled,
  });
  figma.notify('已匯入：' + ctx.stats.layers + ' 個圖層、' + (ctx.stats.variablesCreated + ctx.stats.variablesUpdated) + ' 個變數');
}
