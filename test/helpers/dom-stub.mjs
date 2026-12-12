// A minimal DOM for running the dashboard page's script in node:vm. Only as capable as the dashboard tests
// need: an HTML parser for the markup the page writes, simple selectors, events with bubbling, focus, and fakes
// for timers, storage, fetch and EventSource. Not a browser: no layout, no CSS, no script execution in markup.
import vm from "node:vm";

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const RAW = new Set(["script", "style", "textarea", "title"]);
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) =>
  e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENT[e.toLowerCase()] ?? m);
const escText = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escAttr = (s) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const kebab = (s) => s.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());

class Node {
  constructor(doc) { this.ownerDocument = doc; this.parentNode = null; this.childNodes = []; this._ls = {}; }
  get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes.at(-1) ?? null; }
  get nextSibling() { const p = this.parentNode; return p ? p.childNodes[p.childNodes.indexOf(this) + 1] ?? null : null; }
  get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n === this.ownerDocument; }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(""); }
  set textContent(v) { this.replaceChildren(); if (v !== "" && v != null) this.appendChild(this.ownerDocument.createTextNode(String(v))); }
  appendChild(n) { return this.insertBefore(n, null); }
  insertBefore(n, ref) {
    if (n.nodeType === 11) { for (const c of [...n.childNodes]) this.insertBefore(c, ref); return n; }
    if (n.parentNode) n.parentNode.removeChild(n);
    const i = ref ? this.childNodes.indexOf(ref) : -1;
    if (i < 0) this.childNodes.push(n); else this.childNodes.splice(i, 0, n);
    n.parentNode = this;
    return n;
  }
  removeChild(n) {
    const i = this.childNodes.indexOf(n);
    if (i >= 0) this.childNodes.splice(i, 1);
    n.parentNode = null;
    const doc = this.ownerDocument;
    // A removed or moved node loses focus, as in a browser.
    if (doc && doc.activeElement && (doc.activeElement === n || n.contains?.(doc.activeElement))) doc._blurred(n);
    return n;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  replaceChildren(...ns) { for (const c of [...this.childNodes]) this.removeChild(c); for (const n of ns) this.appendChild(n); }
  contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  addEventListener(t, f) { (this._ls[t] ??= []).push(f); }
  removeEventListener(t, f) { this._ls[t] = (this._ls[t] ?? []).filter((x) => x !== f); }
  dispatchEvent(ev) {
    if (!ev.target) ev.target = this;
    const path = [];
    for (let n = this; n; n = n.parentNode) path.push(n);
    if (this.ownerDocument && path.at(-1) === this.ownerDocument) path.push(this.ownerDocument.defaultView);
    for (const n of ev.bubbles === false ? [this] : path) {
      if (!n) continue;
      ev.currentTarget = n;
      for (const f of [...(n._ls?.[ev.type] ?? [])]) f.call(n, ev);
      if (ev._stop) break;
    }
    return !ev.defaultPrevented;
  }
}

class Text extends Node {
  constructor(doc, s) { super(doc); this.nodeType = 3; this.nodeName = "#text"; this.data = s; }
  get nodeValue() { return this.data; }
  set nodeValue(v) { this.data = String(v); }
  get textContent() { return this.data; }
  set textContent(v) { this.data = String(v); }
}

class Fragment extends Node {
  constructor(doc) { super(doc); this.nodeType = 11; this.nodeName = "#document-fragment"; }
  get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
}

class ClassList {
  constructor(el) { this.el = el; }
  _get() { return (this.el.getAttribute("class") ?? "").split(/\s+/).filter(Boolean); }
  _set(a) { this.el.setAttribute("class", a.join(" ")); }
  contains(c) { return this._get().includes(c); }
  add(...cs) { const a = this._get(); for (const c of cs) if (!a.includes(c)) a.push(c); this._set(a); }
  remove(...cs) { this._set(this._get().filter((c) => !cs.includes(c))); }
  toggle(c, force) { const on = force === undefined ? !this.contains(c) : !!force; if (on) this.add(c); else this.remove(c); return on; }
  get length() { return this._get().length; }
  get value() { return this._get().join(" "); }
}

