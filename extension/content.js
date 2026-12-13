/* Web2Figma Pro — content.js (capture engine)
 *
 * 由 popup.js 以 chrome.scripting.executeScript 注入。
 * 對外只暴露：window.__W2F_PRO__.capture(options) -> Promise<DesignJSON>
 *
 * options: { variables: boolean, effects: boolean, device: string, deviceWidth?: number }
 */
(() => {
  'use strict';
  const VERSION = '1.5.1';
  const REVISION = 'S3B-fix11';
  if (window.__W2F_PRO__?.revision === REVISION) return;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const MAX_NODES = 30000;
  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META', 'HEAD', 'TITLE', 'BASE',
    'SOURCE', 'TRACK', 'PARAM', 'DATALIST', 'AREA', 'MAP', 'OPTION', 'OPTGROUP',
  ]);
  const ROOT_SEL = /^(:root|html|:host|body|\*)$/;
  const PALETTE_NAME = /^--(color|tw|palette)-|-\d{2,3}$/;
  const NON_COLOR_WORD = /^(inherit|initial|unset|revert|revert-layer|currentcolor|none|auto)$/i;

  let S = null; // per-capture state
  let previousCapture = false;
  const checkCancelled = () => S.controller.signal.throwIfAborted();

  /* ------------------------------------------------------------------ */
  /* utils                                                               */
  /* ------------------------------------------------------------------ */

  const round = (n, d = 2) => { const p = 10 ** d; return Math.round(n * p) / p; };
  const px = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const absUrl = (u) => {
    if (!u) return u;
    try { return new URL(u, location.href).href; } catch (e) { return u; }
  };

  /** 依最上層的逗號或空白切字串（尊重括號與引號）。 */
  function splitTop(str, sep) {
    const out = [];
    let depth = 0;
    let cur = '';
    let q = null;
    for (const ch of String(str || '')) {
      if (q) { cur += ch; if (ch === q) q = null; continue; }
      if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (depth === 0 && (sep === ' ' ? /\s/.test(ch) : ch === sep)) {
        if (cur.trim()) out.push(cur.trim());
        cur = '';
        continue;
      }
      cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  }

  function report(phase) {
    try {
      const p = chrome.runtime.sendMessage({
        type: 'W2F_PROGRESS',
        phase,
        done: S.visited,
        total: S.total,
        layers: S.stats.layers,
        variables: S.varCount,
        effects: S.stats.effects,
      });
      if (p && p.catch) p.catch(() => {});
    } catch (e) { /* popup closed */ }
  }

  /* ------------------------------------------------------------------ */
  /* colors                                                              */
  /* ------------------------------------------------------------------ */

  const colorCache = new Map();
  let canvasCtx = null;

  function viaCanvas(str) {
    try {
      if (!canvasCtx) {
        const c = document.createElement('canvas');
        c.width = c.height = 1;
        canvasCtx = c.getContext('2d', { willReadFrequently: true });
      }
      canvasCtx.clearRect(0, 0, 1, 1);
      canvasCtx.fillStyle = '#000';
      canvasCtx.fillStyle = str;
      canvasCtx.fillRect(0, 0, 1, 1);
      const d = canvasCtx.getImageData(0, 0, 1, 1).data;
      let a = d[3] / 255;
      const am = str.match(/\/\s*([\d.]+%?)\s*\)\s*$/);
      if (am) a = am[1].endsWith('%') ? parseFloat(am[1]) / 100 : parseFloat(am[1]);
      return { r: round(d[0] / 255, 4), g: round(d[1] / 255, 4), b: round(d[2] / 255, 4), a: round(a, 4) };
    } catch (e) {
      return null;
    }
  }

  /** 任意 CSS 顏色（含 oklch / lab / color-mix）→ {r,g,b,a}，皆為 0~1。 */
  function parseColor(str) {
    if (!str) return null;
    str = String(str).trim();
    if (colorCache.has(str)) return colorCache.get(str);
    let out = null;
    const m = str.match(/^rgba?\(\s*([\d.]+)(?:\s*,\s*|\s+)([\d.]+)(?:\s*,\s*|\s+)([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i);
    if (m) {
      let a = 1;
      if (m[4] !== undefined) a = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
      out = { r: round(m[1] / 255, 4), g: round(m[2] / 255, 4), b: round(m[3] / 255, 4), a: round(a, 4) };
    } else if (/^transparent$/i.test(str)) {
      out = { r: 0, g: 0, b: 0, a: 0 };
    } else if (/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(str)) {
      let h = str.slice(1);
      if (h.length <= 4) h = h.split('').map((c) => c + c).join('');
      const n = (i) => parseInt(h.slice(i, i + 2), 16);
      out = { r: round(n(0) / 255, 4), g: round(n(2) / 255, 4), b: round(n(4) / 255, 4), a: h.length === 8 ? round(n(6) / 255, 4) : 1 };
    } else if (
      !NON_COLOR_WORD.test(str) &&
      /^(#|hsla?\(|hwb\(|lab\(|lch\(|oklab\(|oklch\(|color\(|color-mix\(|light-dark\(|[a-z]+$)/i.test(str) &&
      typeof CSS !== 'undefined' && CSS.supports('color', str)
    ) {
      out = viaCanvas(str);
    }
    colorCache.set(str, out);
    return out;
  }

  /** CSS 變數值的顏色：支援 shadcn 的 "0 0% 100%" 與 Tailwind v3 的 "255 255 255" 三元組。 */
  function parseVarColor(raw) {
    let t = raw.match(/^(-?[\d.]+)(?:deg)?[\s,]+([\d.]+)%[\s,]+([\d.]+)%(?:\s*\/\s*([\d.]+%?))?$/);
    if (t) return parseColor(`hsl(${t[1]} ${t[2]}% ${t[3]}%${t[4] ? ' / ' + t[4] : ''})`);
    t = raw.match(/^(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})$/);
    if (t && +t[1] <= 255 && +t[2] <= 255 && +t[3] <= 255) {
      return { r: round(t[1] / 255, 4), g: round(t[2] / 255, 4), b: round(t[3] / 255, 4), a: 1 };
    }
    return parseColor(raw);
  }

  const colorKey = (c) => `${Math.round(c.r * 255)},${Math.round(c.g * 255)},${Math.round(c.b * 255)},${Math.round(c.a * 100)}`;
  const lookupColor = (c) => (S && S.colorIdx ? S.colorIdx.get(colorKey(c)) : undefined);
  // 數值變數只綁到「名稱看起來用途相符」的欄位，避免 16px 的字級被綁到 --gap
  const NUM_HINT = {
    radius: /radius|round|corner/i,
    space: /space|spacing|gap|pad|margin|inset|size/i,
    font: /font|text|type|size/i,
    stroke: /border|stroke|width|ring/i,
  };
  const fieldKind = (f) => (f === 'cornerRadius' ? 'radius' : f === 'fontSize' ? 'font' : f === 'strokeWeight' ? 'stroke' : 'space');
  const lookupNum = (v, field) => {
    if (!(S && S.numIdx && v > 0)) return undefined;
    const names = S.numIdx.get(round(v, 2));
    return names ? names.find((n) => NUM_HINT[fieldKind(field)].test(n)) : undefined;
  };

  function solid(c) {
    const f = { type: 'SOLID', color: { r: c.r, g: c.g, b: c.b }, opacity: c.a };
    const bound = lookupColor(c);
    if (bound) {
      f.boundVariableName = bound;
      if (S && S.stats) S.stats.boundColors++;
    }
    return f;
  }

  function bindNum(node, field, value) {
    const name = lookupNum(value, field);
    if (!name) return;
    if (!node.boundVariableNames) node.boundVariableNames = {};
    node.boundVariableNames[field] = name;
    S.stats.boundNumbers++;
  }

  /* ------------------------------------------------------------------ */
  /* CSS variables                                                       */
  /* ------------------------------------------------------------------ */

  function resolveLength(v) {
    try {
      if (!S.probe) {
        S.probe = document.createElement('div');
        S.probe.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;height:0;';
        document.documentElement.appendChild(S.probe);
      }
      S.probe.style.width = '';
      S.probe.style.width = v;
      if (!S.probe.style.width) return null;
      const w = getComputedStyle(S.probe).width;
      return /px$/.test(w) ? parseFloat(w) : null;
    } catch (e) {
      return null;
    }
  }

  function classify(raw) {
    const v = raw.trim();
    if (!v) return null;
    if (v.indexOf('var(') === -1) {
      const c = parseVarColor(v);
      if (c) return { type: 'COLOR', value: c };
      if (/^-?\d*\.?\d+px$/i.test(v)) return { type: 'FLOAT', value: parseFloat(v), unit: 'px' };
      if (/^-?\d*\.?\d+(rem|em)$/i.test(v)) return { type: 'FLOAT', value: round(parseFloat(v) * S.rootFont, 3), unit: 'px' };
      if (/^(calc|min|max|clamp)\(/i.test(v) || /^-?\d*\.?\d+(vw|vh|vmin|vmax)$/i.test(v)) {
        const n = resolveLength(v);
        if (n !== null) return { type: 'FLOAT', value: round(n, 3), unit: 'px' };
      }
      if (/^-?\d*\.?\d+$/.test(v)) return { type: 'FLOAT', value: parseFloat(v), unit: '' };
    }
    return { type: 'STRING', value: v };
  }

  async function collectVariables(rootCS) {
    const found = new Map(); // name -> { scopes: [{ scope, raw, isRoot }] }
    const blockedSheets = [];
    let blocked = 0;

    const addVar = (name, selector, raw, cond) => {
      if (name.startsWith('--tw-')) return; // Tailwind 內部變數
      let e = found.get(name);
      if (!e) { e = { scopes: [] }; found.set(name, e); }
      const isRoot = !cond && selector.split(',').some((p) => ROOT_SEL.test(p.trim()));
      e.scopes.push({ scope: (cond ? cond + ' ' : '') + selector, raw, isRoot });
    };

    const visitRules = (rules, cond, depth) => {
      for (const rule of rules) {
        try {
          if (rule.style && rule.selectorText !== undefined) {
            const st = rule.style;
            for (let i = 0; i < st.length; i++) {
              const p = st[i];
              if (p.charCodeAt(0) === 45 && p.charCodeAt(1) === 45) {
                addVar(p, rule.selectorText, st.getPropertyValue(p).trim(), cond);
              }
            }
          }
          if (rule.styleSheet) {
            visitSheet(rule.styleSheet, cond, depth + 1); // @import
          } else if (rule.cssRules && rule.cssRules.length) {
            const c = rule.media ? (cond ? cond + ' ' : '') + '@media ' + rule.media.mediaText : cond;
            visitRules(rule.cssRules, c, depth + 1);
          }
        } catch (e) { /* skip rule */ }
      }
    };

    const visitSheet = (sheet, cond, depth) => {
      if (depth > 8 || sheet.disabled) return;
      let rules;
      try {
        rules = sheet.cssRules; // 跨域樣式表會丟 SecurityError
      } catch (e) {
        blocked++;
        if (sheet.href) blockedSheets.push(sheet.href);
        return;
      }
      visitRules(rules, cond, depth);
    };

    for (const sh of Array.from(document.styleSheets)) visitSheet(sh, '', 0);
    try {
      for (const sh of Array.from(document.adoptedStyleSheets || [])) visitSheet(sh, '', 0);
    } catch (e) { /* ignore */ }

    // 跨域樣式表：盡力用 fetch 取得變數名稱（失敗就略過），數值再由 :root 的 computed style 取得
    for (const href of blockedSheets.slice(0, 12)) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 4000);
        const res = await fetch(href, { signal: ctrl.signal, credentials: 'omit' });
        clearTimeout(timer);
        const text = await res.text();
        for (const m of text.matchAll(/(--[\w-]+)\s*:/g)) {
          if (!found.has(m[1])) addVar(m[1], ':root', '', '');
        }
      } catch (e) { /* CORS / timeout: skip */ }
    }
    if (blocked) S.warnings.push(`${blocked} 個跨域樣式表無法直接讀取，已略過或以 fetch 補抓變數名稱`);

    const vars = {};
    for (const [name, e] of found) {
      const rootScope = e.scopes.find((s) => s.isRoot);
      let raw = rootCS.getPropertyValue(name).trim();
      if (!raw) raw = (rootScope || e.scopes[0]).raw;
      if (!raw) continue;
      const cls = classify(raw);
      if (!cls) continue;
      const v = {
        name,
        figmaName: name.slice(2).replace(/-+/g, '/'),
        type: cls.type,
        value: cls.value,
        raw,
        scope: rootScope ? ':root' : e.scopes[0].scope,
      };
      if (cls.unit !== undefined) v.unit = cls.unit;
      const modes = {};
      for (const s of e.scopes) {
        if (s.isRoot || !s.raw) continue;
        if (s.raw.indexOf('var(') !== -1) { modes[s.scope] = { raw: s.raw }; continue; }
        const mc = classify(s.raw);
        if (mc) modes[s.scope] = { type: mc.type, value: mc.value, raw: s.raw };
      }
      if (Object.keys(modes).length) v.modes = modes;
      vars[name] = v;
    }
    return vars;
  }

  function buildIndexes(vars) {
    S.colorIdx = new Map();
    S.numIdx = new Map();
    const better = (oldName, newName) => PALETTE_NAME.test(oldName) && !PALETTE_NAME.test(newName);
    for (const v of Object.values(vars)) {
      if (v.type === 'COLOR') {
        const k = colorKey(v.value);
        const o = S.colorIdx.get(k);
        if (!o || better(o, v.name)) S.colorIdx.set(k, v.name);
      } else if (v.type === 'FLOAT' && v.unit === 'px' && v.value > 0) {
        const k = round(v.value, 2);
        if (!S.numIdx.has(k)) S.numIdx.set(k, []);
        S.numIdx.get(k).push(v.name);
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* gradients / backgrounds                                             */
  /* ------------------------------------------------------------------ */

  const GRAD_HEAD = {
    linear: /^(to\s|in\s|-?[\d.]+(deg|rad|turn|grad))/i,
    radial: /^(circle|ellipse|closest|farthest|at\s|in\s|[\d.]+(px|%|em|rem))/i,
    conic: /^(from\s|at\s|in\s)/i,
  };

  function toDeg(v, unit) {
    if (unit === 'rad') return (v * 180) / Math.PI;
    if (unit === 'turn') return v * 360;
    if (unit === 'grad') return v * 0.9;
    return v;
  }

  /** "to bottom right" 這類 magic corner 依元素寬高換算成角度（CSS 角度，0 = 向上，順時針）。 */
  function sideAngle(s, w, h) {
    const t = /top/.test(s);
    const b = /bottom/.test(s);
    const l = /left/.test(s);
    const r = /right/.test(s);
    const k = (Math.atan2(h || 1, w || 1) * 180) / Math.PI;
    if (t && r) return k;
    if (b && r) return 180 - k;
    if (b && l) return 180 + k;
    if (t && l) return 360 - k;
    if (t) return 0;
    if (r) return 90;
    if (b) return 180;
    return 270;
  }

  function fillStopPositions(stops) {
    if (!stops.length) return stops;
    if (stops[0].position == null) stops[0].position = 0;
    if (stops[stops.length - 1].position == null) stops[stops.length - 1].position = 1;
    for (let i = 1; i < stops.length; i++) {
      if (stops[i].position == null) {
        let j = i;
        while (stops[j].position == null) j++;
        const a = stops[i - 1].position;
        const b = stops[j].position;
        for (let k = i; k < j; k++) stops[k].position = a + ((b - a) * (k - i + 1)) / (j - i + 1);
        i = j;
      }
    }
    let max = -Infinity;
    for (const s of stops) {
      max = Math.max(s.position, max);
      s.position = Math.min(1, Math.max(0, round(max, 4)));
    }
    return stops;
  }

  function parseStops(args, lineLen) {
    const stops = [];
    for (const arg of args) {
      const toks = splitTop(arg, ' ');
      const pos = [];
      while (toks.length > 1 && /^-?[\d.]+(%|px)$/.test(toks[toks.length - 1])) pos.unshift(toks.pop());
      const c = parseColor(toks.join(' '));
      if (!c) continue; // color hint 或不支援的寫法
      const toPos = (p) => (p.endsWith('%') ? parseFloat(p) / 100 : parseFloat(p) / (lineLen || 1));
      if (!pos.length) stops.push({ color: c, position: null });
      else pos.forEach((p) => stops.push({ color: c, position: toPos(p) }));
    }
    return fillStopPositions(stops).map((s) => {
      const o = { position: s.position, color: s.color };
      const b = lookupColor(s.color);
      if (b) o.boundVariableName = b;
      return o;
    });
  }

  function parseGradient(layer, w, h) {
    const m = layer.match(/^(repeating-)?(linear|radial|conic)-gradient\(([\s\S]*)\)$/i);
    if (!m) return null;
    const kind = m[2].toLowerCase();
    const args = splitTop(m[3], ',');
    let head = '';
    if (args.length && GRAD_HEAD[kind].test(args[0])) head = args.shift();

    if (kind === 'linear') {
      let angle = 180;
      const hh = head.replace(/\s+in\s+[\s\S]*$/i, '').replace(/^in\s+[\s\S]*$/i, '').trim();
      if (/^to\s/i.test(hh)) {
        angle = sideAngle(hh.toLowerCase(), w, h);
      } else {
        const a = hh.match(/^(-?[\d.]+)(deg|rad|turn|grad)$/i);
        if (a) angle = toDeg(parseFloat(a[1]), a[2].toLowerCase());
      }
      angle = ((angle % 360) + 360) % 360;
      const rad = (angle * Math.PI) / 180;
      const lineLen = Math.abs(w * Math.sin(rad)) + Math.abs(h * Math.cos(rad));
      const g = { type: 'GRADIENT_LINEAR', angle: round(angle, 2), stops: parseStops(args, lineLen) };
      if (m[1]) g.repeating = true;
      return g;
    }
    if (kind === 'radial') {
      return { type: 'GRADIENT_RADIAL', shape: head || undefined, stops: parseStops(args, Math.max(w, h) / 2), raw: layer };
    }
    return { type: 'GRADIENT_ANGULAR', from: head || undefined, stops: parseStops(args, 1), raw: layer };
  }

  function imageSetSource(layer) {
    const list = layer.match(/^(?:-webkit-)?image-set\((.*)\)$/is);
    if (!list) return null;
    const options = splitTop(list[1], ',').map(option => {
      const match = option.match(/^(?:url\(\s*(['"]?)(.*?)\1\s*\)|(['"])(.*?)\3)\s+([\d.]+)(?:dppx|x)$/is);
      return match && { url: match[2] || match[4], density: Number(match[5]) };
    });
    if (!options.length || options.some(option => !option?.url || !(option.density > 0))) return null;
    options.sort((a, b) => a.density - b.density);
    return (options.find(option => option.density >= window.devicePixelRatio) || options[options.length - 1]).url;
  }

  function buildFills(cs, w, h) {
    const fills = [];
    const bg = parseColor(cs.backgroundColor);
    if (bg && bg.a > 0) fills.push(solid(bg));

    const img = cs.backgroundImage;
    if (img && img !== 'none') {
      const layers = splitTop(img, ',');
      const sizes = splitTop(cs.backgroundSize, ',');
      const reps = splitTop(cs.backgroundRepeat, ',');
      const poss = splitTop(cs.backgroundPosition, ',');
      const built = layers.map((layer, i) => {
        const size = sizes.length ? sizes[i % sizes.length] : 'auto';
        const rep = reps.length ? reps[i % reps.length] : 'repeat';
        const pos = poss.length ? poss[i % poss.length] : '0% 0%';
        const u = layer.match(/^url\(\s*(['"]?)([\s\S]*?)\1\s*\)$/i);
        const imageUrl = u ? u[2] : imageSetSource(layer);
        if (imageUrl) {
          let scaleMode = 'FILL';
          if (size === 'cover') scaleMode = 'FILL';
          else if (size === 'contain') scaleMode = 'FIT';
          else if (/^(repeat|round|space)/.test(rep)) scaleMode = 'TILE';
          return {
            type: 'IMAGE',
            url: absUrl(imageUrl),
            sourceSelection: u ? undefined : 'device-pixel-ratio',
            scaleMode,
            backgroundSize: size,
            backgroundPosition: pos,
            backgroundRepeat: rep,
          };
        }
        const gradient = parseGradient(layer, w, h);
        if (gradient) return gradient;
        if (/^(image-set|-webkit-image-set|image|cross-fade|element|paint)\(/i.test(layer)) {
          return { type: 'IMAGE', captureStatus: 'unsupported-css-image' };
        }
        return null;
      }).filter(Boolean);
      // CSS 第一層在最上面；Figma fills 陣列則是最底層在前
      built.reverse().forEach((f) => fills.push(f));
    }
    return fills;
  }

  const hasPaint = (cs) => {
    const bg = parseColor(cs.backgroundColor);
    if (bg && bg.a > 0) return true;
    if (cs.backgroundImage !== 'none') return true;
    if (cs.boxShadow !== 'none') return true;
    for (const s of ['Top', 'Right', 'Bottom', 'Left']) {
      if (px(cs['border' + s + 'Width']) > 0 && cs['border' + s + 'Style'] !== 'none') return true;
    }
    return false;
  };

  /* ------------------------------------------------------------------ */
  /* borders / radius / effects                                          */
  /* ------------------------------------------------------------------ */

  function buildBorders(cs) {
    const sides = ['Top', 'Right', 'Bottom', 'Left'];
    const info = sides.map((s) => ({
      w: px(cs['border' + s + 'Width']),
      style: cs['border' + s + 'Style'],
      color: parseColor(cs['border' + s + 'Color']),
    }));
    const visible = info.map((i) => i.w > 0 && i.style !== 'none' && i.style !== 'hidden' && i.color && i.color.a > 0);
    if (!visible.some(Boolean)) return null;
    const first = info[visible.indexOf(true)];
    const uniform = visible.every(Boolean) && info.every((i) => i.w === first.w && i.style === first.style && colorKey(i.color) === colorKey(first.color));
    const out = { strokes: [solid(first.color)], strokeAlign: 'INSIDE' };
    if (uniform) out.strokeWeight = first.w;
    else out.individualStrokeWeights = { top: visible[0] ? info[0].w : 0, right: visible[1] ? info[1].w : 0, bottom: visible[2] ? info[2].w : 0, left: visible[3] ? info[3].w : 0 };
    if (first.style === 'dashed' || first.style === 'dotted') out.strokeStyle = first.style;
    return out;
  }

  function buildRadius(node, cs, w, h) {
    const keys = ['TopLeft', 'TopRight', 'BottomRight', 'BottomLeft'];
    const orig = keys.map((k) => {
      const v = String(cs['border' + k + 'Radius'] || '0').split(' ')[0];
      return v.endsWith('%') ? (parseFloat(v) / 100) * w : px(v);
    });
    if (!orig.some((r) => r > 0)) return;
    const cap = Math.min(w, h) / 2;
    const r = orig.map((v) => round(Math.min(v, cap), 2));
    if (r.every((v) => v === r[0])) {
      node.cornerRadius = r[0];
      bindNum(node, 'cornerRadius', orig[0]);
    } else {
      node.cornerRadii = r;
    }
  }

  /** boxShadow / textShadow 解析：X, Y, Blur, Spread, Color, Inset */
  function parseShadows(str, fallbackColor) {
    if (!str || str === 'none') return [];
    const res = [];
    for (const part of splitTop(str, ',')) {
      let inset = false;
      let colorStr = null;
      const lens = [];
      for (const t of splitTop(part, ' ')) {
        if (t === 'inset') inset = true;
        else if (/^-?[\d.]+(px)?$/.test(t)) lens.push(parseFloat(t));
        else colorStr = t;
      }
      const c = colorStr ? parseColor(colorStr) : parseColor(fallbackColor);
      if (!c || c.a === 0) continue; // Tailwind 預設會輸出大量全透明陰影
      const [x = 0, y = 0, blur = 0, spread = 0] = lens;
      const e = {
        type: inset ? 'INNER_SHADOW' : 'DROP_SHADOW',
        x, y, blur, spread,
        color: { r: c.r, g: c.g, b: c.b, a: c.a },
        visible: true,
      };
      const b = lookupColor(c);
      if (b) e.boundVariableName = b;
      res.push(e);
    }
    return res;
  }

  function buildEffects(cs) {
    const fx = parseShadows(cs.boxShadow, cs.color);
    const bf = cs.backdropFilter || cs.webkitBackdropFilter;
    if (bf && bf !== 'none') {
      const m = bf.match(/blur\(\s*([\d.]+)px\s*\)/i);
      if (m && parseFloat(m[1]) > 0) fx.push({ type: 'BACKGROUND_BLUR', radius: parseFloat(m[1]), visible: true, css: bf });
    }
    const f = cs.filter;
    if (f && f !== 'none') {
      const m = f.match(/blur\(\s*([\d.]+)px\s*\)/i);
      if (m && parseFloat(m[1]) > 0) fx.push({ type: 'LAYER_BLUR', radius: parseFloat(m[1]), visible: true, css: f });
    }
    return fx;
  }

  /* ------------------------------------------------------------------ */
  /* auto layout                                                         */
  /* ------------------------------------------------------------------ */

  const MAIN = {
    'flex-start': 'MIN', start: 'MIN', normal: 'MIN', left: 'MIN', stretch: 'MIN',
    center: 'CENTER', 'flex-end': 'MAX', end: 'MAX', right: 'MAX',
    'space-between': 'SPACE_BETWEEN', 'space-around': 'SPACE_BETWEEN', 'space-evenly': 'SPACE_BETWEEN',
  };
  const CROSS = {
    'flex-start': 'MIN', start: 'MIN', 'self-start': 'MIN', normal: 'MIN', stretch: 'MIN',
    center: 'CENTER', 'flex-end': 'MAX', end: 'MAX', 'self-end': 'MAX',
    baseline: 'BASELINE', 'first baseline': 'BASELINE', 'last baseline': 'BASELINE',
  };

  function buildAutoLayout(node, cs) {
    const col = cs.flexDirection.indexOf('column') === 0;
    const rev = /reverse$/.test(cs.flexDirection);
    const rowGap = px(cs.rowGap);
    const colGap = px(cs.columnGap);
    let main = MAIN[cs.justifyContent] || 'MIN';
    if (rev && (main === 'MIN' || main === 'MAX')) main = main === 'MIN' ? 'MAX' : 'MIN';
    const wrap = cs.flexWrap !== 'nowrap';
    const al = {
      mode: col ? 'VERTICAL' : 'HORIZONTAL',
      itemSpacing: col ? rowGap : colGap,
      padding: { top: px(cs.paddingTop), right: px(cs.paddingRight), bottom: px(cs.paddingBottom), left: px(cs.paddingLeft) },
      primaryAxisAlign: main,
      counterAxisAlign: CROSS[cs.alignItems] || 'MIN',
    };
    if (wrap) { al.wrap = true; al.counterAxisSpacing = col ? colGap : rowGap; }
    if (rev) al.reversed = true;
    if (cs.justifyContent === 'space-around' || cs.justifyContent === 'space-evenly') al.approximated = cs.justifyContent;
    bindNum(node, 'itemSpacing', al.itemSpacing);
    ['top', 'right', 'bottom', 'left'].forEach((s) => bindNum(node, 'padding' + s[0].toUpperCase() + s.slice(1), al.padding[s]));
    return al;
  }

  /* CSS Grid → Auto Layout。只有能用 Auto Layout 算出相同位置時才轉換，否則回傳 null 維持固定座標。 */
  function gridAutoLayout(node, cs) {
    const flow = (node.children || []).filter((c) => c.layoutPositioning !== 'ABSOLUTE');
    if (flow.length < 2 || flow.some((c) => c.rotation)) return null;
    const near = (a, b) => Math.abs(a - b) <= 1;
    const same = (list) => list.every((v) => near(v, list[0]));
    const right = (c) => c.x + c.width;
    const bottom = (c) => c.y + c.height;
    const W = node.width;
    const H = node.height;
    const minX = Math.min(...flow.map((c) => c.x));
    const minY = Math.min(...flow.map((c) => c.y));
    const maxBottom = Math.max(...flow.map(bottom));
    if (minX < -0.5 || minY < -0.5) return null;
    const rowGapCss = px(cs.rowGap);
    const make = (mode, itemSpacing, padding, align, extra) => {
      const al = Object.assign({ mode, itemSpacing: round(itemSpacing, 2), padding, primaryAxisAlign: 'MIN', counterAxisAlign: align, fromGrid: true }, extra);
      bindNum(node, 'itemSpacing', al.itemSpacing);
      ['top', 'right', 'bottom', 'left'].forEach((s) => bindNum(node, 'padding' + s[0].toUpperCase() + s.slice(1), al.padding[s]));
      return al;
    };
    const pad = (top, r, b, left) => ({ top: round(Math.max(0, top), 2), right: round(Math.max(0, r), 2), bottom: round(Math.max(0, b), 2), left: round(Math.max(0, left), 2) });

    // 單欄
    if (flow.every((c, i) => !i || c.y >= bottom(flow[i - 1]) - 0.5)) {
      const gaps = flow.slice(1).map((c, i) => c.y - bottom(flow[i]));
      if (!same(gaps)) return null;
      const maxRight = Math.max(...flow.map(right));
      if (same(flow.map((c) => c.x))) return make('VERTICAL', Math.max(0, gaps[0]), pad(minY, 0, H - maxBottom, minX), 'MIN', { hugMain: true });
      if (same(flow.map((c) => c.x + c.width / 2))) return make('VERTICAL', Math.max(0, gaps[0]), pad(minY, W - maxRight, H - maxBottom, minX), 'CENTER', { hugMain: true });
      return null;
    }

    // 依畫面分列；子層順序必須就是由左到右、由上到下
    const rows = [[flow[0]]];
    for (const c of flow.slice(1)) {
      const row = rows[rows.length - 1];
      const last = row[row.length - 1];
      if (c.x >= right(last) - 0.5 && c.y < Math.max(...row.map(bottom))) row.push(c);
      else if (c.y >= Math.max(...row.map(bottom)) - 0.5) rows.push([c]);
      else return null;
    }
    const gaps = rows.flatMap((row) => row.slice(1).map((c, i) => c.x - right(row[i])));
    if (!gaps.length || !same(gaps) || gaps[0] < -0.5 || !same(rows.map((r) => r[0].x))) return null;
    const gap = Math.max(0, gaps[0]);
    const rowWidth = Math.max(...rows.map((r) => right(r[r.length - 1]) - r[0].x));
    if (minX + rowWidth > W + 0.01) return null;

    const topAligned = rows.every((r) => same(r.map((c) => c.y)));
    if (rows.length === 1) {
      const row = rows[0];
      // 等寬卡片：開啟換行，增加項目時自動排到下一列
      if (topAligned && same(row.map((c) => c.width))) {
        return make('HORIZONTAL', gap, pad(minY, Math.floor((W - minX - rowWidth) * 100) / 100, H - maxBottom, minX), 'MIN',
          { wrap: true, counterAxisSpacing: rowGapCss, hugCross: true });
      }
      const align = topAligned ? 'MIN' : same(row.map((c) => c.y + c.height / 2)) ? 'CENTER' : same(row.map(bottom)) ? 'MAX' : null;
      return align && make('HORIZONTAL', gap, pad(minY, 0, H - maxBottom, minX), align);
    }

    // 多列：靠換行重現，每列項目數必須和原本一致
    if (!topAligned) return null;
    const perRow = rows[0].length;
    if (rows.some((r, i) => (i < rows.length - 1 ? r.length !== perRow : r.length > perRow))) return null;
    const rowGaps = rows.slice(1).map((r, i) => r[0].y - Math.max(...rows[i].map(bottom)));
    if (!same(rowGaps) || rowGaps[0] < -0.5) return null;
    const inner = Math.floor((W - minX) * 100) / 100 - Math.floor(Math.max(0, W - minX - rowWidth) * 100) / 100;
    const breaks = rows.slice(1).every((r, i) => right(rows[i][rows[i].length - 1]) - rows[i][0].x + gap + r[0].width > inner + 0.01);
    if (!breaks) return null;
    return make('HORIZONTAL', gap, pad(minY, Math.floor((W - minX - rowWidth) * 100) / 100, H - maxBottom, minX), 'MIN',
      { wrap: true, counterAxisSpacing: Math.max(0, round(rowGaps[0], 2)), hugCross: true });
  }

  /* ------------------------------------------------------------------ */
  /* nodes                                                               */
  /* ------------------------------------------------------------------ */

  const nextId = () => 'n' + (++S.id);

  function reg(node) {
    S.stats.layers++;
    if (node.type === 'TEXT') S.stats.text++;
    else if (node.type === 'IMAGE') S.stats.images++;
    else if (node.type === 'SVG') S.stats.svgs++;
    if (node.effects) S.stats.effects += node.effects.length;
  }

  function nameOf(el) {
    const tag = el.localName;
    if (el.id) return `${tag}#${String(el.id).slice(0, 32)}`;
    const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).join('.') : '';
    return cls ? `${tag}.${cls.slice(0, 40)}` : tag;
  }

  function geometry(el, rect, cs) {
    let { left, top, width, height } = rect;
    let rotation = 0;
    if (cs.transform && cs.transform !== 'none' && el instanceof HTMLElement) {
      try {
        const m = new DOMMatrix(cs.transform);
        const ang = (Math.atan2(m.b, m.a) * 180) / Math.PI;
        if (Math.abs(ang) > 0.01 && el.offsetWidth) {
          const cx = rect.left + rect.width / 2;
          const cy = rect.top + rect.height / 2;
          width = el.offsetWidth;
          height = el.offsetHeight;
          left = cx - width / 2;
          top = cy - height / 2;
          rotation = -round(ang, 2); // Figma 逆時針為正
        }
      } catch (e) { /* ignore */ }
    }
    return { left, top, width, height, rotation };
  }

  function paintBox(node, cs, w, h, skipFills) {
    if (!skipFills) {
      const fills = buildFills(cs, w, h);
      if (fills.length) node.fills = fills;
    }
    const b = buildBorders(cs);
    if (b) {
      Object.assign(node, b);
      if (b.strokeWeight) bindNum(node, 'strokeWeight', b.strokeWeight);
    }
    buildRadius(node, cs, w, h);
    const op = parseFloat(cs.opacity);
    if (op < 1) node.opacity = round(op, 3);
    if (cs.mixBlendMode && cs.mixBlendMode !== 'normal') node.blendMode = cs.mixBlendMode.toUpperCase().replace(/-/g, '_');
    if (cs.overflowX !== 'visible' || cs.overflowY !== 'visible') node.clipsContent = true;
    if (S.options.effects) {
      const fx = buildEffects(cs);
      if (fx.length) node.effects = fx;
    }
  }

  function serializeSvg(el, rect) {
    try {
      const clone = el.cloneNode(true);
      if (!clone.getAttribute('xmlns')) clone.setAttribute('xmlns', SVG_NS);
      if (!clone.getAttribute('width')) clone.setAttribute('width', String(round(rect.width)));
      if (!clone.getAttribute('height')) clone.setAttribute('height', String(round(rect.height)));
      // <use href="#id"> 指向 SVG 外部 sprite 時，把目標一併複製進來
      const extra = [];
      clone.querySelectorAll('use').forEach((u) => {
        const h = u.getAttribute('href') || u.getAttribute('xlink:href');
        if (!h || h[0] !== '#') return;
        const id = h.slice(1);
        const esc = id.replace(/"/g, '\\"');
        if (clone.querySelector('[id="' + esc + '"]')) return;
        const t = document.getElementById(id);
        if (t) extra.push(t.cloneNode(true));
      });
      if (extra.length) {
        const defs = document.createElementNS(SVG_NS, 'defs');
        extra.forEach((n) => defs.appendChild(n));
        clone.insertBefore(defs, clone.firstChild);
      }
      // currentColor 在 Figma 沒有繼承來源，先換成實際顏色
      return clone.outerHTML.replace(/currentColor/gi, getComputedStyle(el).color);
    } catch (e) {
      return el.outerHTML;
    }
  }

  const fitMode = (fit) => (fit === 'contain' || fit === 'scale-down' ? 'FIT' : fit === 'none' ? 'CROP' : 'FILL');

  function addFont(cs) {
    const family = cs.fontFamily.split(',')[0].trim().replace(/^["']|["']$/g, '');
    const key = `${parseInt(cs.fontWeight, 10) || 400}${cs.fontStyle === 'italic' || cs.fontStyle === 'oblique' ? 'i' : ''}`;
    if (!S.fonts.has(family)) S.fonts.set(family, new Set());
    S.fonts.get(family).add(key);
    return family;
  }

  const TEXT_ALIGN = { left: 'LEFT', right: 'RIGHT', center: 'CENTER', justify: 'JUSTIFIED' };

  function textStyle(cs, chars, lineCount, boxW) {
    const family = addFont(cs);
    const fontSize = px(cs.fontSize);
    const lh = cs.lineHeight === 'normal' ? null : px(cs.lineHeight);
    const ls = cs.letterSpacing === 'normal' ? 0 : px(cs.letterSpacing);
    let align = cs.textAlign;
    const rtl = cs.direction === 'rtl';
    if (align === 'start') align = rtl ? 'right' : 'left';
    if (align === 'end') align = rtl ? 'left' : 'right';
    const style = {
      characters: chars,
      fontFamily: family,
      fontStack: cs.fontFamily,
      fontSize,
      fontWeight: parseInt(cs.fontWeight, 10) || 400,
      fontStyle: cs.fontStyle === 'normal' ? 'normal' : 'italic',
      lineHeight: lh === null ? { unit: 'AUTO' } : { unit: 'PIXELS', value: round(lh, 2) },
      letterSpacing: round(ls, 2),
      textAlign: TEXT_ALIGN[align] || 'LEFT',
      textDecoration: /underline/.test(cs.textDecorationLine) ? 'UNDERLINE' : /line-through/.test(cs.textDecorationLine) ? 'STRIKETHROUGH' : 'NONE',
      textCase: cs.textTransform === 'uppercase' ? 'UPPER' : cs.textTransform === 'lowercase' ? 'LOWER' : cs.textTransform === 'capitalize' ? 'TITLE' : 'ORIGINAL',
      textAutoResize: lineCount > 1 ? 'HEIGHT' : 'WIDTH_AND_HEIGHT',
      lineCount,
      width: boxW,
    };
    if (cs.textOverflow === 'ellipsis' && cs.overflowX !== 'visible') style.textTruncation = 'ENDING';
    return style;
  }

  function textFills(cs, parentRect) {
    const clip = (cs.webkitBackgroundClip || cs.backgroundClip) === 'text';
    if (clip) {
      const f = buildFills(cs, parentRect.width, parentRect.height);
      if (f.length) return f;
    }
    const c = parseColor(cs.color) || { r: 0, g: 0, b: 0, a: 1 };
    return c.a > 0 ? [solid(c)] : [];
  }

  function emitText(tn, pc, out) {
    const parent = tn.parentElement || (tn.parentNode && tn.parentNode.host);
    if (!parent) return;
    const cs = getComputedStyle(parent);
    if (cs.visibility !== 'visible') return;
    const keep = /^(pre|pre-wrap|break-spaces)$/.test(cs.whiteSpace);
    let chars = tn.nodeValue || '';
    if (!keep) chars = chars.replace(/[\t\n\r\f ]+/g, ' ');
    if (!chars.trim()) return;
    if (!keep) chars = chars.trim();
    if (S.stats.layers >= MAX_NODES) { S.truncated = true; return; }

    const range = document.createRange();
    range.selectNodeContents(tn);
    const r = range.getBoundingClientRect();
    if (!r.width && !r.height) return;
    const lines = range.getClientRects().length;
    const fills = textFills(cs, parent.getBoundingClientRect());
    if (!fills.length) return;

    const node = {
      id: nextId(),
      type: 'TEXT',
      name: chars.slice(0, 32),
      x: round(r.left + window.scrollX - pc.ax),
      y: round(r.top + window.scrollY - pc.ay),
      width: round(r.width),
      height: round(r.height),
      text: textStyle(cs, chars, lines, round(r.width)),
      fills,
      _z: 0,
      _o: 0,
    };
    bindNum(node, 'fontSize', node.text.fontSize);
    if (pc.link) { node.link = { href: pc.link }; S.stats.links++; }
    if (S.options.effects) {
      const fx = parseShadows(cs.textShadow, cs.color);
      if (fx.length) node.effects = fx;
    }
    const ent = S.elMap.get(parent);
    if (ent) ent.texts.push(node);
    else S.elMap.set(parent, { node: null, texts: [node] });
    reg(node);
    out.push(node);
  }

  function emitInputText(el, cs, rect, node, pc) {
    const isArea = el.localName === 'textarea';
    let chars = el.value || '';
    let color = parseColor(cs.color);
    let phCS = null;
    if (!chars) {
      chars = el.getAttribute('placeholder') || '';
      try { phCS = getComputedStyle(el, '::placeholder'); color = parseColor(phCS.color) || color; } catch (e) { /* ignore */ }
    }
    if (el.type === 'password' && el.value) chars = '•'.repeat(el.value.length);
    if (!chars || !color || color.a === 0) return;
    const padL = px(cs.paddingLeft) + px(cs.borderLeftWidth);
    const padT = px(cs.paddingTop) + px(cs.borderTopWidth);
    const w = rect.width - padL - px(cs.paddingRight) - px(cs.borderRightWidth);
    const fs = px(cs.fontSize);
    const lh = cs.lineHeight === 'normal' ? fs * 1.2 : px(cs.lineHeight);
    const innerH = rect.height - padT - px(cs.paddingBottom) - px(cs.borderBottomWidth);
    const h = isArea ? Math.min(innerH, lh * Math.max(1, chars.split('\n').length)) : lh;
    const y = isArea ? padT : padT + Math.max(0, (innerH - h) / 2);
    const t = {
      id: nextId(),
      type: 'TEXT',
      name: chars.slice(0, 32),
      x: round(padL),
      y: round(y),
      width: round(Math.max(w, 0)),
      height: round(h),
      text: textStyle(cs, chars, isArea ? 2 : 1, round(Math.max(w, 0))),
      fills: [solid(color)],
    };
    if (!isArea) t.text.textAutoResize = 'WIDTH_AND_HEIGHT';
    reg(t);
    node.children.push(t);
  }

  async function children(el, pc, out) {
    const list = el.shadowRoot ? el.shadowRoot.childNodes : el.childNodes;
    for (const n of Array.from(list)) {
      if (n.nodeType === 3) emitText(n, pc, out);
      else if (n.nodeType === 1) await visit(n, pc, out);
    }
  }

  /* ------------------------------------------------------------------ */
  /* ::before / ::after                                                  */
  /* ------------------------------------------------------------------ */

  // 偽元素沒有 getBoundingClientRect。做法：放一個套用相同 computed style 的替身、暫時關掉原偽元素、
  // 量完立刻移除。整段是同步的，網站的 :first-child／:nth-child 等樣式不會影響到其他圖層的擷取。
  const PSEUDO_OFF = 'data-w2f-off-';
  const PSEUDO_TAG = 'w2f-pseudo';

  /** computed content → 文字；counter()、url()、引號關鍵字等回傳 null。結尾的 `/ "替代文字"` 不算內容。 */
  function pseudoText(content) {
    const re = /\s*(?:"((?:\\[\s\S]|[^"\\])*)"|(\/))/y;
    let out = '';
    let m;
    let end = 0;
    while ((m = re.exec(content))) {
      end = re.lastIndex;
      if (m[2]) return out;
      out += m[1].replace(/\\([0-9a-f]{1,6}) ?|\\([\s\S])/gi, (_, hex, ch) => (hex ? String.fromCodePoint(parseInt(hex, 16)) : ch === '\n' ? '' : ch));
    }
    return content.slice(end).trim() ? null : out;
  }

  function pseudoWarn(reason) {
    const message = '偽元素未擷取：' + reason;
    if (!S.warnings.includes(message)) S.warnings.push(message);
  }

  function emitPseudo(el, which, pc, out) {
    if (S.stats.layers >= MAX_NODES) { S.truncated = true; return; }
    if (el.namespaceURI === SVG_NS || el.shadowRoot || MEDIA_TAGS.has(el.localName)) return;
    const source = getComputedStyle(el, '::' + which);
    const content = source.content;
    if (!content || content === 'none' || content === 'normal' || source.display === 'none') return;

    let chars = pseudoText(content);
    if (chars === null) { pseudoWarn('counter()／url() 等動態內容'); chars = ''; }
    // 圖示字型使用私用區字元，Figma 沒有該字型時只會變成方框
    if (/[\uE000-\uF8FF]|[\u{F0000}-\u{10FFFD}]/u.test(chars)) { pseudoWarn('圖示字型字元'); chars = ''; }
    const painted = hasPaint(source);
    if (!chars.trim() && !painted && !pc.flex) return; // clearfix 之類的空盒

    const stand = document.createElement(PSEUDO_TAG);
    for (const prop of Array.from(source)) {
      if (prop !== 'content') stand.style.setProperty(prop, source.getPropertyValue(prop), 'important');
    }
    // 凍結在讀到的當下狀態，替身不可重新播放動畫
    stand.style.setProperty('animation', 'none', 'important');
    stand.style.setProperty('transition', 'none', 'important');
    stand.textContent = chars;

    const attr = PSEUDO_OFF + which;
    const off = document.createElement('style');
    const sel = `[${attr}][${attr}][${attr}]::${which}`;
    off.textContent = `${sel}{content:none!important;display:none!important}${PSEUDO_TAG}::before,${PSEUDO_TAG}::after{content:none!important}`;
    const root = el.getRootNode();
    try {
      (root === document ? document.head || document.documentElement : root).appendChild(off);
      el.setAttribute(attr, '');
      const disabled = getComputedStyle(el, '::' + which).content;
      if (disabled !== 'none' && disabled !== 'normal') { pseudoWarn('頁面樣式不允許暫時停用'); return; }
      if (which === 'before') el.insertBefore(stand, el.firstChild);
      else el.appendChild(stand);
      buildPseudo(stand, which, chars, painted, pc, out);
    } finally {
      stand.remove();
      el.removeAttribute(attr);
      off.remove();
    }
  }

  function buildPseudo(stand, which, chars, painted, pc, out) {
    const cs = getComputedStyle(stand);
    if (cs.display === 'none' || parseFloat(cs.opacity) === 0) return;
    const rect = stand.getBoundingClientRect();
    const textNode = stand.firstChild;
    if (!chars.trim() && (rect.width < 0.5 || rect.height < 0.5)) {
      if (!pc.flex || (rect.width < 0.5 && rect.height < 0.5)) return;
      painted = false;
    }
    const visible = cs.visibility === 'visible';
    // 沒有底色或框線的文字，直接成為文字圖層（和一般 inline 文字一致）
    if (!painted && !pc.flex) {
      if (textNode && chars.trim()) emitText(textNode, pc, out);
      S.elMap.delete(stand);
      return;
    }
    if (!visible) return;

    const g = geometry(stand, rect, cs);
    const ax = g.left + window.scrollX;
    const ay = g.top + window.scrollY;
    const tag = '::' + which;
    const node = {
      id: nextId(),
      type: 'FRAME',
      name: tag,
      tag,
      x: round(ax - pc.ax),
      y: round(ay - pc.ay),
      width: round(g.width),
      height: round(g.height),
    };
    if (g.rotation) node.rotation = g.rotation;
    if (cs.transform && cs.transform !== 'none') node.transform = cs.transform;
    if (pc.link) { node.link = { href: pc.link }; S.stats.links++; }
    node._h = { tag };
    if (pc.grid && (cs.position === 'absolute' || cs.position === 'fixed')) node.layoutPositioning = 'ABSOLUTE';
    if (pc.flex) {
      if (parseFloat(cs.flexGrow) > 0) node.layoutGrow = 1;
      if (cs.position === 'absolute' || cs.position === 'fixed') node.layoutPositioning = 'ABSOLUTE';
    }
    node._z = cs.position !== 'static' && cs.zIndex !== 'auto' ? parseInt(cs.zIndex, 10) || 0 : 0;
    node._o = parseInt(cs.order, 10) || 0;
    paintBox(node, cs, g.width, g.height, false);

    const kids = [];
    if (textNode && chars.trim()) {
      emitText(textNode, { ax, ay, flex: null, link: pc.link }, kids);
      kids.forEach((k) => { delete k._z; delete k._o; });
      S.elMap.delete(stand);
    }
    if (kids.length) node.children = kids;
    else node.type = 'RECTANGLE';
    reg(node);
    out.push(node);
  }

  /** 元素的完整內容：::before、子節點、::after。 */
  async function contents(el, pc, out) {
    emitPseudo(el, 'before', pc, out);
    await children(el, pc, out);
    emitPseudo(el, 'after', pc, out);
  }

  function orderKids(kids, isFlex, reversed) {
    const hasKey = kids.some((k) => (isFlex ? k._o : k._z));
    if (hasKey) kids.sort((a, b) => (isFlex ? a._o - b._o : a._z - b._z));
    if (reversed) kids.reverse();
    kids.forEach((k) => { delete k._z; delete k._o; });
  }

  async function visit(el, pc, out) {
    if (S.stats.layers >= MAX_NODES) { S.truncated = true; return; }
    if (el.nodeType !== 1 || SKIP_TAGS.has(el.tagName)) return;
    if (S.topDialogs.has(el) && !pc.topLayer) return;
    if (el.namespaceURI === SVG_NS && el.localName !== 'svg') return;

    S.visited++;
    if (S.visited % 120 === 0) { checkCancelled(); report('layers'); await sleep(0); }

    const cs = getComputedStyle(el);
    const display = cs.display;
    if (display === 'none') return;
    if (display === 'contents') { await contents(el, pc, out); return; }
    if (parseFloat(cs.opacity) === 0) return;

    const tag = el.localName;
    const isSvg = tag === 'svg' && el.namespaceURI === SVG_NS;
    const replaced = isSvg || MEDIA_TAGS.has(tag);

    // <a href> 連結：記錄絕對網址（跳過 #錨點與 javascript:），供 Figma 外掛建立 Prototype 連線
    let linkHref = null;
    if (tag === 'a' && typeof el.href === 'string') {
      const raw = (el.getAttribute('href') || '').trim();
      if (raw && raw[0] !== '#' && !/^javascript:/i.test(raw)) linkHref = el.href;
    }
    const pcL = linkHref ? Object.assign({}, pc, { link: linkHref }) : pc;

    // visibility:hidden 自己不畫，但子元素可能用 visibility:visible 蓋回來
    if (cs.visibility !== 'visible' && !isSvg) { await contents(el, pcL, out); return; }

    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0 && !replaced) { await contents(el, pcL, out); return; }

    // 純文字樣式的 inline 包裝（<span>, <a>, <strong>…）直接攤平，文字層自己帶樣式
    if (display === 'inline' && !replaced && !hasPaint(cs)) { await contents(el, pcL, out); return; }

    const g = geometry(el, rect, cs);
    const ax = g.left + window.scrollX;
    const ay = g.top + window.scrollY;
    const w = g.width;
    const h = g.height;

    const isFlex = display === 'flex' || display === 'inline-flex';
    let type = 'FRAME';
    if (isSvg) type = 'SVG';
    else if (tag === 'img' || tag === 'canvas' || tag === 'video') type = 'IMAGE';
    else if (replaced) type = 'RECTANGLE';

    const node = {
      id: nextId(),
      type,
      name: nameOf(el),
      tag,
      x: round(ax - pc.ax),
      y: round(ay - pc.ay),
      width: round(w),
      height: round(h),
    };
    if (g.rotation) node.rotation = g.rotation;
    if (cs.transform && cs.transform !== 'none') node.transform = cs.transform;
    const nodeLink = linkHref || pc.link;
    if (nodeLink) { node.link = { href: nodeLink }; S.stats.links++; }
    node._h = nameHint(el, tag);
    if (tag === 'body' || pc.topLayer) node._keep = true;

    // 可點擊但沒有網址的元素（按鈕、cursor:pointer）：標記給外掛的「連線」面板使用
    const isPtr = cs.cursor === 'pointer' || tag === 'button' || el.getAttribute('role') === 'button';
    if (isPtr && !pc.inPointer && !nodeLink) {
      node.interactive = { label: interactiveLabel(el) };
      S.stats.interactive++;
    }

    // Bootstrap Modal 連線資料：只讀屬性，不點擊、不開啟任何面板。
    // opens＝開啟哪個 Modal；closes＝關閉控制；modal／modalBackdrop＝面板本體與遮罩。
    if (el.getAttribute('data-bs-toggle') === 'modal') {
      const target = el.getAttribute('data-bs-target') || el.getAttribute('href') || '';
      if (/^#[A-Za-z][\w:.-]*$/.test(target)) node.opens = { modal: target };
    }
    if (el.getAttribute('data-bs-dismiss') === 'modal') node.closes = true;
    // Bootstrap 輪播：輪播本體、上一張／下一張、圓點（只讀屬性）。
    const slideDir = el.getAttribute('data-bs-slide');
    if (slideDir === 'next' || slideDir === 'prev') node.slide = slideDir;
    const slideTo = el.getAttribute('data-bs-slide-to');
    if (slideTo !== null && /^\d+$/.test(slideTo)) node.slideTo = Number(slideTo);
    if (el.classList && el.classList.contains('carousel')) {
      const slides = Array.from(el.querySelectorAll('.carousel-item'));
      const count = slides.length;
      if (count > 1) {
        const baseAttr = el.getAttribute('data-bs-interval');
        const base = Number(baseAttr) > 0 ? Number(baseAttr) : 5000;
        node.carousel = {
          count,
          start: Math.max(0, slides.findIndex((i) => i.classList.contains('active'))), // 主畫面擷取到的是這一張
          autoplay: el.getAttribute('data-bs-ride') === 'carousel' && baseAttr !== 'false',
          wrap: el.getAttribute('data-bs-wrap') !== 'false',
          intervals: slides.map((i) => (Number(i.getAttribute('data-bs-interval')) > 0 ? Number(i.getAttribute('data-bs-interval')) : base)),
        };
        (S.carouselEls || (S.carouselEls = new Map())).set(node.id, el);
      }
    }
    if (el.classList) {
      if (el.classList.contains('modal') && el.id) node.modal = { id: '#' + el.id };
      else if (el.classList.contains('modal-backdrop')) node.modalBackdrop = true;
    }

    // 作為 flex 子項目時的 Auto Layout 屬性
    if (pc.flex) {
      if (parseFloat(cs.flexGrow) > 0) node.layoutGrow = 1;
      if (cs.position === 'absolute' || cs.position === 'fixed') {
        node.layoutPositioning = 'ABSOLUTE';
      } else {
        let a = cs.alignSelf;
        if (a === 'auto' || a === 'normal') a = pc.flex.align;
        if (a === 'stretch' || a === 'normal') {
          const same = pc.flex.col ? Math.abs(rect.width - pc.flex.cw) <= 1 : Math.abs(rect.height - pc.flex.ch) <= 1;
          if (same) node.layoutAlign = 'STRETCH';
        }
      }
    }
    if (pc.grid && (cs.position === 'absolute' || cs.position === 'fixed')) node.layoutPositioning = 'ABSOLUTE';
    node._z = cs.position !== 'static' && cs.zIndex !== 'auto' ? parseInt(cs.zIndex, 10) || 0 : 0;
    node._o = parseInt(cs.order, 10) || 0;

    paintBox(node, cs, w, h, false);

    if (isSvg) {
      node.svg = serializeSvg(el, rect);
    } else if (replaced) {
      registerMedia(el, node, cs);
    }

    if (!replaced || tag === 'input') {
      const padL = px(cs.paddingLeft) + px(cs.borderLeftWidth);
      const padR = px(cs.paddingRight) + px(cs.borderRightWidth);
      const padT = px(cs.paddingTop) + px(cs.borderTopWidth);
      const padB = px(cs.paddingBottom) + px(cs.borderBottomWidth);
      const cpc = {
        ax,
        ay,
        inPointer: !!(pc.inPointer || isPtr),
        grid: display === 'grid' || display === 'inline-grid',
        flex: isFlex ? { align: cs.alignItems, col: cs.flexDirection.indexOf('column') === 0, cw: rect.width - padL - padR, ch: rect.height - padT - padB } : null,
      };
      const kids = [];
      if (tag === 'input' || tag === 'textarea') {
        node.children = [];
        emitInputText(el, cs, rect, node, cpc);
      } else {
        await contents(el, cpc, kids);
        orderKids(kids, isFlex, /reverse$/.test(cs.flexDirection));
        node.children = kids;
      }
      if (isFlex && node.children.length) node.autoLayout = buildAutoLayout(node, cs);
      else if (display === 'grid' || display === 'inline-grid') {
        node.grid = { columns: cs.gridTemplateColumns, rows: cs.gridTemplateRows, rowGap: px(cs.rowGap), columnGap: px(cs.columnGap) };
        const al = gridAutoLayout(node, cs);
        if (al) node.autoLayout = al;
      }
      if (!node.children.length) {
        delete node.children;
        if (type === 'FRAME') node.type = 'RECTANGLE';
        // 完全沒有繪製內容的空元素：只有在 flex 容器內（會佔位影響間距）才保留
        const painted = node.fills || node.strokes || node.effects;
        if (!painted && !pc.flex) { S.stats.skipped++; return; }
      }
    }

    const prev = S.elMap.get(el);
    S.elMap.set(el, { node, texts: prev ? prev.texts : [] });
    reg(node);
    out.push(node);
  }

  /* ------------------------------------------------------------------ */
  /* semantic layer names / wrapper cleanup                              */
  /* ------------------------------------------------------------------ */

  const TAG_NAMES = {
    header: 'Header', nav: 'Nav', footer: 'Footer', main: 'Main', section: 'Section', article: 'Article',
    aside: 'Sidebar', form: 'Form', ul: 'List', ol: 'List', li: 'List item', button: 'Button', a: 'Link',
    input: 'Input', textarea: 'Textarea', select: 'Select', label: 'Label', table: 'Table', dialog: 'Dialog',
    video: 'Video', canvas: 'Canvas', iframe: 'Embed', figure: 'Figure', p: 'Paragraph', '::backdrop': 'Modal backdrop', '::before': 'Decoration', '::after': 'Decoration',
    h1: 'Heading', h2: 'Heading', h3: 'Heading', h4: 'Heading', h5: 'Heading', h6: 'Heading',
  };
  const KW = new Set([
    'card', 'hero', 'banner', 'navbar', 'nav', 'header', 'footer', 'sidebar', 'modal', 'dialog', 'menu', 'dropdown',
    'tab', 'tabs', 'badge', 'chip', 'tag', 'avatar', 'thumbnail', 'poster', 'carousel', 'slider', 'grid', 'toolbar',
    'breadcrumb', 'pagination', 'tooltip', 'overlay', 'backdrop', 'progress', 'logo', 'search', 'container',
  ]);
  const LABELLED = new Set(['Button', 'Link', 'Card', 'Section', 'Article', 'List item', 'Dialog', 'Modal', 'Hero', 'Banner', 'Menu', 'Tab', 'Badge', 'Chip', 'Poster', 'Thumbnail']);
  const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);

  function nameHint(el, tag) {
    const h = { tag };
    const aria = (el.getAttribute('aria-label') || '').trim();
    if (aria) h.aria = aria.slice(0, 40);
    const classes = typeof el.className === 'string' ? el.className : '';
    outer:
    for (const tok of (classes + ' ' + (el.id || '')).split(/\s+/)) {
      for (const piece of tok.toLowerCase().split(/[^a-z0-9]+/)) {
        if (KW.has(piece)) { h.kw = piece; break outer; }
      }
    }
    if (tag === 'img') { h.alt = (el.getAttribute('alt') || '').trim().slice(0, 40); h.src = el.currentSrc || el.getAttribute('src') || ''; }
    return h;
  }

  function interactiveLabel(el) {
    const t = (el.getAttribute('aria-label') || el.innerText || el.textContent || el.getAttribute('title') || '')
      .replace(/\s+/g, ' ').trim();
    return t.slice(0, 40);
  }

  function fileLabel(src) {
    try {
      const seg = decodeURIComponent(String(src || '').split(/[?#]/)[0].split('/').pop() || '');
      const name = seg.replace(/\.[a-z0-9]+$/i, '');
      if (/^[a-z][a-z0-9 _-]{2,29}$/i.test(name) && !/\d{5,}/.test(name) && !/^[0-9a-f]{12,}$/i.test(name)) return name.replace(/[_-]+/g, ' ');
    } catch (e) { /* ignore */ }
    return '';
  }

  function firstText(n) {
    if (n.type === 'TEXT' && n.text) return n.text.characters;
    for (const c of n.children || []) { const t = firstText(c); if (t) return t; }
    return '';
  }

  function nameFor(n) {
    const h = n._h || {};
    if (n.type === 'TEXT') return n.name;
    if (h.tag === 'body') return 'Page';
    if (n.type === 'SVG') return h.aria ? 'Icon — ' + h.aria : 'Icon';
    if (n.type === 'IMAGE') {
      const lab = h.alt || fileLabel(h.src);
      return lab ? 'Image — ' + lab : 'Image';
    }
    let base = TAG_NAMES[h.tag] || (h.kw && cap(h.kw));
    if (!base) base = n.autoLayout ? (n.autoLayout.mode === 'HORIZONTAL' ? 'Row' : 'Stack') : (n.type === 'RECTANGLE' ? 'Box' : 'Group');
    if (LABELLED.has(base)) {
      const lab = (h.aria || firstText(n)).replace(/\s+/g, ' ').trim().slice(0, 28);
      if (lab) return base + ' — ' + lab;
    }
    return base;
  }

  const collapsible = (n) => n.type === 'FRAME' && n.children && n.children.length === 1 && !n._keep &&
    !n.fills && !n.strokes && !n.effects && n.opacity == null && !n.clipsContent && n.cornerRadius == null &&
    !n.cornerRadii && !n.link && !n.interactive && !n.opens && !n.closes && !n.modal && !n.modalBackdrop && !n.scrollTo && !n.scrollAnchor && !n.carousel && !n.states && n.stateTo === undefined && n.viewState === undefined && !n.slide && n.slideTo === undefined && !n.component && !n.hover && !n.rotation && !n.transform && !n.blendMode;

  /** 合併「沒有任何外觀、只包一個子節點、尺寸與子節點相同」的空殼容器。 */
  function simplify(n) {
    if (n.children) n.children = n.children.map(simplify);
    if (collapsible(n)) {
      const c = n.children[0];
      if (Math.abs(n.width - c.width) <= 1 && Math.abs(n.height - c.height) <= 1 && Math.abs(c.x) <= 1 && Math.abs(c.y) <= 1) {
        c.x = round(n.x + c.x);
        c.y = round(n.y + c.y);
        ['layoutGrow', 'layoutAlign', 'layoutPositioning'].forEach((k) => { if (n[k] !== undefined) c[k] = n[k]; else delete c[k]; });
        if (c._h && !c._h.kw && !TAG_NAMES[c._h.tag] && n._h) c._h = n._h;
        S.stats.collapsed++;
        return c;
      }
    }
    return n;
  }

  function renameAll(n, isRoot) {
    if (!isRoot) n.name = nameFor(n);
    (n.children || []).forEach((c) => renameAll(c, false));
  }

  function countNodes(n) {
    let c = 1;
    (n.children || []).forEach((k) => { c += countNodes(k); });
    return c;
  }

  function stripPrivate(n) {
    delete n._h; delete n._keep; delete n._z; delete n._o;
    (n.children || []).forEach(stripPrivate);
  }

  /* ------------------------------------------------------------------ */
  /* hover states                                                        */
  /* ------------------------------------------------------------------ */

  const nodeOfEl = (e) => {
    const ent = S.elMap.get(e);
    if (!ent) return null;
    return ent.node || (ent.texts.length === 1 ? ent.texts[0] : null);
  };

  function transformState(cs) {
    let s = 1;
    let tx = 0;
    let ty = 0;
    try {
      if (cs.scale && cs.scale !== 'none') s *= parseFloat(cs.scale) || 1;
      if (cs.translate && cs.translate !== 'none') {
        const p = cs.translate.split(/\s+/);
        tx += px(p[0]);
        ty += px(p[1] || 0);
      }
      if (cs.transform && cs.transform !== 'none') {
        const m = new DOMMatrix(cs.transform);
        s *= Math.sqrt(Math.abs(m.a * m.d - m.b * m.c)) || 1;
        tx += m.e;
        ty += m.f;
      }
    } catch (e) { /* ignore */ }
    return { s: round(s, 4), tx: round(tx, 2), ty: round(ty, 2) };
  }

  function transitionOf(els) {
    for (const e of els) {
      const cs = getComputedStyle(e);
      const ds = splitTop(cs.transitionDuration || '', ',');
      const es = splitTop(cs.transitionTimingFunction || '', ',');
      for (let i = 0; i < ds.length; i++) {
        const v = /ms$/.test(ds[i]) ? parseFloat(ds[i]) / 1000 : parseFloat(ds[i]);
        if (v > 0) return { duration: round(v, 3), easing: es.length ? es[i % es.length] : 'ease' };
      }
    }
    return { duration: 0.15, easing: 'ease' };
  }

  function collectHoverRules() {
    const out = [];
    const visitRules = (rules, depth) => {
      for (const rule of rules) {
        try {
          if (rule.style && rule.selectorText !== undefined && rule.selectorText.indexOf(':hover') !== -1) out.push(rule);
          if (rule.styleSheet) {
            visitSheet(rule.styleSheet, depth + 1);
          } else if (rule.cssRules && rule.cssRules.length) {
            // 只看目前生效的 @media（例如手機模擬時 (hover:hover) 不成立，就不會有 hover）
            if (rule.media && !window.matchMedia(rule.media.mediaText).matches) continue;
            visitRules(rule.cssRules, depth + 1);
          }
        } catch (e) { /* skip rule */ }
      }
    };
    const visitSheet = (sheet, depth) => {
      if (depth > 8 || sheet.disabled) return;
      let rules;
      try { rules = sheet.cssRules; } catch (e) { return; }
      visitRules(rules, depth);
    };
    for (const sh of Array.from(document.styleSheets)) visitSheet(sh, 0);
    return out;
  }

  function hoverSnap(e) {
    const ent = S.elMap.get(e);
    if (!ent) return null;
    const cs = getComputedStyle(e);
    const s = { tr: JSON.stringify(transformState(cs)) };
    const nd = ent.node;
    if (nd && nd.type !== 'TEXT') {
      s.fills = JSON.stringify(buildFills(cs, nd.width, nd.height));
      s.border = JSON.stringify(buildBorders(cs) || null);
      s.fx = S.options.effects ? JSON.stringify(buildEffects(cs)) : '';
      s.op = String(round(parseFloat(cs.opacity), 3));
    }
    if (ent.texts.length) {
      const r = nd ? { width: nd.width, height: nd.height } : e.getBoundingClientRect();
      s.tf = JSON.stringify(textFills(cs, r));
      s.deco = cs.textDecorationLine;
    }
    return s;
  }

  function hoverChanges(e, b, a, out) {
    const ent = S.elMap.get(e);
    const nd = ent.node;
    if (nd && nd.type !== 'TEXT') {
      const ch = { id: nd.id };
      let any = false;
      if (b.fills !== a.fills) {
        const imgs = nd.image ? (nd.fills || []).filter((f) => f.type === 'IMAGE' && f.url === nd.image.src) : [];
        ch.fills = JSON.parse(a.fills).concat(imgs);
        any = true;
      }
      if (b.border !== a.border) { const bd = JSON.parse(a.border); ch.strokes = bd ? bd.strokes : []; any = true; }
      if (b.fx !== a.fx) { ch.effects = JSON.parse(a.fx || '[]'); any = true; }
      if (b.op !== a.op) { ch.opacity = parseFloat(a.op); any = true; }
      if (b.tr !== a.tr) {
        const tb = JSON.parse(b.tr);
        const ta = JSON.parse(a.tr);
        const sc = round(ta.s / (tb.s || 1), 4);
        const dx = round(ta.tx - tb.tx, 2);
        const dy = round(ta.ty - tb.ty, 2);
        if (Math.abs(sc - 1) > 0.001) { ch.scale = sc; any = true; }
        if (dx || dy) { ch.translate = { x: dx, y: dy }; any = true; }
      }
      if (any) { out.push(ch); nd._keep = true; }
    }
    if (ent.texts.length && (b.tf !== a.tf || b.deco !== a.deco)) {
      for (const t of ent.texts) {
        const ch = { id: t.id };
        if (b.tf !== a.tf) ch.fills = JSON.parse(a.tf);
        if (b.deco !== a.deco) ch.textDecoration = /underline/.test(a.deco) ? 'UNDERLINE' : /line-through/.test(a.deco) ? 'STRIKETHROUGH' : 'NONE';
        out.push(ch);
        t._keep = true;
      }
    }
  }

  /**
   * 擷取 :hover 樣式。做法：把所有 :hover 規則改寫成 [data-w2f-hv] 屬性選擇器暫時注入頁面，
   * 逐一在觸發元素上加／拿掉屬性，比較前後的 computed style，不需要真的移動滑鼠。
   * 支援自身 hover（.btn:hover）與祖先 hover（.group:hover .child，Tailwind 的 group-hover）。
   */
  async function captureHover() {
    const t0 = performance.now();
    let rules;
    try { rules = collectHoverRules(); } catch (e) { return; }
    const specs = [];
    for (const rule of rules) {
      for (const part of splitTop(rule.selectorText, ',')) {
        if (part.split(':hover').length !== 2) continue;
        if (/::|:not\(|:is\(|:where\(|:has\(/.test(part)) continue;
        const idx = part.indexOf(':hover');
        let j = idx + 6;
        while (j < part.length && !/[\s>+~]/.test(part[j])) j++;
        if (j > idx + 6) continue; // :hover 後面還接其他偽類，略過
        const prefix = part.slice(0, j);
        const triggerSel = prefix.replace(':hover', '').trim();
        if (!triggerSel) continue;
        specs.push({ triggerSel, inject: prefix.replace(':hover', '[data-w2f-hv]') + part.slice(j), css: rule.style.cssText });
        if (specs.length >= 2500) break;
      }
      if (specs.length >= 2500) break;
    }
    if (!specs.length) return;

    const triggers = new Set();
    for (const sp of specs) {
      let els;
      try { els = document.querySelectorAll(sp.triggerSel); } catch (e) { continue; }
      for (const e of els) {
        if (e === document.documentElement || e === document.body) continue;
        if (nodeOfEl(e)) triggers.add(e);
        if (triggers.size >= 600) break;
      }
      if (triggers.size >= 600) break;
    }
    if (!triggers.size) return;

    const trans = new Map();
    for (const T of triggers) trans.set(T, transitionOf([T].concat(Array.from(T.querySelectorAll('*')).slice(0, 40))));

    const style = document.createElement('style');
    style.setAttribute('data-w2f', 'hover');
    style.textContent = '*,*::before,*::after{transition:none!important}\n' + specs.map((sp) => sp.inject + '{' + sp.css + '}').join('\n');
    document.head.appendChild(style);
    const savedBound = S.stats.boundColors;
    let i = 0;
    try {
      for (const T of triggers) {
        checkCancelled();
        if (performance.now() - t0 > 6000) { S.warnings.push('hover 擷取超過時間上限，其餘元素已略過'); break; }
        const tn = nodeOfEl(T);
        const els = [T].concat(Array.from(T.querySelectorAll('*')).slice(0, 80)).filter((e) => S.elMap.has(e));
        const before = els.map(hoverSnap);
        T.setAttribute('data-w2f-hv', '');
        const after = els.map(hoverSnap);
        T.removeAttribute('data-w2f-hv');
        const changes = [];
        els.forEach((e, k) => {
          if (before[k] && after[k] && JSON.stringify(before[k]) !== JSON.stringify(after[k])) hoverChanges(e, before[k], after[k], changes);
        });
        if (changes.length) {
          const tr = trans.get(T);
          tn.hover = { duration: tr.duration, easing: tr.easing, changes };
          tn._keep = true;
          S.stats.hover++;
          S.stats.hoverChanges += changes.length;
        }
        if (++i % 15 === 0) { report('hover'); await sleep(0); }
      }
    } finally {
      style.remove();
      S.stats.boundColors = savedBound;
    }
  }

  /* ------------------------------------------------------------------ */
  /* repeated structures -> components                                   */
  /* ------------------------------------------------------------------ */

  function hashStr(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }

  const fillKey = (f) => (f.type === 'SOLID'
    ? 'S' + colorKey({ r: f.color.r, g: f.color.g, b: f.color.b, a: f.opacity == null ? 1 : f.opacity })
    : f.type === 'IMAGE'
      ? 'I' + f.scaleMode // 圖片網址不納入，不同圖片的卡片仍視為同一種結構
      : f.type + (f.angle || '') + (f.stops || []).map((s) => s.position + colorKey(s.color)).join(''));

  /** 結構簽章：視覺樣式相同、文字內容與圖片網址不同的節點，簽章相同。 */
  function sigOf(n) {
    let size = 1;
    const kids = (n.children || []).map((c) => { const k = sigOf(c); size += c._size; return k; });
    const t = n.text;
    const al = n.autoLayout;
    const parts = [
      n.type,
      n.type === 'TEXT' ? '' : Math.round(n.width / 8) + 'x' + Math.round(n.height / 8),
      (n.fills || []).map(fillKey).join(','),
      (n.strokes || []).map(fillKey).join(','),
      n.strokeWeight || '',
      n.cornerRadius != null ? n.cornerRadius : (n.cornerRadii || []).join(','),
      (n.effects || []).map((e) => [e.type, e.x, e.y, e.blur, e.spread, e.radius].join(':')).join(','),
      n.opacity || '',
      al ? [al.mode, al.itemSpacing, JSON.stringify(al.padding), al.primaryAxisAlign, al.counterAxisAlign].join(':') : '',
      t ? [t.fontFamily, t.fontSize, t.fontWeight, t.fontStyle, t.textAlign].join('|') : '',
      n.layoutGrow || '', n.layoutAlign || '', n.layoutPositioning || '', n.rotation || '',
      n.hover ? 'H' + n.hover.changes.length : '', n.link ? 'L' : '',
      kids.join('/'),
    ].join('~');
    n._sig = hashStr(parts) + parts.length.toString(36);
    n._size = size;
    return n._sig;
  }

  /** 標記重複出現的結構：只標最外層，且至少 2 個、含 3 個以上子孫節點。 */
  function markComponents(root) {
    sigOf(root);
    const counts = new Map();
    const tally = (n) => { counts.set(n._sig, (counts.get(n._sig) || 0) + 1); (n.children || []).forEach(tally); };
    tally(root);
    const rootArea = Math.max(1, root.width * root.height);

    const marks = [];
    const dfs = (n, isRoot) => {
      if (!isRoot && ((n.type === 'FRAME' && (n._size >= 4 || n.hover)) || (n.type === 'TEXT' && n.hover)) && counts.get(n._sig) >= 2 && n.width * n.height <= rootArea * 0.5) {
        marks.push(n);
        return; // 最外層優先，不再往內找
      }
      (n.children || []).forEach((c) => dfs(c, false));
    };
    dfs(root, true);

    const used = new Map();
    marks.forEach((n) => used.set(n._sig, (used.get(n._sig) || 0) + 1));
    const seen = new Set();
    let defs = 0;
    let instances = 0;
    marks.forEach((n) => {
      if (used.get(n._sig) < 2) return; // 巢狀重複被外層吃掉後只剩一個，不算
      const key = 'c_' + n._sig;
      const main = !seen.has(key);
      if (main) { seen.add(key); defs++; }
      n.component = { key, main };
      instances++;
    });

    const clean = (n) => { delete n._sig; delete n._size; (n.children || []).forEach(clean); };
    clean(root);
    return { definitions: defs, instances };
  }

  /* ------------------------------------------------------------------ */
  /* main                                                                */
  /* ------------------------------------------------------------------ */

  function newState(options) {
    return {
      options,
      id: 0,
      visited: 0,
      total: 0,
      varCount: 0,
      rootFont: 16,
      probe: null,
      colorIdx: null,
      numIdx: null,
      fonts: new Map(),
      mediaNodes: new Map(),
      elMap: new Map(), // element -> { node, texts[] }，供 hover 與命名整理使用
      warnings: [],
      truncated: false,
      stats: { layers: 0, text: 0, images: 0, svgs: 0, effects: 0, boundColors: 0, boundNumbers: 0, skipped: 0, links: 0, interactive: 0, hover: 0, hoverChanges: 0, collapsed: 0 },
    };
  }

  const MOTION_LIMITS = { scan: 4000, candidates: 600, samples: 6, settleMs: 1800 };

  function motionState(el, cs) {
    const rect = el.getBoundingClientRect();
    const transform = cs.transform;
    const translate = cs.translate || 'none';
    let xy = null;
    try {
      const matrix = transform === 'none' ? new DOMMatrix() : new DOMMatrix(transform);
      const parts = translate === 'none' ? [] : translate.split(' ');
      if (parts.every(part => /^-?[\d.]+px$/.test(part))) {
        xy = [round(matrix.m41 + px(parts[0])), round(matrix.m42 + px(parts[1]))];
      }
    } catch (e) { /* Preserve the raw computed properties. */ }
    return {
      opacity: Number(cs.opacity),
      transform,
      cssTranslate: translate,
      translate: xy,
      visibility: cs.visibility,
      display: cs.display,
      geometry: { x: round(rect.left + scrollX), y: round(rect.top + scrollY), width: round(rect.width), height: round(rect.height) },
      inViewport: rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight,
    };
  }

  function motionChanged(a, b) {
    return Math.abs(a.opacity - b.opacity) > .005 || a.transform !== b.transform ||
      a.cssTranslate !== b.cssTranslate || a.visibility !== b.visibility || a.display !== b.display;
  }

  function sourceKey(el) {
    const parts = [];
    for (let node = el; node; node = node.parentElement) {
      const tag = node.localName;
      const id = node.id;
      if (id && document.getElementById(id) === node) {
        parts.unshift(tag + '#' + encodeURIComponent(id));
        break;
      }
      let index = 1;
      for (let prev = node.previousElementSibling; prev; prev = prev.previousElementSibling) {
        if (prev.localName === tag) index++;
      }
      parts.unshift(tag + ':' + index);
    }
    return parts.join('/');
  }

  function visualKeyframes(frames) {
    const fields = ['opacity', 'transform', 'translate', 'visibility', 'display'];
    if (!frames.some(frame => fields.some(property => property in frame))) return [];
    const selected = frames.length <= 24 ? frames : [...frames.slice(0, 23), frames[frames.length - 1]];
    return selected.map(frame => {
      const keyframe = { offset: frame.computedOffset, easing: frame.easing || null };
      for (const field of fields) if (field in frame) keyframe[field] = frame[field];
      return keyframe;
    });
  }

  // WOW removes the active class on completion. Resolve its CSS using a
  // paused probe, keeping authored evidence separate from live observation.
  function completedWowTiming(el, cache) {
    if (!el.isConnected || el.style.visibility !== 'visible' || el.classList.contains('animated')) return null;
    const name = getComputedStyle(el).animationName;
    if (!name || name === 'none' || name.includes(',') || !el.classList.contains(name)) return null;
    const props = ['animationDuration', 'animationDelay', 'animationTimingFunction', 'animationIterationCount', 'animationDirection'];
    const inlineValues = props.map(prop => el.style[prop]);
    const key = JSON.stringify([name, inlineValues]);
    if (cache.has(key)) return cache.get(key);
    if (cache.size >= 64) return null;
    const probe = document.createElement('div');
    probe.classList.add('animated');
    probe.setAttribute('aria-hidden', 'true');
    probe.style.cssText = 'position:fixed;left:-2000px;top:0;visibility:hidden;pointer-events:none;width:1px;height:1px;';
    probe.style.animationName = name;
    probe.style.animationPlayState = 'paused';
    props.forEach((prop, i) => { if (inlineValues[i]) probe.style[prop] = inlineValues[i]; });
    document.body.appendChild(probe);
    let result = null;
    try {
      const effect = probe.getAnimations().find(animation => animation.animationName === name)?.effect;
      if (effect) {
        const timing = effect.getTiming();
        const keyframes = visualKeyframes(effect.getKeyframes());
        if (keyframes.length >= 2 && Number.isFinite(timing.duration) && timing.duration > 0 &&
            Number.isFinite(timing.iterations) && Number.isFinite(timing.delay)) {
          result = { property: null, name, source: 'css-keyframes', durationMs: timing.duration,
            delayMs: timing.delay, easing: keyframes[0].easing || timing.easing || null,
            keyframeEasing: keyframes[0].easing || null, keyframes, scrollTimeline: false };
        }
      }
    } finally {
      probe.remove();
    }
    cache.set(key, result);
    return result;
  }

  function startMotion() {
    const initial = new Map();
    const candidates = new Map();
    const completedWow = new Map();
    const start = performance.now();
    let limited = false;
    const relativeTime = () => Math.round(performance.now() - start);

    function track(el, record) {
      if (candidates.has(el)) return;
      if (candidates.size >= MOTION_LIMITS.candidates) { limited = true; return; }
      candidates.set(el, { ...record, targetKey: sourceKey(el), samples: [], timing: new Map(), entry: null, change: null });
    }

    const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_ELEMENT);
    for (let el = walker.currentNode; el; el = walker.nextNode()) {
      if (SKIP_TAGS.has(el.tagName) || (el.namespaceURI === SVG_NS && el.localName !== 'svg')) continue;
      if (initial.size >= MOTION_LIMITS.scan) { limited = true; break; }
      const cs = getComputedStyle(el);
      const state = motionState(el, cs);
      const record = { initial: state, last: state };
      initial.set(el, record);
      if (state.opacity < 1 || cs.animationName !== 'none' || el.getAnimations().length ||
          state.transform !== 'none' || state.cssTranslate !== 'none') track(el, record);
    }

    function sample(phase) {
      const at = relativeTime();
      // A transition may start on an element whose original style looked static.
      for (const animation of document.getAnimations().slice(0, MOTION_LIMITS.scan)) {
        const effect = animation.effect;
        const el = effect?.target;
        if (initial.has(el)) {
          track(el, initial.get(el));
        } else if (el instanceof Element && !candidates.has(el) && effect.getKeyframes().some(frame =>
          ['opacity', 'transform', 'translate', 'visibility', 'display'].some(property => property in frame))) {
          track(el, { initial: null, last: null });
        }
      }
      for (const [el, item] of candidates) {
        if (!el.isConnected) continue;
        const cs = getComputedStyle(el);
        const next = motionState(el, cs);
        const scrollPhase = phase === 'sweep' || phase === 'bottom';
        if (!item.initial && !item.firstObserved) item.firstObserved = { atMs: at, scrollY, ...next };
        if (item.last && !item.last.inViewport && next.inViewport && scrollPhase && !item.entry && item.initial && !item.initial.inViewport) {
          item.entry = { atMs: at, scrollY };
        }
        if (item.last && motionChanged(item.last, next)) {
          if (!item.change) item.change = { atMs: at, phase };
          if (item.samples.length < MOTION_LIMITS.samples) item.samples.push({ atMs: at, scrollY, ...next });
        }
        item.last = next;
        for (const animation of el.getAnimations().slice(0, 12)) {
          const effect = animation.effect;
          if (!effect || effect.target !== el) continue;
          const timing = effect.getTiming();
          const property = animation.transitionProperty || null;
          if (property && !['opacity', 'transform', 'translate', 'visibility', 'display'].includes(property)) continue;
          const frames = effect.getKeyframes();
          const frame = frames[0];
          const properties = splitTop(cs.transitionProperty, ',');
          const transitionEasings = splitTop(cs.transitionTimingFunction, ',');
          const transitionIndex = properties.findLastIndex(p => p === property || p === 'all');
          const name = animation.animationName || null;
          const scrollTimeline = !!animation.timeline && !(animation.timeline instanceof DocumentTimeline);
          const timeBased = !scrollTimeline;
          const key = property || name || 'web-animation';
          if (item.timing.has(key)) continue;
          item.timing.set(key, {
            property, name, source: 'web-animations',
            durationMs: timeBased && Number.isFinite(timing.duration) ? timing.duration : null,
            delayMs: timeBased && Number.isFinite(timing.delay) ? timing.delay : null,
            easing: (property && transitionIndex >= 0 ? transitionEasings[transitionIndex % transitionEasings.length] :
              name ? (frame?.easing || timing.easing) : timing.easing) || null,
            keyframeEasing: frame?.easing || null,
            keyframes: name ? visualKeyframes(frames) : undefined,
            scrollTimeline,
          });
        }
      }
    }

    const observer = new MutationObserver(records => {
      for (const { target } of records) {
        if (initial.has(target)) track(target, initial.get(target));
      }
    });
    observer.observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
    S.stopMotion = () => observer.disconnect();
    sample('initial');
    return {
      sample,
      collectDeclared() {
        if (!document.body || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        const cache = new Map();
        for (const [el, record] of initial) {
          if (record.initial.visibility !== 'visible' || !el.classList.contains('wow') ||
              candidates.get(el)?.change) continue;
          if (completedWow.size + candidates.size >= MOTION_LIMITS.candidates) { limited = true; break; }
          const timing = completedWowTiming(el, cache);
          if (timing) completedWow.set(el, timing);
        }
      },
      unsettled: () => Array.from(candidates).some(([el, item]) => (item.change || item.timing.size) && el.isConnected &&
        el.getAnimations().some(a => a.playState === 'running' && a.effect?.getTiming().iterations !== Infinity)),
      finish(root) {
        const output = [];
        const parents = new Map();
        const linked = new Set();
        const index = n => { linked.add(n); (n.children || []).forEach(index); };
        index(root);
        for (const [el, item] of candidates) {
          const timing = Array.from(item.timing.values());
          if (!item.change && !timing.some(t => t.scrollTimeline) && (item.initial || !timing.length)) continue;
          const node = el === document.documentElement ? root : S.elMap.get(el)?.node;
          const targetKey = item.targetKey;
          const targetId = linked.has(node) ? node.id : null;
          const correlated = item.entry && item.change && ['sweep', 'bottom'].includes(item.change.phase) &&
            item.change.atMs >= item.entry.atMs && item.change.atMs - item.entry.atMs <= 750;
          const scrollTimeline = timing.some(t => t.scrollTimeline);
          const final = el.isConnected ? item.last : null;
          const finalVisible = final && targetId && final.opacity > 0 && final.display !== 'none' && final.visibility === 'visible';
          const stillActive = el.isConnected && el.getAnimations().some(a => a.playState === 'running' && a.timeline instanceof DocumentTimeline);
          const record = {
            targetKey, targetId, initial: item.initial, firstObserved: item.firstObserved, final, observedSamples: item.samples, timing,
            trigger: scrollTimeline ? { kind: 'scroll-timeline', evidence: 'api' } :
              correlated ? { kind: 'viewport-entry', evidence: 'correlated', ...item.entry } : { kind: 'unknown', evidence: 'none' },
            confidence: item.initial && item.change && finalVisible && !stillActive ? 'observed' : 'partial',
            supportLevel: 'data-only',
            reason: !item.initial ? 'initial-unobserved' : !finalVisible ? 'final-visible-target-unavailable' : stillActive ? 'motion-still-active' :
              scrollTimeline ? 'scroll-timeline-data-only' : 'motion-data-only',
          };
          output.push(record);
          parents.set(record, el.parentElement);
        }
        let keyframesOnly = 0;
        for (const [el, timing] of completedWow) {
          const node = S.elMap.get(el)?.node;
          if (!linked.has(node) || !el.isConnected) continue;
          output.push({ targetKey: sourceKey(el), targetId: node.id, initial: null,
            final: motionState(el, getComputedStyle(el)), observedSamples: [], timing: [timing],
            trigger: { kind: 'unknown', evidence: 'none' }, confidence: 'partial',
            supportLevel: 'data-only', reason: 'initial-unobserved' });
          keyframesOnly++;
        }
        // Nearby entries with matching transition parameters and different delays suggest a stagger.
        const groups = new Map();
        let staggerGroups = 0;
        for (const record of output.filter(m => m.trigger.kind === 'viewport-entry').sort((a, b) => a.trigger.atMs - b.trigger.atMs)) {
          const t = record.timing.find(t => ['transform', 'translate'].includes(t.property) && t.delayMs !== null) ||
            record.timing.find(t => t.delayMs !== null);
          if (!t) continue;
          const parent = parents.get(record);
          if (!groups.has(parent)) groups.set(parent, new Map());
          const timings = groups.get(parent);
          const elGroup = JSON.stringify([t.durationMs, t.easing]);
          let group = timings.get(elGroup);
          if (!group || record.trigger.atMs - group.at > 500) {
            group = { at: record.trigger.atMs, members: [] };
            timings.set(elGroup, group);
          }
          group.members.push({ record, delay: t.delayMs });
          if (new Set(group.members.map(member => member.delay)).size < 2) continue;
          if (!group.id) group.id = ++staggerGroups;
          for (const { record: member, delay } of group.members) member.stagger = { group: group.id, delayMs: delay, evidence: 'inferred' };
        }
        const observed = output.filter(m => m.confidence === 'observed').length;
        return { output, summary: {
          captured: output.length, observed, partial: output.length - observed, dataOnly: output.length, keyframesOnly,
          viewportCorrelated: output.filter(m => m.trigger.kind === 'viewport-entry').length,
          unknownTrigger: output.filter(m => m.trigger.kind === 'unknown').length,
          hiddenUnchanged: Array.from(candidates.values()).filter(m => m.initial?.opacity === 0 && !m.change).length,
          scanned: initial.size, candidates: candidates.size, limited, staggerGroups,
          startedAtScrollY: S.startScrollY, pageReused: S.pageReused, limits: MOTION_LIMITS,
        } };
      },
      keepTargets() {
        for (const el of completedWow.keys()) {
          const node = S.elMap.get(el)?.node;
          if (node) node._keep = true;
        }
        for (const [el, item] of candidates) {
          const node = S.elMap.get(el)?.node;
          if (node && (item.change || !item.initial || Array.from(item.timing.values()).some(t => t.scrollTimeline))) node._keep = true;
        }
      },
    };
  }

  // Bounded viewport sweep: no clicks, no forced visibility changes.
  function openDialogs() {
    const native = new Set(document.querySelectorAll('dialog:modal'));
    const custom = Array.from(document.querySelectorAll('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]')).filter(el => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility === 'visible' && Number(style.opacity) > 0 &&
        rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
    });
    const sweepModals = !native.size && custom.length && document.body?.style.overflow === 'hidden' &&
      document.querySelector('.modal-backdrop.show') &&
      custom.every(el => el.matches('.modal.show') && el.querySelector('.modal-dialog [data-bs-dismiss="modal"]'))
      ? custom : [];
    return { native, custom, sweepModals };
  }

  async function appendTopDialogs(root) {
    for (const dialog of S.topDialogs) {
      if (!dialog.matches('dialog:modal')) continue;
      const x = window.scrollX, y = window.scrollY, width = innerWidth, height = innerHeight;
      const fills = buildFills(getComputedStyle(dialog, '::backdrop'), width, height);
      if (fills.length && S.stats.layers < MAX_NODES) {
        const layer = { id: nextId(), type: 'RECTANGLE', tag: '::backdrop', name: 'Modal backdrop',
          _h: { tag: '::backdrop' }, x, y, width, height, fills };
        root.children.push(layer);
        reg(layer);
      }
      await visit(dialog, { ax: 0, ay: 0, flex: null, topLayer: true }, root.children);
    }
  }

  async function preparePage(motion, dialogs) {
    const keepModal = dialogs.sweepModals.length > 0;
    if (!keepModal && (dialogs.native.size || dialogs.custom.length)) {
      S.preparation = { steps: 0, reachedBottom: false, stable: null, skippedReason: 'open-modal',
        pendingImages: Array.from(document.images).filter(i => !i.complete || !i.naturalWidth).length };
      S.warnings.push('此畫面為已開啟的 Modal 快照，未捲動預載整頁');
      return;
    }
    const start = Date.now(), deadline = start + 18000;
    const height = () => Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0);
    const scroll = (y, x = 0) => window.scrollTo({left: x, top: y, behavior: 'instant'});
    const confirmModalState = () => {
      if (keepModal && dialogs.sweepModals.some(el => !el.isConnected || !el.matches('.modal.show[aria-modal="true"]'))) {
        throw new Error('Modal 狀態在擷取中變更，已停止擷取，避免匯出混合畫面');
      }
    };
    let steps = 0, reached = false;
    scroll(0);
    await sleep(180);
    motion.sample('start');
    while (steps < 60 && Date.now() < deadline) {
      checkCancelled();
      confirmModalState();
      const before = height(), y = window.scrollY;
      if (y + window.innerHeight >= before - 3) {
        await sleep(550);
        motion.sample('bottom');
        if (height() <= before + 3) { reached = true; break; }
      }
      scroll(y + Math.max(100, Math.floor(window.innerHeight * .7)));
      if (keepModal && window.scrollY === y && y + window.innerHeight < before - 3) break;
      steps++;
      await sleep(45);
      motion.sample('sweep');
      await sleep(115);
      motion.sample('sweep');
      await sleep(70);
      motion.sample('sweep');
    }
    checkCancelled();
    const settleBy = Date.now() + MOTION_LIMITS.settleMs;
    while (Date.now() < settleBy && motion.unsettled()) {
      await sleep(100);
      checkCancelled();
      motion.sample('bottom');
    }
    const pending = Array.from(document.images).filter(i => !i.complete);
    await Promise.race([Promise.allSettled(pending.map(i => i.decode())), sleep(2200)]);
    if (document.fonts) await Promise.race([document.fonts.ready, sleep(1600)]);
    if (keepModal) scroll(S.startScrollY, S.startScrollX); else scroll(0);
    await sleep(700);
    // Wait for bounded layout/DOM quiet period (not a guarantee for dynamic sites).
    let last = '', stable = 0;
    for (let i=0;i<8;i++) {
      const sig = height() + ':' + document.getElementsByTagName('*').length;
      stable = sig === last ? stable+1 : 0; last=sig;
      if(stable>=2) break;
      await sleep(180);
    }
    checkCancelled();
    confirmModalState();
    motion.sample('final');
    if(!reached) S.warnings.push('頁面預載達到滾動上限，可能仍有未載入內容');
    if(stable<2) S.warnings.push('頁面高度／節點數尚未穩定');
    S.preparation = {steps, reachedBottom: reached, stable:stable>=2, modalPreserved: keepModal || undefined,
      pendingImages: Array.from(document.images).filter(i=>!i.complete||!i.naturalWidth).length};
  }

  const MEDIA_TAGS = new Set(['img', 'video', 'iframe', 'canvas', 'object', 'embed', 'audio']);
  const ASSET_LIMITS = { requestMs: 3500, totalMs: 20000, resourceBytes: 8000000,
    dataUrlBytes: 18000000, maxSide: 4096, decodedPixels: 16777216, reportItems: 500 };

  function diagnosticSource(raw) {
    if (!raw) return null;
    try {
      const u = new URL(raw, document.baseURI);
      if (u.protocol === 'data:' || u.protocol === 'blob:' || u.protocol === 'file:') return u.protocol;
      if (!/^https?:$/.test(u.protocol)) return 'unsupported-scheme';
      return (u.origin + u.pathname).slice(0, 250);
    } catch (e) { return null; }
  }

  function resolvedSource(raw, base = document.baseURI) {
    try { return raw ? new URL(raw, base).href : ''; } catch (e) { return ''; }
  }

  function mediaPreview(node, url, scaleMode, objectFit, objectPosition) {
    if (!url) return;
    node.image.src = url;
    const fill = { type: 'IMAGE', url, scaleMode, objectFit, objectPosition };
    (node.fills ||= []).push(fill);
    return fill;
  }

  function staticFrame(el, video) {
    const image = el instanceof HTMLImageElement;
    const width = video ? el.videoWidth : image ? el.naturalWidth : el.width;
    const height = video ? el.videoHeight : image ? el.naturalHeight : el.height;
    if (!width || !height || (video && el.readyState < 2)) throw Error(video ? 'video-frame-unavailable' : 'canvas-empty');
    if (!image && !video && (width > ASSET_LIMITS.maxSide || height > ASSET_LIMITS.maxSide || width * height > ASSET_LIMITS.decodedPixels)) {
      throw Error('canvas-size-limit');
    }
    const canvas = video || image ? document.createElement('canvas') : el;
    try {
      if (video || image) {
        const scale = Math.min(1, ASSET_LIMITS.maxSide / Math.max(width, height), Math.sqrt(ASSET_LIMITS.decodedPixels / (width * height)));
        canvas.width = Math.max(1, Math.round(width * scale));
        canvas.height = Math.max(1, Math.round(height * scale));
        canvas.getContext('2d').drawImage(el, 0, 0, canvas.width, canvas.height);
      }
      const data = canvas.toDataURL('image/png');
      if (!data.startsWith('data:image/png;')) throw Error('empty');
      return data;
    } catch (e) {
      if (e.name === 'SecurityError') throw Error(video ? 'video-frame-origin-restricted' : 'canvas-origin-restricted');
      throw Error(video ? 'video-frame-unavailable' : 'canvas-snapshot-failed');
    }
  }

  function registerMedia(el, node, cs) {
    const kind = node.tag;
    let source = '';
    let preview = '';
    let method;
    let reason = null;
    const image = node.image = {};
    if (kind === 'img') {
      source = el.currentSrc || el.getAttribute('src') || '';
      const lazy = el.getAttribute('data-src') || el.getAttribute('data-lazy-src') || el.getAttribute('data-original');
      if (lazy && (!source || (/^data:/.test(source) && source.length < 300))) source = lazy;
      source = preview = resolvedSource(source);
      Object.assign(image, { alt: el.alt || undefined, naturalWidth: el.naturalWidth || undefined, naturalHeight: el.naturalHeight || undefined });
      method = 'image';
      reason = 'image-source-missing';
    } else if (kind === 'video') {
      source = resolvedSource(el.currentSrc || el.getAttribute('src') || el.querySelector('source[src]')?.getAttribute('src'));
      preview = resolvedSource(el.getAttribute('poster'));
      method = 'poster';
      reason = 'video-poster-missing';
    } else if (kind === 'iframe') {
      source = resolvedSource(el.getAttribute('src'));
      // Same-origin metadata and explicitly declared thumbnails only.
      preview = resolvedSource(el.getAttribute('data-poster') || el.getAttribute('data-thumbnail'));
      method = 'declared-thumbnail';
      reason = 'cross-origin-or-sandboxed-iframe';
      if (!preview && el.contentDocument) {
        const doc = el.contentDocument;
        const meta = doc.querySelector('meta[property="og:image"], meta[name="twitter:image"], meta[itemprop="thumbnailUrl"]');
        preview = resolvedSource(meta?.content || (/^image\//.test(doc.contentType) ? doc.images[0]?.src : ''), doc.baseURI);
        method = 'document-thumbnail';
        reason = 'iframe-thumbnail-unavailable';
      }
    } else if (kind === 'canvas') {
      method = 'canvas-snapshot';
    } else {
      source = resolvedSource(el.currentSrc || el.getAttribute('src') || el.getAttribute('data') ||
        el.querySelector('source[src]')?.getAttribute('src'));
      reason = 'media-kind-unsupported';
    }
    const media = node.media = { kind, source: diagnosticSource(source), previewSource: diagnosticSource(preview),
      method: 'placeholder', status: 'missing', reason: null };
    if (kind === 'video' && el.srcObject) media.sourceKind = 'media-stream';
    const scaleMode = kind === 'iframe' || kind === 'canvas' ? 'FILL' : fitMode(cs.objectFit);
    const fill = mediaPreview(node, preview, scaleMode, cs.objectFit, cs.objectPosition);
    S.mediaNodes.set(node, { el, method, reason, fill, scaleMode, url: preview });
  }

  async function readImage(url, deadline) {
    const controller = new AbortController();
    const signal = S.controller.signal;
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    const remaining = deadline - Date.now();
    const timer = setTimeout(abort, Math.max(0, Math.min(remaining, ASSET_LIMITS.requestMs)));
    try {
      const response = await fetch(url, { signal: controller.signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (!response.ok) throw Error('http-' + response.status);
      if (Number(response.headers.get('content-length')) > ASSET_LIMITS.resourceBytes) throw Error('asset-size-limit');
      const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!type.startsWith('image/')) throw Error('not-an-image');
      const reader = response.body?.getReader();
      if (!reader) throw Error('image-body-unavailable');
      const chunks = [];
      let size = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > ASSET_LIMITS.resourceBytes) throw Error('asset-size-limit');
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      return new Blob(chunks, { type });
    } catch (e) {
      checkCancelled();
      if (controller.signal.aborted) throw Error(remaining < ASSET_LIMITS.requestMs ? 'time-budget' : 'timeout');
      if (e instanceof TypeError) throw Error('cors-or-network');
      throw e;
    } finally {
      controller.abort();
      signal.removeEventListener('abort', abort);
      clearTimeout(timer);
    }
  }

  function encodeRaster(canvas, type, quality) {
    return new Promise(resolve => canvas.toBlob(resolve, type, quality));
  }

  async function compatibleRaster(canvas, ctx, sourceType) {
    if (sourceType !== 'image/webp' && sourceType !== 'image/avif') {
      return encodeRaster(canvas, 'image/png');
    }
    // Preserve transparent graphics. Check opacity in strips to bound the temporary pixel buffer.
    for (let y = 0; y < canvas.height; y += 64) {
      const pixels = ctx.getImageData(0, y, canvas.width, Math.min(64, canvas.height - y)).data;
      for (let i = 3; i < pixels.length; i += 4) {
        if (pixels[i] !== 255) return encodeRaster(canvas, 'image/png');
      }
    }
    const jpeg = await encodeRaster(canvas, 'image/jpeg', .9);
    return jpeg?.type === 'image/jpeg' ? jpeg : encodeRaster(canvas, 'image/png');
  }

  async function imageData(blob, vector) {
    let bitmap;
    let objectUrl;
    try {
      if (blob.type === 'image/svg+xml') {
        objectUrl = URL.createObjectURL(blob);
        bitmap = new Image();
        bitmap.src = objectUrl;
        await bitmap.decode();
      } else {
        bitmap = await createImageBitmap(blob);
      }
      const scale = Math.min(1, ASSET_LIMITS.maxSide / Math.max(bitmap.width, bitmap.height),
        Math.sqrt(ASSET_LIMITS.decodedPixels / (bitmap.width * bitmap.height)));
      if ((!vector && !/^image\/(png|jpeg|gif)$/.test(blob.type)) || scale < 1) {
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(bitmap.width * scale));
        c.height = Math.max(1, Math.round(bitmap.height * scale));
        const ctx = c.getContext('2d', { willReadFrequently: blob.type === 'image/webp' || blob.type === 'image/avif' });
        ctx.drawImage(bitmap, 0, 0, c.width, c.height);
        blob = await compatibleRaster(c, ctx, blob.type);
      }
    } catch (e) {
      throw Error('image-decode-failed');
    } finally {
      bitmap?.close?.();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    }
    if (!blob || blob.size > ASSET_LIMITS.resourceBytes) throw Error('asset-size-limit');
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(Error('image-read-failed'));
      reader.readAsDataURL(blob);
    });
  }

  function loadedImageSnapshot(url, targets) {
    if (!/^https?:/i.test(url) || new URL(url).origin !== location.origin) return null;
    for (const { node } of targets) {
      const el = S.mediaNodes.get(node)?.el;
      if (!(el instanceof HTMLImageElement) || !el.complete || !el.naturalWidth || el.currentSrc !== url) continue;
      try { return staticFrame(el, false); } catch (e) { /* Origin-restricted or unavailable pixels stay unavailable. */ }
    }
    return null;
  }

  async function embedAssets(root) {
    const refs = new Map();
    const items = [];
    const counts = { embedded: 0, 'remote-fallback': 0, missing: 0, unsupported: 0 };
    const reasons = {};
    const mediaCounts = { preview: 0, 'remote-fallback': 0, missing: 0, unsupported: 0 };
    const mediaReasons = {};
    let mediaTotal = 0;
    let totalBytes = 0;
    let embedded = 0;
    const deadline = Date.now() + ASSET_LIMITS.totalMs;
    function add(url, use, fill, node) {
      if (!refs.has(url)) refs.set(url, { uses: new Set(), targets: [] });
      const record = refs.get(url);
      record.uses.add(use);
      record.targets.push({ fill, node });
    }

    function inspect(node) {
      const media = S.mediaNodes.get(node);
      for (const fill of node.fills || []) {
        if (fill.type !== 'IMAGE') continue;
        if (fill === media?.fill) add(fill.url, node.media.kind, fill, node);
        else if (fill.url) add(fill.url, 'background', fill);
        else if (fill.captureStatus) recordAsset({ status: 'unsupported', reason: fill.captureStatus, source: null, uses: ['background'] });
      }
      for (const change of node.hover?.changes || []) {
        for (const fill of change.fills || []) {
          if (fill.type !== 'IMAGE') continue;
          if (fill.url) add(fill.url, 'hover', fill);
          else if (fill.captureStatus) recordAsset({ status: 'unsupported', reason: fill.captureStatus, source: null, uses: ['hover'] });
        }
      }
      (node.children || []).forEach(inspect);
    }

    function recordAsset(item) {
      counts[item.status]++;
      if (item.reason) reasons[item.reason] = (reasons[item.reason] || 0) + 1;
      if (items.length < ASSET_LIMITS.reportItems) items.push(item);
    }

    async function processAsset(url, { uses, targets }) {
      checkCancelled();
      let status = 'embedded';
      let reason = null;
      let data;
      let method;
      const roles = Array.from(uses);
      try {
        if (!/^(https?:|file:|blob:|data:image\/)/i.test(url)) throw Error('unsupported-url');
        if (Date.now() >= deadline) throw Error('time-budget');
        if (totalBytes >= ASSET_LIMITS.dataUrlBytes) throw Error('data-budget');
        if (/^data:/i.test(url) && url.length > ASSET_LIMITS.dataUrlBytes) throw Error('asset-size-limit');
        try {
          const blob = await readImage(url, deadline);
          const vector = blob.type === 'image/svg+xml' && roles.length === 1 && roles[0] === 'img';
          data = await imageData(blob, vector);
        } catch (e) {
          checkCancelled();
          if (Date.now() >= deadline || !/^(cors-or-network|timeout|http-\d+|not-an-image|image-decode-failed)$/.test(e.message)) throw e;
          data = loadedImageSnapshot(url, targets);
          if (!data) throw e;
          if (data.length > Math.ceil(ASSET_LIMITS.resourceBytes / 3) * 4 + 22) throw Error('asset-size-limit');
          method = 'loaded-image-snapshot';
          reason = e.message;
        }
        checkCancelled();
        if (Date.now() > deadline) throw Error('time-budget');
        if (totalBytes + data.length > ASSET_LIMITS.dataUrlBytes) throw Error('data-budget');
        totalBytes += data.length;
        if (!/^data:/i.test(url)) embedded++;
      } catch (e) {
        checkCancelled();
        reason = e.message || 'asset-unavailable';
        const remote = /^https?:/i.test(url) && /^(cors-or-network|timeout|time-budget|data-budget|http-\d+)$/.test(reason);
        status = remote ? 'remote-fallback' : reason === 'unsupported-url' ? 'unsupported' : 'missing';
        data = remote ? url : undefined;
      }
      for (const { fill, node } of targets) {
        fill.url = data;
        fill.captureStatus = reason || 'embedded';
        if (node) node.image.src = data;
      }
      const item = { source: diagnosticSource(url), uses: roles, status, reason, method };
      recordAsset(item);
      return item;
    }

    inspect(root);
    const results = new Map();
    for (const [url, ref] of refs) results.set(url, await processAsset(url, ref));
    for (const [node, entry] of S.mediaNodes) {
      checkCancelled();
      const { el, fill, method, scaleMode } = entry;
      const media = node.media;
      let asset = fill && results.get(entry.url);
      let fallbackReason = entry.reason;
      let chosen = asset?.method || method;
      if (asset?.status !== 'embedded' && (media.kind === 'video' || media.kind === 'canvas')) {
        try {
          checkCancelled();
          if (Date.now() >= deadline) throw Error('time-budget');
          if (totalBytes >= ASSET_LIMITS.dataUrlBytes) throw Error('data-budget');
          const frame = staticFrame(el, media.kind === 'video');
          const frameFill = mediaPreview(node, frame, scaleMode);
          let frameItem = results.get(frame);
          if (frameItem) {
            if (!frameItem.uses.includes(media.kind)) frameItem.uses.push(media.kind);
            frameFill.captureStatus = frameItem.reason || 'embedded';
          } else {
            frameItem = await processAsset(frame, { uses: new Set([media.kind]), targets: [{ fill: frameFill, node }] });
            results.set(frame, frameItem);
          }
          if (frameItem.status === 'embedded') {
            if (fill) node.fills.splice(node.fills.indexOf(fill), 1);
            asset = frameItem;
            chosen = media.kind === 'video' ? 'video-frame' : 'canvas-snapshot';
          } else {
            node.fills.pop();
            node.image.src = fill?.url;
            fallbackReason = frameItem.reason;
          }
        } catch (e) {
          checkCancelled();
          fallbackReason = e.message;
        }
      }
      const posterFailure = media.kind === 'video' && fill && chosen !== 'poster' ? results.get(entry.url)?.reason : null;
      const usable = asset?.status === 'embedded' || (asset?.status === 'remote-fallback' && media.kind === 'img');
      if (usable) media.method = chosen;
      media.status = usable ? (asset.status === 'embedded' ? 'preview' : 'remote-fallback') :
        (asset?.status === 'unsupported' || ['cross-origin-or-sandboxed-iframe', 'media-kind-unsupported'].includes(fallbackReason) ||
          /origin-restricted$/.test(fallbackReason || '') ? 'unsupported' : 'missing');
      media.reason = usable ? (asset.reason || posterFailure) : (asset?.reason || fallbackReason || 'preview-unavailable');
      if (!usable && fill) {
        node.fills.splice(node.fills.indexOf(fill), 1);
        delete node.image.src;
      }
      if (media.kind === 'video' && !usable && fallbackReason && asset?.reason) media.fallbackReason = fallbackReason;
      if (media.method === 'video-frame') media.previewSource = null;
      mediaCounts[media.status]++;
      if (media.reason) mediaReasons[media.reason] = (mediaReasons[media.reason] || 0) + 1;
      mediaTotal++;
    }
    const unique = results.size;
    const failed = counts['remote-fallback'] + counts.missing + counts.unsupported;
    if (failed) S.warnings.push('資源預覽未完成 ' + failed + ' 項，原因見 captureReport.assets');
    if (mediaCounts.missing + mediaCounts.unsupported) S.warnings.push('媒體預覽缺失 ' + (mediaCounts.missing + mediaCounts.unsupported) + ' 項，原因見圖層 media');
    S.assets = { unique, embedded, failed: Array.from(results.values()).filter(a => a.status !== 'embedded').length, bytes: totalBytes };
    S.assetReport = { ...counts, reasons, uniqueReferences: unique, dataUrlBytes: totalBytes, limits: ASSET_LIMITS,
      omittedItems: Object.values(counts).reduce((a, b) => a + b, 0) - items.length, items };
    const domTotal = document.querySelectorAll(Array.from(MEDIA_TAGS).join(',')).length;
    S.mediaReport = { ...mediaCounts, total: mediaTotal, domTotal, omitted: Math.max(0, domTotal - mediaTotal), reasons };
  }

  // 擷取開始就先暫停頁面上的自動輪播，免得整頁擷取的幾秒內投影片被換掉，導致主畫面與各張狀態對不上。
  async function freezeCarousels() {
    const list = Array.from(document.querySelectorAll('.carousel')).filter((c) => c.querySelectorAll('.carousel-item').length > 1);
    if (!list.length) return null;
    // Bootstrap 內部把 mouseenter／mouseleave 換成監聽 mouseover／mouseout（且 relatedTarget 為空才算進入），
    // 只送 mouseenter 不會暫停；所以兩種都送。
    const enter = (c) => { c.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); c.dispatchEvent(new MouseEvent('mouseenter')); };
    const leave = (c) => { c.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })); c.dispatchEvent(new MouseEvent('mouseleave')); };
    for (const c of list) enter(c);
    for (const c of list) {
      if (c.querySelector('.carousel-item-next, .carousel-item-prev, .carousel-item-start, .carousel-item-end')) await waitForEvent(c, 'slid.bs.carousel', 1500);
    }
    return () => { for (const c of list) leave(c); };
  }

  function waitForEvent(el, type, ms) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (done) return; done = true; el.removeEventListener(type, handler); clearTimeout(timer); resolve(v); };
      const handler = () => finish(true);
      const timer = setTimeout(() => finish(false), ms);
      el.addEventListener(type, handler);
    });
  }

  // 逐一開啟頁面上的 Bootstrap Modal、擷取面板，再用面板自己的關閉控制關閉。
  // 只點 data-bs-toggle="modal" 的開啟鈕與 data-bs-dismiss="modal" 的關閉鈕；
  // 可能送出表單的按鈕不點；關不掉就停止，不強制改動頁面。
  async function captureBootstrapModals(rootNode) {
    if (S.preparation && S.preparation.modalPreserved) return; // 已開啟的 Modal 已隨頁面擷取
    const MAX_MODALS = 8, WAIT = 2500;
    const jobs = [];
    const seen = new Set();
    for (const opener of document.querySelectorAll('[data-bs-toggle="modal"]')) {
      const target = opener.getAttribute('data-bs-target') || opener.getAttribute('href') || '';
      if (!/^#[A-Za-z][\w:.-]*$/.test(target) || seen.has(target)) continue;
      const modal = document.querySelector(target);
      if (!modal || !modal.classList.contains('modal') || modal.classList.contains('show')) continue;
      if (opener.disabled || opener.getAttribute('aria-disabled') === 'true') continue;
      if (opener.tagName === 'BUTTON' && opener.closest('form') && opener.type !== 'button') continue;
      if (!modal.querySelector('[data-bs-dismiss="modal"]')) {
        S.warnings.push('Modal ' + target + ' 沒有 data-bs-dismiss 關閉控制，未自動擷取');
        continue;
      }
      seen.add(target);
      jobs.push({ opener, modal, target });
      if (jobs.length >= MAX_MODALS) { S.warnings.push('Modal 數量超過 ' + MAX_MODALS + '，其餘未自動擷取'); break; }
    }
    if (!jobs.length) return;

    const once = (el, type) => new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (done) return; done = true; el.removeEventListener(type, handler); clearTimeout(timer); resolve(v); };
      const handler = () => finish(true);
      const timer = setTimeout(() => finish(false), WAIT);
      el.addEventListener(type, handler);
    });
    const settleImages = async (modal) => {
      const pending = Array.from(modal.querySelectorAll('img')).filter((i) => !i.complete);
      if (pending.length) {
        await Promise.race([
          Promise.all(pending.map((i) => new Promise((r) => { i.addEventListener('load', r, { once: true }); i.addEventListener('error', r, { once: true }); }))),
          sleep(WAIT),
        ]);
      }
      await sleep(80);
    };

    // 面板「真的看得到」才擷取：開啟事件觸發不代表可見（例如面板被寫在另一個隱藏元素裡面）。
    const probe = (modal) => {
      const cs = getComputedStyle(modal);
      const r = modal.getBoundingClientRect();
      let hiddenAncestor = null;
      for (let a = modal.parentElement; a && a !== document.body; a = a.parentElement) {
        if (getComputedStyle(a).display === 'none') { hiddenAncestor = a; break; }
      }
      return { display: cs.display, opacity: parseFloat(cs.opacity), w: Math.round(r.width), h: Math.round(r.height), hiddenAncestor };
    };
    const isVisible = (v) => v.display !== 'none' && v.opacity > 0 && v.w > 0 && v.h > 0;
    const describe = (el) => (el.id ? '#' + el.id : el.localName + (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/)[0] : ''));

    S.stats.modalsCaptured = 0;
    for (const job of jobs) {
      checkCancelled();
      const x = window.scrollX, y = window.scrollY, prevFocus = document.activeElement;
      const shown = once(job.modal, 'shown.bs.modal');
      job.opener.click();
      const opened = await shown;
      let stop = false;
      try {
        if (!opened) {
          S.warnings.push('Modal ' + job.target + ' 在 ' + WAIT + ' ms 內沒有開啟，已略過');
        } else {
          await settleImages(job.modal);
          let seen = probe(job.modal);
          for (let i = 0; i < 10 && !isVisible(seen); i++) { await sleep(100); seen = probe(job.modal); }
          if (!isVisible(seen)) {
            S.warnings.push('Modal ' + job.target + ' 已開啟但沒有可見內容，未擷取（display=' + seen.display + '、opacity=' + seen.opacity +
              '、寬高=' + seen.w + '×' + seen.h + (seen.hiddenAncestor ? '、被隱藏的上層元素：' + describe(seen.hiddenAncestor) : '') +
              '）。常見原因：這個 Modal 的 HTML 被寫在另一個隱藏元素內');
            continue;
          }
          const layer = [];
          const backdrop = document.querySelector('.modal-backdrop.show');
          const pc = { ax: 0, ay: 0, flex: null, topLayer: true };
          if (backdrop) await visit(backdrop, pc, layer);
          await visit(job.modal, pc, layer);
          rootNode.children.push(...layer);
          S.stats.modalsCaptured++;
        }
      } finally {
        if (job.modal.classList.contains('show') || opened) {
          const hidden = once(job.modal, 'hidden.bs.modal');
          const closer = job.modal.querySelector('[data-bs-dismiss="modal"]');
          // 先把焦點移出面板：Bootstrap 關閉時會把面板設成 aria-hidden，焦點還在裡面瀏覽器會警告
          try { const held = document.activeElement; if (held && held !== document.body && job.modal.contains(held) && held.blur) held.blur(); } catch (e) { /* ignore */ }
          if (closer) closer.click();
          if (!(await hidden)) {
            S.warnings.push('Modal ' + job.target + ' 沒有成功關閉，已停止自動擷取其餘 Modal');
            stop = true;
          }
        }
        window.scrollTo({ left: x, top: y, behavior: 'instant' });
        try { if (prevFocus && prevFocus.focus) prevFocus.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
      }
      if (stop) break;
    }
  }

  /* ------------------------------------------------------------------ */
  /* 通用彈出層（選單、視窗、側欄）                                        */
  /* ------------------------------------------------------------------ */

  // 需勾選選項才執行。點按鈕 → 找出新出現的浮動層 → 擷取 → 關閉。
  // 輸出沿用 Modal 格式（modalBackdrop＋modal 包裝、opens／closes），Figma 外掛轉成 Overlay。
  // 不點：表單內或緊鄰輸入欄的按鈕、分頁／篩選按鈕群、有副作用字樣的按鈕、會離開頁面的連結。
  // 含輸入欄的彈出層（訂單查詢、註冊）只擷取畫面，裡面除了關閉鈕以外一律不點。
  const OVERLAY_LIMITS = { triggers: 12, items: 8, overlays: 10, ms: 40000, closeMs: 2500 };
  const OVERLAY_BLOCK = /訂閱|subscribe|加入|add to|購買|立即購|buy|結帳|checkout|付款|pay|下單|order now|送出|submit|傳送|send|確認|confirm|刪除|delete|移除|remove|清空|clear|登出|log ?out|sign ?out|分享|share|複製|copy|下載|download|列印|print|撥打|call/i;
  const CLOSE_LABEL = /關閉|close|dismiss|^[×✕✖x]$/i;
  const FIELDS = 'input:not([type="hidden"]), textarea, select';

  const labelText = (el) => (el.getAttribute('aria-label') || el.innerText || el.textContent || el.getAttribute('title') || '').replace(/\s+/g, ' ').trim();

  /** 目前視窗內看得到的元素（含祖先的透明度與 visibility）。 */
  function visibleElements() {
    const opacity = new Map();
    const effective = (el) => {
      if (!el || el === document.documentElement) return 1;
      if (!opacity.has(el)) opacity.set(el, Number(getComputedStyle(el).opacity) * effective(el.parentElement));
      return opacity.get(el);
    };
    const set = new Set();
    for (const el of document.body.querySelectorAll('*')) {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2 || r.right <= 1 || r.bottom <= 1 || r.left >= innerWidth - 1 || r.top >= innerHeight - 1) continue;
      if (getComputedStyle(el).visibility !== 'visible' || effective(el) < 0.05) continue;
      set.add(el);
    }
    return set;
  }

  /** 和基準畫面相比，新出現的浮動層最外層元素。 */
  function overlayRoots(baseline) {
    const now = visibleElements();
    const roots = [];
    for (const el of now) {
      if (baseline.has(el) || roots.some((r) => r.contains(el))) continue;
      const cs = getComputedStyle(el);
      // 下拉選單常是沒有 z-index 的 absolute，但一定有自己的底色或陰影
      const floating = cs.position === 'fixed' || (cs.position === 'absolute' && (Number(cs.zIndex) >= 1 || hasPaint(cs)));
      if (!floating) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 120 || r.height < 80) continue;
      roots.push(el);
    }
    return roots;
  }

  async function settleOverlay(baseline) {
    await sleep(350);
    let roots = overlayRoots(baseline);
    const running = () => document.getAnimations().filter((a) => a.playState === 'running' &&
      a.effect?.getTiming().iterations !== Infinity && roots.some((r) => r.contains(a.effect?.target)));
    for (let i = 0; i < 20 && running().length; i++) await sleep(100);
    roots = overlayRoots(baseline);
    return roots;
  }

  /** 點擊後頁面捲動了：是站內錨點，不是彈出層。等平滑捲動停下來，記下目標區塊再回頂端。 */
  async function scrolledAway(opener) {
    if (window.scrollY <= 2) return false;
    let last = -1;
    for (let i = 0; i < 20 && window.scrollY !== last; i++) { last = window.scrollY; await sleep(150); }
    if (opener) linkScroll(opener);
    window.scrollTo({ left: 0, top: 0, behavior: 'instant' });
    await sleep(100);
    return true;
  }

  /** 目標＝捲動後停在視窗頂端附近、寬度過半的最大區塊。 */
  function linkScroll(opener) {
    let best = null;
    for (const [el, entry] of S.elMap) {
      if (!entry.node || !el.isConnected || el === document.body) continue;
      const r = el.getBoundingClientRect();
      if (r.width < innerWidth * 0.5 || Math.abs(r.top) > 120) continue;
      const score = r.height - Math.abs(r.top) * 4;
      if (!best || score > best.score) best = { node: entry.node, score };
    }
    if (!best) return;
    best.node.scrollAnchor = best.node.scrollAnchor || 'a' + best.node.id;
    best.node._keep = true;
    opener.scrollTo = best.node.scrollAnchor;
  }

  /** 可點擊但不是按鈕的卡片（游標為手指、夠大、沒有輸入欄）。 */
  function pointerCards(scope) {
    return Array.from(scope.querySelectorAll('div, article, li, figure')).filter((el) => {
      if (el.closest('button, a, form, [role="button"], [role="tab"]') || el.querySelector(FIELDS)) return false;
      const cs = getComputedStyle(el);
      if (cs.cursor !== 'pointer' || cs.visibility !== 'visible' || getComputedStyle(el.parentElement).cursor === 'pointer') return false;
      const r = el.getBoundingClientRect();
      // 排除鋪滿整個視窗的容器；手機版卡片本來就接近全寬，所以寬高要同時過大才算
      const huge = r.width >= innerWidth * 0.9 && r.height >= innerHeight * 0.9;
      return r.width >= 120 && r.height >= 120 && !huge && !OVERLAY_BLOCK.test(labelText(el));
    }).slice(0, 4);
  }

  const isGone = (el) => {
    if (!el.isConnected) return true;
    const now = visibleElements();
    return !now.has(el);
  };

  /** 面板上的關閉鈕：標籤寫明關閉，或位於面板右上角、只有圖示沒有任何文字標籤的按鈕。 */
  function closeButtons(roots) {
    return roots.flatMap((root) => Array.from(root.querySelectorAll('button, [role="button"]')).filter((button) => {
      const label = labelText(button);
      if (label) return CLOSE_LABEL.test(label);
      if (!button.querySelector('svg, i, img')) return false;
      // 面板＝按鈕往上第一層到最外層之間、不是全螢幕的最大容器（跳過遮罩）
      let panel = null;
      for (let a = button.parentElement; a && root.contains(a); a = a.parentElement) {
        const r = a.getBoundingClientRect();
        if (r.width >= innerWidth * 0.9 && r.height >= innerHeight * 0.9) break;
        panel = a;
      }
      if (!panel) return false;
      const p = panel.getBoundingClientRect();
      const b = button.getBoundingClientRect();
      return b.top - p.top < 120 && b.left + b.width / 2 > p.left + p.width / 2;
    }));
  }

  function findScrim(roots) {
    const candidates = roots.flatMap((r) => [r, ...r.children]);
    return candidates.find((el) => {
      const r = el.getBoundingClientRect();
      if (r.width < innerWidth * 0.9 || r.height < innerHeight * 0.9) return false;
      const cs = getComputedStyle(el);
      const c = parseColor(cs.backgroundColor);
      return (c && c.a > 0 && c.a < 0.95) || (cs.backdropFilter && cs.backdropFilter !== 'none');
    }) || null;
  }

  /** 依序嘗試：面板的關閉鈕、Esc、再按一次開啟鈕、點遮罩。 */
  async function closeOverlay(roots, trigger) {
    const closed = async (ms) => {
      const end = performance.now() + ms;
      do {
        await sleep(120);
        if (roots.every(isGone)) return true;
      } while (performance.now() < end);
      return false;
    };
    if (roots.every(isGone)) return true;
    const button = closeButtons(roots)[0];
    if (button) { button.blur(); button.click(); if (await closed(OVERLAY_LIMITS.closeMs)) return true; }
    for (const target of [document.activeElement || document.body, window]) {
      target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
    }
    if (await closed(500)) return true;
    if (trigger?.isConnected) { trigger.click(); if (await closed(800)) return true; }
    const scrim = findScrim(roots.filter((r) => r.isConnected));
    if (scrim) { scrim.click(); if (await closed(800)) return true; }
    return false;
  }

  /** 把浮動層擷取成「遮罩＋全視窗包裝」兩個根節點。 */
  async function buildOverlay(rootNode, roots, id, label) {
    const known = new Set(S.elMap.keys());
    const x = window.scrollX, y = window.scrollY, width = innerWidth, height = innerHeight;
    const pc = { ax: x, ay: y, flex: null, topLayer: true };
    const layers = [];
    for (const el of roots) await visit(el, pc, layers);
    if (!layers.length) return null;

    const backdrop = { id: nextId(), type: 'RECTANGLE', tag: 'div', name: 'Modal backdrop', _h: { tag: '::backdrop' },
      x: round(x), y: round(y), width, height, modalBackdrop: true,
      fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 }, opacity: 0.001 }] };
    const scrimEl = findScrim(roots);
    const scrimNode = scrimEl && S.elMap.get(scrimEl)?.node;
    if (scrimNode) {
      // 遮罩獨立出來：留在面板外層的話，點面板內部也會觸發「點遮罩關閉」
      for (const key of ['fills', 'effects', 'opacity']) if (scrimNode[key] !== undefined) backdrop[key] = scrimNode[key];
      const lift = (list) => {
        const at = list.indexOf(scrimNode);
        if (at < 0) return list.some((n) => n.children && lift(n.children));
        const inner = (scrimNode.children || []).map((c) => Object.assign(c, { x: round(c.x + scrimNode.x), y: round(c.y + scrimNode.y) }));
        inner.forEach((c) => { delete c.layoutPositioning; delete c.layoutAlign; delete c.layoutGrow; });
        list.splice(at, 1, ...inner);
        return true;
      };
      lift(layers);
    }
    orderKids(layers, false, false);
    layers.splice(0, layers.length, ...pruneHidden(layers));

    const wrapper = { id: nextId(), type: 'FRAME', tag: 'div', name: 'Modal — ' + label, _h: { tag: 'div', kw: 'modal', aria: label },
      x: round(x), y: round(y), width, height, modal: { id }, _keep: true, children: layers };
    reg(backdrop);
    reg(wrapper);
    rootNode.children.push(backdrop, wrapper);
    // 含輸入欄的面板（查詢、註冊）除了關閉鈕以外不點
    if (!roots.some((r) => r.matches(FIELDS) || r.querySelector(FIELDS))) await captureStates(roots);

    // 面板元素關閉後會消失，只保留節點資料，避免之後的 Hover 掃描讀到失效元素
    const entries = Array.from(S.elMap).filter(([el]) => !known.has(el));
    const nodeOf = new Map(entries.map(([el, entry]) => [el, entry.node]));
    entries.forEach(([el]) => S.elMap.delete(el));
    for (const button of closeButtons(roots)) {
      const node = nodeOf.get(button);
      if (node) { node.closes = true; delete node.hover; }
    }
    if (S.cart) {
      const text = roots.map((r) => r.textContent || '').join(' ');
      for (const [el, node] of nodeOf) if (node && el.matches('button, [role="button"]') && ADD_TO_CART.test(labelText(el))) S.cart.pending.push({ node, text });
    }
    return { nodeOf };
  }

  function overlayTriggers() {
    const all = Array.from(document.querySelectorAll('button, [role="button"], a[href="#"]'));
    const seen = new Set();
    const stateControls = new Set(findStateGroups([document.body]).flatMap((g) => g.controls()));
    return all.filter((el) => {
      if (stateControls.has(el)) return false;
      if (!el.isConnected || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || getComputedStyle(el).visibility !== 'visible') return false;
      const label = labelText(el);
      if (OVERLAY_BLOCK.test(label) || CLOSE_LABEL.test(label)) return false;
      if (el.closest('form') || el.parentElement?.querySelector(':scope > input, :scope > textarea, :scope > select')) return false;
      if (el.type === 'submit' && el.form) return false;
      if (el.getAttribute('role') === 'tab' || el.hasAttribute('aria-selected') || el.hasAttribute('aria-pressed')) return false;
      if (el.matches('[data-bs-toggle], [data-bs-slide], [data-bs-slide-to], [data-bs-dismiss]')) return false;
      // 同一容器裡 3 個以上的按鈕多半是分頁或篩選，點了會改變頁面內容
      if (Array.from(el.parentElement?.children || []).filter((c) => c.tagName === el.tagName).length >= 3) return false;
      const key = label + '|' + el.className;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  async function captureOverlays(rootNode) {
    if (!S.options.overlays || !document.body) return;
    if (S.preparation && S.preparation.modalPreserved) return;
    const started = performance.now();
    const url = location.href;
    const bySignature = new Map();
    let count = 0;
    let stop = false;
    S.stats.overlaysCaptured = 0;
    S.cart = S.options.cart ? { byName: new Map(), pending: [], button: null, emptyId: null, off: false } : null;
    const limits = S.cart ? { overlays: 32, ms: 150000 } : OVERLAY_LIMITS;
    const prefix = `#w2f-ov-${innerWidth}-${hashStr(location.pathname + location.hash)}-`;
    const expired = () => stop || performance.now() - started > limits.ms || count >= limits.overlays || S.stats.layers >= MAX_NODES;
    const home = () => window.scrollTo({ left: 0, top: 0, behavior: 'instant' });
    const signature = (roots) => roots.map((r) => (r.textContent || '').replace(/\s+/g, '')).sort().join('|') || roots.map((r) => r.className).join('|');

    const leftPage = () => {
      if (location.href === url) return false;
      S.warnings.push('彈出層探索：按鈕改變了網址，已返回並停止探索');
      history.back();
      stop = true;
      return true;
    };

    const shut = async (roots, trigger, label) => {
      if (await closeOverlay(roots, trigger)) return true;
      S.warnings.push('彈出層「' + label + '」無法自動關閉，已停止探索；請重新整理網頁');
      stop = true;
      return false;
    };

    // 回傳此彈出層的 id；同樣內容只擷取一次
    const record = async (roots, label) => {
      const key = signature(roots);
      if (bySignature.has(key)) return { id: bySignature.get(key), built: null };
      const id = prefix + (count + 1);
      const built = await buildOverlay(rootNode, roots, id, label);
      if (!built) return null;
      count++;
      S.stats.overlaysCaptured++;
      bySignature.set(key, id);
      return { id, built };
    };

    // 分頁切換後的卡片由 captureGroup 透過這個函式擷取
    S.openCard = async (card, node) => {
      if (expired()) return;
      const y = window.scrollY;
      const baseline = visibleElements();
      card.click();
      const roots = await settleOverlay(baseline);
      if (leftPage() || !roots.length) return;
      const label = (labelText(card) || '卡片').slice(0, 28);
      const found = await record(roots, label);
      if (found) node.opens = { modal: found.id };
      await shut(roots, null, label);
      window.scrollTo({ left: 0, top: y, behavior: 'instant' });
    };

    const cards = pointerCards(document.body);
    const triggers = overlayTriggers().slice(0, OVERLAY_LIMITS.triggers).concat(cards);
    for (const trigger of triggers) {
      checkCancelled();
      if (expired()) break;
      if (!trigger.isConnected) continue;
      const label = (labelText(trigger) || '按鈕').slice(0, 28);
      home();
      await sleep(60);
      const baseline = visibleElements();
      const openerNode = S.elMap.get(trigger)?.node;
      trigger.click();
      const roots = await settleOverlay(baseline);
      if (leftPage()) break;
      if (await scrolledAway(openerNode)) continue;
      if (!roots.length) continue;

      const first = await record(roots, label);
      if (first && openerNode) openerNode.opens = { modal: first.id };
      // 記住空的購物車：沒有任何移除鈕，且畫面寫明是空的或 0 件
      if (first && S.cart && !S.cart.button && CART_BUTTON.test(labelText(trigger)) && !ADD_TO_CART.test(labelText(trigger))) {
        const text = roots.map((r) => r.textContent || '').join(' ');
        if (!removeButtons(roots).length && /空|empty/i.test(text)) { S.cart.button = trigger; S.cart.emptyId = first.id; }
      }

      // 第二層：選單裡的項目各自會開什麼。含輸入欄的面板不做。
      let items = [];
      // 卡片開出的詳情不做第二層（裡面是數量與加入購物車）
      if (first?.built && !cards.includes(trigger) && !roots.some((r) => r.matches(FIELDS) || r.querySelector(FIELDS))) {
        items = roots.flatMap((r) => Array.from(r.querySelectorAll('button, [role="button"], [role="menuitem"]')))
          .filter((el) => { const t = labelText(el); return t && !el.disabled && !OVERLAY_BLOCK.test(t) && !CLOSE_LABEL.test(t) && !el.closest('form'); })
          .slice(0, OVERLAY_LIMITS.items)
          .map((el) => ({ label: labelText(el), node: first.built.nodeOf.get(el) }))
          .filter((item) => item.node);
      }
      // 只有「選單型」面板（至少 2 個項目、有關閉鈕以外的清單）才進第二層
      if (items.length < 2) items = [];
      if (!(await shut(roots, trigger, label))) break;

      for (const item of items) {
        checkCancelled();
        if (expired()) break;
        home();
        await sleep(60);
        const closedState = visibleElements();
        trigger.click();
        const menu = await settleOverlay(closedState);
        const button = menu.flatMap((r) => Array.from(r.querySelectorAll('button, [role="button"], [role="menuitem"]'))).find((el) => labelText(el) === item.label);
        if (!button) { if (!(await shut(menu, trigger, label))) break; continue; }
        button.click();
        const next = await settleOverlay(closedState);
        if (leftPage()) break;
        if (await scrolledAway()) {
          const left = menu.filter((r) => !isGone(r));
          if (left.length && !(await shut(left, trigger, label))) break;
          continue;
        }
        const stayed = next.filter((r) => menu.includes(r));
        const opened = next.filter((r) => !menu.includes(r));
        if (opened.length) {
          const found = await record(opened, item.label.replace(/^\d+\s*/, '').slice(0, 28));
          if (found) item.node.opens = { modal: found.id };
          if (!(await shut(opened, null, item.label))) break;
        }
        if (stayed.length && !(await shut(stayed, trigger, label))) break;
        await sleep(150);
      }
    }

    const cartFail = (reason) => {
      S.cart.off = true;
      S.warnings.push('購物車模擬已停止：' + reason + '。購物車裡可能留有商品，重新整理網頁可確認');
    };

    // 加入一件 → 開購物車 → 擷取 → 移除那一件 → 關閉。分頁切換後的商品由 captureGroup 呼叫。
    S.addToCart = async (button, node) => {
      const cart = S.cart;
      if (!cart || cart.off || !cart.button) return;
      const name = productName(button);
      if (!name) return;
      if (cart.byName.has(name)) { node.opens = { modal: cart.byName.get(name) }; return; }
      if (cart.byName.size >= CART_LIMITS.products || expired()) return;
      const y = window.scrollY;
      let baseline = visibleElements();
      button.click();
      await sleep(350);
      let roots = overlayRoots(baseline).filter((r) => removeButtons([r]).length);
      if (!roots.length) {
        baseline = visibleElements(); // 加入後的提示訊息算在背景，不混進購物車
        cart.button.click();
        roots = await settleOverlay(baseline);
      }
      const removes = removeButtons(roots);
      if (removes.length !== 1 || !roots.some((r) => r.textContent.includes(name))) {
        cartFail('加入「' + name + '」後，購物車內容和預期不同');
        if (roots.length) await closeOverlay(roots, null);
        return;
      }
      const found = await record(roots, '購物車 ' + name.slice(0, 20));
      if (found) {
        node.opens = { modal: found.id };
        cart.byName.set(name, found.id);
        const removeNode = found.built?.nodeOf.get(removes[0]);
        if (removeNode) { removeNode.opens = { modal: cart.emptyId }; delete removeNode.hover; }
      }
      // 只移除剛加入的這一件（上面已確認購物車裡只有它）
      removes[0].click();
      await sleep(350);
      const left = roots.filter((r) => r.isConnected);
      if (removeButtons(left).length) cartFail('「' + name + '」沒有成功移除');
      const open = overlayRoots(baseline);
      if (open.length) await shut(open, null, '購物車');
      window.scrollTo({ left: 0, top: y, behavior: 'instant' });
    };

    if (S.cart && !S.cart.button) {
      S.cart.off = true;
      S.warnings.push('未做購物車模擬：找不到開啟後是空的購物車（原本有商品時不會加入或移除任何東西，請重新整理網頁再擷取）');
    }
    if (S.cart && !S.cart.off) {
      home();
      await sleep(60);
      for (const button of addButtons(document.body).slice(0, CART_LIMITS.products)) {
        checkCancelled();
        const node = S.elMap.get(button)?.node;
        if (node && button.isConnected) await S.addToCart(button, node);
      }
    }
    home();
    if (performance.now() - started > limits.ms) S.warnings.push('彈出層探索超過時間上限，其餘按鈕未嘗試');
  }

  /* ------------------------------------------------------------------ */
  /* 分頁與摺疊                                                           */
  /* ------------------------------------------------------------------ */

  // 和彈出層共用同一個開關。逐一切換並擷取容器外觀，最後回到原本的狀態。
  // 輸出：容器節點 states＝{kind,count,start}；其他狀態是它的子節點（viewState）；控制項帶 stateTo。
  const STATE_LIMITS = { groups: 4, items: 8 };
  const ACTIVE_CLASS = /(^|[\s_-])(is-)?(active|selected|current)($|[\s_-])/i;

  /** 收合中的內容（裁切且寬高為 0）看不到；Figma 圖層最小 1px，留著會露出一條邊。 */
  const pruneHidden = (list) => list.filter((n) => !(n.clipsContent && (n.width < 1 || n.height < 1)))
    .map((n) => { if (n.children) n.children = pruneHidden(n.children); return n; });

  const safeControl = (el) => {
    if (!el || el.disabled || el.closest('form') || OVERLAY_BLOCK.test(labelText(el))) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility === 'visible';
  };

  const isSelected = (el) => el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-pressed') === 'true' || ACTIVE_CLASS.test(String(el.className));

  function accordionControl(item) {
    if (item.tagName === 'DETAILS') return item.querySelector(':scope > summary');
    if (item.children.length < 2) return null;
    const first = item.firstElementChild;
    if (first.matches('button, [role="button"]')) return first;
    if (/^H[1-6]$/.test(first.tagName) && first.children.length === 1 && first.firstElementChild.matches('button, [role="button"]')) return first.firstElementChild;
    return null;
  }

  function findStateGroups(scopes) {
    const groups = [];
    const all = scopes.flatMap((s) => [s, ...s.querySelectorAll('*')]);
    for (const el of all) {
      const buttons = Array.from(el.children).filter((c) => c.matches('button, [role="tab"], [role="button"]'));
      const isTablist = el.getAttribute('role') === 'tablist';
      const tabs = isTablist ? Array.from(el.querySelectorAll('[role="tab"]')) : buttons;
      if (tabs.length >= (isTablist ? 2 : 3) && tabs.length <= STATE_LIMITS.items && tabs.filter(isSelected).length === 1 && tabs.every(safeControl)) {
        groups.push({ kind: 'tabs', bar: el, controls: () => (isTablist ? Array.from(el.querySelectorAll('[role="tab"]')) : Array.from(el.children).filter((c) => c.matches('button, [role="tab"], [role="button"]'))) });
        continue;
      }
      const items = Array.from(el.children);
      if (items.length < 2 || items.length > STATE_LIMITS.items || el.querySelector(FIELDS)) continue;
      const controls = items.map(accordionControl);
      if (controls.every((c) => c && safeControl(c))) {
        groups.push({ kind: 'accordion', bar: el, controls: () => Array.from(el.children).map(accordionControl) });
      }
    }
    return groups;
  }

  async function settleStates(container) {
    await sleep(250);
    const running = () => document.getAnimations().filter((a) => a.playState === 'running' &&
      a.effect?.getTiming().iterations !== Infinity && container.contains(a.effect?.target));
    for (let i = 0; i < 20 && running().length; i++) await sleep(100);
  }

  /** 項目除了標題列以外還有看得到的內容＝展開中。 */
  function isOpen(control) {
    const item = control.closest('details') || (/^H[1-6]$/.test(control.parentElement.tagName) ? control.parentElement.parentElement : control.parentElement);
    if (item.tagName === 'DETAILS') return item.open;
    const head = Array.from(item.children).find((c) => c === control || c.contains(control));
    return Array.from(item.children).some((c) => c !== head && c.getBoundingClientRect().height >= 2 && getComputedStyle(c).visibility === 'visible');
  }

  /** 分頁的容器：往上找到第一個「切換分頁後內容真的改變」的祖先。 */
  async function tabContainer(group, start) {
    const chain = [];
    for (let a = group.bar.parentElement; a && a !== document.body && chain.length < 3; a = a.parentElement) chain.push(a);
    const content = (el) => Array.from(el.querySelectorAll('*')).filter((c) => !group.bar.contains(c) && !c.contains(group.bar))
      .map((c) => c.tagName + (c.children.length ? '' : c.textContent) + (c.getBoundingClientRect().height > 0 ? 1 : 0)).join('|');
    const before = chain.map(content);
    group.controls()[(start + 1) % group.controls().length].click();
    await settleStates(chain[chain.length - 1] || group.bar);
    const found = chain.find((el, i) => content(el) !== before[i]) || null;
    group.controls()[start].click();
    await settleStates(found || group.bar);
    return found;
  }

  async function captureGroup(group) {
    const count = group.controls().length;
    const name = labelText(group.controls()[0]).slice(0, 20);
    const url = location.href;
    let container = group.bar;
    let start;
    if (group.kind === 'tabs') {
      start = group.controls().findIndex(isSelected);
      container = await tabContainer(group, start);
      if (!container) return;
    } else {
      const open = group.controls().map((c, i) => (isOpen(c) ? i : -1)).filter((i) => i >= 0);
      if (open.length > 1) { S.warnings.push('摺疊「' + name + '」同時展開多項，未擷取其他狀態'); return; }
      start = open.length ? open[0] : count; // count＝全部收合
    }
    const base = S.elMap.get(container)?.node;
    if (!base || base.states || base.carousel || location.href !== url) return;
    const baseControls = group.controls().map((c) => S.elMap.get(c)?.node);
    if (baseControls.some((n) => !n)) return;
    const total = group.kind === 'tabs' ? count : count + 1;
    // 摺疊裡點已展開的標題＝全部收合
    const target = (state, k) => (group.kind === 'accordion' && state === k ? count : k);

    const setState = async (i) => {
      if (group.kind === 'tabs') {
        group.controls()[i].click();
      } else {
        for (let k = 0; k < count; k++) if (k !== i && isOpen(group.controls()[k])) { group.controls()[k].click(); await settleStates(container); }
        if (i < count && !isOpen(group.controls()[i])) group.controls()[i].click();
      }
      await settleStates(container);
    };

    const states = [];
    let ok = true;
    try {
      for (let i = 0; i < total && ok; i++) {
        if (i === start) continue;
        checkCancelled();
        await setState(i);
        const reached = group.kind === 'tabs' ? isSelected(group.controls()[i]) : (i === count || isOpen(group.controls()[i]));
        if (!reached || location.href !== url || !container.isConnected) { ok = false; break; }
        const known = new Map(S.elMap);
        const tmp = [];
        await visit(container, { ax: 0, ay: 0, flex: null, topLayer: true }, tmp);
        const st = tmp[0];
        if (st) {
          group.controls().forEach((c, k) => { const node = S.elMap.get(c)?.node; if (node) { node.stateTo = target(i, k); delete node.hover; } });
          if (st.children) st.children = pruneHidden(st.children);
          if (S.openCard) {
            // 先取得此狀態的對照，開卡片時 visit 面板會再寫入對照表
            const cards = pointerCards(container).map((c) => [c, S.elMap.get(c)?.node]).filter((p) => p[1]);
            const adds = addButtons(container).map((b) => [b, S.elMap.get(b)?.node]).filter((p) => p[1]);
            for (const [card, node] of cards) await S.openCard(card, node);
            for (const [button, node] of adds) await S.addToCart(button, node);
          }
          st.viewState = i;
          for (const key of ['x', 'y', 'layoutAlign', 'layoutGrow', 'layoutPositioning']) { if (base[key] !== undefined) st[key] = base[key]; else delete st[key]; }
          states.push(st);
        } else ok = false;
        S.elMap.clear();
        known.forEach((v, k) => S.elMap.set(k, v));
      }
    } finally {
      if (location.href !== url) history.back();
      else await setState(start);
    }
    if (!ok) { S.warnings.push((group.kind === 'tabs' ? '分頁' : '摺疊') + '「' + name + '」切換失敗，只保留目前狀態'); return; }
    baseControls.forEach((node, k) => { node.stateTo = target(start, k); delete node.hover; });
    base.states = { kind: group.kind, count: total, start };
    base._keep = true;
    base.children = pruneHidden(base.children || []).concat(states);
    S.stats.stateGroups = (S.stats.stateGroups || 0) + 1;
  }

  async function captureStates(scopes) {
    if (!S.options.overlays) return;
    const taken = [];
    for (const group of findStateGroups(scopes)) {
      if (taken.length >= STATE_LIMITS.groups) { S.warnings.push('分頁／摺疊超過 ' + STATE_LIMITS.groups + ' 組，其餘未擷取'); break; }
      if (!group.bar.isConnected || taken.some((b) => b.contains(group.bar) || group.bar.contains(b))) continue;
      taken.push(group.bar);
      try { await captureGroup(group); } catch (e) {
        if (S.controller.signal.aborted) throw e;
        S.warnings.push('分頁／摺疊擷取失敗：' + (e && e.message ? e.message : e));
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* 購物車模擬（另一個開關，預設關閉）                                     */
  /* ------------------------------------------------------------------ */

  // 使用者允許的範圍：開始時購物車必須是空的；每次加入一件、擷取側欄、只移除剛加入的那一件。
  // 絕不點結帳。任何一步和預期不符就停止模擬並提醒。
  const CART_BUTTON = /購物車|購物袋|\bcart\b|\bbag\b|basket/i;
  const ADD_TO_CART = /加入.{0,60}(購物車|購物袋)|add .{0,60}to (the |your )?(cart|bag|basket)|add to (cart|bag|basket)/i;
  const REMOVE_ITEM = /^(移除|刪除|remove|delete)$/i;
  const CART_LIMITS = { products: 16 };

  const removeButtons = (roots) => roots.flatMap((r) => Array.from(r.querySelectorAll('button, [role="button"]'))).filter((b) => REMOVE_ITEM.test(labelText(b)));

  const addButtons = (scope) => Array.from(scope.querySelectorAll('button, [role="button"]')).filter((b) => {
    if (!ADD_TO_CART.test(labelText(b)) || b.disabled || b.closest('form')) return false;
    const r = b.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(b).visibility === 'visible';
  });

  function productName(button) {
    const label = labelText(button);
    const named = label.match(/^加入\s*(.+?)\s*(至|到)(購物車|購物袋)/) || label.match(/^add (.+?) to (?:the |your )?(?:cart|bag|basket)/i);
    if (named) return named[1].trim();
    for (let a = button.parentElement, i = 0; a && i < 4; a = a.parentElement, i++) {
      const heading = a.querySelector('h2, h3, h4');
      if (heading) return heading.textContent.replace(/\s+/g, ' ').trim();
    }
    return '';
  }

  /** 詳情視窗裡的加入按鈕不點，之後依商品名稱接到同一個購物車畫面。 */
  function linkPendingAdds() {
    if (!S.cart) return;
    for (const { node, text } of S.cart.pending) {
      const name = Array.from(S.cart.byName.keys()).filter((n) => text.includes(n)).sort((a, b) => b.length - a.length)[0];
      if (name) node.opens = { modal: S.cart.byName.get(name) };
    }
  }

  // 逐張切換 Bootstrap 輪播並擷取每一張的完整外觀，再回到原本那一張。
  // 每個非目前的狀態存成輪播節點的子節點，標記 carouselState＝張數索引，由 Figma 外掛轉成各張狀態。
  // 只點輪播自己的圓點與上一張／下一張；等不到切換完成就放棄該輪播，並恢復原本那一張。
  async function captureCarousels(rootNode) {
    if (!S.carouselEls || !S.carouselEls.size) return;
    const MAX_CAROUSELS = 4, MAX_SLIDES = 8, WAIT = 3000;
    const found = [];
    (function find(n) { if (n.carousel && S.carouselEls.has(n.id)) found.push(n); for (const c of n.children || []) find(c); })(rootNode);
    S.stats.carouselsCaptured = 0;
    for (const node of found.slice(0, MAX_CAROUSELS)) {
      checkCancelled();
      const el = S.carouselEls.get(node.id);
      const items = Array.from(el.querySelectorAll('.carousel-item'));
      const label = (el.id ? '#' + el.id : '.carousel');
      if (items.length < 2 || items.length > MAX_SLIDES) { S.warnings.push('輪播 ' + label + ' 有 ' + items.length + ' 張，超出支援範圍，未自動擷取'); continue; }
      const activeIndex = () => items.findIndex((i) => i.classList.contains('active'));
      const start = node.carousel.start; // 主畫面擷取時的那一張
      const liveStart = Math.max(0, activeIndex()); // 現在頁面停在哪一張，結束後要回到這裡
      const controls = Array.from(document.querySelectorAll('[data-bs-slide-to], [data-bs-slide]')).filter((c) =>
        el.contains(c) || (el.id && (c.getAttribute('data-bs-target') || c.getAttribute('href')) === '#' + el.id));
      const waitSlid = () => waitForEvent(el, 'slid.bs.carousel', WAIT);
      const goTo = async (index) => {
        for (let guard = 0; activeIndex() !== index && guard <= items.length; guard++) {
          const dot = controls.find((c) => c.getAttribute('data-bs-slide-to') === String(index));
          const next = controls.find((c) => c.getAttribute('data-bs-slide') === 'next');
          const mover = dot || next;
          if (!mover) return false;
          const slid = waitSlid();
          mover.click();
          if (!(await slid)) return false;
        }
        return activeIndex() === index;
      };
      const states = [];
      let ok = true;
      try {
        for (let i = 0; i < items.length && ok; i++) {
          if (i === start) continue;
          if (!(await goTo(i))) { ok = false; S.warnings.push('輪播 ' + label + ' 切到第 ' + (i + 1) + ' 張失敗，未自動擷取'); break; }
          await sleep(80);
          const snap = new Map();
          const all = [el].concat(Array.from(el.querySelectorAll('*')));
          for (const e of all) if (S.elMap.has(e)) snap.set(e, S.elMap.get(e));
          const tmp = [];
          await visit(el, { ax: 0, ay: 0, flex: null, topLayer: true }, tmp);
          for (const e of [el].concat(Array.from(el.querySelectorAll('*')))) {
            if (snap.has(e)) S.elMap.set(e, snap.get(e)); else S.elMap.delete(e);
          }
          const st = tmp[0];
          if (!st) { ok = false; S.warnings.push('輪播 ' + label + ' 第 ' + (i + 1) + ' 張沒有可擷取的內容'); break; }
          delete st.carousel;
          S.carouselEls.delete(st.id);
          st.carouselState = i;
          for (const k of ['x', 'y', 'layoutAlign', 'layoutGrow', 'layoutPositioning']) { if (node[k] !== undefined) st[k] = node[k]; else delete st[k]; }
          states.push(st);
        }
      } finally {
        if (activeIndex() !== liveStart && !(await goTo(liveStart))) S.warnings.push('輪播 ' + label + ' 沒有成功回到原本那一張');
      }
      if (ok) {
        node.carousel = Object.assign({}, node.carousel, { count: items.length, start });
        node.children = (node.children || []).concat(states);
        S.stats.carouselsCaptured++;
      }
    }
  }

  async function runCapture() {
    const t0 = performance.now();
    report('prepare');
    const dialogs = openDialogs();
    S.topDialogs = dialogs.native;
    const motion = startMotion();
    S.releaseCarousels = await freezeCarousels();
    await preparePage(motion, dialogs);
    S.stopMotion();
    motion.collectDeclared();
    const root = document.documentElement;
    const rcs = getComputedStyle(root);
    S.rootFont = px(rcs.fontSize) || 16;
    S.total = document.getElementsByTagName('*').length;

    let variables = {};
    if (S.options.variables) {
      report('variables');
      try {
        variables = await collectVariables(rcs);
      } catch (e) {
        S.warnings.push('variables: ' + (e && e.message ? e.message : e));
      }
      buildIndexes(variables);
    }
    checkCancelled();
    S.varCount = Object.keys(variables).length;
    report('layers');

    const pageW = Math.max(root.clientWidth, root.scrollWidth, 1);
    const pageH = Math.max(root.scrollHeight, document.body ? document.body.scrollHeight : 0, root.clientHeight, 1);

    let fills = buildFills(rcs, pageW, pageH);
    if (!fills.length && document.body) fills = buildFills(getComputedStyle(document.body), pageW, pageH);
    if (!fills.length) fills = [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 }, opacity: 1 }];

    const rootNode = {
      id: 'root',
      type: 'FRAME',
      name: document.title || location.hostname,
      tag: 'html',
      x: 0,
      y: 0,
      width: pageW,
      height: pageH,
      fills,
      clipsContent: true,
      children: [],
    };
    S.stats.layers++;

    if (document.body) await visit(document.body, { ax: 0, ay: 0, flex: null }, rootNode.children);
    orderKids(rootNode.children, false, false);
    await captureCarousels(rootNode);
    await captureBootstrapModals(rootNode);
    await captureOverlays(rootNode);
    await appendTopDialogs(rootNode);
    motion.keepTargets();
    const polish = S.options.polish !== false;
    let compStats = { definitions: 0, instances: 0 };
    if (polish) {
      report('hover');
      try { await captureHover(); } catch (e) { S.warnings.push('hover: ' + (e && e.message ? e.message : e)); }
    }
    // 放在 Hover 之後：切換分頁會讓網站重建 DOM
    if (document.body && !(S.preparation && S.preparation.modalPreserved)) await captureStates([document.body]);
    linkPendingAdds();
    if (polish) {
      const root2 = simplify(rootNode); // 根節點有填色，不會被合併
      renameAll(root2, true);
      compStats = markComponents(root2);
    }
    checkCancelled();
    const motionResult = motion.finish(rootNode);
    stripPrivate(rootNode);
    report('assets');
    await embedAssets(rootNode);
    S.stats.layers = countNodes(rootNode);
    report('layers');

    const vals = Object.values(variables);
    const fonts = Array.from(S.fonts, ([family, set]) => ({
      family,
      styles: Array.from(set).map((k) => ({ weight: parseInt(k, 10), italic: k.endsWith('i') })),
    }));
    checkCancelled();
    if (motionResult.summary.limited) S.warnings.push('動畫候選掃描達到上限，部分動畫可能未列出');
    if (S.truncated) S.warnings.push(`節點數超過 ${MAX_NODES}，其餘內容已省略`);

    const result = {
      meta: {
        generator: 'Web2Figma Pro',
        version: VERSION,
        revision: REVISION,
        schema: 1,
        url: location.href,
        title: document.title,
        capturedAt: new Date().toISOString(),
        viewport: { width: window.innerWidth, height: window.innerHeight, devicePixelRatio: window.devicePixelRatio },
        frame: { width: pageW, height: pageH },
        device: S.options.device || 'current',
        options: { variables: !!S.options.variables, effects: !!S.options.effects },
        stats: Object.assign({}, S.stats, {
          variables: {
            total: vals.length,
            colors: vals.filter((v) => v.type === 'COLOR').length,
            numbers: vals.filter((v) => v.type === 'FLOAT').length,
            strings: vals.filter((v) => v.type === 'STRING').length,
          },
          components: compStats,
          truncated: S.truncated,
        }),
        warnings: S.warnings,
        preparation: S.preparation,
        assets: S.assets,
        captureReport: { motion: motionResult.summary, assets: S.assetReport, media: S.mediaReport },
        durationMs: Math.round(performance.now() - t0),
      },
      variables,
      fonts,
      tree: rootNode,
      motion: motionResult.output,
    };
    return result;
  }

  async function capture(userOptions) {
    if(S) throw new Error("Capture already running");
    const original = {x:window.scrollX,y:window.scrollY};
    S = newState(Object.assign({ variables: true, effects: true, device: 'current' }, userOptions || {}));
    try {
      S.controller = new AbortController();
      S.startScrollY = original.y;
      S.startScrollX = original.x;
      S.pageReused = previousCapture || !!S.options.pageReused;
      previousCapture = true;
      return await runCapture();
    } catch (e) {
      if (S.controller.signal.aborted) return { cancelled: true };
      throw e;
    } finally {
      S.stopMotion?.();
      try { if (S.releaseCarousels) S.releaseCarousels(); } catch (e) { /* ignore */ }
      if (S.probe && S.probe.parentNode) S.probe.remove();
      S = null;
      window.scrollTo({left:original.x,top:original.y,behavior:"instant"});
    }
  }

  function cancel(requestId) {
    if (S && S.options.requestId === requestId) S.controller.abort();
  }

  // ---------------------------------------------------------------------------
  // 站內頁面探索（多頁擷取用）。網站若用按鈕做導覽（沒有 <a href>），擷取結果裡就沒有連結可跟。
  // scanLinks：只讀，掃描整份 DOM 的連結（包含收在選單裡、目前看不到的）。
  // discoverRoutes：只在背景分頁的副本裡執行。先掃連結；一個都沒有時，才展開導覽選單並點擊
  // header／nav／footer 與選單內的按鈕，記錄點擊後網址的變化，每點完就返回。
  // 不點：表單內的按鈕，以及訂閱、購物、結帳、登入、刪除、送出、搜尋等可能有副作用的字樣。
  // ---------------------------------------------------------------------------
  const ROUTE_FILE_EXT = /\.(pdf|zip|rar|png|jpe?g|gif|svg|webp|ico|mp4|mp3|mov|docx?|xlsx?|pptx?)$/i;
  const ROUTE_BLOCK = /訂閱|subscribe|購物車|購買|結帳|付款|checkout|cart|buy|登入|登出|註冊|log ?in|log ?out|sign ?(in|up|out)|delete|刪除|送出|submit|加入|add to|搜尋|search|關閉|close|share|分享|copy|複製/i;
  const MENU_LABEL = /選單|menu|導覽|導航|nav|漢堡/i;
  // 以 #/ 或 #!/ 開頭的 hash 是前端路由（不同頁面），要保留；一般錨點（#section）不算。
  const routeHash = (h) => (/^#!?\//.test(h) && h.replace(/^#!?\//, '') !== '' ? h : ''); // 「#/」＝首頁，和沒有 hash 相同
  const routeKey = (u) => { try { const x = new URL(u); return x.origin + x.pathname.replace(/\/+$/, '') + x.search + routeHash(x.hash); } catch (e) { return ''; } };
  const routeUrl = (u) => { const x = new URL(u); x.hash = routeHash(x.hash); return x.href; };

  function scanLinks() {
    const out = [];
    const seen = new Set([routeKey(location.href)]);
    const add = (raw) => {
      if (!raw || /^(javascript|mailto|tel|data|blob):/i.test(raw)) return;
      if (raw.startsWith('#') && !routeHash(raw)) return;
      let u;
      try { u = new URL(raw, location.href); } catch (e) { return; }
      if (u.origin !== location.origin || ROUTE_FILE_EXT.test(u.pathname)) return;
      const k = routeKey(u.href);
      if (!k || seen.has(k)) return;
      seen.add(k);
      out.push(routeUrl(u.href));
    };
    for (const a of document.querySelectorAll('a[href]')) add(a.getAttribute('href'));
    for (const el of document.querySelectorAll('[data-href], [data-url]')) add(el.getAttribute('data-href') || el.getAttribute('data-url'));
    return out.slice(0, 50);
  }

  async function discoverRoutes() {
    const notes = [];
    const links = scanLinks();
    if (links.length) return { links, probed: [], tried: 0, notes: ['從頁面連結找到 ' + links.length + ' 個站內頁面'] };

    const shown = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && parseFloat(cs.opacity) !== 0; };
    const labelOf = (el) => (el.getAttribute('aria-label') || el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    const clickables = () => Array.from(document.querySelectorAll('a, button, [role="button"], [role="link"], [role="menuitem"], [role="tab"]')).filter(shown);
    const inNavRegion = (el) => !!el.closest('header, nav, [role="navigation"], footer');
    const usable = (el) => {
      const label = labelOf(el);
      return label && label.length <= 40 && !ROUTE_BLOCK.test(label) && !el.closest('form') && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
    };
    const waitUntil = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await sleep(50); } return fn(); };

    // 1) 展開導覽選單：header 內、標示為「選單／menu」且不是已展開的按鈕（不要求一定有 aria-expanded）
    const baseline = new Set(clickables());
    const menuBtn = clickables().find((el) => el.closest('header, nav, [role="navigation"]') && el.getAttribute('aria-expanded') !== 'true' && MENU_LABEL.test(labelOf(el)));
    let fresh = [];
    if (menuBtn) {
      menuBtn.click();
      await sleep(600);
      fresh = clickables().filter((el) => !baseline.has(el) && el !== menuBtn);
      const menuLinks = scanLinks();
      if (menuLinks.length) {
        menuBtn.click();
        await sleep(300);
        return { links: menuLinks, probed: [], tried: 0, notes: ['展開選單「' + labelOf(menuBtn) + '」後找到 ' + menuLinks.length + ' 個連結'] };
      }
      if (fresh.length) notes.push('已展開導覽選單「' + labelOf(menuBtn) + '」，出現 ' + fresh.length + ' 個按鈕');
      else { menuBtn.click(); await sleep(300); notes.push('點了選單按鈕「' + labelOf(menuBtn) + '」，但沒有出現新的按鈕'); }
    } else {
      notes.push('header 內沒有標示為選單的按鈕');
    }
    const menuOpen = fresh.length > 0;
    const candidates = [];
    const seenLabel = new Set();
    const pool = fresh.concat(clickables().filter(inNavRegion));
    for (const el of pool) {
      if (el === menuBtn || !usable(el)) continue;
      const label = labelOf(el);
      if (seenLabel.has(label)) continue;
      seenLabel.add(label);
      candidates.push({ el, label });
      if (candidates.length >= 12) break;
    }

    // 2) 逐一點擊，看網址（含前端路由 hash）有沒有變；變了就記下並返回
    const home = location.href;
    const probed = [];
    const triedLabels = [];
    const t0 = Date.now();
    for (const c of candidates) {
      if (Date.now() - t0 > 25000) { notes.push('探索時間超過 25 秒，其餘按鈕未測試'); break; }
      let el = c.el;
      if (!document.contains(el) || !shown(el)) {
        if (menuOpen && menuBtn && document.contains(menuBtn)) { menuBtn.click(); await sleep(500); } // 返回後選單可能被收起
        el = clickables().find((e) => labelOf(e) === c.label && usable(e));
      }
      if (!el) continue;
      triedLabels.push(c.label);
      el.click();
      const moved = await waitUntil(() => location.href !== home, 1200);
      if (!moved) continue;
      const to = location.href;
      if (new URL(to).origin === location.origin && routeKey(to) !== routeKey(home)) probed.push({ label: c.label, url: routeUrl(to) });
      history.back();
      const back = await waitUntil(() => location.href === home, 1800);
      await sleep(300);
      if (!back) { notes.push('點擊後無法返回原頁，已停止探索'); break; }
    }
    // 收起選單：還看得到我們展開時出現的按鈕才需要再點一次
    if (menuOpen && menuBtn && document.contains(menuBtn) && fresh.some((e) => document.contains(e) && shown(e))) { menuBtn.click(); await sleep(300); }

    const uniq = [];
    const seenUrl = new Set([routeKey(home)]);
    for (const p of probed) { const k = routeKey(p.url); if (!seenUrl.has(k)) { seenUrl.add(k); uniq.push(p); } }
    notes.push(uniq.length ? '點擊導覽按鈕找到 ' + uniq.length + ' 個站內頁面' : '點擊了 ' + triedLabels.length + ' 個按鈕（' + triedLabels.join('、') + '），網址都沒有變化');
    return { links: uniq.map((p) => p.url), probed: uniq, tried: triedLabels.length, notes };
  }

  const api = { version: VERSION, revision: REVISION, capture, cancel, scanLinks, discoverRoutes };
  if (window.__W2F_TEST__) {
    api._test = { splitTop, parseGradient, parseShadows, parseColor, parseStops, fillStopPositions, sideAngle, classify };
  }
  window.__W2F_PRO__ = api;
})();
