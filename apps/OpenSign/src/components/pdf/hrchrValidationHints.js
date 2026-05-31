// HRCHR Phase 7D-b — signer-side live validation + conditional-logic shim.
//
// Client-only ES module. No JSX, no React imports, no new npm deps.
// Reads <meta name="hrchr-origin"> from <head>, fetches the read-only
// widget-hints envelope from HRCHR, then layers live validation messages
// + conditional show/hide + a submit-block on top of the existing
// OpenSign signer page. NEVER mutates signerPos, NEVER POSTs anything,
// NEVER logs raw signer values.
//
// Server-side FormOpsWidgetRuleEnforcementService remains the authority
// at completion time; this is a UX layer.

const SHIM_VERSION = "7d.b.1";
const STYLE_ELEMENT_ID = "hrchr-hints-style";
const ERROR_NODE_CLASS = "hrchr-hint-error";
const HIDDEN_CLASS = "hrchr-hint-hidden";
const SUBMIT_BTN_ATTR = "data-hrchr-finish-btn";
const FIELD_REF_ATTR = "data-hrchr-field-ref";
const FETCH_TIMEOUT_MS = 6000;
const DEBOUNCE_MS = 50;
const SUBMIT_HIGHLIGHT_MS = 3000;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^[+\d\s()\-]{6,}$/;

const FINISH_BUTTON_TEXTS = ["finish", "signnow", "submit", "done"];

/**
 * Initialise the HRCHR validation-hints shim for one signing session.
 *
 * @param {Object} opts
 * @param {string} opts.documentId           OpenSign objectId (the URL :docId)
 * @param {() => Array}   opts.getSignerPos  ref-mirror reader; returns current signerPos
 * @param {() => string}  opts.getSignerObjectId  ref-mirror reader; current signer's objectId
 * @param {(alert: Object) => void} [opts.setIsAlert]  OpenSign's setIsAlert hook (optional)
 * @returns {{ teardown: () => void }}
 */