class Element extends Node {
  constructor(doc, tag, ns) {
    super(doc);
    this.nodeType = 1;
    this.localName = tag.toLowerCase();
    this.tagName = this.nodeName = ns && ns.includes("svg") ? this.localName : this.localName.toUpperCase();
    this.namespaceURI = ns ?? "http://www.w3.org/1999/xhtml";
    this._attrs = new Map();
    this.style = { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; } };
    this.classList = new ClassList(this);
    this.scrollTop = 0;
    this.offsetWidth = 0;
    this.clientWidth = 0;
    const el = this;
    this.dataset = new Proxy({}, {
      get: (_, k) => typeof k === "string" ? el.getAttribute("data-" + kebab(k)) ?? undefined : undefined,
      set: (_, k, v) => { el.setAttribute("data-" + kebab(k), String(v)); return true; },
      deleteProperty: (_, k) => { el.removeAttribute("data-" + kebab(k)); return true; },
      has: (_, k) => el.hasAttribute("data-" + kebab(k)),
      ownKeys: () => [...el._attrs.keys()].filter((n) => n.startsWith("data-")).map((n) => camel(n.slice(5))),
      getOwnPropertyDescriptor: (_, k) => el.hasAttribute("data-" + kebab(k)) ? { enumerable: true, configurable: true, value: el.getAttribute("data-" + kebab(k)) } : undefined,
    });
    if (this.localName === "template") this.content = new Fragment(doc);
  }
  get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
  get firstElementChild() { return this.children[0] ?? null; }
  get nextElementSibling() { const p = this.parentNode; if (!p) return null; const s = p.childNodes.filter((c) => c.nodeType === 1); return s[s.indexOf(this) + 1] ?? null; }
  get previousElementSibling() { const p = this.parentNode; if (!p) return null; const s = p.childNodes.filter((c) => c.nodeType === 1); return s[s.indexOf(this) - 1] ?? null; }
  get attributes() { return [...this._attrs].map(([name, value]) => ({ name, value })); }
  getAttribute(n) { return this._attrs.has(n) ? this._attrs.get(n) : null; }
  setAttribute(n, v) { this._attrs.set(String(n).toLowerCase(), String(v)); }
  removeAttribute(n) { this._attrs.delete(n); }
  hasAttribute(n) { return this._attrs.has(n); }
  toggleAttribute(n, f) { const on = f === undefined ? !this.hasAttribute(n) : !!f; if (on) this.setAttribute(n, ""); else this.removeAttribute(n); return on; }
  get id() { return this.getAttribute("id") ?? ""; }
  set id(v) { this.setAttribute("id", v); }
  get className() { return this.getAttribute("class") ?? ""; }
  set className(v) { this.setAttribute("class", v); }
  get hidden() { return this.hasAttribute("hidden"); }
  set hidden(v) { this.toggleAttribute("hidden", !!v); }
  get disabled() { return this.hasAttribute("disabled"); }
  set disabled(v) { this.toggleAttribute("disabled", !!v); }
  get title() { return this.getAttribute("title") ?? ""; }
  set title(v) { this.setAttribute("title", v); }
  get placeholder() { return this.getAttribute("placeholder") ?? ""; }
  set placeholder(v) { this.setAttribute("placeholder", v); }
  get href() { return this.getAttribute("href") ?? ""; }
  // Form state lives on the element, apart from the attribute, as in a browser.
  get value() { return this._value ?? (this.localName === "textarea" ? this.textContent : this.getAttribute("value") ?? ""); }
  set value(v) { this._value = String(v); }
  get checked() { return this._checked ?? this.hasAttribute("checked"); }
  set checked(v) { this._checked = !!v; }
  get innerHTML() { return (this.content ?? this).childNodes.map(serialize).join(""); }
  set innerHTML(html) { const t = this.content ?? this; t.replaceChildren(); parseInto(t, String(html), this.ownerDocument); }
  get outerHTML() { return serialize(this); }
  matches(sel) { return matchesSel(this, sel); }
  closest(sel) { for (let n = this; n && n.nodeType === 1; n = n.parentNode) if (n.matches(sel)) return n; return null; }
  querySelectorAll(sel) { const out = []; walk(this.content ?? this, (n) => { if (n !== this && n.matches(sel)) out.push(n); }); return out; }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  focus() { if (this.isConnected) this.ownerDocument.activeElement = this; }
  blur() { if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body; }
  click() { this.dispatchEvent(new Event("click", { bubbles: true })); }
  getBoundingClientRect() { return { x: 0, y: 0, left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }; }
  getClientRects() { return []; }
  scrollTo() {}
  scrollIntoView() {}
}

function walk(n, f) { for (const c of n.childNodes) if (c.nodeType === 1) { f(c); walk(c, f); } }

function serialize(n) {
  if (n.nodeType === 3) return n.parentNode && RAW.has(n.parentNode.localName) ? n.data : escText(n.data);
  if (n.nodeType !== 1) return n.childNodes.map(serialize).join("");
  const a = n.attributes.map(({ name, value }) => ` ${name}="${escAttr(value)}"`).join("");
  if (VOID.has(n.localName)) return `<${n.localName}${a}>`;
  return `<${n.localName}${a}>${(n.content ?? n).childNodes.map(serialize).join("")}</${n.localName}>`;
}

