import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const NODE_ELEMENT = 1;
const NODE_TEXT = 3;
const NODE_DOCUMENT = 9;
const NODE_DOCUMENT_FRAGMENT = 11;

export const Node = {
  ELEMENT_NODE: NODE_ELEMENT,
  TEXT_NODE: NODE_TEXT,
  DOCUMENT_NODE: NODE_DOCUMENT,
  DOCUMENT_FRAGMENT_NODE: NODE_DOCUMENT_FRAGMENT,
};

export const NodeFilter = {
  SHOW_ALL: 0xffffffff,
  SHOW_ELEMENT: 1,
  SHOW_TEXT: 4,
  FILTER_ACCEPT: 1,
  FILTER_REJECT: 2,
  FILTER_SKIP: 3,
};

function camelToKebab(str) {
  return str.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

function kebabToCamel(str) {
  return str.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

function parseSimpleSelector(selector) {
  const s = selector.trim();
  if (s.startsWith('#')) {
    return (el) => el.attributes.get('id') === s.slice(1);
  }
  if (s.startsWith('.')) {
    const cls = s.slice(1);
    return (el) => el.classList.contains(cls);
  }
  // tag[attr="val"] or [attr="val"] or [attr]
  const m = s.match(/^([a-zA-Z0-9_-]*)(?:\[([^\]=]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\])?$/);
  if (m) {
    const [, tag, attr, v1, v2, v3] = m;
    const val = v1 ?? v2 ?? v3;
    return (el) => {
      if (tag && el.tagName !== tag.toUpperCase()) return false;
      if (attr) {
        if (!el.hasAttribute(attr)) return false;
        if (val !== undefined && el.getAttribute(attr) !== val) return false;
      }
      return true;
    };
  }
  return () => false;
}

function matchesSelector(el, selector) {
  if (!el || el.nodeType !== NODE_ELEMENT) return false;
  return selector.split(',').some((part) => parseSimpleSelector(part)(el));
}

class MiniNode {
  constructor(nodeType, ownerDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
  }

  get parentElement() {
    return this.parentNode && this.parentNode.nodeType === NODE_ELEMENT ? this.parentNode : null;
  }

  appendChild(child) {
    if (child.nodeType === NODE_DOCUMENT_FRAGMENT) {
      const moved = [...child.childNodes];
      for (const n of moved) {
        child._detach(n);
        this._attach(n, this.childNodes.length);
      }
      this.ownerDocument._notifyMutation({ type: 'childList', target: this, addedNodes: moved });
      return child;
    }
    if (child.parentNode) {
      child.parentNode._detach(child);
    }
    this._attach(child, this.childNodes.length);
    this.ownerDocument._notifyMutation({ type: 'childList', target: this, addedNodes: [child] });
    return child;
  }

  _attach(child, index) {
    child.parentNode = this;
    this.childNodes.splice(index, 0, child);
  }

  _detach(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
  }

  replaceWith(...replacements) {
    const parent = this.parentNode;
    if (!parent) return;
    const idx = parent.childNodes.indexOf(this);
    if (idx === -1) return;

    const inserted = [];
    for (const rep of replacements) {
      if (typeof rep === 'string') {
        inserted.push(this.ownerDocument.createTextNode(rep));
      } else if (rep.nodeType === NODE_DOCUMENT_FRAGMENT) {
        const kids = [...rep.childNodes];
        for (const k of kids) {
          rep._detach(k);
          inserted.push(k);
        }
      } else {
        if (rep.parentNode) rep.parentNode._detach(rep);
        inserted.push(rep);
      }
    }

    this.parentNode = null;
    for (const n of inserted) {
      n.parentNode = parent;
    }
    parent.childNodes.splice(idx, 1, ...inserted);
    this.ownerDocument._notifyMutation({
      type: 'childList',
      target: parent,
      addedNodes: inserted,
      removedNodes: [this],
    });
  }
}

class MiniTextNode extends MiniNode {
  constructor(value, ownerDocument) {
    super(NODE_TEXT, ownerDocument);
    this._value = String(value ?? '');
  }

  get nodeValue() {
    return this._value;
  }

  set nodeValue(val) {
    this._value = String(val ?? '');
    this.ownerDocument._notifyMutation({ type: 'characterData', target: this, addedNodes: [] });
  }

  get textContent() {
    return this._value;
  }

  set textContent(val) {
    this.nodeValue = val;
  }
}

class MiniDocumentFragment extends MiniNode {
  constructor(ownerDocument) {
    super(NODE_DOCUMENT_FRAGMENT, ownerDocument);
  }
}

class MiniElement extends MiniNode {
  constructor(tagName, ownerDocument) {
    super(NODE_ELEMENT, ownerDocument);
    this.tagName = String(tagName).toUpperCase();
    this.attributes = new Map();
    this._classes = new Set();
    this._listeners = new Map();
    this.isContentEditable = false;
    this.disabled = false;
    this.checked = false;
    this.defaultChecked = false;
    this._value = '';
    this.defaultValue = '';

    const self = this;
    this.classList = {
      add(...names) {
        for (const n of names) {
          if (n) self._classes.add(n);
        }
      },
      remove(...names) {
        for (const n of names) self._classes.delete(n);
      },
      contains(name) {
        return self._classes.has(name);
      },
    };

    this.dataset = new Proxy(
      {},
      {
        get(_, prop) {
          if (typeof prop !== 'string') return undefined;
          return self.attributes.get(`data-${camelToKebab(prop)}`);
        },
        set(_, prop, val) {
          if (typeof prop === 'string') {
            self.attributes.set(`data-${camelToKebab(prop)}`, String(val));
          }
          return true;
        },
        deleteProperty(_, prop) {
          if (typeof prop === 'string') {
            self.attributes.delete(`data-${camelToKebab(prop)}`);
          }
          return true;
        },
        ownKeys() {
          const keys = [];
          for (const k of self.attributes.keys()) {
            if (k.startsWith('data-')) keys.push(kebabToCamel(k.slice(5)));
          }
          return keys;
        },
      }
    );
  }

  get className() {
    return [...this._classes].join(' ');
  }

  set className(val) {
    this._classes = new Set(String(val || '').split(/\s+/).filter(Boolean));
  }

  get value() {
    return this._value;
  }

  set value(v) {
    this._value = String(v ?? '');
  }

  get id() {
    return this.attributes.get('id') || '';
  }

  set id(v) {
    this.attributes.set('id', String(v));
  }

  get name() {
    return this.attributes.get('name') || '';
  }

  set name(v) {
    this.attributes.set('name', String(v));
  }

  get type() {
    return this.attributes.get('type') || '';
  }

  set type(v) {
    this.attributes.set('type', String(v));
  }

  setAttribute(name, value) {
    if (name === 'class') {
      this.className = value;
      return;
    }
    this.attributes.set(name, String(value));
    if (name === 'value') {
      this._value = String(value);
      this.defaultValue = String(value);
    }
    if (name === 'contenteditable' && (value === '' || value === 'true')) {
      this.isContentEditable = true;
    }
  }

  getAttribute(name) {
    if (name === 'class') return this.className;
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  hasAttribute(name) {
    if (name === 'class') return this._classes.size > 0;
    return this.attributes.has(name);
  }

  get textContent() {
    let out = '';
    for (const child of this.childNodes) {
      out += child.textContent;
    }
    return out;
  }

  set textContent(val) {
    for (const child of this.childNodes) {
      child.parentNode = null;
    }
    this.childNodes = [];
    const s = String(val ?? '');
    if (s.length > 0) {
      const t = this.ownerDocument.createTextNode(s);
      this._attach(t, 0);
      this.ownerDocument._notifyMutation({ type: 'childList', target: this, addedNodes: [t] });
    }
  }

  closest(selector) {
    let cur = this;
    while (cur && cur.nodeType === NODE_ELEMENT) {
      if (matchesSelector(cur, selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector) {
    const out = [];
    const visit = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === NODE_ELEMENT) {
          if (matchesSelector(child, selector)) out.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }

  dispatchEvent(event) {
    const ev = {
      type: event.type,
      target: this,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      ...event,
    };
    const list = this._listeners.get(ev.type) || [];
    for (const fn of list) {
      fn.call(this, ev);
    }
    return !ev.defaultPrevented;
  }

  reset() {
    for (const el of this.querySelectorAll('input')) {
      if (el.type === 'radio' || el.type === 'checkbox') {
        el.checked = el.defaultChecked;
      } else {
        el.value = el.defaultValue;
      }
    }
    for (const el of this.querySelectorAll('textarea')) {
      el.value = el.defaultValue;
    }
  }
}

class MiniFormData {
  constructor(form) {
    this._map = new Map();
    if (!form) return;
    for (const el of form.querySelectorAll('input')) {
      if (!el.name) continue;
      if (el.type === 'radio' || el.type === 'checkbox') {
        if (el.checked) this._map.set(el.name, el.value);
      } else {
        this._map.set(el.name, el.value);
      }
    }
    for (const el of form.querySelectorAll('textarea')) {
      if (el.name) this._map.set(el.name, el.value);
    }
  }

  get(name) {
    return this._map.has(name) ? this._map.get(name) : null;
  }
}

class MiniDocument extends MiniNode {
  constructor() {
    super(NODE_DOCUMENT, null);
    this.ownerDocument = this;
    this.body = new MiniElement('body', this);
    this._attach(this.body, 0);
    this._observers = new Set();
    this._listeners = new Map();
  }

  createElement(tag) {
    return new MiniElement(tag, this);
  }

  createTextNode(text) {
    return new MiniTextNode(text, this);
  }

  createDocumentFragment() {
    return new MiniDocumentFragment(this);
  }

  getElementById(id) {
    return this.querySelector(`#${id}`);
  }

  querySelectorAll(selector) {
    return this.body.querySelectorAll(selector);
  }

  querySelector(selector) {
    return this.body.querySelector(selector);
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }

  dispatchEvent(event) {
    const list = this._listeners.get(event.type) || [];
    for (const fn of list) {
      fn.call(this, event);
    }
  }

  createTreeWalker(root, whatToShow, filter) {
    const acceptFn = typeof filter === 'function' ? filter : filter && filter.acceptNode;
    const flat = [];
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === NODE_TEXT && (whatToShow & NodeFilter.SHOW_TEXT)) {
          const decision = acceptFn ? acceptFn(child) : NodeFilter.FILTER_ACCEPT;
          if (decision === NodeFilter.FILTER_ACCEPT) {
            flat.push(child);
          }
        } else if (child.nodeType === NODE_ELEMENT) {
          walk(child);
        }
      }
    };
    walk(root);
    let idx = -1;
    return {
      nextNode() {
        idx += 1;
        return idx < flat.length ? flat[idx] : null;
      },
    };
  }

  _notifyMutation(record) {
    for (const obs of this._observers) {
      obs._enqueue(record);
    }
  }
}

function isDescendantOrSelf(root, node) {
  let cur = node;
  while (cur) {
    if (cur === root) return true;
    cur = cur.parentNode;
  }
  return false;
}

class MiniMutationObserver {
  constructor(callback) {
    this._callback = callback;
    this._target = null;
    this._options = null;
    this._queue = [];
    this._scheduled = false;
  }

  observe(target, options = {}) {
    this._target = target;
    this._options = options;
    target.ownerDocument._observers.add(this);
  }

  disconnect() {
    if (this._target) {
      this._target.ownerDocument._observers.delete(this);
    }
    this._target = null;
    this._options = null;
    this._queue = [];
  }

  _enqueue(record) {
    if (!this._target || !this._options) return;
    if (record.type === 'childList' && !this._options.childList) return;
    if (record.type === 'characterData' && !this._options.characterData) return;
    if (this._options.subtree) {
      if (!isDescendantOrSelf(this._target, record.target)) return;
    } else if (record.target !== this._target) {
      return;
    }

    this._queue.push(record);
    if (!this._scheduled) {
      this._scheduled = true;
      queueMicrotask(() => {
        this._scheduled = false;
        if (this._queue.length === 0) return;
        const batch = this._queue;
        this._queue = [];
        this._callback(batch, this);
      });
    }
  }
}

export function createChromeMock(initialSync = {}, options = {}) {
  const store = { ...initialSync };
  const storageListeners = [];
  const messageListeners = [];
  const sentMessages = [];
  let activeTabs = options.activeTabs ?? [{ id: 101 }];
  let sendMessageError = null;

  const chrome = {
    storage: {
      sync: {
        get(keys, cb) {
          const result = {};
          const keyList = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(store);
          for (const k of keyList) {
            if (Object.prototype.hasOwnProperty.call(store, k)) {
              result[k] = store[k];
            }
          }
          cb(result);
        },
        set(items, cb) {
          const changes = {};
          for (const [k, v] of Object.entries(items)) {
            changes[k] = { oldValue: store[k], newValue: v };
            store[k] = v;
          }
          if (cb) cb();
          for (const fn of storageListeners) {
            fn(changes, 'sync');
          }
        },
        remove(keys, cb) {
          const keyList = Array.isArray(keys) ? keys : [keys];
          const changes = {};
          for (const k of keyList) {
            if (Object.prototype.hasOwnProperty.call(store, k)) {
              changes[k] = { oldValue: store[k], newValue: undefined };
              delete store[k];
            }
          }
          if (cb) cb();
        },
      },
      onChanged: {
        addListener(fn) {
          storageListeners.push(fn);
        },
      },
    },
    runtime: {
      lastError: null,
      onMessage: {
        addListener(fn) {
          messageListeners.push(fn);
        },
      },
    },
    tabs: {
      query(_queryInfo, cb) {
        cb(activeTabs);
      },
      sendMessage(tabId, message, cb) {
        sentMessages.push({ tabId, message });
        chrome.runtime.lastError = sendMessageError;
        if (cb) cb(sendMessageError ? undefined : { success: true });
        chrome.runtime.lastError = null;
      },
    },
  };

  return {
    chrome,
    store,
    sentMessages,
    setActiveTabs(tabs) {
      activeTabs = tabs;
    },
    setSendMessageError(err) {
      sendMessageError = err;
    },
    emitStorageChange(changes, areaName = 'sync') {
      for (const [k, { newValue }] of Object.entries(changes)) {
        if (newValue === undefined) delete store[k];
        else store[k] = newValue;
      }
      for (const fn of storageListeners) {
        fn(changes, areaName);
      }
    },
    sendRuntimeMessage(request, sender = {}) {
      let response;
      for (const fn of messageListeners) {
        fn(request, sender, (res) => {
          response = res;
        });
      }
      return response;
    },
  };
}

export function createDomEnvironment({ initialSync = {}, activeTabs } = {}) {
  const document = new MiniDocument();
  const chromeMock = createChromeMock(initialSync, { activeTabs });
  const timers = [];

  const windowObj = {
    document,
    Node,
    NodeFilter,
    MutationObserver: MiniMutationObserver,
    FormData: MiniFormData,
    chrome: chromeMock.chrome,
    setTimeout(fn, delay) {
      timers.push({ fn, delay });
      return timers.length;
    },
    clearTimeout() {},
  };
  windowObj.window = windowObj;
  windowObj.globalThis = windowObj;

  const context = vm.createContext(windowObj);

  function loadScript(scriptPath) {
    const code = fs.readFileSync(scriptPath, 'utf8');
    vm.runInContext(code, context, { filename: path.basename(scriptPath) });
  }

  function flushTimers() {
    while (timers.length > 0) {
      const next = timers.shift();
      next.fn();
    }
  }

  return {
    document,
    window: windowObj,
    context,
    chromeMock,
    loadScript,
    flushTimers,
  };
}

export async function flushMicrotasks(turns = 4) {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => queueMicrotask(resolve));
  }
}