export function initHrchrValidationHints(opts) {
  // ---------------- Sanity gate ----------------
  if (!opts || typeof opts !== "object") {
    return { teardown: () => {} };
  }
  const documentId =
    typeof opts.documentId === "string" ? opts.documentId : null;
  const getSignerPos =
    typeof opts.getSignerPos === "function" ? opts.getSignerPos : () => [];
  const getSignerObjectId =
    typeof opts.getSignerObjectId === "function"
      ? opts.getSignerObjectId
      : () => "";
  const setIsAlert =
    typeof opts.setIsAlert === "function" ? opts.setIsAlert : null;

  if (!documentId) {
    return { teardown: () => {} };
  }

  // ---------------- HRCHR origin discovery ----------------
  const origin = readHrchrOrigin();
  if (!origin) {
    return { teardown: () => {} };
  }

  // ---------------- State held by this instance ----------------
  let envelope = null; // { v, rules, fields, signerRole, snapshotHash, engineVersion }
  let teardownDone = false;
  let mutationObserver = null;
  let debounceTimer = null;
  const injectedNodes = new Map(); // fieldId -> HTMLElement (error message div)
  const tornDownHighlights = []; // pending setTimeout ids
  const abortController =
    typeof AbortController !== "undefined" ? new AbortController() : null;

  // Listeners — captured here so teardown can detach the exact references.
  const onDocChange = (ev) => safeCall(() => scheduleRecompute(ev));
  const onDocBlur = (ev) => safeCall(() => scheduleRecompute(ev));
  const onDocClick = (ev) => safeCall(() => handleSubmitClick(ev));

  // ---------------- Fetch envelope ----------------
  fetchHints()
    .then((env) => {
      if (teardownDone) return;
      if (!env) return; // silent no-op
      envelope = env;

      // One-time shape-metadata log only — never field values.
      try {
        // eslint-disable-next-line no-console
        console.info("[hrchr-7d-b] hints loaded", {
          snapshotHash: env.snapshotHash || null,
          fieldCount: Array.isArray(env.fields) ? env.fields.length : 0,
          engineVersion: env.engineVersion || null,
          shimVersion: SHIM_VERSION
        });
      } catch (_e) {
        // swallow
      }

      injectStyle();
      attachObservers();
      // First evaluation pass once envelope is available.
      scheduleRecompute();
    })
    .catch(() => {
      // Silent no-op on any failure path.
    });

  // ---------------- Internals ----------------

  function fetchHints() {
    if (typeof fetch !== "function") return Promise.resolve(null);
    const url = `${origin}/formops/opensign/widget-hints/${encodeURIComponent(
      documentId
    )}`;
    const fetchOpts = {
      credentials: "omit",
      headers: { Accept: "application/json" }
    };
    // Prefer AbortController for cancellable + timed fetch. AbortSignal.timeout
    // is available on modern browsers, but we keep a manual fallback so we can
    // cancel during teardown even if the platform doesn't support the static.
    if (abortController) {
      fetchOpts.signal = abortController.signal;
      setTimeout(() => {
        try {
          if (!teardownDone) abortController.abort();
        } catch (_e) {
          /* ignore */
        }
      }, FETCH_TIMEOUT_MS);
    } else if (
      typeof AbortSignal !== "undefined" &&
      typeof AbortSignal.timeout === "function"
    ) {
      fetchOpts.signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    }

    return fetch(url, fetchOpts)
      .then((resp) => {
        if (!resp || !resp.ok) return null;
        return resp.json().then(
          (body) => {
            if (!body || typeof body !== "object") return null;
            if (body.v !== 1) return null;
            return body;
          },
          () => null
        );
      })
      .catch(() => null);
  }

  function attachObservers() {
    try {
      const root = findRenderRoot();
      if (root && typeof MutationObserver === "function") {
        mutationObserver = new MutationObserver(() =>
          safeCall(() => scheduleRecompute())
        );
        mutationObserver.observe(root, {
          childList: true,
          subtree: true,
          attributes: false
        });
      }
    } catch (_e) {
      mutationObserver = null;
    }

    try {
      document.addEventListener("change", onDocChange, true);
      document.addEventListener("blur", onDocBlur, true);
      document.addEventListener("click", onDocClick, true);
    } catch (_e) {
      /* ignore */
    }
  }

  function findRenderRoot() {
    // Try to find a placeholder DOM node and walk up to a reasonable container.
    try {
      const signerPos = getSignerPos() || [];
      const currentId = getSignerObjectId();
      const block = pickSignerBlock(signerPos, currentId);
      const placeholders =
        block && Array.isArray(block.placeHolder) ? block.placeHolder : [];
      for (const ph of placeholders) {
        const positions = Array.isArray(ph.pos) ? ph.pos : [];
        for (const pos of positions) {
          if (pos && pos.key) {
            const el = document.getElementById(pos.key);
            if (el && el.parentElement) {
              // Walk up a couple of levels so we observe the page container.
              let node = el.parentElement;
              for (let i = 0; i < 4 && node && node.parentElement; i++) {
                node = node.parentElement;
              }
              return node || document.body;
            }
          }
        }
      }
    } catch (_e) {
      /* fall through */
    }
    return document.body;
  }

  function scheduleRecompute() {
    if (teardownDone || !envelope) return;
    if (debounceTimer) {
      try {
        clearTimeout(debounceTimer);
      } catch (_e) {
        /* ignore */
      }
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      safeCall(() => evaluate());
    }, DEBOUNCE_MS);
  }

  function evaluate() {
    if (teardownDone || !envelope) return [];
    const ctx = buildContext();
    const failures = [];
    const fields = Array.isArray(envelope.fields) ? envelope.fields : [];
    for (const fieldMeta of fields) {
      if (!fieldMeta || typeof fieldMeta !== "object") continue;
      const fieldId = fieldMeta.fieldId;
      if (!fieldId) continue;
      const rule = (envelope.rules && envelope.rules[fieldId]) || {};
      const pos = ctx.fieldMap.get(fieldId);
      const el = pos && pos.key ? document.getElementById(pos.key) : null;

      // Visibility
      const visible = evalConditionGroup(
        rule.conditions && rule.conditions.visibleWhen,
        ctx,
        new Set([fieldId])
      );
      if (el) {
        if (visible === false) {
          if (!el.classList.contains(HIDDEN_CLASS)) {
            el.classList.add(HIDDEN_CLASS);
          }
        } else if (el.classList.contains(HIDDEN_CLASS)) {
          el.classList.remove(HIDDEN_CLASS);
        }
      }

      // We still evaluate validation even when hidden so the user sees the
      // message reappear correctly when the field returns, but failures only
      // count against submit when the field is currently visible.
      const isVisible = visible !== false;

      // Required determination
      const baseRequired = !!(rule.validation && rule.validation.required);
      const condRequired = evalConditionGroup(
        rule.conditions && rule.conditions.requiredWhen,
        ctx,
        new Set([fieldId])
      );
      const isRequired = baseRequired || condRequired === true;

      const value = ctx.values[fieldId];
      const validation = (rule && rule.validation) || {};
      const errorMessage = computeFieldError(value, validation, isRequired);

      const msgEl = ensureErrorNode(fieldId, fieldMeta, pos);
      if (msgEl) {
        if (errorMessage && isVisible) {
          if (msgEl.textContent !== errorMessage) {
            msgEl.textContent = errorMessage;
          }
          msgEl.classList.remove(HIDDEN_CLASS);
        } else {
          msgEl.classList.add(HIDDEN_CLASS);
        }
      }

      if (errorMessage && isVisible) {
        failures.push({ fieldId, pos, el });
      }
    }
    return failures;
  }

  function buildContext() {
    const signerPos = getSignerPos() || [];
    const currentSignerId = getSignerObjectId();
    const block = pickSignerBlock(signerPos, currentSignerId);
    const placeholders =
      block && Array.isArray(block.placeHolder) ? block.placeHolder : [];
    const fieldMap = new Map();
    const values = Object.create(null);
    for (const ph of placeholders) {
      const positions = Array.isArray(ph.pos) ? ph.pos : [];
      for (const pos of positions) {
        if (!pos || typeof pos !== "object") continue;
        const opts2 = pos.options || {};
        const fieldId = typeof opts2.name === "string" ? opts2.name : null;
        if (!fieldId) continue;
        if (!fieldMap.has(fieldId)) {
          fieldMap.set(fieldId, pos);
          values[fieldId] = readFieldValue(pos);
        }
      }
    }
    return {
      values,
      fieldMap,
      signerRole:
        envelope && typeof envelope.signerRole === "string"
          ? envelope.signerRole
          : null
    };
  }

  function ensureErrorNode(fieldId, fieldMeta, pos) {
    if (!pos || !pos.key) return null;
    const anchor = document.getElementById(pos.key);
    if (!anchor || !anchor.parentElement) return null;
    let node = injectedNodes.get(fieldId);
    if (node && node.isConnected) return node;
    if (!node) {
      node = document.createElement("div");
      node.className = ERROR_NODE_CLASS + " " + HIDDEN_CLASS;
      const ref =
        fieldMeta && typeof fieldMeta.placeholderRef === "string"
          ? fieldMeta.placeholderRef
          : fieldId;
      node.setAttribute(FIELD_REF_ATTR, ref);
      injectedNodes.set(fieldId, node);
    }
    try {
      // Insert immediately after the placeholder anchor.
      anchor.parentElement.insertBefore(node, anchor.nextSibling);
    } catch (_e) {
      /* ignore */
    }
    return node;
  }

  function handleSubmitClick(ev) {
    if (teardownDone || !envelope) return;
    const target = ev && ev.target;
    if (!target || typeof target.closest !== "function") return;

    const byAttr = target.closest("[" + SUBMIT_BTN_ATTR + "]");
    let matched = !!byAttr;
    if (!matched) {
      const btn = target.closest("button");
      if (btn) {
        const text = (btn.textContent || "")
          .toLowerCase()
          .replace(/[^a-z0-9]/g, "");
        if (text) {
          for (const needle of FINISH_BUTTON_TEXTS) {
            if (text.indexOf(needle) !== -1) {
              matched = true;
              break;
            }
          }
        }
      }
    }
    if (!matched) return;

    const failures = evaluate();
    if (!failures.length) return;

    try {
      ev.stopImmediatePropagation();
    } catch (_e) {
      /* ignore */
    }
    try {
      ev.preventDefault();
    } catch (_e) {
      /* ignore */
    }

    if (setIsAlert) {
      try {
        setIsAlert({
          isShow: true,
          alertMessage:
            failures.length +
            " field(s) need attention. The first invalid field has been highlighted."
        });
      } catch (_e) {
        /* ignore */
      }
    }

    const firstEl = failures[0] && failures[0].el;
    if (firstEl) {
      try {
        firstEl.scrollIntoView({ behavior: "smooth", block: "center" });
      } catch (_e) {
        /* ignore */
      }
      try {
        const prevOutline = firstEl.style.outline;
        const prevOffset = firstEl.style.outlineOffset;
        firstEl.style.outline = "2px solid #c0392b";
        firstEl.style.outlineOffset = "2px";
        const tid = setTimeout(() => {
          try {
            firstEl.style.outline = prevOutline;
            firstEl.style.outlineOffset = prevOffset;
          } catch (_e) {
            /* ignore */
          }
        }, SUBMIT_HIGHLIGHT_MS);
        tornDownHighlights.push(tid);
      } catch (_e) {
        /* ignore */
      }
    }
  }

  // ---------------- Teardown ----------------
  function teardown() {
    if (teardownDone) return;
    teardownDone = true;
    try {
      if (abortController) abortController.abort();
    } catch (_e) {
      /* ignore */
    }
    if (debounceTimer) {
      try {
        clearTimeout(debounceTimer);
      } catch (_e) {
        /* ignore */
      }
      debounceTimer = null;
    }
    for (const tid of tornDownHighlights) {
      try {
        clearTimeout(tid);
      } catch (_e) {
        /* ignore */
      }
    }
    tornDownHighlights.length = 0;
    if (mutationObserver) {
      try {
        mutationObserver.disconnect();
      } catch (_e) {
        /* ignore */
      }
      mutationObserver = null;
    }
    try {
      document.removeEventListener("change", onDocChange, true);
      document.removeEventListener("blur", onDocBlur, true);
      document.removeEventListener("click", onDocClick, true);
    } catch (_e) {
      /* ignore */
    }
    for (const node of injectedNodes.values()) {
      try {
        if (node && node.parentNode) node.parentNode.removeChild(node);
      } catch (_e) {
        /* ignore */
      }
    }
    injectedNodes.clear();
    try {
      const styleEl = document.getElementById(STYLE_ELEMENT_ID);
      if (styleEl && styleEl.parentNode) {
        styleEl.parentNode.removeChild(styleEl);
      }
    } catch (_e) {
      /* ignore */
    }
  }

  return { teardown };
}

