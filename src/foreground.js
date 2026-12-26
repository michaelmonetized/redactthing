(() => {
  const DEFAULT_OPTIONS = {
    mode: 'redact',
    email: '',
    pii: ''
  };
  const EMAIL_REGEX = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
  const PHONE_REGEX = /\+?1?[-.\s]?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g;
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT']);

  let currentOptions = { ...DEFAULT_OPTIONS };
  let observer = null;
  let isApplying = false;
  let cachedPatterns = [];
  let cachedHasCustomLiterals = false;
  const DIGIT_REGEX = /\d/;

  function normalizeOptions(options = {}) {
    const allowedModes = new Set(['redact', 'blur', 'mask', 'hide', 'show']);

    return {
      mode: allowedModes.has(options.mode) ? options.mode : DEFAULT_OPTIONS.mode,
      email: typeof options.email === 'string' ? options.email : DEFAULT_OPTIONS.email,
      pii: typeof options.pii === 'string' ? options.pii : DEFAULT_OPTIONS.pii
    };
  }

  function getOptions() {
    return new Promise((resolve) => {
      chrome.storage.sync.get(['mode', 'email', 'pii', 'redactthing'], (storedOptions) => {
        const legacyOptions =
          storedOptions.redactthing && typeof storedOptions.redactthing === 'object'
            ? storedOptions.redactthing
            : {};

        resolve(
          normalizeOptions({
            ...legacyOptions,
            ...(storedOptions.mode !== undefined ? { mode: storedOptions.mode } : {}),
            ...(storedOptions.email !== undefined ? { email: storedOptions.email } : {}),
            ...(storedOptions.pii !== undefined ? { pii: storedOptions.pii } : {})
          })
        );
      });
    });
  }

  function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function splitLines(value) {
    return value
      .split(/\r?\n/)
      .map((entry) => entry.trim())
      .filter(Boolean);
  }

  function maskEmail(email) {
    const [user = '', domain = ''] = email.split('@');
    const maskedUser = user.length <= 2 ? '*'.repeat(Math.max(user.length, 1)) : `${user.slice(0, 2)}${'*'.repeat(user.length - 2)}`;
    const domainParts = domain.split('.');
    const domainName = domainParts.shift() || '';
    const tld = domainParts.length > 0 ? `.${domainParts.join('.')}` : '';
    const maskedDomain =
      domainName.length <= 2
        ? '*'.repeat(Math.max(domainName.length, 1))
        : `${domainName.slice(0, 2)}${'*'.repeat(domainName.length - 2)}`;

    return `${maskedUser}@${maskedDomain}${tld}`;
  }

  function maskText(value) {
    return value.replace(/[^\s]/g, '*');
  }

  function renderText(value, type) {
    if (currentOptions.mode !== 'mask') {
      return value;
    }

    return type === 'email' ? maskEmail(value) : maskText(value);
  }

  function getModeClass() {
    return currentOptions.mode === 'show' ? '' : `redactthing-${currentOptions.mode}`;
  }

  function collectPatterns() {
    const patterns = [
      { type: 'email', regex: new RegExp(EMAIL_REGEX.source, EMAIL_REGEX.flags) },
      { type: 'pii', regex: new RegExp(PHONE_REGEX.source, PHONE_REGEX.flags) }
    ];

    splitLines(currentOptions.email).forEach((email) => {
      patterns.push({
        type: 'email',
        regex: new RegExp(escapeRegExp(email), 'g')
      });
    });

    splitLines(currentOptions.pii).forEach((entry) => {
      patterns.push({
        type: 'pii',
        regex: new RegExp(escapeRegExp(entry), 'g')
      });
    });

    return patterns;
  }

  function rebuildPatterns() {
    cachedPatterns = collectPatterns();
    cachedHasCustomLiterals =
      splitLines(currentOptions.email).length > 0 || splitLines(currentOptions.pii).length > 0;
  }

  function textMayMatch(text) {
    if (cachedHasCustomLiterals) {
      return true;
    }

    return text.includes('@') || DIGIT_REGEX.test(text);
  }

  function findMatches(text) {
    if (!textMayMatch(text)) {
      return [];
    }

    const matches = [];

    cachedPatterns.forEach(({ type, regex }) => {
      regex.lastIndex = 0;
      let match = regex.exec(text);

      while (match) {
        matches.push({
          start: match.index,
          end: match.index + match[0].length,
          text: match[0],
          type
        });

        if (match[0].length === 0) {
          regex.lastIndex += 1;
        }

        match = regex.exec(text);
      }
    });

    matches.sort((left, right) => {
      if (left.start !== right.start) {
        return left.start - right.start;
      }

      return right.end - left.end;
    });

    const resolved = [];
    let lastEnd = -1;

    matches.forEach((match) => {
      if (match.start >= lastEnd) {
        resolved.push(match);
        lastEnd = match.end;
      }
    });

    return resolved;
  }

  function buildReplacement(match) {
    const span = document.createElement('span');
    const modeClass = getModeClass();

    span.className = `redactthing-${match.type}`;
    if (modeClass) {
      span.classList.add(modeClass);
    }

    span.dataset.redactthingKind = match.type;
    span.dataset.redactthingOriginal = match.text;
    span.textContent = renderText(match.text, match.type);

    return span;
  }

  function shouldSkipNode(node) {
    const parent = node.parentElement;

    if (!parent) {
      return true;
    }

    if (SKIP_TAGS.has(parent.tagName) || parent.isContentEditable) {
      return true;
    }

    return Boolean(parent.closest('[data-redactthing-kind]'));
  }

  function collectTextNodes(root) {
    const nodes = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !node.nodeValue.trim() || shouldSkipNode(node)) {
          return NodeFilter.FILTER_REJECT;
        }

        return NodeFilter.FILTER_ACCEPT;
      }
    });

    let currentNode = walker.nextNode();
    while (currentNode) {
      nodes.push(currentNode);
      currentNode = walker.nextNode();
    }

    return nodes;
  }

  function replaceTextNode(node) {
    const text = node.nodeValue;
    const matches = findMatches(text);

    if (matches.length === 0) {
      return;
    }

    const fragment = document.createDocumentFragment();
    let cursor = 0;

    matches.forEach((match) => {
      if (match.start > cursor) {
        fragment.appendChild(document.createTextNode(text.slice(cursor, match.start)));
      }

      fragment.appendChild(buildReplacement(match));
      cursor = match.end;
    });

    if (cursor < text.length) {
      fragment.appendChild(document.createTextNode(text.slice(cursor)));
    }

    node.replaceWith(fragment);
  }

  function unwrapAll() {
    document.querySelectorAll('[data-redactthing-original]').forEach((element) => {
      const originalText = element.dataset.redactthingOriginal || element.textContent || '';
      element.replaceWith(document.createTextNode(originalText));
    });
  }

  function observeBody() {
    if (observer && document.body) {
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true
      });
    }
  }

  function processRoot(root) {
    if (!root) {
      return;
    }

    if (root.nodeType === Node.TEXT_NODE) {
      if (root.nodeValue && root.nodeValue.trim() && !shouldSkipNode(root)) {
        replaceTextNode(root);
      }
      return;
    }

    if (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_NODE) {
      return;
    }

    if (root.nodeType === Node.ELEMENT_NODE) {
      if (SKIP_TAGS.has(root.tagName) || root.isContentEditable) {
        return;
      }

      if (root.closest('[data-redactthing-kind]')) {
        return;
      }
    }

    collectTextNodes(root).forEach(replaceTextNode);
  }

  function applyRedactions() {
    if (!document.body || isApplying) {
      return;
    }

    isApplying = true;
    if (observer) {
      observer.disconnect();
    }

    try {
      unwrapAll();

      if (currentOptions.mode === 'show') {
        return;
      }

      collectTextNodes(document.body).forEach(replaceTextNode);
    } finally {
      observeBody();
      isApplying = false;
    }
  }

  function applyMutations(records) {
    if (!document.body || isApplying || currentOptions.mode === 'show') {
      return;
    }

    isApplying = true;
    if (observer) {
      observer.disconnect();
    }

    try {
      const roots = [];
      const seen = new Set();

      records.forEach((record) => {
        if (record.type === 'characterData') {
          if (!seen.has(record.target)) {
            seen.add(record.target);
            roots.push(record.target);
          }
          return;
        }

        record.addedNodes.forEach((node) => {
          if (!seen.has(node)) {
            seen.add(node);
            roots.push(node);
          }
        });
      });

      roots.forEach(processRoot);
    } finally {
      observeBody();
      isApplying = false;
    }
  }

  async function refreshOptionsAndApply() {
    currentOptions = await getOptions();
    rebuildPatterns();
    applyRedactions();
  }

  observer = new MutationObserver((records) => {
    applyMutations(records);
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'sync') {
      return;
    }

    currentOptions = normalizeOptions({
      ...currentOptions,
      ...Object.fromEntries(Object.entries(changes).map(([key, value]) => [key, value.newValue]))
    });

    rebuildPatterns();
    applyRedactions();
  });

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request && request.action === 'redactthing_redact_now') {
      applyRedactions();
      sendResponse({ success: true });
    }
  });

  rebuildPatterns();
  refreshOptionsAndApply();
})();