/** Parses HTML into `parent`. Handles quoted and bare attributes, void and raw-text elements, comments, entities. */
function parseInto(parent, html, doc) {
  const stack = [parent];
  const top = () => { const t = stack.at(-1); return t.content ?? t; };
  let i = 0;
  while (i < html.length) {
    if (html.startsWith("<!--", i)) { const e = html.indexOf("-->", i); i = e < 0 ? html.length : e + 3; continue; }
    if (html[i] === "<" && html[i + 1] === "/") {
      const e = html.indexOf(">", i);
      const name = html.slice(i + 2, e).trim().toLowerCase();
      for (let k = stack.length - 1; k > 0; k--) if (stack[k].localName === name) { stack.length = k; break; }
      i = e + 1;
      continue;
    }
    if (html[i] === "<" && /[a-zA-Z!]/.test(html[i + 1] ?? "")) {
      if (html[i + 1] === "!") { i = html.indexOf(">", i) + 1; continue; }
      const m = /^<([a-zA-Z][\w-]*)/.exec(html.slice(i));
      const name = m[1].toLowerCase();
      const inSvg = stack.some((s) => s.localName === "svg") || name === "svg";
      const el = doc.createElementNS(inSvg ? "http://www.w3.org/2000/svg" : null, name);
      i += m[0].length;
      const re = /\s*(?:(\/?>)|([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?)/y;
      let selfClose = false;
      for (;;) {
        re.lastIndex = i;
        const a = re.exec(html);
        if (!a) throw new Error(`dom-stub: cannot parse a tag near: ${html.slice(i, i + 60)}`);
        i = re.lastIndex;
        if (a[1]) { selfClose = a[1] === "/>"; break; }
        el.setAttribute(a[2], decode(a[3] ?? a[4] ?? a[5] ?? ""));
      }
      top().appendChild(el);
      if (RAW.has(name)) {
        const e = html.toLowerCase().indexOf(`</${name}`, i);
        const raw = html.slice(i, e < 0 ? html.length : e);
        if (raw) el.appendChild(doc.createTextNode(name === "textarea" || name === "title" ? decode(raw) : raw));
        i = e < 0 ? html.length : html.indexOf(">", e) + 1;
      } else if (!VOID.has(name) && !selfClose) stack.push(el);
      continue;
    }
    const e = html.indexOf("<", i + 1);
    const text = html.slice(i, e < 0 ? html.length : e);
    top().appendChild(doc.createTextNode(decode(text)));
    i = e < 0 ? html.length : e;
  }
}

// ---- selectors: compound selectors (tag, #id, .class, [attr], [attr="v"]), descendant combinators, commas ----
function parseCompound(s) {
  const parts = [];
  const re = /^(?:([a-zA-Z][\w-]*|\*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:([~^$*|]?=)(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\])/;
  let rest = s;
  while (rest) {
    const m = re.exec(rest);
    if (!m) throw new Error(`dom-stub: unsupported selector "${s}"`);
    if (m[1] && m[1] !== "*") parts.push((e) => e.localName === m[1].toLowerCase());
    if (m[2]) parts.push((e) => e.getAttribute("id") === m[2]);
    if (m[3]) parts.push((e) => e.classList.contains(m[3]));
    if (m[4]) {
      const v = m[6] ?? m[7] ?? m[8];
      parts.push((e) => {
        const a = e.getAttribute(m[4]);
        if (a === null) return false;
        if (m[5] === undefined) return true;
        if (m[5] === "=") return a === v;
        if (m[5] === "~=") return a.split(/\s+/).includes(v);
        if (m[5] === "^=") return a.startsWith(v);
        if (m[5] === "$=") return a.endsWith(v);
        if (m[5] === "*=") return a.includes(v);
        return a === v || a.startsWith(v + "-");
      });
    }
    rest = rest.slice(m[0].length);
  }
  return (e) => parts.every((p) => p(e));
}
const selCache = new Map();
function compile(sel) {
  if (selCache.has(sel)) return selCache.get(sel);
  const alts = sel.split(",").map((alt) => alt.trim().split(/\s+/).map(parseCompound));
  const f = (el) => alts.some((chain) => {
    if (!chain.at(-1)(el)) return false;
    let n = el.parentNode;
    for (let k = chain.length - 2; k >= 0; k--) {
      while (n && n.nodeType === 1 && !chain[k](n)) n = n.parentNode;
      if (!n || n.nodeType !== 1) return false;
      n = n.parentNode;
    }
    return true;
  });
  selCache.set(sel, f);
  return f;
}
const matchesSel = (el, sel) => compile(sel)(el);

class Event {
  constructor(type, o = {}) { this.type = type; this.bubbles = o.bubbles ?? false; this.defaultPrevented = false; Object.assign(this, o); }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this._stop = true; }
}

class Document extends Node {
  constructor() {
    super(null);
    this.ownerDocument = this;
    this.nodeType = 9;
    this.hidden = false;
    this.visibilityState = "visible";
    this.documentElement = this.createElement("html");
    this.head = this.createElement("head");
    this.body = this.createElement("body");
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.activeElement = this.body;
  }
  _blurred() { this.activeElement = this.body; }
  createElement(t) { return new Element(this, t); }
  createElementNS(ns, t) { return new Element(this, t, ns); }
  createTextNode(s) { return new Text(this, String(s)); }
  createDocumentFragment() { return new Fragment(this); }
  getElementById(id) { return this.documentElement.querySelector("#" + id); }
  querySelector(s) { return this.documentElement.matches(s) ? this.documentElement : this.documentElement.querySelector(s); }
  querySelectorAll(s) { return this.documentElement.querySelectorAll(s); }
}

/**
 * Runs the page's script against its body markup.
 * `html`: a page from render(). Options: `hash` (initial location hash, without #), `width` (window width),
 * `storage` (initial localStorage entries), `storageThrows` (localStorage access throws, as when it is blocked).
 * Returns { window, document, update(data), fail(message), sources, fetches, timers }:
 * `update` sends an SSE message with the data, `fail` a `failed` event (live pages only).
 */
export function loadPage(html, { hash = "", width = 1440, height = 900, storage = {}, storageThrows = false } = {}) {
  const body = /<body([^>]*)>([\s\S]*?)<script>/.exec(html);
  const script = /<script>([\s\S]*)<\/script>/.exec(html);
  if (!body || !script) throw new Error("dom-stub: no <body> markup or no <script> in the page");
  const document = new Document();
  const attrs = /class="([^"]*)"/.exec(body[1]);
  if (attrs) document.body.setAttribute("class", attrs[1]);
  parseInto(document.body, body[2], document);
  const sources = [];
  const fetches = [];
  const timers = [];
  const store = new Map(Object.entries(storage));
  const localStorage = {
    getItem(k) { if (storageThrows) throw new Error("blocked"); return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { if (storageThrows) throw new Error("blocked"); store.set(k, String(v)); },
    removeItem(k) { if (storageThrows) throw new Error("blocked"); store.delete(k); },
  };
  let h = hash ? "#" + hash : "";
  const window = {
    document,
    innerWidth: width,
    innerHeight: height,
    scrollY: 0,
    _ls: {},
    Event,
    addEventListener(t, f) { (window._ls[t] ??= []).push(f); },
    removeEventListener(t, f) { window._ls[t] = (window._ls[t] ?? []).filter((x) => x !== f); },
    dispatchEvent(ev) { ev.target ??= window; for (const f of [...(this._ls[ev.type] ?? [])]) f.call(window, ev); return !ev.defaultPrevented; },
    scrollTo() {},
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    matchMedia: (q) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
    requestAnimationFrame: (f) => { timers.push({ kind: "raf", f }); return timers.length; },
    cancelAnimationFrame() {},
    setTimeout: (f, ms) => { timers.push({ kind: "timeout", f, ms }); return timers.length; },
    clearTimeout() {},
    setInterval: (f, ms) => { timers.push({ kind: "interval", f, ms }); return timers.length; },
    clearInterval() {},
    performance: { now: () => Date.now() },
    navigator: { clipboard: { writeText: async () => {} } },
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    localStorage,
    fetch: (url, init) => {
      fetches.push({ url, init, body: init?.body ? JSON.parse(init.body) : null });
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, message: "started" }) });
    },
    EventSource: class {
      constructor(url) { this.url = url; this.readyState = 1; this._ls = {}; sources.push(this); }
      addEventListener(t, f) { (this._ls[t] ??= []).push(f); }
      close() { this.readyState = 2; }
      emit(type, data) { for (const f of this._ls[type] ?? []) f({ type, data }); }
    },
  };
  window.location = {
    get hash() { return h; },
    set hash(v) { const n = v ? (String(v).startsWith("#") ? String(v) : "#" + v) : ""; if (n === h) return; h = n; window.dispatchEvent(new Event("hashchange")); },
    href: "http://127.0.0.1/token/" + h,
  };
  window.window = window.self = window.globalThis = window;
  document.defaultView = window;
  const ctx = vm.createContext(window);
  vm.runInContext(script[1], ctx, { filename: "dashboard.html" });
  const live = () => { const s = sources.at(-1); if (!s) throw new Error("dom-stub: the page opened no EventSource"); return s; };
  return {
    window,
    document,
    sources,
    fetches,
    timers,
    store,
    update(data) { const s = live(); s.emit("open"); s.emit("message", JSON.stringify(data)); },
    fail(message) { live().emit("failed", message); },
    key(key, target = document.body) { const ev = new Event("keydown", { key, bubbles: true, target }); target.dispatchEvent(ev); return ev; },
  };
}