// ============================================================
// Helpers (module-private, pure where possible)
// ============================================================

function readHrchrOrigin() {
  try {
    if (typeof document === "undefined" || !document.head) return null;
    const meta = document.head.querySelector('meta[name="hrchr-origin"]');
    if (!meta) return null;
    const raw = meta.getAttribute("content") || "";
    const value = raw.trim();
    if (!value.startsWith("https://")) return null;
    // Strip trailing slash for clean joins.
    return value.replace(/\/+$/, "");
  } catch (_e) {
    return null;
  }
}

function injectStyle() {
  try {
    if (document.getElementById(STYLE_ELEMENT_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ELEMENT_ID;
    style.textContent =
      "." +
      ERROR_NODE_CLASS +
      " {" +
      "color:#c0392b;" +
      "font-size:12px;" +
      "line-height:1.3;" +
      "padding:2px 4px;" +
      "margin-top:2px;" +
      "background:rgba(192,57,43,0.08);" +
      "border-radius:3px;" +
      "max-width:300px;" +
      "word-wrap:break-word;" +
      "}" +
      "." +
      HIDDEN_CLASS +
      " {display:none !important;}";
    document.head.appendChild(style);
  } catch (_e) {
    /* ignore */
  }
}

function pickSignerBlock(signerPos, currentSignerId) {
  if (!Array.isArray(signerPos) || signerPos.length === 0) return null;
  if (currentSignerId) {
    for (const entry of signerPos) {
      if (!entry) continue;
      if (
        entry.signerObjId === currentSignerId ||
        entry.signerObjectId === currentSignerId ||
        entry.Id === currentSignerId ||
        entry.objectId === currentSignerId
      ) {
        return entry;
      }
    }
  }
  return signerPos[0] || null;
}

function readFieldValue(pos) {
  const o = pos && pos.options ? pos.options : null;
  if (!o) return null;
  if (
    pos.type === "checkbox" &&
    Array.isArray(o.response) &&
    Array.isArray(o.values)
  ) {
    return o.response
      .map((idx) =>
        typeof idx === "number" && idx >= 0 && idx < o.values.length
          ? o.values[idx]
          : null
      )
      .filter((v) => typeof v === "string");
  }
  if (
    typeof o.response !== "undefined" &&
    o.response !== null &&
    o.response !== ""
  ) {
    return o.response;
  }
  if (
    o.isReadOnly &&
    typeof o.defaultValue !== "undefined" &&
    o.defaultValue !== null &&
    o.defaultValue !== ""
  ) {
    return o.defaultValue;
  }
  return null;
}

// ---------------- Validation evaluation ----------------

function computeFieldError(value, validation, isRequired) {
  if (!validation || typeof validation !== "object") {
    if (isRequired && isEmpty(value)) return defaultMessage("required");
    return null;
  }
  if (isRequired && isEmpty(value)) {
    return validation.message || defaultMessage("required");
  }
  if (isEmpty(value)) return null;

  const type =
    typeof validation.type === "string"
      ? validation.type
      : typeof validation.format === "string"
        ? validation.format
        : null;

  if (type === "email") {
    if (typeof value !== "string" || !EMAIL_RE.test(value)) {
      return validation.message || defaultMessage("email");
    }
  } else if (type === "phone") {
    if (typeof value !== "string" || !PHONE_RE.test(value)) {
      return validation.message || defaultMessage("phone");
    }
  } else if (type === "url") {
    if (typeof value !== "string" || !isValidUrl(value)) {
      return validation.message || defaultMessage("url");
    }
  } else if (type === "number") {
    const num = Number(value);
    if (!Number.isFinite(num)) {
      return validation.message || defaultMessage("number");
    }
    if (typeof validation.min === "number" && num < validation.min) {
      return validation.message || defaultMessage("min");
    }
    if (typeof validation.max === "number" && num > validation.max) {
      return validation.message || defaultMessage("max");
    }
  } else if (type === "date") {
    const ts = Date.parse(value);
    if (!Number.isFinite(ts)) {
      return validation.message || defaultMessage("date");
    }
  } else if (type === "regex") {
    const pattern = validation.pattern;
    if (typeof pattern !== "string") return null;
    let re;
    try {
      re = new RegExp(pattern, "u");
    } catch (_e) {
      return null;
    }
    try {
      if (!re.test(String(value))) {
        return validation.message || defaultMessage("regex");
      }
    } catch (_e) {
      return null;
    }
  }

  // Length checks apply to scalar strings/numbers (after type-specific checks).
  const strVal =
    typeof value === "string"
      ? value
      : typeof value === "number"
        ? String(value)
        : null;
  if (strVal !== null) {
    if (
      typeof validation.minLength === "number" &&
      strVal.length < validation.minLength
    ) {
      return validation.message || defaultMessage("minLength");
    }
    if (
      typeof validation.maxLength === "number" &&
      strVal.length > validation.maxLength
    ) {
      return validation.message || defaultMessage("maxLength");
    }
  }
  return null;
}

function isEmpty(value) {
  if (value === null || typeof value === "undefined") return true;
  if (typeof value === "string") return value.length === 0;
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

function isValidUrl(value) {
  try {
    // eslint-disable-next-line no-new
    new URL(value);
    return true;
  } catch (_e) {
    return false;
  }
}

function defaultMessage(key) {
  switch (key) {
    case "required":
      return "This field is required.";
    case "email":
      return "Please enter a valid email address.";
    case "phone":
      return "Please enter a valid phone number.";
    case "url":
      return "Please enter a valid URL.";
    case "number":
      return "Please enter a valid number.";
    case "min":
      return "Value is below the allowed minimum.";
    case "max":
      return "Value is above the allowed maximum.";
    case "date":
      return "Please enter a valid date.";
    case "regex":
      return "Value does not match the required pattern.";
    case "minLength":
      return "Value is too short.";
    case "maxLength":
      return "Value is too long.";
    default:
      return "Invalid value.";
  }
}

// ---------------- Conditional evaluation ----------------

function evalConditionGroup(group, ctx, visited) {
  if (group === null || typeof group === "undefined") return null;
  if (!group || typeof group !== "object") return null;
  const rules = Array.isArray(group.rules) ? group.rules : null;
  if (!rules || rules.length === 0) return null;
  const logic = group.logic === "any" ? "any" : "all";
  let anyTrue = false;
  let anyFalse = false;
  for (const rule of rules) {
    const r = evalSingleRule(rule, ctx, visited);
    if (r === true) anyTrue = true;
    else anyFalse = true;
    if (logic === "any" && anyTrue) return true;
    if (logic === "all" && anyFalse) return false;
  }
  if (logic === "any") return anyTrue;
  return !anyFalse;
}

function evalSingleRule(rule, ctx, visited) {
  if (!rule || typeof rule !== "object") return false;
  const operator = typeof rule.operator === "string" ? rule.operator : null;
  if (!operator) return false;

  // signer-role operators ignore fieldId.
  if (operator === "signer_role_is") {
    return ctx.signerRole != null && ctx.signerRole === rule.value;
  }
  if (operator === "signer_role_in") {
    if (!Array.isArray(rule.value)) return false;
    return ctx.signerRole != null && rule.value.indexOf(ctx.signerRole) !== -1;
  }

  const fieldId = typeof rule.fieldId === "string" ? rule.fieldId : null;
  if (!fieldId) return false;

  // Cycle detection — if a field's condition depends on itself, break the
  // loop and treat the condition as true (visible / required). Matches the
  // safety contract on the PHP engine side.
  if (visited && visited.has(fieldId)) return true;
  const nextVisited = new Set(visited || []);
  nextVisited.add(fieldId);

  const value = ctx.values[fieldId];

  switch (operator) {
    case "equals":
      return scalarEquals(value, rule.value);
    case "not_equals":
      return !scalarEquals(value, rule.value);
    case "contains":
      return scalarContains(value, rule.value);
    case "not_contains":
      return !scalarContains(value, rule.value);
    case "empty":
      return isEmpty(value);
    case "not_empty":
      return !isEmpty(value);
    case "checked":
      return scalarChecked(value);
    case "unchecked":
      return !scalarChecked(value);
    case "greater_than": {
      const a = Number(value);
      const b = Number(rule.value);
      return Number.isFinite(a) && Number.isFinite(b) && a > b;
    }
    case "less_than": {
      const a = Number(value);
      const b = Number(rule.value);
      return Number.isFinite(a) && Number.isFinite(b) && a < b;
    }
    case "in_list":
      if (!Array.isArray(rule.value)) return false;
      return rule.value.some((v) => scalarEquals(value, v));
    case "not_in_list":
      if (!Array.isArray(rule.value)) return true;
      return !rule.value.some((v) => scalarEquals(value, v));
    default:
      // Unknown operator: never matches. (Matches PHP engine posture.)
      return false;
  }
}

function scalarEquals(a, b) {
  if (a === b) return true;
  if (a == null || b == null) return false;
  // Compare strings/numbers loosely after coercion.
  return String(a) === String(b);
}

function scalarContains(haystack, needle) {
  if (haystack == null || needle == null) return false;
  if (Array.isArray(haystack)) {
    return haystack.some((v) => scalarEquals(v, needle));
  }
  return String(haystack).indexOf(String(needle)) !== -1;
}

function scalarChecked(value) {
  if (value === true) return true;
  if (typeof value === "string") {
    const v = value.toLowerCase();
    return v === "true" || v === "yes" || v === "on" || v === "1";
  }
  if (Array.isArray(value)) return value.length > 0;
  return false;
}

function safeCall(fn) {
  try {
    fn();
  } catch (_e) {
    /* swallow — never throw past the OpenSign boundary */
  }
}
