/* Web2Figma Pro — content.js (capture engine)
 *
 * 由 popup.js 以 chrome.scripting.executeScript 注入。
 * 對外只暴露：window.__W2F_PRO__.capture(options) -> Promise<DesignJSON>
 *
 * options: { variables: boolean, effects: boolean, device: string, deviceWidth?: number }
 */
(() => {
  'use strict';
  if (window.__W2F_PRO__ && window.__W2F_PRO__.version === '1.5.0') return;

  const VERSION = '1.5.0';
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
        if (u) {
          let scaleMode = 'FILL';
          if (size === 'cover') scaleMode = 'FILL';
          else if (size === 'contain') scaleMode = 'FIT';
          else if (/^(repeat|round|space)/.test(rep)) scaleMode = 'TILE';
          return {
            type: 'IMAGE',
            url: absUrl(u[2]), // 相對路徑 → 絕對網址
            scaleMode,
            backgroundSize: size,
            backgroundPosition: pos,
            backgroundRepeat: rep,
          };
        }
        return parseGradient(layer, w, h);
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

  function orderKids(kids, isFlex, reversed) {
    const hasKey = kids.some((k) => (isFlex ? k._o : k._z));
    if (hasKey) kids.sort((a, b) => (isFlex ? a._o - b._o : a._z - b._z));
    if (reversed) kids.reverse();
    kids.forEach((k) => { delete k._z; delete k._o; });
  }

  async function visit(el, pc, out) {
    if (S.stats.layers >= MAX_NODES) { S.truncated = true; return; }
    if (el.nodeType !== 1 || SKIP_TAGS.has(el.tagName)) return;
    if (el.namespaceURI === SVG_NS && el.localName !== 'svg') return;

    S.visited++;
    if (S.visited % 120 === 0) { report('layers'); await sleep(0); }

    const cs = getComputedStyle(el);
    const display = cs.display;
    if (display === 'none') return;
    if (display === 'contents') { await children(el, pc, out); return; }
    if (parseFloat(cs.opacity) === 0) return;

    const tag = el.localName;
    const isSvg = tag === 'svg' && el.namespaceURI === SVG_NS;
    const replaced = isSvg || tag === 'img' || tag === 'canvas' || tag === 'video' || tag === 'iframe';

    // <a href> 連結：記錄絕對網址（跳過 #錨點與 javascript:），供 Figma 外掛建立 Prototype 連線
    let linkHref = null;
    if (tag === 'a' && typeof el.href === 'string') {
      const raw = (el.getAttribute('href') || '').trim();
      if (raw && raw[0] !== '#' && !/^javascript:/i.test(raw)) linkHref = el.href;
    }
    const pcL = linkHref ? Object.assign({}, pc, { link: linkHref }) : pc;

    // visibility:hidden 自己不畫，但子元素可能用 visibility:visible 蓋回來
    if (cs.visibility !== 'visible' && !isSvg) { await children(el, pcL, out); return; }

    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0 && !replaced) { await children(el, pcL, out); return; }

    // 純文字樣式的 inline 包裝（<span>, <a>, <strong>…）直接攤平，文字層自己帶樣式
    if (display === 'inline' && !replaced && !hasPaint(cs)) { await children(el, pcL, out); return; }

    const g = geometry(el, rect, cs);
    const ax = g.left + window.scrollX;
    const ay = g.top + window.scrollY;
    const w = g.width;
    const h = g.height;

    const isFlex = display === 'flex' || display === 'inline-flex';
    let type = 'FRAME';
    if (isSvg) type = 'SVG';
    else if (tag === 'img' || tag === 'canvas' || tag === 'video') type = 'IMAGE';
    else if (tag === 'iframe') type = 'RECTANGLE';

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
    if (tag === 'body') node._keep = true;

    // 可點擊但沒有網址的元素（按鈕、cursor:pointer）：標記給外掛的「連線」面板使用
    const isPtr = cs.cursor === 'pointer' || tag === 'button' || el.getAttribute('role') === 'button';
    if (isPtr && !pc.inPointer && !nodeLink) {
      node.interactive = { label: interactiveLabel(el) };
      S.stats.interactive++;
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
    node._z = cs.position !== 'static' && cs.zIndex !== 'auto' ? parseInt(cs.zIndex, 10) || 0 : 0;
    node._o = parseInt(cs.order, 10) || 0;

    paintBox(node, cs, w, h, false);

    if (isSvg) {
      node.svg = serializeSvg(el, rect);
    } else if (tag === 'img') {
      let src = el.currentSrc || el.getAttribute('src') || '';
      const lazy = el.getAttribute('data-src') || el.getAttribute('data-lazy-src') || el.getAttribute('data-original');
      if (lazy && (!src || (/^data:/.test(src) && src.length < 300))) src = lazy;
      src = absUrl(src);
      node.image = { src, alt: el.alt || undefined, naturalWidth: el.naturalWidth || undefined, naturalHeight: el.naturalHeight || undefined };
      if (src) {
        node.fills = (node.fills || []).concat([{
          type: 'IMAGE', url: src, scaleMode: fitMode(cs.objectFit), objectFit: cs.objectFit, objectPosition: cs.objectPosition,
        }]);
      }
    } else if (tag === 'video') {
      const poster = absUrl(el.getAttribute('poster') || '');
      node.image = { src: poster || undefined, video: absUrl(el.currentSrc || el.getAttribute('src') || '') || undefined };
      if (poster) node.fills = (node.fills || []).concat([{ type: 'IMAGE', url: poster, scaleMode: fitMode(cs.objectFit) }]);
    } else if (tag === 'canvas') {
      try {
        const data = el.toDataURL('image/png');
        if (data.length < 3000000) {
          node.image = { src: data };
          node.fills = (node.fills || []).concat([{ type: 'IMAGE', url: data, scaleMode: 'FILL' }]);
        }
      } catch (e) { /* tainted canvas */ }
    } else if (tag === 'iframe') {
      node.iframeSrc = absUrl(el.getAttribute('src') || '');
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
        flex: isFlex ? { align: cs.alignItems, col: cs.flexDirection.indexOf('column') === 0, cw: rect.width - padL - padR, ch: rect.height - padT - padB } : null,
      };
      const kids = [];
      if (tag === 'input' || tag === 'textarea') {
        node.children = [];
        emitInputText(el, cs, rect, node, cpc);
      } else {
        await children(el, cpc, kids);
        orderKids(kids, isFlex, /reverse$/.test(cs.flexDirection));
        node.children = kids;
      }
      if (isFlex && node.children.length) node.autoLayout = buildAutoLayout(node, cs);
      else if (display === 'grid' || display === 'inline-grid') {
        node.grid = { columns: cs.gridTemplateColumns, rows: cs.gridTemplateRows, rowGap: px(cs.rowGap), columnGap: px(cs.columnGap) };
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
    video: 'Video', canvas: 'Canvas', iframe: 'Embed', figure: 'Figure', p: 'Paragraph',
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
    !n.cornerRadii && !n.link && !n.interactive && !n.component && !n.hover && !n.rotation && !n.transform && !n.blendMode;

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
      elMap: new Map(), // element -> { node, texts[] }，供 hover 與命名整理使用
      warnings: [],
      truncated: false,
      stats: { layers: 0, text: 0, images: 0, svgs: 0, effects: 0, boundColors: 0, boundNumbers: 0, skipped: 0, links: 0, interactive: 0, hover: 0, hoverChanges: 0, collapsed: 0 },
    };
  }

  // Bounded viewport sweep: no clicks, no forced visibility changes.
  async function preparePage() {
    const start = Date.now(), deadline = start + 18000;
    const height = () => Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0);
    const scroll = y => window.scrollTo({left: 0, top: y, behavior: 'instant'});
    let steps = 0, reached = false;
    scroll(0);
    await sleep(180);
    while (steps < 60 && Date.now() < deadline) {
      const before = height(), y = window.scrollY;
      if (y + window.innerHeight >= before - 3) {
        await sleep(550);
        if (height() <= before + 3) { reached = true; break; }
      }
      scroll(y + Math.max(100, Math.floor(window.innerHeight * .7)));
      steps++;
      await sleep(230);
    }
    const pending = Array.from(document.images).filter(i => !i.complete);
    await Promise.race([Promise.allSettled(pending.map(i => i.decode())), sleep(2200)]);
    if (document.fonts) await Promise.race([document.fonts.ready, sleep(1600)]);
    scroll(0);
    await sleep(700);
    // Wait for bounded layout/DOM quiet period (not a guarantee for dynamic sites).
    let last = '', stable = 0;
    for (let i=0;i<8;i++) {
      const sig = height() + ':' + document.getElementsByTagName('*').length;
      stable = sig === last ? stable+1 : 0; last=sig;
      if(stable>=2) break;
      await sleep(180);
    }
    if(!reached) S.warnings.push('頁面預載達到滾動上限，可能仍有未載入內容');
    if(stable<2) S.warnings.push('頁面高度／節點數尚未穩定');
    S.preparation = {steps, reachedBottom: reached, stable:stable>=2, pendingImages: Array.from(document.images).filter(i=>!i.complete||!i.naturalWidth).length};
  }

  async function embedAssets(root) {
    const refs = new Map();
    function walk(n) {
      for(const f of n.fills||[]) if(f.type==='IMAGE'&&f.url) {
        if(!refs.has(f.url)) refs.set(f.url,[]); refs.get(f.url).push(f);
      }
      if(n.image?.src) { const u=n.image.src; if(!refs.has(u)) refs.set(u,[]); refs.get(u).push(n.image); }
      for(const c of n.children||[]) walk(c);
    }
    walk(root);
    let total=0, embedded=0, failed=0;
    const deadline=Date.now()+20000;
    for(const [url, targets] of refs) {
      if(/^data:image\/(png|jpeg|gif|svg\+xml);/i.test(url)) continue;
      if(Date.now()>deadline || total>18000000) { failed++; continue; }
      try {
        const ctrl=new AbortController(); const timer=setTimeout(()=>ctrl.abort(),3500);
        let blob;
        try { const r=await fetch(url,{signal:ctrl.signal,credentials:'omit'}); if(!r.ok) throw Error('HTTP '+r.status); blob=await r.blob(); } finally {clearTimeout(timer);}
        if(blob.size>8000000) throw Error('asset exceeds 8 MB');
        if(!/^image\//i.test(blob.type)) throw Error('not an image');
        if(!/image\/(png|jpeg|gif|svg\+xml)$/i.test(blob.type)) {
          const bitmap=await createImageBitmap(blob); try { const c=document.createElement('canvas'); const scale=Math.min(1,4096/Math.max(bitmap.width,bitmap.height)); c.width=Math.max(1,Math.round(bitmap.width*scale)); c.height=Math.max(1,Math.round(bitmap.height*scale)); c.getContext('2d').drawImage(bitmap,0,0,c.width,c.height); blob=await new Promise(r=>c.toBlob(r,'image/png')); } finally {bitmap.close();}
        }
        if(!blob || blob.size>8000000) throw Error('converted asset exceeds limit');
        const data=await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result);r.onerror=reject;r.readAsDataURL(blob);});
        if(total+data.length>18000000) throw Error('asset budget');
        for(const f of targets) { if('url' in f) f.url=data; else f.src=data; }
        total+=data.length; embedded++;
      } catch(e) { failed++; S.warnings.push('圖片內嵌失敗（保留原網址供 Figma 重試）：'+url.slice(0,180)+' / '+String(e.message||e)); }
    }
    if(failed) S.warnings.push('圖片未內嵌 '+failed+' 個（含時間／大小上限）；Figma 仍會嘗試原網址');
    S.assets={unique:refs.size,embedded,failed,bytes:total};
  }

  async function runCapture() {
    const t0 = performance.now();
    report('prepare');
    await preparePage();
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
    const polish = S.options.polish !== false;
    let compStats = { definitions: 0, instances: 0 };
    if (polish) {
      report('hover');
      try { await captureHover(); } catch (e) { S.warnings.push('hover: ' + (e && e.message ? e.message : e)); }
      const root2 = simplify(rootNode); // 根節點有填色，不會被合併
      renameAll(root2, true);
      compStats = markComponents(root2);
    }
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
    if (S.truncated) S.warnings.push(`節點數超過 ${MAX_NODES}，其餘內容已省略`);

    const result = {
      meta: {
        generator: 'Web2Figma Pro',
        version: VERSION,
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
        durationMs: Math.round(performance.now() - t0),
      },
      variables,
      fonts,
      tree: rootNode,
    };
    return result;
  }

  async function capture(userOptions) {
    if(S) throw new Error("Capture already running");
    const original = {x:window.scrollX,y:window.scrollY};
    S = newState(Object.assign({ variables: true, effects: true, device: 'current' }, userOptions || {}));
    try {
      return await runCapture();
    } finally {
      if (S.probe && S.probe.parentNode) S.probe.remove();
      S = null;
      window.scrollTo({left:original.x,top:original.y,behavior:"instant"});
    }
  }

  const api = { version: VERSION, capture };
  if (window.__W2F_TEST__) {
    api._test = { splitTop, parseGradient, parseShadows, parseColor, parseStops, fillStopPositions, sideAngle, classify };
  }
  window.__W2F_PRO__ = api;
})();
