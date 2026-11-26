/* Rancher Log Beautifier — content script
 * Rancher (v2.6+) log paneli: .logs-container … .line > span.time + span.msg
 * .msg içeriğini Vue innerHTML ile yazar; biz sadece o span'in içini değiştiriyoruz.
 * Vue içeriği tekrar yazarsa MutationObserver yakalar ve yeniden işleriz.
 */
(() => {
  'use strict';
  if (window.__rlbLoaded) return;
  window.__rlbLoaded = true;

  const MSG_SELECTOR = '.logs-container .line > .msg';
  const DEFAULTS = { enabled: true, showFields: true, minLevel: 'all', hiddenKeys: [] };
  let settings = { ...DEFAULTS };
  let ready = false;

  const originals = new WeakMap();      // .msg element -> Rancher'ın orijinal innerHTML'i
  const parseCache = new Map();         // ham metin -> parse sonucu
  const expanded = new Set();           // açık JSON / stack trace anahtarları
  const html = document.documentElement;

  // ---------- yardımcılar ----------
  function h(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }
  function boundedAdd(set, key, max = 500) {
    set.add(key);
    if (set.size > max) set.delete(set.values().next().value);
  }
  function cacheSet(key, val) {
    parseCache.set(key, val);
    if (parseCache.size > 4000) parseCache.delete(parseCache.keys().next().value);
  }

  // 2^53 üstü tam sayılar hassasiyet kaybetmesin (ör. 64-bit ID'ler)
  class RawNum { constructor(s) { this.s = s; } toString() { return this.s; } }
  function safeParse(s) {
    return JSON.parse(s, function (k, v, ctx) {
      if (typeof v === 'number' && ctx && typeof ctx.source === 'string' && !Number.isSafeInteger(v) && /^-?\d+$/.test(ctx.source)) {
        return new RawNum(ctx.source);
      }
      return v;
    });
  }
  const isObj = v => v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof RawNum);

  function getPath(obj, path) {
    if (Object.prototype.hasOwnProperty.call(obj, path)) return { found: true, value: obj[path], top: path };
    const parts = path.split('.');
    if (parts.length < 2) return { found: false };
    let cur = obj;
    for (const p of parts) {
      if (!isObj(cur) || !Object.prototype.hasOwnProperty.call(cur, p)) return { found: false };
      cur = cur[p];
    }
    return { found: true, value: cur, top: parts[0], nested: true };
  }
  function pick(obj, keys, test) {
    for (const k of keys) {
      const r = getPath(obj, k);
      if (r.found && r.value != null && r.value !== '' && (!test || test(r.value))) return { key: k, ...r };
    }
    return null;
  }

  function normLevel(v) {
    if (v instanceof RawNum) return null;
    if (typeof v === 'number') {
      if (v >= 10) return v >= 60 ? 'fatal' : v >= 50 ? 'error' : v >= 40 ? 'warn' : v >= 30 ? 'info' : v >= 20 ? 'debug' : 'trace';
      return v <= 2 ? 'fatal' : v === 3 ? 'error' : v === 4 ? 'warn' : v <= 6 ? 'info' : 'debug'; // syslog
    }
    const s = String(v).trim().toUpperCase();
    if (/^(FATAL|CRIT|CRITICAL|PANIC|EMERG|EMERGENCY|ALERT|F)$/.test(s)) return 'fatal';
    if (/^(ERROR|ERR|SEVERE|E)$/.test(s)) return 'error';
    if (/^(WARN|WARNING|W)$/.test(s)) return 'warn';
    if (/^(INFO|INFORMATION|NOTICE|I)$/.test(s)) return 'info';
    if (/^(DEBUG|DBG|FINE|D)$/.test(s)) return 'debug';
    if (/^(TRACE|VERBOSE|FINER|FINEST|T)$/.test(s)) return 'trace';
    return null;
  }

  function parseTime(v) {
    if (v instanceof RawNum) v = Number(v.s);
    let d;
    if (typeof v === 'number') d = new Date(v > 1e14 ? v / 1e6 : v > 1e11 ? v : v * 1000);
    else if (typeof v === 'string') d = /^\d+(\.\d+)?$/.test(v) ? parseTime(Number(v)) : new Date(v);
    return d && !isNaN(d) ? d : null;
  }
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  function fmtTime(d) {
    const now = new Date();
    const t = pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) + '.' + pad(d.getMilliseconds(), 3);
    return d.toDateString() === now.toDateString() ? t : pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + t;
  }

  function valueText(v) {
    if (v instanceof RawNum) return v.s;
    if (v === null) return 'null';
    if (typeof v === 'object') return compactJson(v);
    return String(v);
  }
  function valueType(v) {
    if (v instanceof RawNum || typeof v === 'number') return 'num';
    if (typeof v === 'boolean') return 'bool';
    if (v === null) return 'null';
    if (typeof v === 'object') return 'obj';
    return 'str';
  }
  function compactJson(v) {
    if (v instanceof RawNum) return v.s;
    if (Array.isArray(v)) return '[' + v.map(compactJson).join(',') + ']';
    if (isObj(v)) return '{' + Object.keys(v).map(k => JSON.stringify(k) + ':' + compactJson(v[k])).join(',') + '}';
    return JSON.stringify(v);
  }
  function prettyJsonText(v, ind = '') {
    const ni = ind + '  ';
    if (Array.isArray(v)) return v.length ? '[\n' + v.map(x => ni + prettyJsonText(x, ni)).join(',\n') + '\n' + ind + ']' : '[]';
    if (isObj(v)) {
      const ks = Object.keys(v);
      return ks.length ? '{\n' + ks.map(k => ni + JSON.stringify(k) + ': ' + prettyJsonText(v[k], ni)).join(',\n') + '\n' + ind + '}' : '{}';
    }
    return compactJson(v);
  }

  // ---------- parse ----------
  const LEVEL_KEYS = ['level', 'severity', 'lvl', 'log.level', 'levelname', 'loglevel', 'log_level', '@l', 'Level'];
  const MSG_KEYS = ['message', 'msg', '@message', '@m', '@mt', 'log.message', 'Message', 'text', 'event'];
  const TIME_KEYS = ['@timestamp', 'timestamp', 'time', 'ts', '@t', 'datetime', 'date', 'asctime', 'Timestamp'];
  const LOGGER_KEYS = ['logger_name', 'logger', 'loggerName', 'log.logger', 'LoggerName', 'caller'];
  const THREAD_KEYS = ['thread_name', 'thread', 'threadName', 'process.thread.name'];
  const STACK_KEYS = ['stack_trace', 'stacktrace', 'stack', 'exception', 'exc_info', 'error.stack_trace', 'error.stack', 'err.stack', 'trace'];
  const NOISE_KEYS = new Set(['@version', 'level_value', '@x']);

  function parseLine(text) {
    if (parseCache.has(text)) return parseCache.get(text);
    let res = null;
    const t = text.trim();
    if (t) res = parseJsonLine(t) || parseLogfmt(t) || parsePlain(t);
    cacheSet(text, res);
    return res;
  }

  function parseJsonLine(t) {
    if (!t.endsWith('}')) return null;
    const i = t.indexOf('{');
    if (i < 0 || i > 200) return null;
    let obj;
    try { obj = safeParse(t.slice(i)); } catch { return null; }
    if (!isObj(obj)) return null;

    const used = new Set();
    const take = r => { if (r && !r.nested) used.add(r.top); return r; };
    const lv = take(pick(obj, LEVEL_KEYS, v => normLevel(v) != null));
    const msg = take(pick(obj, MSG_KEYS, v => typeof v === 'string'));
    const tm = take(pick(obj, TIME_KEYS, v => parseTime(v) != null));
    let lg = pick(obj, LOGGER_KEYS, v => typeof v === 'string');
    if (!lg && obj.levelname && typeof obj.name === 'string') lg = { key: 'name', top: 'name', value: obj.name };
    take(lg);
    const th = take(pick(obj, THREAD_KEYS, v => typeof v === 'string'));
    const st = take(pick(obj, STACK_KEYS, v => typeof v === 'string' && v.includes('\n')));

    const fields = [];
    for (const k of Object.keys(obj)) {
      if (used.has(k) || NOISE_KEYS.has(k)) continue;
      fields.push([k, obj[k]]);
    }
    if (th && !th.nested) fields.push([th.key, th.value]);
    return {
      kind: 'json',
      prefix: t.slice(0, i).trim(),
      obj,
      level: lv ? normLevel(lv.value) : null,
      message: msg ? msg.value : null,
      time: tm ? parseTime(tm.value) : null,
      logger: lg ? lg.value : null,
      stack: st ? st.value : null,
      fields,
    };
  }

  const LOGFMT_RE = /([\w][\w.\-\/@]*)=("(?:[^"\\]|\\.)*"|\S*)/g;
  function parseLogfmt(t) {
    if (t.indexOf('=') < 0) return null;
    const obj = {};
    let count = 0;
    for (const m of t.matchAll(LOGFMT_RE)) {
      let v = m[2];
      if (v.startsWith('"')) { try { v = JSON.parse(v); } catch { v = v.slice(1, -1); } }
      obj[m[1]] = v;
      count++;
    }
    if (count < 2 || t.replace(LOGFMT_RE, '').trim()) return null;
    if (!('level' in obj || 'lvl' in obj || 'msg' in obj || 'message' in obj)) return null;
    const r = parseJsonLine(JSON.stringify(obj));
    if (r) r.kind = 'logfmt';
    return r;
  }

  const PLAIN_LEVEL_RE = /(?:^|[\s\[|:(<])(TRACE|DEBUG|INFO|NOTICE|WARN(?:ING)?|ERROR|SEVERE|FATAL|CRITICAL|PANIC)(?=[\s\]|:)>]|$)/;
  function parsePlain(t) {
    let level = null, sub = null;
    const head = t.slice(0, 160);
    const m = head.match(PLAIN_LEVEL_RE);
    if (m) level = normLevel(m[1]);
    else {
      const k = head.match(/^([IWEF])\d{4} \d\d:\d\d:\d\d/); // klog
      if (k) level = normLevel(k[1]);
    }
    if (/^at\s+\S+\(.*\)$|^\.\.\. \d+ (more|common frames omitted)|^File ".*", line \d+/.test(t)) sub = 'frame';
    else if (/^Caused by:|^Traceback \(most recent call last\)|^([\w$]+\.)+[\w$]*(Exception|Error|Throwable)(:|$)/.test(t)) { sub = 'exc'; level = level || 'error'; }
    return { kind: 'plain', level, sub, levelToken: m ? m[1] : null };
  }

  // ---------- render ----------
  function render(p, rawText, originalHtml, terms) {
    const root = h('div', 'rlb-root');
    if (p.level) root.dataset.lv = p.level;
    if (p.kind === 'plain') {
      root.classList.add('rlb-plain');
      if (p.sub) root.classList.add('rlb-' + p.sub);
      root.innerHTML = originalHtml; // Rancher'ın zaten sanitize ettiği HTML (ANSI renkleri ve arama vurguları korunur)
      if (p.levelToken) markFirst(root, p.levelToken, 'rlb-lvl-token');
      return root;
    }

    root.classList.add('rlb-struct');
    const key = rawText;
    const caret = h('button', 'rlb-caret', expanded.has(key) ? '▾' : '▸');
    caret.dataset.rlbAction = 'toggle-json';
    caret.title = 'JSON göster / gizle';
    root.appendChild(caret);

    if (p.time) {
      const tm = h('span', 'rlb-time', fmtTime(p.time));
      tm.title = p.time.toISOString();
      root.appendChild(tm);
      root.classList.add('rlb-has-time');
    }
    root.appendChild(h('span', 'rlb-lvl', p.level ? p.level.toUpperCase() : '·'));
    const lg = h('span', 'rlb-logger', p.logger ? shortLogger(p.logger) : '');
    if (p.logger) lg.title = p.logger;
    root.appendChild(lg);

    const msg = h('span', 'rlb-text');
    if (p.prefix) msg.appendChild(h('span', 'rlb-prefix', p.prefix + ' '));
    msg.appendChild(document.createTextNode(p.message != null ? p.message : (p.fields.length ? '' : rawText)));
    root.appendChild(msg);

    const visible = p.fields.filter(([k]) => !settings.hiddenKeys.includes(k));
    if (visible.length) {
      const fl = h('div', 'rlb-fields');
      for (const [k, v] of visible) {
        const f = h('span', 'rlb-field');
        f.dataset.key = k;
        f.title = k + '\nAlt+Tık: bu alanı gizle · ⌘/Ctrl+Tık: bu değere göre filtrele';
        f.appendChild(h('span', 'rlb-k', k));
        f.appendChild(h('span', 'rlb-eq', '='));
        f.appendChild(h('span', 'rlb-v rlb-' + valueType(v), valueText(v)));
        fl.appendChild(f);
      }
      root.appendChild(fl);
    }

    if (p.stack) root.appendChild(renderStack(p.stack, key));

    if (expanded.has(key)) {
      const box = h('div', 'rlb-json');
      const copy = h('button', 'rlb-mini rlb-copy', 'Kopyala');
      copy.dataset.rlbAction = 'copy-json';
      box.appendChild(copy);
      const pre = h('pre', 'rlb-pre');
      jsonToDom(p.obj, pre, '');
      box.appendChild(pre);
      root.appendChild(box);
    }
    if (terms.length) highlightTerms(root, terms);
    return root;
  }

  function shortLogger(name) {
    const s = String(name);
    if (/[\/\\]/.test(s) || s.includes(':')) return s; // caller: file.go:42
    const parts = s.split('.');
    return parts[parts.length - 1] || s;
  }

  const FRAMEWORK_RE = /^\s*at\s+(java\.|javax\.|jakarta\.|jdk\.|sun\.|com\.sun\.|org\.springframework\.|org\.apache\.|io\.netty\.|reactor\.|kotlin\.|kotlinx\.|com\.fasterxml\.|org\.hibernate\.|io\.micrometer\.|ch\.qos\.|brave\.|feign\.|io\.grpc\.|org\.postgresql\.|com\.zaxxer\.|net\.bytebuddy\.|io\.undertow\.|org\.eclipse\.|io\.opentelemetry\.|okhttp3\.|com\.mysql\.|io\.github\.resilience4j\.|org\.junit\.|io\.lettuce\.|io\.vertx\.|lombok\.|\$Proxy|\w+\$\$)/;
  function renderStack(stack, key) {
    const lines = String(stack).replace(/\r/g, '').split('\n').filter(l => l.trim());
    const sk = 'st:' + key;
    const open = expanded.has(sk);
    const LIMIT = 8;
    const box = h('div', 'rlb-stack');
    const shown = open ? lines : lines.slice(0, LIMIT);
    for (const l of shown) {
      let cls = 'rlb-st-line';
      if (/^\s*at\s/.test(l)) cls += FRAMEWORK_RE.test(l) ? ' rlb-st-fw' : ' rlb-st-app';
      else if (/^\s*\.\.\.\s\d+/.test(l)) cls += ' rlb-st-fw';
      else cls += ' rlb-st-exc';
      box.appendChild(h('div', cls, l.replace(/^\t/, '    ')));
    }
    if (lines.length > LIMIT) {
      const b = h('button', 'rlb-mini', open ? 'Daralt' : '+' + (lines.length - LIMIT) + ' satır daha');
      b.dataset.rlbAction = 'toggle-stack';
      box.appendChild(b);
    }
    return box;
  }

  function jsonToDom(v, parent, ind) {
    const add = (cls, txt) => parent.appendChild(h('span', cls, txt));
    const ni = ind + '  ';
    if (Array.isArray(v)) {
      if (!v.length) return add('rlb-j-p', '[]');
      add('rlb-j-p', '[\n');
      v.forEach((x, i) => { parent.appendChild(document.createTextNode(ni)); jsonToDom(x, parent, ni); add('rlb-j-p', (i < v.length - 1 ? ',' : '') + '\n'); });
      return add('rlb-j-p', ind + ']');
    }
    if (isObj(v)) {
      const ks = Object.keys(v);
      if (!ks.length) return add('rlb-j-p', '{}');
      add('rlb-j-p', '{\n');
      ks.forEach((k, i) => {
        parent.appendChild(document.createTextNode(ni));
        add('rlb-j-k', JSON.stringify(k));
        add('rlb-j-p', ': ');
        jsonToDom(v[k], parent, ni);
        add('rlb-j-p', (i < ks.length - 1 ? ',' : '') + '\n');
      });
      return add('rlb-j-p', ind + '}');
    }
    const t = valueType(v);
    add('rlb-j-' + t, t === 'str' ? JSON.stringify(v) : valueText(v));
  }

  function textNodes(root) {
    const out = [];
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (w.nextNode()) out.push(w.currentNode);
    return out;
  }
  function wrapRange(node, start, len, cls) {
    const mid = node.splitText(start);
    mid.splitText(len);
    const span = h('span', cls);
    mid.parentNode.replaceChild(span, mid);
    span.appendChild(mid);
  }
  function markFirst(root, token, cls) {
    for (const n of textNodes(root)) {
      const i = n.nodeValue.indexOf(token);
      if (i >= 0) { wrapRange(n, i, token.length, cls); return; }
    }
  }
  function highlightTerms(root, terms) {
    const re = new RegExp(terms.map(t => t.replace(/[.*+?^$\{}()|[\]\\]/g, '\\$&')).join('|'), 'gi');
    for (const n of textNodes(root)) {
      if (n.parentNode.closest('.rlb-caret, .rlb-mini')) continue;
      const matches = [...n.nodeValue.matchAll(re)];
      for (let j = matches.length - 1; j >= 0; j--) {
        if (matches[j][0].length) wrapRange(n, matches[j].index, matches[j][0].length, 'rlb-hl');
      }
    }
  }

  // ---------- işleme ----------
  function isOurs(el) {
    return el.childNodes.length === 1 && el.firstChild.classList && el.firstChild.classList.contains('rlb-root');
  }
  function processMsg(el, force) {
    if (!el.isConnected) return;
    if (isOurs(el)) {
      if (!force) return;
      el.innerHTML = originals.get(el) || '';
    }
    const original = el.innerHTML;
    const text = el.textContent;
    const p = parseLine(text);
    if (!p) return;
    const terms = [...new Set([...el.querySelectorAll('.highlight')].map(n => n.textContent.toLowerCase()).filter(Boolean))];
    originals.set(el, original);
    el.replaceChildren(render(p, text, original, terms));
    el.__rlbText = text;
  }
  function restoreAll() {
    for (const el of document.querySelectorAll(MSG_SELECTOR)) {
      if (isOurs(el) && originals.has(el)) el.innerHTML = originals.get(el);
    }
  }
  function rerenderAll() {
    for (const el of document.querySelectorAll(MSG_SELECTOR)) {
      if (isOurs(el)) processMsg(el, true);
    }
  }

  // ---------- kuyruk + scroll takibi ----------
  const pending = new Set();
  let scheduled = false;
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(flush);
  }
  function scrollerOf(el) {
    let n = el.parentElement;
    while (n && n !== document.body) {
      if (n.scrollHeight > n.clientHeight + 1) {
        const oy = getComputedStyle(n).overflowY;
        if (oy === 'auto' || oy === 'scroll') return n;
      }
      if (n.classList.contains('logs-container')) return n;
      n = n.parentElement;
    }
    return null;
  }
  const atBottom = sc => sc.scrollHeight - sc.scrollTop - sc.clientHeight < 40;

  function flush() {
    scheduled = false;
    if (!ready) return;
    ensureUi();
    if (!settings.enabled) { pending.clear(); return; }
    const els = [...pending].filter(el => el.isConnected && el.matches(MSG_SELECTOR) && !isOurs(el));
    pending.clear();
    if (!els.length) return;
    const scrollers = new Map();
    for (const el of els) {
      const sc = scrollerOf(el);
      if (sc && !scrollers.has(sc)) scrollers.set(sc, atBottom(sc));
    }
    for (const el of els) {
      try { processMsg(el); } catch (e) { console.warn('[rancher-log-beautifier]', e); }
    }
    // Follow modundaysa (en alttaysa) yükseklik değişince yine en alta yapış
    const stick = [...scrollers].filter(([, b]) => b).map(([sc]) => sc);
    if (stick.length) {
      const toBottom = () => stick.forEach(sc => { sc.scrollTop = sc.scrollHeight; });
      toBottom();
      requestAnimationFrame(() => { toBottom(); requestAnimationFrame(toBottom); });
    }
  }

  function queueAll() {
    for (const el of document.querySelectorAll(MSG_SELECTOR)) pending.add(el);
    schedule();
  }

  const logsContainers = document.getElementsByClassName('logs-container');
  const mo = new MutationObserver(records => {
    if (!logsContainers.length) return;
    let touched = false;
    for (const r of records) {
      const t = r.target;
      if (t.nodeType !== 1) continue;
      if (t.classList.contains('msg')) { pending.add(t); touched = true; continue; }
      if (t.closest('.rlb-root, .rlb-toolbar')) continue;
      for (const n of r.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.classList.contains('msg')) pending.add(n);
        else for (const m of n.querySelectorAll('.line > .msg')) pending.add(m);
        touched = true;
      }
      if (r.removedNodes.length) touched = true;
    }
    if (touched) schedule();
  });

  // ---------- toolbar ----------
  function updateHtmlAttrs() {
    html.toggleAttribute('data-rlb-on', !!settings.enabled);
    html.toggleAttribute('data-rlb-nofields', !settings.showFields);
    html.setAttribute('data-rlb-min', settings.minLevel);
  }
  function detectTheme(container) {
    let n = container, bg = '';
    while (n && n !== html) {
      bg = getComputedStyle(n).backgroundColor;
      if (bg && bg !== 'transparent' && !/^rgba\(.*,\s*0\)$/.test(bg)) break;
      n = n.parentElement;
    }
    const m = (bg || '').match(/\d+(\.\d+)?/g);
    if (!m) return;
    const [r, g, b] = m.map(Number);
    html.setAttribute('data-rlb-theme', (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.5 ? 'dark' : 'light');
  }
  function buildToolbar() {
    const bar = h('div', 'rlb-toolbar');
    const pretty = h('button', 'rlb-btn', '✨ Pretty');
    pretty.dataset.rlbAction = 'toggle-enabled';
    pretty.title = 'Okunaklı görünümü aç/kapat';
    const fields = h('button', 'rlb-btn', 'Alanlar');
    fields.dataset.rlbAction = 'toggle-fields';
    fields.title = 'Ek alan satırını göster/gizle';
    const sel = h('select', 'rlb-select');
    sel.dataset.rlbAction = 'min-level';
    sel.title = 'Seçilen seviyenin altındaki satırlar soluk ve tek satır gösterilir';
    for (const [v, l] of [['all', 'Seviye: Tümü'], ['debug', 'DEBUG+'], ['info', 'INFO+'], ['warn', 'WARN+'], ['error', 'ERROR+']]) {
      const o = h('option', null, l); o.value = v; sel.appendChild(o);
    }
    const unhide = h('button', 'rlb-btn rlb-unhide', '');
    unhide.dataset.rlbAction = 'unhide';
    bar.append(pretty, fields, sel, unhide);
    return bar;
  }
  function syncToolbar(bar) {
    const q = a => bar.querySelector('[data-rlb-action="' + a + '"]');
    q('toggle-enabled').setAttribute('aria-pressed', String(settings.enabled));
    q('toggle-fields').setAttribute('aria-pressed', String(settings.showFields));
    q('toggle-fields').disabled = !settings.enabled;
    q('min-level').value = settings.minLevel;
    q('min-level').disabled = !settings.enabled;
    const u = q('unhide');
    u.hidden = !settings.hiddenKeys.length;
    u.textContent = 'Gizli: ' + settings.hiddenKeys.length + ' ✕';
    u.title = 'Gizlenen alanları geri getir: ' + settings.hiddenKeys.join(', ');
  }
  function windowOf(container) {
    let n = container;
    for (let i = 0; i < 8 && n; i++, n = n.parentElement) {
      if (n.querySelector('input[type="search"]')) return n;
    }
    return null;
  }
  function ensureUi() {
    for (const c of logsContainers) {
      detectTheme(c);
      const win = windowOf(c);
      let bar = (win || c).querySelector('.rlb-toolbar');
      if (!bar) {
        bar = buildToolbar();
        const search = win && win.querySelector('input[type="search"]');
        if (search && search.parentElement && search.parentElement.parentElement) {
          search.parentElement.parentElement.insertBefore(bar, search.parentElement);
        } else {
          bar.classList.add('rlb-floating');
          c.prepend(bar);
        }
      }
      syncToolbar(bar);
    }
  }

  // ---------- olaylar ----------
  function save(patch) {
    settings = { ...settings, ...patch };
    updateHtmlAttrs();
    try { chrome.storage.local.set({ rlbSettings: settings }); } catch { /* extension context gone */ }
    for (const b of document.querySelectorAll('.rlb-toolbar')) syncToolbar(b);
  }
  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    const ta = h('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
    return Promise.resolve();
  }
  function setRancherSearch(fromEl, value) {
    const c = fromEl.closest('.logs-container');
    const win = c && windowOf(c);
    const input = win && win.querySelector('input[type="search"]');
    if (!input) return;
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  document.addEventListener('click', ev => {
    const t = ev.target;
    if (!(t instanceof Element)) return;
    const act = t.closest('[data-rlb-action]');
    const field = t.closest('.rlb-field');
    if (field && !act && (ev.altKey || ev.metaKey || ev.ctrlKey)) {
      ev.preventDefault(); ev.stopPropagation();
      if (ev.altKey) {
        save({ hiddenKeys: [...new Set([...settings.hiddenKeys, field.dataset.key])] });
        rerenderAll();
      } else {
        setRancherSearch(field, field.querySelector('.rlb-v').textContent);
      }
      return;
    }
    if (!act || act.tagName === 'SELECT') return;
    const a = act.dataset.rlbAction;
    const msgEl = act.closest('.msg');
    ev.stopPropagation();
    if (a === 'toggle-enabled') {
      save({ enabled: !settings.enabled });
      if (settings.enabled) queueAll(); else restoreAll();
    } else if (a === 'toggle-fields') {
      save({ showFields: !settings.showFields });
    } else if (a === 'unhide') {
      save({ hiddenKeys: [] });
      rerenderAll();
    } else if ((a === 'toggle-json' || a === 'toggle-stack') && msgEl && msgEl.__rlbText != null) {
      const k = (a === 'toggle-stack' ? 'st:' : '') + msgEl.__rlbText;
      if (expanded.has(k)) expanded.delete(k); else boundedAdd(expanded, k);
      processMsg(msgEl, true);
    } else if (a === 'copy-json' && msgEl) {
      const p = parseLine(msgEl.__rlbText || '');
      if (p && p.obj) copyText(prettyJsonText(p.obj)).then(() => { act.textContent = 'Kopyalandı ✓'; setTimeout(() => { act.textContent = 'Kopyala'; }, 1200); });
    }
  }, true);

  document.addEventListener('change', ev => {
    const t = ev.target;
    if (t instanceof HTMLSelectElement && t.dataset.rlbAction === 'min-level') save({ minLevel: t.value });
  }, true);

  // ---------- başlat ----------
  function start(stored) {
    settings = { ...DEFAULTS, ...(stored || {}) };
    ready = true;
    updateHtmlAttrs();
    mo.observe(document.body, { childList: true, subtree: true });
    queueAll();
  }
  try {
    chrome.storage.local.get('rlbSettings', r => start(r && r.rlbSettings));
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.rlbSettings) return;
      const prev = settings;
      settings = { ...DEFAULTS, ...changes.rlbSettings.newValue };
      updateHtmlAttrs();
      for (const b of document.querySelectorAll('.rlb-toolbar')) syncToolbar(b);
      if (prev.enabled !== settings.enabled) { if (settings.enabled) queueAll(); else restoreAll(); }
      else if (String(prev.hiddenKeys) !== String(settings.hiddenKeys)) rerenderAll();
    });
  } catch {
    start(null);
  }
})();
