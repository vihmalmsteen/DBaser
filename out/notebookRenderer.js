var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __commonJS = (cb, mod) => function __require() {
  try {
    return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
  } catch (e) {
    throw mod = 0, e;
  }
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// media/i18n.js
var require_i18n = __commonJS({
  "media/i18n.js"(exports, module) {
    "use strict";
    (function(root) {
      let data = root.__I18N || { locale: "en", catalog: {} };
      let catalog = data.catalog || {};
      const format = (message, args) => args.length === 0 ? message : message.replace(/\{(\d+)\}/g, (all, i) => Number(i) < args.length ? String(args[Number(i)]) : all);
      const tagOf = (locale) => {
        const l = String(locale || "en").toLowerCase();
        if (l === "en") return "en-US";
        const parts = l.split("-");
        return parts[1] ? parts[0] + "-" + parts[1].toUpperCase() : parts[0];
      };
      let tag = tagOf(data.locale);
      const t2 = (message, ...args) => format(Object.prototype.hasOwnProperty.call(catalog, message) ? catalog[message] : message, args);
      const api = {
        locale: data.locale || "en",
        t: t2,
        tn: (one, other, n, ...args) => n === 1 ? t2(one, n, ...args) : t2(other, n, ...args),
        num: (n, options) => Number(n).toLocaleString(tag, options),
        /** Troca o idioma e o catálogo depois de carregado: vale para todo t()/tn()/num() já distribuído (grade, lógica, painéis). */
        configure(next) {
          data = next || { locale: "en", catalog: {} };
          catalog = data.catalog || {};
          tag = tagOf(data.locale);
          api.locale = data.locale || "en";
        }
      };
      root.I18n = api;
      if (typeof module !== "undefined" && module.exports) module.exports = api;
    })(typeof window !== "undefined" ? window : globalThis);
  }
});

// media/gridlogic.js
var require_gridlogic = __commonJS({
  "media/gridlogic.js"(exports, module) {
    "use strict";
    (function(root) {
      const I18n2 = root.I18n || require_i18n();
      const { t: t2, num } = I18n2;
      const NUMERIC = /^(u?(tiny|small|medium|big|huge)?int(eger)?\d*|float\d*|double|real|decimal|numeric|number|long|money|smallmoney|serial|bigserial)\b(?!\[\])/i;
      const TEXTUAL = /char|text|string|clob|citext|^name$|enum|^set$/i;
      const isNumericType = (type) => NUMERIC.test(type || "");
      const display = (v) => v === null ? "NULL" : v === void 0 ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
      const BOOLS = { true: true, t: true, "1": true, yes: true, y: true, sim: true, s: true, false: false, f: false, "0": false, no: false, n: false, nao: false, "n\xE3o": false };
      function parseInput(text, col, orig) {
        const ok = (value) => ({ ok: true, value });
        const fail = (error) => ({ ok: false, error });
        const typed = String(text).trim();
        const empty = typed === "";
        const family = col.family;
        if (typeof orig === "boolean" || family === "bool") {
          if (empty) return col.nullable ? ok(null) : fail(t2("This column does not accept NULL."));
          const b = BOOLS[typed.toLowerCase()];
          return b === void 0 ? fail(t2("Enter true or false.")) : ok(b);
        }
        if (family === "int") {
          if (empty) return col.nullable ? ok(null) : fail(t2("This column does not accept NULL."));
          return /^[+-]?\d+$/.test(typed) ? ok(typed.replace(/^\+/, "")) : fail(t2("Enter a whole number."));
        }
        if (family === "decimal" || family === "float") {
          if (empty) return col.nullable ? ok(null) : fail(t2("This column does not accept NULL."));
          return /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(typed) ? ok(typed.replace(/^\+/, "")) : fail(t2("Enter a number (use a dot as the decimal separator)."));
        }
        if (empty && col.nullable && !TEXTUAL.test(col.type || "")) return ok(null);
        if (empty && !col.nullable && !TEXTUAL.test(col.type || "")) return fail(t2("This column does not accept NULL."));
        return ok(String(text));
      }
      function sameValue(a, b) {
        if (a === b) return true;
        if (a === null || b === null || a === void 0 || b === void 0) return false;
        return display(a) === display(b);
      }
      function editText(v) {
        return v === null || v === void 0 ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
      }
      function nextSort(sort, column, additive) {
        const cur = sort.find((s) => s.column === column);
        const step = !cur ? { column, desc: false } : !cur.desc ? { column, desc: true } : null;
        if (!additive) return step ? [step] : [];
        if (!cur) return [...sort, step];
        return step ? sort.map((s) => s.column === column ? step : s) : sort.filter((s) => s.column !== column);
      }
      function buildChanges(rows, cols, pend, primaryKey) {
        const keyOf = (r) => {
          const key = {};
          for (const name of primaryKey) key[name] = rows[r][cols.findIndex((c) => c.name === name)];
          return key;
        };
        const updates = [], inserts = [], deletes = [];
        for (const r of [...pend.deletes].sort((a, b) => a - b)) deletes.push({ key: keyOf(r) });
        for (const [r, edits] of [...pend.edits].sort((a, b) => a[0] - b[0])) {
          if (pend.deletes.has(r)) continue;
          const set = {};
          for (const [c, v] of edits) set[cols[c].name] = v;
          if (Object.keys(set).length > 0) updates.push({ key: keyOf(r), set });
        }
        for (const row of pend.inserts) {
          const values = {};
          row.forEach((v, c) => {
            if (v !== void 0) values[cols[c].name] = v;
          });
          inserts.push(values);
        }
        return { updates, inserts, deletes };
      }
      const countChanges = (pend) => {
        let edits = 0;
        for (const [r, e] of pend.edits) if (!pend.deletes.has(r)) edits += e.size > 0 ? 1 : 0;
        return edits + pend.inserts.length + pend.deletes.size;
      };
      const MIN_COL = 48;
      const MAX_COL = 2400;
      const FIT_MAX = 1e3;
      const clampWidth = (w) => Math.max(MIN_COL, Math.min(MAX_COL, Math.round(w)));
      function fitWidth(col, texts, measure, room) {
        let cell = 0;
        for (const s of texts) {
          const w = measure(s.length > 400 ? s.slice(0, 400) : s, "cell");
          if (w > cell) cell = w;
        }
        const head = Math.max(measure(col.name, "head") + (col.pk ? 24 : 0) + 22, measure(col.type || "", "type"));
        return Math.min(FIT_MAX, clampWidth(Math.max(cell + (room || 0), head) + 18));
      }
      function reconcileView(prev, cols) {
        const sig = cols.map((c) => c.name + "\0" + c.type).join("");
        return prev && prev.sig === sig ? prev : { sig, map: /* @__PURE__ */ new Map(), order: null, sort: [] };
      }
      const widthKey = (index, name) => index + ":" + name;
      const DEC = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;
      const POW = [1n];
      const pow10 = (k) => {
        while (POW.length <= k) POW.push(POW[POW.length - 1] * 10n);
        return POW[k];
      };
      function parseDecimal(text) {
        const m = DEC.exec(String(text).trim());
        if (!m) return null;
        const ip = m[2] || "", fp = m[3] || "";
        if (ip === "" && fp === "") return null;
        let scale = fp.length;
        let digits = ip + fp;
        if (m[4] !== void 0) {
          const e = parseInt(m[4], 10);
          if (Math.abs(e) > 400) return null;
          scale -= e;
          if (scale < 0) {
            digits += "0".repeat(-scale);
            scale = 0;
          }
        }
        const n = BigInt(digits);
        return { n: m[1] === "-" ? -n : n, scale };
      }
      const alignDec = (a, b) => {
        const s = Math.max(a.scale, b.scale);
        return [a.n * pow10(s - a.scale), b.n * pow10(s - b.scale), s];
      };
      function compareDecimal(a, b) {
        const [x, y] = alignDec(a, b);
        return x < y ? -1 : x > y ? 1 : 0;
      }
      function formatDecimal(d, maxFrac) {
        let n = d.n < 0n ? -d.n : d.n;
        let scale = d.scale;
        if (maxFrac !== void 0 && scale > maxFrac) {
          const div = pow10(scale - maxFrac);
          const q = n / div;
          n = n % div * 2n >= div ? q + 1n : q;
          scale = maxFrac;
        }
        let s = n.toString();
        if (scale > 0) {
          s = s.padStart(scale + 1, "0");
          const frac = s.slice(-scale).replace(/0+$/, "");
          s = s.slice(0, -scale) + (frac ? "." + frac : "");
        }
        return (d.n < 0n && n !== 0n ? "-" : "") + s;
      }
      function summarize(values, numericFlags) {
        let nulls = 0, numbers = 0, others = 0;
        let sum = { n: 0n, scale: 0 }, min = null, max = null;
        for (let i = 0; i < values.length; i++) {
          const v = values[i];
          if (v === null || v === void 0) {
            nulls++;
            continue;
          }
          let d = null;
          if (typeof v === "number") d = Number.isFinite(v) ? parseDecimal(String(v)) : null;
          else if (typeof v === "string" && numericFlags[i]) d = parseDecimal(v);
          if (!d) {
            others++;
            continue;
          }
          numbers++;
          const [a, b, s] = alignDec(sum, d);
          sum = { n: a + b, scale: s };
          if (!min || compareDecimal(d, min) < 0) min = d;
          if (!max || compareDecimal(d, max) > 0) max = d;
        }
        let avg = null;
        if (numbers > 0) {
          const scale = Math.max(sum.scale, 6);
          const scaled = sum.n * pow10(scale - sum.scale);
          const cnt = BigInt(numbers);
          const abs = scaled < 0n ? -scaled : scaled;
          let q = abs / cnt;
          if (abs % cnt * 2n >= cnt) q += 1n;
          avg = formatDecimal({ n: scaled < 0n ? -q : q, scale });
        }
        return {
          cells: values.length,
          nulls,
          numbers,
          others,
          sum: numbers ? formatDecimal(sum) : null,
          avg,
          min: min ? formatDecimal(min) : null,
          max: max ? formatDecimal(max) : null
        };
      }
      function groupDecimal(text) {
        const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
        if (!m) return text;
        const sample = num(12345675e-1);
        return m[1] + m[2].replace(/\B(?=(\d{3})+(?!\d))/g, sample[1]) + (m[3] ? sample[sample.length - 2] + m[3] : "");
      }
      const collator = typeof Intl !== "undefined" ? new Intl.Collator(void 0, { numeric: true }) : null;
      function sortKey(v, numericCol) {
        if (typeof v === "number") return v;
        if (typeof v === "boolean") return v ? 1 : 0;
        if (numericCol && typeof v === "string") {
          const d = parseDecimal(v);
          if (d) {
            const digits = (d.n < 0n ? -d.n : d.n).toString().length;
            const n = Number(v);
            return digits <= 15 && Number.isFinite(n) ? n : d;
          }
        }
        return typeof v === "object" ? JSON.stringify(v) : String(v);
      }
      const rank = (k) => typeof k === "string" ? 1 : 0;
      function compareKeys(a, b) {
        const ra = rank(a), rb = rank(b);
        if (ra !== rb) return ra - rb;
        if (ra === 1) return collator ? collator.compare(a, b) : a < b ? -1 : a > b ? 1 : 0;
        if (typeof a === "number" && typeof b === "number") return a < b ? -1 : a > b ? 1 : 0;
        return compareDecimal(typeof a === "number" ? parseDecimal(String(a)) : a, typeof b === "number" ? parseDecimal(String(b)) : b);
      }
      function sortPermutation(rows, cols, sort) {
        const specs = sort.map((s) => ({ i: cols.findIndex((c) => c.name === s.column), desc: !!s.desc })).filter((s) => s.i >= 0).map((s) => ({ ...s, numeric: !!cols[s.i].numeric }));
        const perm = rows.map((_, i) => i);
        if (specs.length === 0) return perm;
        const keys = specs.map((s) => rows.map((r) => r[s.i] === null || r[s.i] === void 0 ? null : sortKey(r[s.i], s.numeric)));
        perm.sort((x, y) => {
          for (let k = 0; k < specs.length; k++) {
            const a = keys[k][x], b = keys[k][y];
            if (a === null || b === null) {
              if (a === b) continue;
              return a === null ? 1 : -1;
            }
            const c = compareKeys(a, b);
            if (c !== 0) return specs[k].desc ? -c : c;
          }
          return x - y;
        });
        return perm;
      }
      const identityOrder = (n) => Array.from({ length: n }, (_, i) => i);
      const isIdentityOrder = (order) => order.every((c, i) => c === i);
      function moveItem(order, from, to) {
        if (from < 0 || from >= order.length) return order.slice();
        const next = order.slice();
        const [item] = next.splice(from, 1);
        next.splice(Math.max(0, Math.min(next.length, to > from ? to - 1 : to)), 0, item);
        return next;
      }
      function dropIndex(widths, order, x) {
        let acc = 0;
        for (let p = 0; p < order.length; p++) {
          const w = widths[order[p]];
          if (x < acc + w / 2) return p;
          acc += w;
        }
        return order.length;
      }
      function positionAtX(widths, order, x) {
        let acc = 0;
        for (let p = 0; p < order.length; p++) {
          acc += widths[order[p]];
          if (x < acc) return p;
        }
        return Math.max(0, order.length - 1);
      }
      function charIndexAtX(text, x, measure) {
        if (x <= 0 || text === "") return 0;
        let lo = 0, hi = text.length;
        while (lo < hi) {
          const mid = lo + hi >> 1;
          if (measure(text.slice(0, mid)) < x) lo = mid + 1;
          else hi = mid;
        }
        if (lo === 0) return 0;
        return x - measure(text.slice(0, lo - 1)) < measure(text.slice(0, lo)) - x ? lo - 1 : lo;
      }
      function compileFind(query, opts) {
        if (!query) return { test: null };
        const o = opts || {};
        if (o.regex) {
          try {
            const re = new RegExp(query, o.caseSensitive ? "" : "i");
            return { test: (s) => re.test(s) };
          } catch (e) {
            return { error: e.message.replace(/^Invalid regular expression: /, "") };
          }
        }
        if (o.caseSensitive) return { test: (s) => s.includes(query) };
        const q = query.toLowerCase();
        return { test: (s) => s.toLowerCase().includes(q) };
      }
      function findCells(nRows, order, textOf, test, limit) {
        const nCols = order.length;
        const hits = [];
        for (let r = 0; r < nRows; r++) {
          for (let p = 0; p < nCols; p++) {
            const c = order[p];
            if (test(textOf(r, c))) {
              if (hits.length >= limit) return { hits, capped: true };
              hits.push(r * nCols + c);
            }
          }
        }
        return { hits, capped: false };
      }
      const VIEW_MAX = 2e5;
      const COLOR_MAX = 6e4;
      function isJsonDoc(text) {
        const s = String(text).trim();
        if (s.length < 2 || s[0] !== "{" && s[0] !== "[") return false;
        try {
          const j = JSON.parse(s);
          return typeof j === "object" && j !== null;
        } catch {
          return false;
        }
      }
      function prettyJson(src) {
        let out = "", depth = 0, inStr = false, esc = false;
        const nl = () => "\n" + "  ".repeat(depth);
        for (let i = 0; i < src.length; i++) {
          const ch = src[i];
          if (inStr) {
            out += ch;
            if (esc) esc = false;
            else if (ch === "\\") esc = true;
            else if (ch === '"') inStr = false;
            continue;
          }
          if (ch === '"') {
            inStr = true;
            out += ch;
          } else if (ch === "{" || ch === "[") {
            let j = i + 1;
            while (j < src.length && /\s/.test(src[j])) j++;
            if (src[j] === (ch === "{" ? "}" : "]")) {
              out += ch + src[j];
              i = j;
            } else {
              depth++;
              out += ch + nl();
            }
          } else if (ch === "}" || ch === "]") {
            depth = Math.max(0, depth - 1);
            out += nl() + ch;
          } else if (ch === ",") out += "," + nl();
          else if (ch === ":") out += ": ";
          else if (!/\s/.test(ch)) out += ch;
        }
        return out;
      }
      const TOKEN = /("(?:\\.|[^"\\])*")(\s*:)?|(true|false)|(null)|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|(\s+|[{}\[\],:]|[^\s])/g;
      function jsonTokens(text) {
        const out = [];
        TOKEN.lastIndex = 0;
        let m;
        while (m = TOKEN.exec(text)) {
          if (m[1] !== void 0) {
            if (m[2]) {
              out.push(["key", m[1]]);
              out.push(["p", m[2]]);
            } else out.push(["str", m[1]]);
          } else if (m[3] !== void 0) out.push(["bool", m[3]]);
          else if (m[4] !== void 0) out.push(["null", m[4]]);
          else if (m[5] !== void 0) out.push(["num", m[5]]);
          else out.push(["p", m[6]]);
        }
        return out;
      }
      const utf8Length = (s) => {
        let n = 0;
        for (let i = 0; i < s.length; i++) {
          const c = s.charCodeAt(i);
          n += c < 128 ? 1 : c < 2048 ? 2 : c >= 55296 && c <= 56319 ? (i++, 4) : 3;
        }
        return n;
      };
      function describeValue(v) {
        if (v === null) return { kind: "null", raw: "", shown: "NULL", length: 0, lines: 0, bytes: 0, truncated: false, colorize: false };
        if (v === void 0) return { kind: "default", raw: "", shown: "DEFAULT", length: 0, lines: 0, bytes: 0, truncated: false, colorize: false };
        let kind, raw, text;
        if (typeof v === "object") {
          kind = "json";
          raw = JSON.stringify(v);
          text = JSON.stringify(v, null, 2);
        } else {
          raw = String(v);
          text = raw;
          kind = typeof v === "string" ? "text" : "scalar";
          if (kind === "text" && isJsonDoc(raw)) {
            kind = "jsontext";
            text = prettyJson(raw.trim());
          }
        }
        const truncated = text.length > VIEW_MAX;
        const shown = truncated ? text.slice(0, VIEW_MAX) : text;
        return { kind, raw, shown, length: raw.length, lines: raw.split("\n").length, bytes: utf8Length(raw), truncated, colorize: (kind === "json" || kind === "jsontext") && shown.length <= COLOR_MAX };
      }
      const COPY_FORMATS = [
        ["tsv", t2("Text, without headers")],
        ["tsvHeaders", t2("Text, with headers")],
        ["commaList", t2("Comma-separated list")],
        ["csv", "CSV"],
        ["json", "JSON"],
        ["jsonCompact", t2("Compact JSON")],
        ["markdown", "Markdown"],
        ["html", "HTML"],
        ["htmlStyled", t2("Styled HTML")],
        ["xml", "XML"],
        ["sqlInsert", "SQL INSERT"],
        ["sqlIn", "SQL IN"]
      ];
      const EXPORT_FORMATS = [
        ["csv", "CSV"],
        ["xlsx", "Excel"],
        ["parquet", "Parquet"],
        ["json", "JSON"],
        ["jsonCompact", t2("Compact JSON")],
        ["markdown", "Markdown"],
        ["html", "HTML"],
        ["htmlStyled", t2("Styled HTML")],
        ["xml", "XML"],
        ["sqlInsert", "SQL INSERT"],
        ["sqlIn", "SQL IN"]
      ];
      const LIMIT_PRESETS = [100, 200, 500, 1e3, 5e3, 1e4, 5e4];
      const limitChoices = (current) => current && LIMIT_PRESETS.indexOf(current) < 0 ? LIMIT_PRESETS.concat([current]).sort((a, b) => a - b) : LIMIT_PRESETS.slice();
      const SCOPES = ["cells", "rows", "all"];
      function fkCondition(refColumns, values, numeric) {
        return refColumns.map((name, i) => {
          const v = values[i];
          if (v === null || v === void 0) return name + " is null";
          const text = typeof v === "object" ? JSON.stringify(v) : String(v);
          const bare = typeof v === "number" || typeof v === "boolean" || !!(numeric && numeric[i]) && /^-?\d+(\.\d+)?$/.test(text);
          return name + " = " + (bare ? text : "'" + text.replace(/'/g, "''") + "'");
        }).join(" and ");
      }
      const fkQuery = (table, refColumns, values, numeric) => "select * from " + table + " where " + fkCondition(refColumns, values, numeric);
      const fkTip = (fk, values, numeric) => t2("Relationship: {0}\nClick to peek at the record", fkQuery(fk.refTable, fk.refColumns, values, numeric));
      const api = {
        fkCondition,
        fkQuery,
        fkTip,
        COPY_FORMATS,
        EXPORT_FORMATS,
        SCOPES,
        LIMIT_PRESETS,
        limitChoices,
        MIN_COL,
        MAX_COL,
        FIT_MAX,
        clampWidth,
        fitWidth,
        reconcileView,
        widthKey,
        parseDecimal,
        compareDecimal,
        formatDecimal,
        summarize,
        groupDecimal,
        sortPermutation,
        identityOrder,
        isIdentityOrder,
        moveItem,
        dropIndex,
        positionAtX,
        charIndexAtX,
        compileFind,
        findCells,
        isJsonDoc,
        prettyJson,
        jsonTokens,
        describeValue,
        VIEW_MAX,
        NUMERIC,
        isNumericType,
        display,
        parseInput,
        sameValue,
        editText,
        nextSort,
        buildChanges,
        countChanges
      };
      if (typeof module !== "undefined" && module.exports) module.exports = api;
      else root.GridLogic = api;
    })(typeof window !== "undefined" ? window : globalThis);
  }
});

// media/peek.js
var require_peek = __commonJS({
  "media/peek.js"(exports, module) {
    "use strict";
    (function(root) {
      const I18n2 = root.I18n || require_i18n();
      const G = root.GridLogic || require_gridlogic();
      const { t: t2, tn } = I18n2;
      const SVG = "http://www.w3.org/2000/svg";
      const MAX_DEPTH = 5;
      const hIn = (doc, tag, cls, text) => {
        const e = doc.createElement(tag);
        if (cls) e.className = cls;
        if (text !== void 0) e.textContent = text;
        return e;
      };
      function relIcon(doc) {
        const s = doc.createElementNS(SVG, "svg");
        s.setAttribute("viewBox", "0 0 16 16");
        s.setAttribute("width", "14");
        s.setAttribute("height", "14");
        s.setAttribute("aria-hidden", "true");
        const line = doc.createElementNS(SVG, "path");
        line.setAttribute("d", "M8 5v3M4 11V8h8v3");
        line.setAttribute("fill", "none");
        line.setAttribute("stroke", "currentColor");
        line.setAttribute("stroke-width", "1.4");
        s.appendChild(line);
        for (const [cx, cy] of [[8, 3.2], [4, 12.8], [12, 12.8]]) {
          const c = doc.createElementNS(SVG, "circle");
          c.setAttribute("cx", String(cx));
          c.setAttribute("cy", String(cy));
          c.setAttribute("r", "2.2");
          c.setAttribute("fill", "currentColor");
          s.appendChild(c);
        }
        return s;
      }
      function button(title, doc = document) {
        const b = hIn(doc, "span", "fkgo");
        b.title = title;
        b.appendChild(relIcon(doc));
        return b;
      }
      function create(opts) {
        const host = opts.host;
        const doc = host.ownerDocument;
        const h = (tag, cls, text) => hIn(doc, tag, cls, text);
        const layer = h("div");
        layer.id = "peeks";
        host.appendChild(layer);
        const panels = /* @__PURE__ */ new Map();
        let seq = 0;
        const descendants = (id) => [...panels.values()].filter((p) => p.from === id).flatMap((c) => [c.id, ...descendants(c.id)]);
        const changed = () => {
          if (opts.changed) opts.changed();
        };
        function remove(ids) {
          const gone = [];
          for (const id of ids) {
            const p = panels.get(id);
            if (!p) continue;
            p.el.remove();
            panels.delete(id);
            gone.push(id);
          }
          if (gone.length) {
            opts.post({ type: "peek:close", ids: gone });
            changed();
          }
        }
        const close = (id) => remove([id, ...descendants(id)]);
        const closeAll = () => remove([...panels.keys()]);
        function closeTop() {
          const ids = [...panels.keys()];
          if (ids.length === 0) return false;
          close(ids[ids.length - 1]);
          return true;
        }
        function place() {
          if (panels.size === 0) return;
          const H = host.getBoundingClientRect();
          for (const p of panels.values()) {
            const parent = p.from === null ? null : panels.get(p.from);
            const a = p.anchor();
            const clip = parent ? parent.body.getBoundingClientRect() : opts.clip();
            const gone = !a || a.bottom <= clip.top || a.top >= clip.bottom || parent && parent.el.style.visibility === "hidden";
            p.el.style.visibility = gone ? "hidden" : "";
            if (gone) continue;
            const inset = 6 + p.depth * 16;
            p.el.style.left = inset + "px";
            p.el.style.right = inset + 14 + "px";
            const below = H.bottom - a.bottom - 6;
            const above = a.top - H.top - 6;
            if (below < 170 && above > below) {
              p.el.style.top = "";
              p.el.style.bottom = Math.round(H.bottom - a.top) + "px";
              p.el.style.maxHeight = Math.max(90, Math.round(above)) + "px";
            } else {
              p.el.style.bottom = "";
              p.el.style.top = Math.round(a.bottom - H.top) + "px";
              p.el.style.maxHeight = Math.max(90, Math.round(below)) + "px";
            }
          }
        }
        function fkOfCell(m, row, c) {
          for (const i of c.fk || []) {
            const vals = m.fks[i].columns.map((n) => row[m.columns.findIndex((x) => x.name === n)]);
            if (vals.every((v) => v !== null && v !== void 0)) return i;
          }
          return -1;
        }
        function fill(p, m) {
          const cond = G.fkCondition(p.fk.refColumns, p.values, p.numeric);
          if (m.rows.length === 0) {
            p.body.replaceChildren(h("div", "pk-msg warn", t2("No record in {0} with {1}. The key points to a row that does not exist.", m.title, cond)));
            p.foot.textContent = m.durationMs + " ms";
            return;
          }
          const nest = p.depth + 1 < MAX_DEPTH;
          const table = h("table");
          const head = h("tr");
          for (const c of m.columns) {
            const th = h("th", G.isNumericType(c.type) ? "num" : "");
            th.title = c.name + " \xB7 " + c.type + (c.pk ? " \xB7 " + t2("primary key") : "");
            th.append(h("span", "n", c.name), h("span", "t", c.type));
            head.appendChild(th);
          }
          const thead = h("thead");
          thead.appendChild(head);
          const tbody = h("tbody");
          for (const row of m.rows) {
            const tr = h("tr");
            m.columns.forEach((c, i) => {
              const v = row[i];
              const td = h("td", G.isNumericType(c.type) ? "num" : "");
              const text = G.display(v);
              td.textContent = text;
              if (v === null) td.classList.add("null");
              if (nest && c.fk && c.fk.length) td.classList.add("fkc");
              if (text.length > 30) td.title = text.length > 600 ? text.slice(0, 600) + "\u2026" : text;
              const fki = nest && v !== null && v !== void 0 ? fkOfCell(m, row, c) : -1;
              if (fki >= 0) {
                const fk = m.fks[fki];
                const values = fk.columns.map((n) => row[m.columns.findIndex((x) => x.name === n)]);
                const numeric = fk.columns.map((n) => G.isNumericType((m.columns.find((x) => x.name === n) || {}).type));
                td.classList.add("fk");
                const go = button(G.fkTip(fk, values, numeric), doc);
                td.appendChild(go);
                go.addEventListener("click", (e) => {
                  e.stopPropagation();
                  open({ from: p.id, index: fki, fk, values, numeric, anchor: () => tr.getBoundingClientRect() });
                });
              }
              tr.appendChild(td);
            });
            tbody.appendChild(tr);
          }
          table.append(thead, tbody);
          p.body.replaceChildren(table);
          p.foot.textContent = tn("{0} row", "{0} rows", m.rows.length) + " \xB7 " + m.durationMs + " ms" + (m.more ? " \xB7 " + t2('there are more rows: use "Open in tab"') : "");
        }
        function open(spec) {
          if (spec.from === null) closeAll();
          else remove(descendants(spec.from));
          const parent = spec.from === null ? null : panels.get(spec.from);
          const id = ++seq;
          const el = h("div", "pk");
          el.dataset.id = String(id);
          const head = h("div", "pk-head");
          const openTab = h("button", "pk-open", t2("Open in tab"));
          openTab.title = t2("Opens the table in a data tab, already filtered to this record");
          const x = h("button", "pk-x", "\u2715");
          x.title = t2("Close (Esc)");
          head.append(relIcon(doc), h("span", "pk-title", spec.fk.refTable), h("span", "pk-filter", G.fkCondition(spec.fk.refColumns, spec.values, spec.numeric)), h("span", "spacer"), openTab, x);
          const body = h("div", "pk-body");
          body.appendChild(h("div", "pk-msg", t2("Loading\u2026")));
          const foot = h("div", "pk-foot");
          el.append(head, body, foot);
          layer.appendChild(el);
          const p = { id, from: spec.from, depth: parent ? parent.depth + 1 : 0, el, body, foot, anchor: spec.anchor, fk: spec.fk, values: spec.values, numeric: spec.numeric, status: "loading", data: null, message: "" };
          panels.set(id, p);
          x.addEventListener("click", () => close(id));
          openTab.addEventListener("click", () => opts.post({ type: "peekOpen", id }));
          opts.post({ type: "peek", id, from: spec.from, index: spec.index, values: spec.values });
          place();
          changed();
          return id;
        }
        function receive(m) {
          const p = panels.get(m.id);
          if (!p) return false;
          if (m.type === "peek:error") {
            p.status = "error";
            p.message = m.message;
            p.body.replaceChildren(h("div", "pk-msg err", m.message));
            p.foot.textContent = "";
          } else {
            p.status = "ready";
            p.data = m;
            fill(p, m);
          }
          place();
          changed();
          return true;
        }
        function state() {
          return [...panels.values()].map((p) => ({
            id: p.id,
            from: p.from,
            depth: p.depth,
            status: p.status,
            message: p.message,
            title: p.el.querySelector(".pk-title").textContent,
            filter: p.el.querySelector(".pk-filter").textContent,
            columns: [...p.el.querySelectorAll("th .n")].map((n) => n.textContent),
            rows: [...p.el.querySelectorAll("tbody tr")].slice(0, 5).map((tr) => [...tr.children].map((td) => td.textContent)),
            icons: [...p.el.querySelectorAll("td .fkgo")].map((b) => b.title),
            foot: p.foot.textContent,
            body: p.body.textContent.slice(0, 200),
            hidden: p.el.style.visibility === "hidden"
          }));
        }
        return { open, receive, close, closeAll, closeTop, place, state, has: () => panels.size > 0, panelEl: (id) => (panels.get(id) || {}).el, count: () => panels.size };
      }
      const api = { create, button };
      if (typeof module !== "undefined" && module.exports) module.exports = api;
      else root.Peeks = api;
    })(typeof window !== "undefined" ? window : globalThis);
  }
});

// media/results.js
var require_results = __commonJS({
  "media/results.js"(exports, module) {
    "use strict";
    (function(root) {
      const I18n2 = root.I18n || require_i18n();
      const G = root.GridLogic || require_gridlogic();
      const Peeks = root.Peeks || require_peek();
      let lastActive = null;
      function el(doc, tag, props, kids) {
        const e = doc.createElement(tag);
        for (const [k, v] of Object.entries(props || {})) {
          if (v === void 0 || v === null || v === false) continue;
          if (k === "class") e.className = v;
          else if (k === "text") e.textContent = v;
          else if (k === "hidden") e.hidden = true;
          else e.setAttribute(k, v === true ? "" : String(v));
        }
        if (kids) e.append(...kids);
        return e;
      }
      function skeleton(doc, i18n) {
        const { t: t2 } = i18n || I18n2;
        const b = (id, text, title, extra) => el(doc, "button", Object.assign({ id, text, title }, extra));
        const sp = (id) => el(doc, "span", { id });
        const spacer = () => el(doc, "span", { class: "spacer" });
        return el(doc, "div", { class: "dbgrid" }, [
          el(doc, "div", { id: "toolbar" }, [
            sp("title"),
            sp("stats"),
            b("limit", t2("Limit: 200 \u25BE"), t2("How many rows to fetch"), { hidden: true }),
            spacer(),
            b("findbtn", t2("Find"), t2("Find in cells (Ctrl+F)"), { hidden: true }),
            b("sidetoggle", t2("Value"), t2("Value panel: long text and JSON (Alt+Enter)"), { hidden: true }),
            b("zebra", t2("Striped"), t2("Striped rows (toggles in every grid)"), { hidden: true }),
            b("copy", t2("Copy all"), void 0, { hidden: true }),
            b("export", t2("Export\u2026"), void 0, { hidden: true }),
            b("cancel", t2("Cancel"), void 0, { hidden: true })
          ]),
          el(doc, "div", { id: "tbar", hidden: true }, [
            el(doc, "input", { id: "filter", type: "text", spellcheck: "false", placeholder: t2("Filter (WHERE condition), e.g.: id > 10 AND name LIKE 'A%' \u2014 Enter applies") }),
            b("refresh", t2("Reload"), t2("Reload")),
            b("prev", "\u25C0", t2("Previous page")),
            sp("pageinfo"),
            b("next", "\u25B6", t2("Next page")),
            spacer(),
            // os botões de edição: aqui na aba de dados; no resultado de consulta editável vão para a barra de ferramentas (uma linha só)
            el(doc, "span", { id: "editbtns", class: "group" }, [
              b("add", t2("+ Row"), t2("Insert row")),
              b("del", t2("Delete"), t2("Delete the selected row")),
              b("save", t2("Save"), t2("Save the changes (Ctrl+S)"), { class: "primary" }),
              b("discard", t2("Discard"), t2("Discard the pending changes"))
            ])
          ]),
          el(doc, "div", { id: "main" }, [
            el(doc, "div", { id: "gridwrap" }, [
              el(doc, "div", { id: "find", hidden: true }, [
                el(doc, "input", { id: "findq", type: "text", spellcheck: "false", placeholder: t2("Find in cells"), "aria-label": t2("Find in cells") }),
                b("findcase", "Aa", t2("Match case"), { class: "tog" }),
                b("findre", ".*", t2("Regular expression"), { class: "tog" }),
                sp("findcount"),
                b("findprev", "\u2191", t2("Previous (Shift+Enter)")),
                b("findnext", "\u2193", t2("Next (Enter)")),
                b("findclose", "\u2715", t2("Close (Esc)"))
              ]),
              el(doc, "div", { id: "scroll", tabindex: "0" }, [el(doc, "div", { id: "sizer" }, [el(doc, "div", { id: "header" }), el(doc, "div", { id: "rows" })])])
            ]),
            el(doc, "div", { id: "split", hidden: true }),
            el(doc, "div", { id: "side", hidden: true }, [
              el(doc, "div", { id: "sidehead" }, [sp("sidetitle"), spacer(), b("sidewrap", t2("Wrap"), t2("Wrap long lines"), { class: "tog on" }), b("sideclose", "\u2715", t2("Close the panel (Alt+Enter)"))]),
              el(doc, "div", { id: "sidemeta" }),
              el(doc, "pre", { id: "sidebody" }),
              el(doc, "textarea", { id: "sidetext", spellcheck: "false", hidden: true }),
              el(doc, "div", { id: "sidefoot" }, [
                sp("sideerr"),
                spacer(),
                b("sidecopy", t2("Copy"), t2("Copy the value as it is")),
                b("sidecopyfmt", t2("Copy formatted"), t2("Copy the formatted JSON"), { hidden: true }),
                b("sideedit", t2("Edit"), t2("Edit the value in this panel"), { hidden: true }),
                b("sideapply", t2("Apply"), t2("Apply (Ctrl+Enter)"), { class: "primary", hidden: true }),
                b("sidecancel", t2("Cancel"), t2("Cancel editing (Esc)"), { hidden: true })
              ])
            ])
          ]),
          el(doc, "div", { id: "selbar", hidden: true }),
          // a consulta está rodando: barra animada, tempo decorrido, o comando e o botão de cancelar (consultas longas)
          el(doc, "div", { id: "run", hidden: true }, [
            el(doc, "div", { class: "runbar" }, [el(doc, "i")]),
            el(doc, "div", { class: "runline" }, [el(doc, "span", { class: "spin" }), sp("runtext"), sp("runtime"), spacer(), b("runcancel", t2("Cancel"), t2("Cancel the query"))]),
            el(doc, "pre", { id: "runsql" })
          ]),
          el(doc, "div", { id: "note" }),
          // comando que não devolve tabela (INSERT, UPDATE, DELETE, DDL...): a mensagem de sucesso e, embaixo, o comando executado
          el(doc, "div", { id: "cmd", hidden: true }, [
            el(doc, "div", { class: "cmdhead" }, [sp("cmdlabel"), spacer(), b("cmdcopy", t2("Copy command"), t2("Copy the command that was executed"))]),
            el(doc, "pre", { id: "cmdtext" })
          ]),
          el(doc, "div", { id: "menu", class: "menu", hidden: true })
        ]);
      }
      function mount(options) {
        const { t: t2, tn, num } = options.i18n || I18n2;
        const container = options.container;
        const doc = container.ownerDocument;
        const win = doc.defaultView || root;
        const host = options.host;
        let disposed = false;
        const post = (m) => {
          if (!disposed) host.post(m);
        };
        const features = Object.assign({ limit: true, cancel: true, export: true, copy: true, zebra: true, find: true, side: true }, options.features || {});
        const rootEl = skeleton(doc, options.i18n);
        container.appendChild(rootEl);
        const inst = { rootEl };
        const $ = (id) => rootEl.querySelector("#" + id);
        const ui = {
          title: $("title"),
          stats: $("stats"),
          copy: $("copy"),
          exp: $("export"),
          cancel: $("cancel"),
          findbtn: $("findbtn"),
          sidetoggle: $("sidetoggle"),
          zebra: $("zebra"),
          limit: $("limit"),
          toolbar: $("toolbar"),
          main: $("main"),
          scroll: $("scroll"),
          sizer: $("sizer"),
          header: $("header"),
          rows: $("rows"),
          note: $("note"),
          tbar: $("tbar"),
          filter: $("filter"),
          refresh: $("refresh"),
          prev: $("prev"),
          next: $("next"),
          pageinfo: $("pageinfo"),
          editbtns: $("editbtns"),
          add: $("add"),
          del: $("del"),
          save: $("save"),
          discard: $("discard"),
          menu: $("menu"),
          selbar: $("selbar"),
          find: $("find"),
          findq: $("findq"),
          findcase: $("findcase"),
          findre: $("findre"),
          findcount: $("findcount"),
          findprev: $("findprev"),
          findnext: $("findnext"),
          findclose: $("findclose"),
          split: $("split"),
          side: $("side"),
          sidetitle: $("sidetitle"),
          sidemeta: $("sidemeta"),
          sidebody: $("sidebody"),
          sidetext: $("sidetext"),
          sideerr: $("sideerr"),
          sidewrap: $("sidewrap"),
          sideclose: $("sideclose"),
          sidecopy: $("sidecopy"),
          sidecopyfmt: $("sidecopyfmt"),
          sideedit: $("sideedit"),
          sideapply: $("sideapply"),
          sidecancel: $("sidecancel"),
          run: $("run"),
          runtext: $("runtext"),
          runtime: $("runtime"),
          runsql: $("runsql"),
          runcancel: $("runcancel"),
          cmd: $("cmd"),
          cmdlabel: $("cmdlabel"),
          cmdtext: $("cmdtext"),
          cmdcopy: $("cmdcopy")
        };
        const FK_ROOM = 18;
        const ROW_H2 = 24, HEAD_H2 = 34, RN_W = 52, BUFFER = 8, MAX_SAMPLE = 200, FIND_MAX = 5e4, LINE_H = 22, EDIT_LINES = 10;
        const TEST = !!options.test;
        const FILTER_PLACEHOLDER = ui.filter.placeholder;
        const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
        const activeEl = () => container.getRootNode().activeElement;
        const peeks = Peeks.create({
          host: $("gridwrap"),
          post: (m) => post(m),
          clip: () => {
            const s = ui.scroll.getBoundingClientRect();
            return { top: s.top + HEAD_H2, bottom: s.bottom };
          },
          changed: () => {
            if (TEST) post(snapshot());
          }
        });
        let mode = "note";
        let runStart = 0, runTimer = 0;
        let cmdFull = "";
        let cols = [], rows = [], widths = [], totalW = 0;
        let origRows = [], perm = null;
        let truncatedRows = 0;
        let custom = { sig: "", map: /* @__PURE__ */ new Map(), order: null, sort: [] };
        let order = [], posArr = [];
        let sel = null, rng = null, selRows = /* @__PURE__ */ new Set(), anchor = null;
        let tbl = null;
        let rel = null;
        let ed = null;
        let editNote = "";
        let pend = fresh();
        let editor = null;
        let busy = false;
        let lastError = "";
        let lastCopy = "";
        let lastRows = null;
        let zebra = false;
        let prefLimits = { maxRows: { rows: 200, all: false }, previewRows: { rows: 200, all: false }, allRowsLimit: 1e8 };
        let resLimit = null, lastLimitMsg = null;
        let subs = [], subTimer = 0;
        function fresh() {
          return { edits: /* @__PURE__ */ new Map(), inserts: [], deletes: /* @__PURE__ */ new Set() };
        }
        const setOrder = (o) => {
          order = o;
          posArr = [];
          o.forEach((c, p) => {
            posArr[c] = p;
          });
        };
        const total = () => rows.length + pend.inserts.length;
        const isNew = (r) => r >= rows.length;
        function getVal(r, c) {
          if (isNew(r)) return pend.inserts[r - rows.length][c];
          const e = pend.edits.get(r);
          return e && e.has(c) ? e.get(c) : rows[r][c];
        }
        const isDirty = (r, c) => isNew(r) ? pend.inserts[r - rows.length][c] !== void 0 : !!(pend.edits.get(r) && pend.edits.get(r).has(c));
        const cellText = (v) => v === void 0 ? "DEFAULT" : G.display(v);
        const copyText = (v) => v === null || v === void 0 ? "" : G.display(v);
        const canEdit = (r, c) => !!ed && ed.editable && cols[c].editable && !pend.deletes.has(r) && !busy;
        const colLeft = (c) => {
          let x = RN_W;
          for (const k of order) {
            if (k === c) break;
            x += widths[k];
          }
          return x;
        };
        const pendingCount = () => G.countChanges(pend);
        const curSort = () => tbl ? tbl.sort : custom.sort;
        function copyOut(text) {
          lastCopy = text;
          post({ type: "copy", text });
        }
        function setMode(next, title) {
          mode = next;
          const data = next === "grid" || next === "table";
          rootEl.classList.toggle("only-note", !data);
          rootEl.classList.toggle("running", next === "running");
          ui.title.textContent = title || "";
          ui.cancel.hidden = true;
          if (next !== "running") stopRunning();
          showCommand("");
          ui.copy.hidden = !data || !features.copy;
          ui.exp.hidden = !data || !features.export;
          ui.findbtn.hidden = !data || !features.find;
          ui.sidetoggle.hidden = !data || !features.side;
          ui.zebra.hidden = !data || !features.zebra;
          ui.limit.hidden = !data || !features.limit;
          setStats("", false);
          refreshLimit();
          ui.tbar.hidden = next !== "table";
          const editRes = next === "grid" && !!ed;
          placeEditButtons(editRes);
          ui.editbtns.hidden = !(next === "table" || editRes);
          ui.note.className = next === "error" ? "error" : "";
          if (!data) {
            ui.stats.textContent = "";
            closeFind();
            closeSide();
          }
        }
        function placeEditButtons(inToolbar) {
          if (inToolbar) {
            if (ui.editbtns.parentElement !== ui.toolbar) ui.toolbar.insertBefore(ui.editbtns, ui.limit.nextSibling);
          } else if (ui.editbtns.parentElement !== ui.tbar) ui.tbar.appendChild(ui.editbtns);
        }
        function elapsedText(ms) {
          const s = Math.max(0, ms) / 1e3;
          if (s < 10) return t2("{0} s", s.toFixed(1));
          if (s < 60) return t2("{0} s", Math.floor(s));
          return t2("{0} min {1} s", Math.floor(s / 60), String(Math.floor(s % 60)).padStart(2, "0"));
        }
        function tickRunning() {
          ui.runtime.textContent = elapsedText(Date.now() - runStart);
        }
        function stopRunning() {
          clearInterval(runTimer);
          runTimer = 0;
          runStart = 0;
          ui.run.hidden = true;
        }
        function showRunning(msg) {
          ui.run.hidden = false;
          if (!runStart || msg.startedAt) runStart = msg.startedAt || Date.now();
          ui.runtext.textContent = msg.of > 1 ? t2("Running command {0} of {1}\u2026", msg.step, msg.of) : t2("Running\u2026");
          ui.runsql.textContent = clipText(msg.sql, 1500);
          ui.runsql.hidden = !msg.sql;
          ui.runcancel.hidden = !features.cancel;
          tickRunning();
          if (!runTimer) runTimer = setInterval(tickRunning, 200);
          ui.note.textContent = "";
          if (TEST) post(snapshot());
        }
        function clipText(text, max) {
          const s = String(text || "").trim();
          return s.length > max ? s.slice(0, max - 1) + "\u2026" : s;
        }
        function showCommand(sql) {
          const text = clipText(sql, 4e3);
          ui.cmd.hidden = !text;
          rootEl.classList.toggle("has-cmd", !!text);
          ui.cmdtext.textContent = text;
          ui.cmdlabel.textContent = text ? t2("Command") : "";
          ui.cmdcopy.hidden = !features.copy;
          cmdFull = text ? String(sql).trim() : "";
        }
        function showNote(text, level) {
          ui.note.className = level === "error" ? "error" : level === "warn" ? "warn" : "";
          ui.note.textContent = text || "";
        }
        function measure() {
          widths = cols.map((c, i) => {
            let len = Math.max(c.name.length + (c.pk ? 3 : 0), c.type.length * 0.8, 4);
            const n = Math.min(rows.length, MAX_SAMPLE);
            for (let r = 0; r < n; r++) {
              const l = G.display(rows[r][i]).length;
              if (l > len) len = l;
            }
            return Math.round(Math.min(Math.max(len * 7.6 + 24 + (c.fk ? FK_ROOM : 0), 64), 400));
          });
          cols.forEach((c, i) => {
            const w = custom.map.get(G.widthKey(i, c.name));
            if (w !== void 0) widths[i] = w;
          });
          totalW = RN_W + widths.reduce((a, b) => a + b, 0);
        }
        function adoptView() {
          custom = G.reconcileView(custom, cols);
          setOrder(custom.order && custom.order.length === cols.length ? custom.order.slice() : G.identityOrder(cols.length));
        }
        function buildHeader() {
          const frag = doc.createDocumentFragment();
          const rn = doc.createElement("div");
          rn.className = "hcell rn";
          rn.style.width = RN_W + "px";
          rn.style.height = HEAD_H2 + "px";
          frag.appendChild(rn);
          const sort = curSort();
          for (const i of order) {
            const c = cols[i];
            const h = doc.createElement("div");
            h.className = "hcell sortable" + (c.numeric ? " num" : "");
            h.style.width = widths[i] + "px";
            h.style.height = HEAD_H2 + "px";
            h.dataset.c = String(i);
            h.title = t2("{0} ({1}) \u2014 click to sort (Shift: several columns) \xB7 drag to move", c.name, c.type);
            const name = doc.createElement("span");
            name.className = "name";
            let label = c.name;
            const k = sort.findIndex((s) => s.column === c.name);
            if (k >= 0) label += (sort[k].desc ? " \u25BC" : " \u25B2") + (sort.length > 1 ? k + 1 : "");
            name.textContent = label;
            if (c.pk) {
              const b = doc.createElement("span");
              b.className = "badge";
              b.textContent = "PK";
              name.prepend(b);
            }
            const type = doc.createElement("span");
            type.className = "type";
            type.textContent = c.type;
            const grip = doc.createElement("div");
            grip.className = "rsz";
            grip.dataset.c = String(i);
            grip.title = t2("Drag to resize \xB7 double-click fits to content");
            h.append(name, type, grip);
            frag.appendChild(h);
          }
          ui.header.replaceChildren(frag);
          ui.header.style.width = totalW + "px";
        }
        function updateSizer() {
          ui.sizer.style.width = totalW + "px";
          ui.sizer.style.height = HEAD_H2 + total() * ROW_H2 + "px";
        }
        const MARKS = ["sel", "inr", "et", "eb", "el", "er", "hit", "hitcur"];
        const hasMulti = () => !!(sel && rng && (rng.r !== sel.r || rng.c !== sel.c));
        function rect() {
          if (!sel) return null;
          const e = rng || sel;
          const pa = posArr[sel.c], pb = posArr[e.c];
          return { r1: Math.min(sel.r, e.r), r2: Math.max(sel.r, e.r), p1: Math.min(pa, pb), p2: Math.max(pa, pb), multi: hasMulti() };
        }
        function marksFor(R, r, c) {
          const out = [];
          if (sel && sel.r === r && sel.c === c) out.push("sel");
          if (R && R.multi) {
            const p = posArr[c];
            if (r >= R.r1 && r <= R.r2 && p >= R.p1 && p <= R.p2) {
              out.push("inr");
              if (r === R.r1) out.push("et");
              if (r === R.r2) out.push("eb");
              if (p === R.p1) out.push("el");
              if (p === R.p2) out.push("er");
            }
          }
          if (find.set.size > 0) {
            const k = r * cols.length + c;
            if (find.set.has(k)) out.push(k === find.curKey ? "hitcur" : "hit");
          }
          return out;
        }
        function paintMarks() {
          const R = rect();
          for (const el2 of ui.rows.querySelectorAll(".cell[data-r]")) {
            el2.classList.remove(...MARKS);
            const m = marksFor(R, Number(el2.dataset.r), Number(el2.dataset.c));
            if (m.length) el2.classList.add(...m);
          }
        }
        function render() {
          const top = ui.scroll.scrollTop;
          const viewH = Math.max(0, ui.scroll.clientHeight - HEAD_H2);
          const n = total();
          const first = Math.max(0, Math.floor(top / ROW_H2) - BUFFER);
          const last = Math.min(n, Math.ceil((top + viewH) / ROW_H2) + BUFFER);
          ui.rows.style.top = HEAD_H2 + "px";
          ui.rows.style.transform = "translateY(" + first * ROW_H2 + "px)";
          ui.rows.style.width = totalW + "px";
          const R = rect();
          const frag = doc.createDocumentFragment();
          for (let r = first; r < last; r++) {
            const row = doc.createElement("div");
            row.className = "row" + (r % 2 === 1 ? " alt" : "") + (isNew(r) ? " newrow" : "") + (pend.deletes.has(r) ? " deleted" : "") + (selRows.has(r) ? " rsel" : "");
            row.style.height = ROW_H2 + "px";
            const rn = doc.createElement("div");
            rn.className = "cell rn";
            rn.style.width = RN_W + "px";
            rn.style.height = ROW_H2 + "px";
            rn.style.lineHeight = ROW_H2 + "px";
            rn.dataset.rn = String(r);
            rn.textContent = isNew(r) ? "+" : String(r + 1);
            row.appendChild(rn);
            for (const c of order) {
              const cell = doc.createElement("div");
              const v = getVal(r, c);
              let cls = "cell";
              if (cols[c].numeric) cls += " num";
              if (v === null) cls += " null";
              if (v === void 0) cls += " dflt";
              if (ed && isDirty(r, c)) cls += " dirty";
              if (rel && cols[c].fk) cls += v !== null && v !== void 0 ? " fkc fk" : " fkc";
              const m = marksFor(R, r, c);
              if (m.length) cls += " " + m.join(" ");
              cell.className = cls;
              cell.style.width = widths[c] + "px";
              cell.style.height = ROW_H2 + "px";
              cell.style.lineHeight = ROW_H2 + "px";
              cell.dataset.r = String(r);
              cell.dataset.c = String(c);
              const text = cellText(v);
              cell.textContent = text;
              if (text.length > 30) cell.title = text.length > 600 ? text.slice(0, 600) + "\u2026" : text;
              if (rel && cols[c].fk && v !== null && v !== void 0) {
                const fi = fkAt(r, c);
                if (fi >= 0) cell.appendChild(Peeks.button(G.fkTip(rel.fks[fi], valuesOf(r, rel.fks[fi].columns), fkNumeric(fi)), doc));
              }
              row.appendChild(cell);
            }
            frag.appendChild(row);
          }
          ui.rows.replaceChildren(frag);
        }
        let raf = 0;
        const scheduleRender = () => {
          if (!raf && !disposed) raf = win.requestAnimationFrame(() => {
            raf = 0;
            render();
            peeks.place();
          });
        };
        function postRendered() {
          post({ type: "rendered", mode: mode === "table" ? "grid" : mode, visibleRows: ui.rows.childElementCount, columns: cols.length });
          if (TEST) post(snapshot());
        }
        function dataChanged() {
          if (find.open && find.q) runFind(true);
          updateSelBar();
          refreshSide();
          pushView();
        }
        function pushView() {
          if (mode === "grid") post({ type: "view", view: viewInfo() });
        }
        function applySort() {
          if (tbl) return;
          if (custom.sort.length === 0) {
            rows = origRows;
            perm = null;
          } else {
            perm = G.sortPermutation(origRows, cols, custom.sort);
            rows = perm.map((i) => origRows[i]);
          }
        }
        function resultNote(res, limit = resLimit) {
          let head;
          if (res.truncated) {
            const n = num(res.rowCount);
            head = (limit && limit.all ? t2('Result cut at {0} rows, the "all rows" ceiling (setting dbaser.allRowsLimit).', n) : t2('Result limited to {0} rows (setting dbaser.maxRows): there are more in the database. Change the limit with the "Limit" button in the toolbar, or choose "All rows".', n)) + (custom.sort.length ? " " + t2("The sort applies only to these rows.") : "");
          } else head = res.rowCount === 0 ? t2("No rows returned.") : res.message || "";
          return [head, editNote].filter(Boolean).join("\n");
        }
        const showResultNote = () => {
          if (lastRes) showNote(resultNote(lastRes), lastRes.truncated ? "warn" : void 0);
        };
        let lastRes = null;
        function showResult(msg) {
          const res = msg.result;
          const keep = !!msg.keepScroll;
          const prevSel = keep && sel && cols[sel.c] ? { r: sel.r, name: cols[sel.c].name } : null;
          tbl = null;
          busy = false;
          pend = fresh();
          closeEditor();
          closeSideEdit();
          closeMenu();
          selRows = /* @__PURE__ */ new Set();
          peeks.closeAll();
          const edit = msg.edit && Array.isArray(msg.edit.columns) ? msg.edit : null;
          ed = edit ? { editable: true, primaryKey: edit.primaryKey || [], canInsert: edit.canInsert !== false, canDelete: edit.canDelete !== false, table: edit.table } : null;
          editNote = edit ? "" : msg.editNote || "";
          const r0 = msg.relations;
          rel = r0 && Array.isArray(r0.fks) && Array.isArray(r0.incoming) ? { fks: r0.fks, incoming: r0.incoming } : null;
          const fkMeta = (name) => rel ? { fk: rel.fks.some((f) => f.columns.includes(name)), fks: rel.fks.flatMap((f, i) => f.columns.includes(name) ? [i] : []) } : {};
          cols = res.columns.map((c, i) => {
            if (!edit) return { name: c.name, type: c.type, numeric: G.isNumericType(c.type), ...fkMeta(c.name) };
            const m = (edit.columns[i] && edit.columns[i].name === c.name ? edit.columns[i] : edit.columns.find((x) => x.name === c.name)) || {};
            const type = m.type || c.type;
            return { name: c.name, type, numeric: G.isNumericType(type), family: m.family || "text", nullable: m.nullable !== false, pk: !!m.pk, auto: !!m.auto, editable: !!m.editable, ...fkMeta(c.name) };
          });
          origRows = res.rows;
          lastRes = res;
          resLimit = msg.limit || null;
          sel = null;
          rng = null;
          anchor = null;
          if (cols.length === 0) {
            rows = origRows;
            perm = null;
            ed = null;
            rel = null;
            setOrder([]);
            setMode("note", msg.title);
            ui.note.textContent = res.message || t2("Command executed.");
            showCommand(msg.sql);
            setStats(res.durationMs + " ms", false);
            post({ type: "rendered", mode: "note", visibleRows: 0, columns: 0 });
            return;
          }
          adoptView();
          applySort();
          setMode("grid", msg.title);
          measure();
          buildHeader();
          updateSizer();
          if (!keep) {
            ui.scroll.scrollTop = 0;
            ui.scroll.scrollLeft = 0;
          } else if (prevSel) {
            const c = cols.findIndex((x) => x.name === prevSel.name);
            if (c >= 0 && prevSel.r < total()) sel = { r: prevSel.r, c };
          }
          setStats((res.truncated ? t2("{0}+ rows", num(res.rowCount)) : tn("{1} row", "{1} rows", res.rowCount, num(res.rowCount))) + " \xB7 " + res.durationMs + " ms", !!res.truncated);
          refreshLimit();
          if (ed) {
            ui.add.hidden = !ed.canInsert;
            ui.del.hidden = !ed.canDelete;
            ui.save.hidden = false;
            ui.discard.hidden = false;
          }
          const notice = msg.notice || "";
          const level = res.truncated || notice && msg.noticeLevel === "warn" ? "warn" : notice && msg.noticeLevel === "error" ? "error" : void 0;
          showNote([notice, resultNote(res, resLimit)].filter(Boolean).join("\n"), level);
          updateButtons();
          render();
          dataChanged();
          postRendered();
        }
        function showTable(msg) {
          const res = msg.result;
          tbl = msg.table;
          ed = tbl;
          rel = tbl;
          editNote = "";
          busy = false;
          closeEditor();
          closeSideEdit();
          closeMenu();
          cols = res.columns.map((c) => {
            const m = tbl.columns.find((x) => x.name === c.name) || {};
            const type = m.type || c.type;
            return {
              name: c.name,
              type,
              numeric: G.isNumericType(type),
              family: m.family || "text",
              nullable: m.nullable !== false,
              pk: !!m.pk,
              auto: !!m.auto,
              editable: !!m.editable,
              fk: tbl.fks.some((f) => f.columns.includes(c.name)),
              fks: tbl.fks.flatMap((f, i) => f.columns.includes(c.name) ? [i] : [])
            };
          });
          peeks.closeAll();
          rows = res.rows;
          origRows = rows;
          perm = null;
          lastRes = null;
          adoptView();
          pend = fresh();
          sel = null;
          rng = null;
          selRows = /* @__PURE__ */ new Set();
          anchor = null;
          setMode("table", msg.title);
          measure();
          buildHeader();
          updateSizer();
          if (!msg.keepScroll) {
            ui.scroll.scrollTop = 0;
            ui.scroll.scrollLeft = 0;
          }
          if (activeEl() !== ui.filter) ui.filter.value = tbl.filter;
          const from = rows.length === 0 ? 0 : tbl.page * tbl.pageSize + 1;
          ui.pageinfo.textContent = rows.length === 0 ? t2("no rows") : t2("rows {0}\u2013{1}", num(from), num(from + rows.length - 1));
          setStats(res.durationMs + " ms" + (tbl.editable ? "" : " \xB7 " + t2("read-only")), false);
          ui.stats.title = tbl.readOnlyReason || "";
          refreshLimit();
          for (const b of [ui.add, ui.del, ui.save, ui.discard]) b.hidden = !tbl.editable;
          ui.add.hidden = ui.add.hidden || tbl.canInsert === false;
          ui.del.hidden = ui.del.hidden || tbl.canDelete === false;
          ui.filter.placeholder = tbl.placeholder || FILTER_PLACEHOLDER;
          showNote(msg.notice || (rows.length === 0 ? t2("No rows.") : tbl.editable ? "" : tbl.readOnlyReason || ""), msg.notice ? msg.noticeLevel || "warn" : void 0);
          updateButtons();
          render();
          dataChanged();
          postRendered();
        }
        function updateButtons() {
          if (!ed) return;
          const n = pendingCount();
          ui.save.textContent = n > 0 ? t2("Save ({0})", n) : t2("Save");
          ui.save.disabled = n === 0 || busy;
          ui.discard.disabled = n === 0 || busy;
          ui.add.disabled = busy;
          ui.del.disabled = busy || targetRows().length === 0;
          if (!tbl) return;
          ui.prev.disabled = busy || tbl.page === 0;
          ui.next.disabled = busy || !tbl.hasNext;
          ui.refresh.disabled = busy;
        }
        function requestLoad(over) {
          if (!tbl || busy) return;
          const filter = ui.filter.value;
          const page = filter.trim() !== tbl.filter.trim() ? 0 : tbl.page;
          post({ type: "load", filter, sort: tbl.sort, page, dirty: pendingCount() > 0, ...over });
        }
        function targetRows() {
          if (selRows.size > 0) return [...selRows].sort((a, b) => a - b);
          return sel ? [sel.r] : [];
        }
        function ensureVisible(cell) {
          const target = cell || sel;
          if (!target) return;
          const top = target.r * ROW_H2, viewH = ui.scroll.clientHeight - HEAD_H2;
          if (top < ui.scroll.scrollTop) ui.scroll.scrollTop = top;
          else if (top + ROW_H2 > ui.scroll.scrollTop + viewH) ui.scroll.scrollTop = top + ROW_H2 - viewH;
          const left = colLeft(target.c), right = left + widths[target.c];
          if (left - RN_W < ui.scroll.scrollLeft) ui.scroll.scrollLeft = left - RN_W;
          else if (right > ui.scroll.scrollLeft + ui.scroll.clientWidth) ui.scroll.scrollLeft = right - ui.scroll.clientWidth;
        }
        function selectionChanged() {
          updateButtons();
          paintMarks();
          updateSelBar();
          refreshSide();
        }
        function moveSel(dr, dc, extend) {
          if (!total() || !cols.length) return;
          const base = extend && sel ? rng || sel : sel || { r: 0, c: order[0] };
          const next = { r: clamp(base.r + dr, 0, total() - 1), c: order[clamp(posArr[base.c] + dc, 0, cols.length - 1)] };
          placeSel(next, extend);
        }
        function placeSel(next, extend) {
          if (extend && sel) rng = next.r === sel.r && next.c === sel.c ? null : next;
          else {
            sel = next;
            rng = null;
          }
          ensureVisible(extend && rng ? rng : sel);
          selectionChanged();
        }
        function selectAll() {
          if (!total() || !cols.length) return;
          sel = { r: 0, c: order[0] };
          rng = total() === 1 && cols.length === 1 ? null : { r: total() - 1, c: order[order.length - 1] };
          selectionChanged();
        }
        function rangeText(withHeader) {
          const R = rect();
          if (!R) return "";
          const clean = (v) => copyText(v).replace(/[\t\r\n]+/g, " ");
          const lines = [];
          if (withHeader) lines.push(order.slice(R.p1, R.p2 + 1).map((c) => cols[c].name).join("	"));
          for (let r = R.r1; r <= R.r2; r++) lines.push(order.slice(R.p1, R.p2 + 1).map((c) => clean(getVal(r, c))).join("	"));
          return lines.join("\n");
        }
        function copySelection(withHeader) {
          if (!sel) return;
          if (hasMulti() || withHeader) copyOut(rangeText(withHeader));
          else copyOut(copyText(getVal(sel.r, sel.c)));
        }
        let selStats = null, selBarTimer = 0;
        function updateSelBar() {
          clearTimeout(selBarTimer);
          const R = rect();
          if (!R || !R.multi) {
            ui.selbar.hidden = true;
            ui.selbar.replaceChildren();
            selStats = null;
            return;
          }
          const n = (R.r2 - R.r1 + 1) * (R.p2 - R.p1 + 1);
          if (n > 2e4 && !updateSelBar.now) {
            selBarTimer = setTimeout(() => {
              updateSelBar.now = true;
              updateSelBar();
              updateSelBar.now = false;
            }, 60);
            return;
          }
          const values = new Array(n), flags = new Array(n);
          let k = 0;
          for (let r = R.r1; r <= R.r2; r++) {
            for (let p = R.p1; p <= R.p2; p++) {
              const c = order[p];
              values[k] = getVal(r, c);
              flags[k++] = cols[c].numeric;
            }
          }
          const s = G.summarize(values, flags);
          selStats = { ...s, rows: R.r2 - R.r1 + 1, cols: R.p2 - R.p1 + 1 };
          const frag = doc.createDocumentFragment();
          const chip = (label, raw, shown) => {
            const e = doc.createElement("span");
            e.className = "stat";
            e.title = t2("Click to copy {0}", raw);
            const b = doc.createElement("b");
            b.textContent = label;
            e.append(b, shown);
            e.dataset.raw = raw;
            frag.appendChild(e);
          };
          const dim = doc.createElement("span");
          dim.className = "dim";
          dim.textContent = t2("{0} cells ({1} \xD7 {2})", num(s.cells), num(selStats.rows), selStats.cols) + (s.nulls ? " \xB7 " + t2("{0} null", num(s.nulls)) : "");
          frag.appendChild(dim);
          if (s.numbers > 0) {
            chip(t2("Sum"), s.sum, G.groupDecimal(s.sum));
            chip(t2("Average"), s.avg, G.groupDecimal(s.avg));
            chip(t2("Min"), s.min, G.groupDecimal(s.min));
            chip(t2("Max"), s.max, G.groupDecimal(s.max));
            chip(t2("Numbers"), String(s.numbers), num(s.numbers));
          }
          ui.selbar.replaceChildren(frag);
          ui.selbar.hidden = false;
        }
        ui.selbar.addEventListener("click", (e) => {
          const chip = e.target.closest(".stat");
          if (!chip) return;
          copyOut(chip.dataset.raw);
          chip.classList.add("copied");
          setTimeout(() => chip.classList.remove("copied"), 700);
        });
        function setCell(r, c, v) {
          if (isNew(r)) {
            pend.inserts[r - rows.length][c] = v;
          } else {
            let e = pend.edits.get(r);
            if (G.sameValue(rows[r][c], v)) {
              if (e) {
                e.delete(c);
                if (e.size === 0) pend.edits.delete(r);
              }
            } else {
              if (!e) pend.edits.set(r, e = /* @__PURE__ */ new Map());
              e.set(c, v);
            }
          }
          updateButtons();
          render();
          dataChanged();
        }
        function applyText(r, c, text) {
          const res = G.parseInput(text, cols[c], getVal(r, c));
          lastError = res.ok ? "" : res.error;
          if (!res.ok) return res.error;
          setCell(r, c, res.value);
          return "";
        }
        let textCtx = null;
        function textMeasurer() {
          textCtx = textCtx || doc.createElement("canvas").getContext("2d");
          const body = win.getComputedStyle(rootEl);
          const head = ui.header.querySelector(".hcell[data-c]");
          const ui2 = head ? win.getComputedStyle(head).fontFamily : body.fontFamily;
          return (text, kind) => {
            textCtx.font = kind === "head" ? "600 " + body.fontSize + " " + ui2 : kind === "type" ? "10px " + ui2 : body.fontSize + " " + body.fontFamily;
            return textCtx.measureText(text).width;
          };
        }
        function caretAtPoint(cellEl, clientX, r, c) {
          const text = G.editText(getVal(r, c)).replace(/[\r\n]/g, " ");
          const m = textMeasurer();
          const box = cellEl.getBoundingClientRect();
          const tw = m(text, "cell");
          const startX = cols[c].numeric ? Math.max(8, box.width - 8 - tw) : 8;
          return G.charIndexAtX(text, clientX - box.left - startX, (str) => m(str, "cell"));
        }
        function autosize(input) {
          const lines = input.value.split("\n").length;
          input.style.height = Math.min(lines, EDIT_LINES) * LINE_H + 2 + "px";
          input.style.overflowY = lines > EDIT_LINES ? "auto" : "hidden";
        }
        function beginEdit(r, c, initial, caret) {
          if (!canEdit(r, c)) return;
          if (!leaveEdits()) return;
          sel = { r, c };
          rng = null;
          ensureVisible();
          paintMarks();
          updateButtons();
          const input = doc.createElement("textarea");
          input.className = "editor" + (cols[c].numeric ? " num" : "");
          input.spellcheck = false;
          input.wrap = "off";
          input.rows = 1;
          const text = initial !== void 0 ? initial : G.editText(getVal(r, c));
          input.value = text;
          input.style.left = colLeft(c) + "px";
          input.style.top = HEAD_H2 + r * ROW_H2 + "px";
          input.style.width = widths[c] + "px";
          autosize(input);
          const btn = doc.createElement("button");
          btn.className = "editor-expand";
          btn.textContent = "\u2922";
          btn.title = t2("Edit in the value panel (long text, multiple lines, JSON)");
          btn.style.left = colLeft(c) + widths[c] + 2 + "px";
          btn.style.top = HEAD_H2 + r * ROW_H2 + "px";
          btn.addEventListener("mousedown", (e) => e.preventDefault());
          btn.addEventListener("click", () => {
            const typed = input.value;
            closeEditor();
            openSide();
            startSideEdit(typed);
          });
          editor = { r, c, input, orig: getVal(r, c), btn };
          ui.sizer.append(input, btn);
          input.focus();
          if (caret === "all") input.setSelectionRange(0, text.length);
          else {
            const at = typeof caret === "number" ? clamp(caret, 0, text.length) : text.length;
            input.setSelectionRange(at, at);
          }
          input.addEventListener("input", () => {
            autosize(input);
            input.classList.remove("invalid");
            input.title = "";
          });
          input.addEventListener("keydown", (e) => {
            e.stopPropagation();
            if (e.key === "Enter" && e.altKey) {
              e.preventDefault();
              input.setRangeText("\n", input.selectionStart, input.selectionEnd, "end");
              autosize(input);
              return;
            }
            if (e.key === "Enter" && e.shiftKey) {
              setTimeout(() => autosize(input), 0);
              return;
            }
            if (e.key === "Enter") {
              e.preventDefault();
              if (commitEditor()) {
                moveSel(1, 0);
                ui.scroll.focus();
              }
            } else if (e.key === "Escape") {
              e.preventDefault();
              closeEditor();
              ui.scroll.focus();
            } else if (e.key === "Tab") {
              e.preventDefault();
              if (commitEditor()) {
                moveSel(0, e.shiftKey ? -1 : 1);
                ui.scroll.focus();
              }
            }
          });
          input.addEventListener("blur", () => {
            if (editor && editor.input === input && !commitEditor()) closeEditor();
          });
        }
        function commitEditor() {
          if (!editor) return true;
          const { r, c, input } = editor;
          const err = applyText(r, c, input.value);
          if (err) {
            input.classList.add("invalid");
            input.title = err;
            showNote(err, "error");
            return false;
          }
          closeEditor();
          return true;
        }
        function closeEditor() {
          if (!editor) return;
          const { input, btn } = editor;
          editor = null;
          input.remove();
          btn.remove();
        }
        function leaveEdits() {
          return commitEditor() && commitSideEdit();
        }
        function addRow() {
          if (!ed || !ed.editable || ed.canInsert === false || busy) return;
          if (!leaveEdits()) return;
          pend.inserts.push(new Array(cols.length).fill(void 0));
          updateSizer();
          const r = total() - 1;
          sel = { r, c: Math.max(0, cols.findIndex((c) => c.editable && !c.auto)) };
          rng = null;
          selRows = /* @__PURE__ */ new Set();
          updateButtons();
          ensureVisible();
          render();
          dataChanged();
        }
        function deleteRows() {
          if (!ed || !ed.editable || ed.canDelete === false || busy) return;
          if (!leaveEdits()) return;
          const targets = targetRows();
          if (targets.length === 0) return;
          const fromNew = targets.filter(isNew).sort((a, b) => b - a);
          const loaded = targets.filter((r) => !isNew(r));
          for (const r of fromNew) pend.inserts.splice(r - rows.length, 1);
          const allMarked = loaded.length > 0 && loaded.every((r) => pend.deletes.has(r));
          for (const r of loaded) {
            if (allMarked) pend.deletes.delete(r);
            else {
              pend.deletes.add(r);
              pend.edits.delete(r);
            }
          }
          if (fromNew.length > 0) {
            sel = null;
            rng = null;
            selRows = /* @__PURE__ */ new Set();
          }
          updateSizer();
          updateButtons();
          render();
          dataChanged();
        }
        function discard() {
          closeEditor();
          closeSideEdit();
          pend = fresh();
          selRows = /* @__PURE__ */ new Set();
          if (sel && sel.r >= total()) {
            sel = null;
            rng = null;
          }
          updateSizer();
          updateButtons();
          if (tbl) showNote(!tbl.editable ? tbl.readOnlyReason || "" : "");
          else showResultNote();
          render();
          dataChanged();
        }
        function save() {
          if (!ed || !ed.editable || busy) return;
          if (!leaveEdits()) return;
          if (pendingCount() === 0) return;
          busy = true;
          updateButtons();
          showNote(t2("Saving\u2026"));
          post({ type: "commit", changes: G.buildChanges(rows, cols, pend, ed.primaryKey) });
        }
        function nullRange() {
          const R = rect();
          if (!R) return;
          for (let r = R.r1; r <= R.r2; r++) {
            for (let p = R.p1; p <= R.p2; p++) {
              const c = order[p];
              if (canEdit(r, c) && cols[c].nullable) setCell(r, c, null);
            }
          }
        }
        const valuesOf = (r, names) => names.map((n) => getVal(r, cols.findIndex((c) => c.name === n)));
        function gotoFk(r, index) {
          const fk = rel.fks[index];
          const values = valuesOf(r, fk.columns);
          if (values.some((v) => v === null || v === void 0)) return;
          post({ type: "goto", index, values });
        }
        function fkAt(r, c) {
          if (!rel) return -1;
          for (const i of cols[c].fks || []) if (valuesOf(r, rel.fks[i].columns).every((v) => v !== null && v !== void 0)) return i;
          return -1;
        }
        const fkNumeric = (i) => rel.fks[i].columns.map((n) => {
          const k = cols.find((x) => x.name === n);
          return !!k && !!k.numeric;
        });
        function rowRect(r) {
          const s = ui.scroll.getBoundingClientRect();
          const top = s.top + HEAD_H2 + r * ROW_H2 - ui.scroll.scrollTop;
          return { top, bottom: top + ROW_H2, left: s.left, right: s.right };
        }
        function peekFor(r, c, forced) {
          if (!rel || c < 0 || r < 0 || r >= total()) return;
          const i = forced !== void 0 ? forced : fkAt(r, c);
          if (i < 0) return;
          const fk = rel.fks[i];
          const values = valuesOf(r, fk.columns);
          if (values.some((v) => v === null || v === void 0)) return;
          peeks.open({ from: null, index: i, fk, values, numeric: fkNumeric(i), anchor: () => rowRect(r) });
        }
        function gotoIncoming(r, index) {
          const inc = rel.incoming[index];
          const values = valuesOf(r, inc.refColumns);
          if (values.some((v) => v === null || v === void 0)) return;
          post({ type: "incoming", index, values });
        }
        let rz = null;
        const colKey = (c) => G.widthKey(c, cols[c].name);
        function setWidth(c, w) {
          widths[c] = G.clampWidth(w);
          custom.map.set(colKey(c), widths[c]);
          totalW = RN_W + widths.reduce((a, b) => a + b, 0);
          const h = ui.header.querySelector('.hcell[data-c="' + c + '"]');
          if (h) h.style.width = widths[c] + "px";
          ui.header.style.width = totalW + "px";
          updateSizer();
          scheduleRender();
        }
        function fitColumn(c, measureText) {
          const m = measureText || textMeasurer();
          const texts = [];
          const n = Math.min(total(), 3e3);
          for (let r = 0; r < n; r++) texts.push(cellText(getVal(r, c)));
          setWidth(c, G.fitWidth(cols[c], texts, m, cols[c].fk ? FK_ROOM : 0));
        }
        function fitAll() {
          const m = textMeasurer();
          for (let c = 0; c < cols.length; c++) fitColumn(c, m);
        }
        function resetWidths() {
          custom.map.clear();
          measure();
          buildHeader();
          updateSizer();
          render();
        }
        let hd = null;
        let suppressClick = false;
        const areaX = (clientX) => clientX - ui.scroll.getBoundingClientRect().left + ui.scroll.scrollLeft - RN_W;
        function startHeaderDrag(e) {
          const h = e.target.closest(".hcell[data-c]");
          if (!h || e.button !== 0) return;
          hd = { c: Number(h.dataset.c), x: e.clientX, y: e.clientY, started: false, to: 0, ghost: null, mark: null, timer: 0, el: h };
        }
        function moveHeaderDrag(e) {
          if (!hd) return;
          if (e.buttons === 0) return endHeaderDrag(false);
          if (!hd.started) {
            if (Math.abs(e.clientX - hd.x) < 5 && Math.abs(e.clientY - hd.y) < 5) return;
            if (cols.length < 2) return;
            hd.started = true;
            commitEditor();
            closeMenu();
            hd.el.classList.add("moving");
            rootEl.classList.add("reordering");
            hd.ghost = doc.createElement("div");
            hd.ghost.className = "hghost";
            hd.ghost.textContent = cols[hd.c].name;
            rootEl.appendChild(hd.ghost);
            hd.mark = doc.createElement("div");
            hd.mark.id = "dropmark";
            ui.header.appendChild(hd.mark);
          }
          hd.lastX = e.clientX;
          const R0 = rootEl.getBoundingClientRect();
          hd.ghost.style.left = clamp(e.clientX + 12 - R0.left, 0, Math.max(0, rootEl.clientWidth - 40)) + "px";
          hd.ghost.style.top = ui.scroll.getBoundingClientRect().top + 2 - R0.top + "px";
          hd.ghost.style.maxWidth = "260px";
          updateDrop();
          const b = ui.scroll.getBoundingClientRect();
          const dir = e.clientX < b.left + RN_W + 28 ? -1 : e.clientX > b.right - 28 ? 1 : 0;
          clearInterval(hd.timer);
          hd.timer = dir ? setInterval(() => {
            ui.scroll.scrollLeft += dir * 18;
            updateDrop();
          }, 30) : 0;
        }
        function updateDrop() {
          if (!hd || !hd.started) return;
          hd.to = G.dropIndex(widths, order, areaX(hd.lastX));
          let x = RN_W;
          for (let p = 0; p < hd.to; p++) x += widths[order[p]];
          hd.mark.style.left = x + "px";
        }
        function endHeaderDrag(apply) {
          if (!hd) return;
          const d = hd;
          hd = null;
          clearInterval(d.timer);
          if (!d.started) return;
          d.ghost.remove();
          d.mark.remove();
          d.el.classList.remove("moving");
          rootEl.classList.remove("reordering");
          suppressClick = true;
          setTimeout(() => {
            suppressClick = false;
          }, 0);
          if (!apply) return;
          const next = G.moveItem(order, posArr[d.c], d.to);
          if (next.every((c, i) => c === order[i])) return;
          setOrder(next);
          custom.order = G.isIdentityOrder(next) ? null : next.slice();
          buildHeader();
          render();
          selectionChanged();
          pushView();
        }
        function resetOrder() {
          setOrder(G.identityOrder(cols.length));
          custom.order = null;
          buildHeader();
          render();
          selectionChanged();
          pushView();
        }
        function sortColumn(c, action, additive) {
          const name = cols[c].name;
          const cur = curSort();
          let next;
          if (action === "cycle") next = G.nextSort(cur, name, additive);
          else {
            const others = cur.filter((s) => s.column !== name);
            next = action === "clear" ? others : additive ? [...others, { column: name, desc: action === "desc" }] : [{ column: name, desc: action === "desc" }];
          }
          if (tbl) {
            if (!busy) requestLoad({ sort: next, page: 0 });
            return;
          }
          if (!leaveEdits()) return;
          if (pendingCount() > 0) {
            showNote(t2("Save or discard the changes before sorting."), "warn");
            return;
          }
          custom.sort = next;
          applySort();
          sel = null;
          rng = null;
          buildHeader();
          render();
          showResultNote();
          dataChanged();
          selectionChanged();
        }
        let tracking = false;
        function trackDrag() {
          if (tracking || disposed) return;
          tracking = true;
          doc.addEventListener("mousemove", onDragMove);
          doc.addEventListener("mouseup", onDragUp);
        }
        function untrackDrag(force) {
          if (!tracking || !force && (rz || hd || rd || sd)) return;
          tracking = false;
          doc.removeEventListener("mousemove", onDragMove);
          doc.removeEventListener("mouseup", onDragUp);
        }
        function onDragMove(e) {
          if (rz) {
            if (e.buttons === 0) endResize();
            else setWidth(rz.c, rz.w + e.clientX - rz.x);
          } else {
            moveHeaderDrag(e);
            moveRangeDrag(e);
            moveSplitDrag(e);
          }
          untrackDrag();
        }
        function onDragUp() {
          endResize();
          endHeaderDrag(true);
          endRangeDrag();
          endSplitDrag();
          untrackDrag();
        }
        ui.header.addEventListener("mousedown", (e) => {
          const g = e.target.closest && e.target.closest(".rsz");
          if (g) {
            if (e.button !== 0) return;
            e.preventDefault();
            e.stopPropagation();
            commitEditor();
            closeMenu();
            const c = Number(g.dataset.c);
            rz = { c, x: e.clientX, w: widths[c], handle: g };
            g.classList.add("active");
            rootEl.classList.add("resizing");
            trackDrag();
            return;
          }
          startHeaderDrag(e);
          if (hd) trackDrag();
        });
        function endResize() {
          if (!rz) return;
          rz.handle.classList.remove("active");
          rootEl.classList.remove("resizing");
          rz = null;
        }
        ui.header.addEventListener("dblclick", (e) => {
          const h = e.target.closest && e.target.closest(".rsz");
          if (!h) return;
          e.preventDefault();
          fitColumn(Number(h.dataset.c));
        });
        ui.header.addEventListener("contextmenu", (e) => {
          const h = e.target.closest && e.target.closest(".hcell[data-c]");
          if (!h) return;
          e.preventDefault();
          openHeaderMenu(e.clientX, e.clientY, Number(h.dataset.c));
        });
        ui.header.addEventListener("click", (e) => {
          if (e.target.closest(".rsz") || suppressClick) return;
          const h = e.target.closest(".hcell[data-c]");
          if (!h || busy) return;
          sortColumn(Number(h.dataset.c), "cycle", e.shiftKey);
        });
        function openHeaderMenu(x, y, c) {
          commitEditor();
          const s = curSort().find((k) => k.column === cols[c].name);
          showMenu(
            [
              { label: t2("Sort ascending"), run: () => sortColumn(c, "asc", false), disabled: !!s && !s.desc && curSort().length === 1 },
              { label: t2("Sort descending"), run: () => sortColumn(c, "desc", false), disabled: !!s && s.desc && curSort().length === 1 },
              { label: t2("Remove sorting from this column"), run: () => sortColumn(c, "clear", false), disabled: !s },
              "-",
              { label: t2("Fit this column to content"), run: () => fitColumn(c) },
              { label: t2("Fit all columns to content"), run: fitAll },
              { label: t2("Restore automatic widths"), run: resetWidths, disabled: custom.map.size === 0 },
              { label: t2("Restore column order"), run: resetOrder, disabled: G.isIdentityOrder(order) },
              "-",
              { label: t2("Copy column name"), run: () => copyOut(cols[c].name) }
            ],
            x,
            y
          );
        }
        function closeSubs(keep) {
          clearTimeout(subTimer);
          while (subs.length > keep) {
            const b = subs.pop();
            b._anchor.classList.remove("open");
            b.remove();
          }
        }
        function placeBox(box, x, y, flipX) {
          const R0 = rootEl.getBoundingClientRect();
          box._rel = { x: x - R0.left, y: y - R0.top, flip: flipX === void 0 ? void 0 : flipX - R0.left };
          placeRel(box);
          box._want = Math.ceil(box._rel.y + (R0.top - container.getBoundingClientRect().top) + box._full + 4);
        }
        function placeRel(box) {
          const W = rootEl.clientWidth, H = rootEl.clientHeight, p = box._rel;
          box.style.maxHeight = "none";
          const w = box.offsetWidth, full = box.offsetHeight;
          const h = Math.min(full, Math.max(24, H - 8));
          box.style.maxHeight = h + "px";
          let left = p.x;
          if (left + w > W - 4) left = p.flip !== void 0 ? p.flip - w + 2 : W - w - 4;
          box.style.left = Math.max(0, left) + "px";
          box.style.top = Math.max(0, Math.min(p.y, H - h - 4)) + "px";
          box._full = full;
        }
        function replaceMenus() {
          if (ui.menu.hidden) return;
          for (const b of [ui.menu, ...subs]) if (b._rel) placeRel(b);
        }
        let menuOpen = false;
        function notifyMenu(open) {
          if (!open && !menuOpen) return;
          menuOpen = open;
          if (!options.onMenu) return;
          const need = open ? Math.max(0, ...[ui.menu, ...subs].map((b) => b._want || 0)) : 0;
          try {
            options.onMenu(open, need);
          } catch (err) {
          }
        }
        let menuDown = null;
        function onDocDown(e) {
          if (e !== menuDown) closeMenu();
        }
        rootEl.addEventListener("mousedown", (e) => {
          menuDown = e.target.closest && e.target.closest(".menu") ? e : null;
          lastActive = inst;
        }, true);
        rootEl.addEventListener("focusin", () => {
          lastActive = inst;
        });
        function dropSubs(level) {
          clearTimeout(subTimer);
          subTimer = setTimeout(() => closeSubs(level), 180);
        }
        function buildMenu(box, items, level) {
          const frag = doc.createDocumentFragment();
          for (const it of items) {
            if (it === "-") {
              const s = doc.createElement("div");
              s.className = "sep";
              frag.appendChild(s);
              continue;
            }
            const d = doc.createElement("div");
            d.className = "item" + (it.disabled ? " disabled" : "") + (it.sub ? " has-sub" : "") + (it.checked ? " checked" : "");
            d.textContent = it.label;
            if (it.disabled) {
              d.addEventListener("mouseenter", () => dropSubs(level));
            } else if (it.sub) {
              const open = () => {
                clearTimeout(subTimer);
                if (subs[level] && subs[level]._anchor === d) {
                  closeSubs(level + 1);
                  return;
                }
                closeSubs(level);
                openSub(d, it.sub, level);
              };
              d.addEventListener("mouseenter", open);
              d.addEventListener("click", open);
            } else {
              d.addEventListener("mouseenter", () => dropSubs(level));
              d.addEventListener("click", () => {
                closeMenu();
                it.run();
              });
            }
            frag.appendChild(d);
          }
          box.replaceChildren(frag);
        }
        function openSub(anchor2, items, level) {
          const box = doc.createElement("div");
          box.className = "menu sub";
          box._anchor = anchor2;
          buildMenu(box, items, level + 1);
          box.addEventListener("mouseenter", () => clearTimeout(subTimer));
          anchor2.classList.add("open");
          rootEl.appendChild(box);
          const a = anchor2.getBoundingClientRect();
          placeBox(box, a.right - 2, a.top - 4, a.left);
          subs.push(box);
          notifyMenu(true);
        }
        function showMenu(items, x, y) {
          closeSubs(0);
          buildMenu(ui.menu, items, 0);
          ui.menu.hidden = false;
          placeBox(ui.menu, x, y);
          if (!menuOpen) doc.addEventListener("mousedown", onDocDown);
          notifyMenu(true);
        }
        function closeMenu() {
          closeSubs(0);
          ui.menu.hidden = true;
          ui.menu.replaceChildren();
          doc.removeEventListener("mousedown", onDocDown);
          notifyMenu(false);
        }
        function scopeSpec(scope) {
          const range = (a, b) => Array.from({ length: Math.max(0, b - a + 1) }, (_, i) => a + i);
          const allPos = range(0, cols.length - 1);
          if (scope === "all") return { rows: range(0, total() - 1), pos: allPos };
          if (selRows.size > 0) return { rows: targetRows(), pos: allPos };
          const R = rect();
          if (!R) return null;
          return { rows: range(R.r1, R.r2), pos: scope === "rows" ? allPos : range(R.p1, R.p2) };
        }
        function rowsData(scope) {
          const spec = scopeSpec(scope);
          if (!spec || !spec.rows.length) return null;
          const cs = spec.pos.map((p) => order[p]);
          return {
            columns: cs.map((c) => ({ name: cols[c].name, type: cols[c].type })),
            rows: spec.rows.map((r) => cs.map((c) => {
              const v = getVal(r, c);
              return v === void 0 ? null : v;
            }))
          };
        }
        function sendRows(action, format, scope) {
          if (action === "export" && scope === "all") {
            lastRows = { action, format, scope };
            post({ type: "export", view: viewInfo(), format });
            return;
          }
          const data = rowsData(scope);
          if (!data) return;
          lastRows = { action, format, scope, rows: data.rows.length, cols: data.columns.length };
          post({ type: "rows", action, format, scope, data });
        }
        function rowsMenu(action) {
          const formats = action === "copy" ? G.COPY_FORMATS : G.EXPORT_FORMATS;
          return G.SCOPES.map((scope) => {
            const spec = scope === "all" && action === "export" ? { rows: { length: total() }, pos: { length: cols.length } } : scopeSpec(scope);
            const cells = spec ? spec.rows.length * spec.pos.length : 0;
            const label = scope === "cells" ? t2("Selected cells ({0})", num(cells)) : scope === "rows" ? t2("Selected rows ({0})", num(spec ? spec.rows.length : 0)) : action === "export" && tbl ? t2("Current page or whole table\u2026") : tbl ? t2("All rows on the page ({0})", num(total())) : t2("All rows ({0})", num(total()));
            return { label, disabled: !spec || spec.rows.length === 0, sub: formats.map(([format, text]) => ({ label: text, run: () => sendRows(action, format, scope) })) };
          });
        }
        function openMenu(x, y, r, c) {
          const items = [];
          const name = cols[c].name;
          const v = getVal(r, c);
          const add = (label, run, disabled) => items.push({ label, run, disabled });
          if (ed && ed.editable) {
            add(t2("Edit cell"), () => beginEdit(r, c), !canEdit(r, c));
            add(t2("Set to NULL"), () => {
              if (hasMulti()) nullRange();
              else if (cols[c].nullable) setCell(r, c, null);
            }, !canEdit(r, c) || !cols[c].nullable);
            items.push("-");
          }
          add(t2("View value (panel)"), () => {
            openSide();
          }, false);
          if (hasMulti()) {
            add(t2("Copy selection"), () => copySelection(false));
            add(t2("Copy selection with headers"), () => copySelection(true));
          } else {
            add(t2("Copy cell"), () => copyOut(copyText(v)));
          }
          add(t2("Copy row (JSON)"), () => {
            const o = {};
            order.forEach((i) => {
              const col = cols[i];
              o[col.name] = getVal(r, i) === void 0 ? null : getVal(r, i);
            });
            copyOut(JSON.stringify(o, null, 2));
          });
          items.push({ label: t2("Copy as"), sub: rowsMenu("copy") });
          if (features.export) items.push({ label: t2("Export"), sub: rowsMenu("export") });
          if (rel) {
            const fks = rel.fks.map((f, i) => [f, i]).filter(([f]) => f.columns.includes(name));
            const incs = rel.incoming.map((f, i) => [f, i]).filter(([f]) => f.refColumns.includes(name));
            if (fks.length || incs.length) items.push("-");
            for (const [f, i] of fks) add(t2("Peek at the referenced record: {0}", f.label), () => peekFor(r, c, i), valuesOf(r, f.columns).some((x2) => x2 === null || x2 === void 0));
            for (const [f, i] of fks) add(t2("Go to the referenced record: {0}", f.label), () => gotoFk(r, i), isNew(r) || valuesOf(r, f.columns).some((x2) => x2 === null || x2 === void 0));
            for (const [f, i] of incs) add(t2("Records that reference: {0}", f.label), () => gotoIncoming(r, i), isNew(r) || valuesOf(r, f.refColumns).some((x2) => x2 === null || x2 === void 0));
          }
          if (ed && ed.editable && (ed.canInsert !== false || ed.canDelete !== false)) {
            items.push("-");
            if (ed.canInsert !== false) add(t2("Insert row"), () => addRow());
            const many = targetRows().length > 1;
            if (ed.canDelete !== false) add(pend.deletes.has(r) ? t2("Undo deletion") : many ? t2("Delete selected rows") : t2("Delete row"), () => deleteRows());
          }
          showMenu(items, x, y);
        }
        const find = { open: false, q: "", cs: false, re: false, hits: [], set: /* @__PURE__ */ new Set(), cur: -1, curKey: -1, capped: false, error: "" };
        let findTimer = 0;
        function openFind() {
          if (mode !== "grid" && mode !== "table") return;
          find.open = true;
          ui.find.hidden = false;
          ui.findbtn.classList.add("on");
          ui.findq.focus();
          ui.findq.select();
          scheduleRender();
          runFind();
        }
        function closeFind() {
          if (!find.open && find.set.size === 0) return;
          find.open = false;
          ui.find.hidden = true;
          ui.findbtn.classList.remove("on");
          find.hits = [];
          find.set = /* @__PURE__ */ new Set();
          find.cur = -1;
          find.curKey = -1;
          find.capped = false;
          find.error = "";
          paintMarks();
          scheduleRender();
          if (activeEl() === ui.findq) ui.scroll.focus();
        }
        function runFind(stay) {
          find.q = ui.findq.value;
          const prevKey = find.curKey;
          const c = G.compileFind(find.q, { caseSensitive: find.cs, regex: find.re });
          find.error = c.error || "";
          ui.findq.classList.toggle("bad", !!c.error);
          if (!c.test) {
            find.hits = [];
            find.capped = false;
          } else {
            const res = G.findCells(total(), order, (r, cc) => cellText(getVal(r, cc)), c.test, FIND_MAX);
            find.hits = res.hits;
            find.capped = res.capped;
          }
          find.set = new Set(find.hits);
          let idx = -1;
          if (find.hits.length) {
            idx = stay && prevKey >= 0 ? find.hits.indexOf(prevKey) : -1;
            if (idx < 0) {
              const n = cols.length;
              idx = sel ? find.hits.findIndex((k) => {
                const hr = Math.floor(k / n), hc = k % n;
                return hr > sel.r || hr === sel.r && posArr[hc] >= posArr[sel.c];
              }) : 0;
              if (idx < 0) idx = 0;
            }
          }
          find.cur = idx;
          find.curKey = idx >= 0 ? find.hits[idx] : -1;
          updateFindCount();
          paintMarks();
          if (!stay && idx >= 0) revealKey(find.curKey);
        }
        function updateFindCount() {
          const n = find.hits.length;
          ui.findcount.title = find.error;
          ui.findcount.textContent = find.error ? t2("Invalid expression") : !find.q ? "" : n === 0 ? t2("Nothing found") : t2("{0} of {1}", find.cur + 1, num(n)) + (find.capped ? "+" : "");
        }
        const keyCell = (k) => ({ r: Math.floor(k / cols.length), c: k % cols.length });
        function revealKey(k) {
          ensureVisible(keyCell(k));
        }
        function stepFind(dir) {
          const n = find.hits.length;
          if (!n) return;
          find.cur = (find.cur + dir + n) % n;
          find.curKey = find.hits[find.cur];
          const cell = keyCell(find.curKey);
          sel = cell;
          rng = null;
          updateFindCount();
          ensureVisible(cell);
          selectionChanged();
        }
        ui.findq.addEventListener("input", () => {
          clearTimeout(findTimer);
          findTimer = setTimeout(() => runFind(), 110);
        });
        ui.findq.addEventListener("keydown", (e) => {
          e.stopPropagation();
          if (e.key === "Enter") {
            e.preventDefault();
            clearTimeout(findTimer);
            if (find.q !== ui.findq.value) runFind();
            stepFind(e.shiftKey ? -1 : 1);
          } else if (e.key === "Escape") {
            e.preventDefault();
            closeFind();
          }
        });
        ui.findcase.addEventListener("click", () => {
          find.cs = !find.cs;
          ui.findcase.classList.toggle("on", find.cs);
          runFind();
          ui.findq.focus();
        });
        ui.findre.addEventListener("click", () => {
          find.re = !find.re;
          ui.findre.classList.toggle("on", find.re);
          runFind();
          ui.findq.focus();
        });
        ui.findnext.addEventListener("click", () => stepFind(1));
        ui.findprev.addEventListener("click", () => stepFind(-1));
        ui.findclose.addEventListener("click", closeFind);
        ui.findbtn.addEventListener("click", () => find.open ? closeFind() : openFind());
        const side = { open: false, wrap: true, editing: null, w: 360 };
        function openSide() {
          side.open = true;
          ui.side.hidden = false;
          ui.split.hidden = false;
          ui.sidetoggle.classList.add("on");
          ui.side.style.width = side.w + "px";
          refreshSide();
        }
        function closeSide() {
          if (!side.open) return;
          closeSideEdit();
          side.open = false;
          ui.side.hidden = true;
          ui.split.hidden = true;
          ui.sidetoggle.classList.remove("on");
        }
        const toggleSide = () => side.open ? closeSide() : openSide();
        const KIND_LABEL = { json: "JSON", jsontext: t2("Text with JSON"), text: t2("Text"), scalar: t2("Value"), null: "NULL", default: "DEFAULT" };
        function fullFormatted(v) {
          return typeof v === "object" && v !== null ? JSON.stringify(v, null, 2) : G.prettyJson(String(v).trim());
        }
        function refreshSide() {
          if (!side.open || side.editing) return;
          ui.sidebody.hidden = false;
          ui.sidetext.hidden = true;
          ui.sidebody.className = side.wrap ? "" : "nowrap";
          ui.sideerr.textContent = "";
          ui.sidecopy.hidden = false;
          ui.sideapply.hidden = true;
          ui.sidecancel.hidden = true;
          if (!sel || sel.r >= total()) {
            ui.sidetitle.textContent = t2("Value");
            ui.sidemeta.textContent = "";
            ui.sidebody.className += " empty";
            ui.sidebody.textContent = t2("Select a cell to see the full value (long text, multiple lines, JSON).");
            ui.sidecopy.disabled = true;
            ui.sidecopyfmt.hidden = true;
            ui.sideedit.hidden = true;
            return;
          }
          const col = cols[sel.c];
          const v = getVal(sel.r, sel.c);
          const d = G.describeValue(v);
          ui.sidetitle.replaceChildren(col.name, Object.assign(doc.createElement("span"), { className: "ty", textContent: col.type }));
          const parts = [KIND_LABEL[d.kind] || ""];
          if (d.kind === "default") parts[0] = t2("DEFAULT (the database default value)");
          if (d.kind !== "null" && d.kind !== "default") {
            parts.push(t2("{0} characters", num(d.length)));
            if (d.lines > 1) parts.push(t2("{0} lines", num(d.lines)));
            if (d.bytes !== d.length) parts.push(t2("{0} bytes", num(d.bytes)));
          }
          ui.sidemeta.textContent = parts.join(" \xB7 ");
          if (d.kind === "null" || d.kind === "default") ui.sidebody.className += " isnull";
          if (d.colorize) {
            const frag = doc.createDocumentFragment();
            for (const [kind, text] of G.jsonTokens(d.shown)) {
              const s = doc.createElement("span");
              s.className = "j-" + kind;
              s.textContent = text;
              frag.appendChild(s);
            }
            ui.sidebody.replaceChildren(frag);
          } else {
            ui.sidebody.textContent = d.shown;
          }
          if (d.truncated) ui.sidebody.append("\n\n" + t2('\u2026 showing the first {0} characters; "Copy" takes the whole value.', num(G.VIEW_MAX)));
          ui.sidecopy.disabled = d.kind === "null" || d.kind === "default";
          ui.sidecopyfmt.hidden = d.kind !== "json" && d.kind !== "jsontext";
          ui.sideedit.hidden = !canEdit(sel.r, sel.c);
        }
        function startSideEdit(typed) {
          if (!sel || !canEdit(sel.r, sel.c)) return;
          const v = getVal(sel.r, sel.c);
          const isObj = typeof v === "object" && v !== null;
          const initial = isObj ? JSON.stringify(v, null, 2) : G.editText(v);
          let text = typed !== void 0 ? typed : initial;
          if (isObj && typed !== void 0) {
            try {
              text = JSON.stringify(JSON.parse(typed), null, 2);
            } catch {
            }
          }
          side.editing = { r: sel.r, c: sel.c, json: isObj, initial };
          ui.sidebody.hidden = true;
          ui.sidetext.hidden = false;
          ui.sidetext.className = side.wrap ? "" : "nowrap";
          ui.sidetext.value = text;
          ui.sidecopy.hidden = true;
          ui.sidecopyfmt.hidden = true;
          ui.sideedit.hidden = true;
          ui.sideapply.hidden = false;
          ui.sidecancel.hidden = false;
          ui.sideerr.textContent = "";
          ui.sidetext.focus();
          ui.sidetext.setSelectionRange(text.length, text.length);
        }
        function sideError(text) {
          ui.sideerr.textContent = text;
          ui.sideerr.title = text;
        }
        function endSideEdit() {
          side.editing = null;
          refreshSide();
        }
        function closeSideEdit() {
          if (side.editing) endSideEdit();
        }
        function commitSideEdit() {
          if (!side.editing) return true;
          const { r, c, json, initial } = side.editing;
          const text = ui.sidetext.value;
          if (text === initial) {
            endSideEdit();
            return true;
          }
          let out = text;
          if (json) {
            try {
              out = JSON.stringify(JSON.parse(text));
            } catch (e) {
              sideError(t2("Invalid JSON: {0}", e.message));
              return false;
            }
          }
          const err = applyText(r, c, out);
          if (err) {
            sideError(err);
            return false;
          }
          endSideEdit();
          return true;
        }
        ui.sidetoggle.addEventListener("click", toggleSide);
        ui.sideclose.addEventListener("click", closeSide);
        ui.sidewrap.addEventListener("click", () => {
          side.wrap = !side.wrap;
          ui.sidewrap.classList.toggle("on", side.wrap);
          ui.sidebody.classList.toggle("nowrap", !side.wrap);
          ui.sidetext.classList.toggle("nowrap", !side.wrap);
        });
        ui.sidecopy.addEventListener("click", () => {
          if (sel) copyOut(copyText(getVal(sel.r, sel.c)));
        });
        ui.sidecopyfmt.addEventListener("click", () => {
          if (sel) copyOut(fullFormatted(getVal(sel.r, sel.c)));
        });
        ui.sideedit.addEventListener("click", () => startSideEdit());
        ui.sideapply.addEventListener("click", () => commitSideEdit());
        ui.sidecancel.addEventListener("click", () => {
          endSideEdit();
          ui.scroll.focus();
        });
        ui.sidetext.addEventListener("keydown", (e) => {
          e.stopPropagation();
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            commitSideEdit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            endSideEdit();
            ui.scroll.focus();
          }
        });
        ui.sidetext.addEventListener("input", () => {
          ui.sideerr.textContent = "";
        });
        let sd = null;
        ui.split.addEventListener("mousedown", (e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          sd = { x: e.clientX, w: side.w };
          ui.split.classList.add("active");
          rootEl.classList.add("resizing");
          trackDrag();
        });
        function moveSplitDrag(e) {
          if (!sd) return;
          if (e.buttons === 0) return endSplitDrag();
          side.w = clamp(sd.w - (e.clientX - sd.x), 220, Math.max(260, Math.floor(ui.main.clientWidth * 0.75)));
          ui.side.style.width = side.w + "px";
        }
        function endSplitDrag() {
          if (!sd) return;
          sd = null;
          ui.split.classList.remove("active");
          rootEl.classList.remove("resizing");
          scheduleRender();
        }
        let rd = null;
        const cellAtPoint = (clientX, clientY) => {
          const b = ui.scroll.getBoundingClientRect();
          const y = clientY - b.top + ui.scroll.scrollTop - HEAD_H2;
          const x = clientX - b.left + ui.scroll.scrollLeft - RN_W;
          return { r: clamp(Math.floor(y / ROW_H2), 0, Math.max(0, total() - 1)), c: order[G.positionAtX(widths, order, Math.max(0, x))] };
        };
        function moveRangeDrag(e) {
          if (!rd) return;
          if (e.buttons === 0) return endRangeDrag();
          rd.x = e.clientX;
          rd.y = e.clientY;
          extendTo(cellAtPoint(e.clientX, e.clientY));
          const b = ui.scroll.getBoundingClientRect();
          const dy = e.clientY < b.top + HEAD_H2 + 10 ? -1 : e.clientY > b.bottom - 14 ? 1 : 0;
          const dx = e.clientX < b.left + RN_W + 10 ? -1 : e.clientX > b.right - 14 ? 1 : 0;
          clearInterval(rd.timer);
          rd.timer = dx || dy ? setInterval(() => {
            ui.scroll.scrollTop += dy * ROW_H2;
            ui.scroll.scrollLeft += dx * 24;
            extendTo(cellAtPoint(rd.x, rd.y));
          }, 40) : 0;
        }
        function extendTo(cell) {
          if (!sel) return;
          const next = cell.r === sel.r && cell.c === sel.c ? null : cell;
          if (next === null && rng === null || next && rng && next.r === rng.r && next.c === rng.c) return;
          rng = next;
          selectionChanged();
        }
        function endRangeDrag() {
          if (!rd) return;
          clearInterval(rd.timer);
          rd = null;
        }
        function onMessage(msg) {
          if (disposed || !msg || typeof msg !== "object") return;
          if (msg.type === "running") {
            setMode("running", msg.title);
            showRunning(msg);
          } else if (msg.type === "result") {
            showResult(msg);
          } else if (msg.type === "table") {
            showTable(msg);
          } else if (msg.type === "table:status") {
            busy = false;
            updateButtons();
            showNote(msg.message, msg.level);
            if (msg.rendered) postRendered();
            else if (TEST) post(snapshot());
          } else if (msg.type === "peek:result" || msg.type === "peek:error") {
            peeks.receive(msg);
          } else if (msg.type === "error") {
            cols = [];
            rows = [];
            origRows = [];
            tbl = null;
            ed = null;
            rel = null;
            editNote = "";
            busy = false;
            pend = fresh();
            sel = null;
            rng = null;
            perm = null;
            resLimit = null;
            setOrder([]);
            closeEditor();
            closeSideEdit();
            closeMenu();
            peeks.closeAll();
            setMode("error", msg.title);
            ui.note.textContent = msg.message;
            post({ type: "rendered", mode: "error", visibleRows: 0, columns: 0 });
          } else if (msg.type === "prefs") {
            setZebra(!!msg.zebraRows);
            if (msg.maxRows && msg.previewRows) prefLimits = { maxRows: msg.maxRows, previewRows: msg.previewRows, allRowsLimit: msg.allRowsLimit || prefLimits.allRowsLimit };
            refreshLimit();
          } else if (msg.type === "__test" && TEST) {
            runTest(msg);
          }
        }
        function setStats(text, more) {
          ui.stats.textContent = text;
          ui.stats.classList.toggle("more", more);
          ui.stats.title = more ? t2("There are more rows in the database: click to change the limit") : "";
        }
        const curLimit = () => tbl ? { rows: tbl.pageSize, all: !!tbl.pageAll } : resLimit || prefLimits.maxRows;
        function refreshLimit() {
          const l = curLimit();
          const shown = l.all ? t2("all") : num(l.rows);
          ui.limit.textContent = (tbl ? t2("Per page: {0}", shown) : t2("Limit: {0}", shown)) + " \u25BE";
          ui.limit.title = tbl ? t2("Rows per page: click to change") : t2("How many rows the query returns: click to change (the query is repeated if there are more rows)");
        }
        function setLimit(value) {
          if (busy) return;
          lastLimitMsg = { value };
          post({ type: "limit", value, dirty: !!ed && pendingCount() > 0 });
        }
        function openLimitMenu(anchor2) {
          commitEditor();
          const l = curLimit();
          const items = G.limitChoices(l.all ? 0 : l.rows).map((n) => ({ label: num(n), checked: !l.all && l.rows === n, run: () => setLimit(n) }));
          items.push("-");
          items.push({ label: t2("Other value\u2026"), run: () => setLimit("ask") });
          items.push({ label: t2("All rows (up to {0})", num(prefLimits.allRowsLimit)), checked: l.all, run: () => setLimit("all") });
          const b = anchor2.getBoundingClientRect();
          showMenu(items, b.left, b.bottom + 2);
        }
        ui.limit.addEventListener("click", () => openLimitMenu(ui.limit));
        ui.stats.addEventListener("click", () => {
          if (features.limit && ui.stats.classList.contains("more")) openLimitMenu(ui.stats);
        });
        function setZebra(on) {
          zebra = on;
          rootEl.classList.toggle("zebra", on);
          ui.zebra.classList.toggle("on", on);
        }
        ui.zebra.addEventListener("click", () => {
          setZebra(!zebra);
          post({ type: "pref", key: "zebraRows", value: zebra });
        });
        let resizedAt = -1e9;
        const now = () => win.performance ? win.performance.now() : Date.now();
        ui.scroll.addEventListener("scroll", () => {
          if (now() - resizedAt > 150) closeMenu();
          scheduleRender();
        }, { passive: true });
        const ro = typeof win.ResizeObserver === "function" ? new win.ResizeObserver(() => {
          resizedAt = now();
          scheduleRender();
          replaceMenus();
        }) : null;
        if (ro) ro.observe(container);
        else win.addEventListener("resize", scheduleRender);
        ui.cancel.addEventListener("click", () => post({ type: "cancel" }));
        ui.runcancel.addEventListener("click", () => post({ type: "cancel" }));
        ui.cmdcopy.addEventListener("click", () => copyOut(cmdFull));
        const viewInfo = () => ({ order: order.slice(), perm: perm ? perm.slice() : null });
        ui.exp.addEventListener("click", () => post({ type: "export", view: viewInfo() }));
        ui.copy.addEventListener("click", () => {
          const clean = (v) => copyText(v).replace(/[\t\r\n]+/g, " ");
          const lines = [order.map((i) => cols[i].name).join("	")];
          for (let r = 0; r < total(); r++) lines.push(order.map((c) => clean(getVal(r, c))).join("	"));
          copyOut(lines.join("\n"));
        });
        ui.refresh.addEventListener("click", () => requestLoad({}));
        ui.prev.addEventListener("click", () => requestLoad({ page: Math.max(0, tbl.page - 1), filter: tbl.filter }));
        ui.next.addEventListener("click", () => requestLoad({ page: tbl.page + 1, filter: tbl.filter }));
        ui.filter.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            requestLoad({ page: 0 });
          }
        });
        ui.add.addEventListener("click", () => {
          addRow();
          ui.scroll.focus();
        });
        ui.del.addEventListener("click", deleteRows);
        ui.save.addEventListener("click", save);
        ui.discard.addEventListener("click", discard);
        ui.rows.addEventListener("mousedown", (e) => {
          if (e.button === 2) return;
          closeMenu();
          const rn = e.target.closest(".cell[data-rn]");
          if (rn) {
            if (!leaveEdits()) return;
            const r2 = Number(rn.dataset.rn);
            if (e.shiftKey && anchor !== null) selRows = new Set(Array.from({ length: Math.abs(r2 - anchor) + 1 }, (_, i) => Math.min(r2, anchor) + i));
            else if (e.ctrlKey || e.metaKey) {
              selRows = new Set(selRows);
              selRows.has(r2) ? selRows.delete(r2) : selRows.add(r2);
              anchor = r2;
            } else {
              selRows = /* @__PURE__ */ new Set([r2]);
              anchor = r2;
            }
            sel = { r: r2, c: sel ? sel.c : order[0] };
            rng = null;
            ui.scroll.focus();
            updateButtons();
            render();
            selectionChanged();
            return;
          }
          const cell = e.target.closest(".cell[data-r]");
          if (!cell) return;
          const r = Number(cell.dataset.r), c = Number(cell.dataset.c);
          if ((e.ctrlKey || e.metaKey) && rel && cols[c].fk) {
            const i = rel.fks.findIndex((f) => f.columns.includes(cols[c].name));
            if (i >= 0 && !isNew(r)) {
              gotoFk(r, i);
              e.preventDefault();
              return;
            }
          }
          if (!leaveEdits()) return;
          const hadRows = selRows.size > 0;
          selRows = /* @__PURE__ */ new Set();
          if (e.shiftKey && sel) {
            rng = r === sel.r && c === sel.c ? null : { r, c };
          } else {
            sel = { r, c };
            rng = null;
            anchor = r;
          }
          rd = { x: e.clientX, y: e.clientY, timer: 0 };
          trackDrag();
          ui.scroll.focus();
          if (hadRows) render();
          selectionChanged();
          if (e.button === 0 && !e.shiftKey && e.target.closest(".fkgo")) peekFor(r, c);
        });
        ui.rows.addEventListener("dblclick", (e) => {
          const cell = e.target.closest(".cell[data-r]");
          if (!cell) return;
          const r = Number(cell.dataset.r), c = Number(cell.dataset.c);
          if (canEdit(r, c)) beginEdit(r, c, void 0, caretAtPoint(cell, e.clientX, r, c));
          else {
            openSide();
          }
        });
        ui.rows.addEventListener("contextmenu", (e) => {
          const cell = e.target.closest(".cell[data-r]");
          if (!cell) return;
          e.preventDefault();
          const r = Number(cell.dataset.r), c = Number(cell.dataset.c);
          if (!leaveEdits()) return;
          const R = rect();
          const inside = R && R.multi && r >= R.r1 && r <= R.r2 && posArr[c] >= R.p1 && posArr[c] <= R.p2;
          if (!inside) {
            sel = { r, c };
            rng = null;
          }
          if (!selRows.has(r)) selRows = /* @__PURE__ */ new Set();
          updateButtons();
          render();
          selectionChanged();
          openMenu(e.clientX, e.clientY, r, c);
        });
        function shortcut(e) {
          if (disposed || e.defaultPrevented || mode !== "grid" && mode !== "table") return;
          const focused = e.target;
          if (focused && (focused.tagName === "INPUT" || focused.tagName === "TEXTAREA")) return;
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
            e.preventDefault();
            openFind();
          } else if (e.altKey && e.key === "Enter") {
            e.preventDefault();
            toggleSide();
          } else if (e.key === "Escape" && peeks.closeTop()) e.preventDefault();
          else if (e.altKey && e.key === "F12" && sel) {
            e.preventDefault();
            peekFor(sel.r, sel.c);
          }
        }
        rootEl.addEventListener("keydown", shortcut);
        function onBodyKey(e) {
          if (lastActive === inst && (e.target === doc.body || e.target === doc.documentElement)) shortcut(e);
        }
        doc.addEventListener("keydown", onBodyKey);
        ui.scroll.addEventListener("keydown", (e) => {
          if (e.target !== ui.scroll) return;
          const mod = e.ctrlKey || e.metaKey;
          if (e.key === "Escape") {
            closeMenu();
            if (peeks.closeTop()) {
              e.preventDefault();
              return;
            }
            if (find.open) {
              closeFind();
              return;
            }
            selRows = /* @__PURE__ */ new Set();
            rng = null;
            render();
            selectionChanged();
            return;
          }
          if (!total() || !cols.length) return;
          if (mod && e.key.toLowerCase() === "a") {
            e.preventDefault();
            selectAll();
            return;
          }
          if (mod && e.key.toLowerCase() === "c" && sel) {
            e.preventDefault();
            copySelection(false);
            return;
          }
          if (mod && e.key.toLowerCase() === "s" && ed && ed.editable) {
            e.preventDefault();
            save();
            return;
          }
          if (sel && ed && ed.editable && !mod && !e.altKey) {
            if (e.key === "Enter" || e.key === "F2") {
              e.preventDefault();
              beginEdit(sel.r, sel.c);
              return;
            }
            if (e.key === "Delete") {
              if (hasMulti()) {
                e.preventDefault();
                nullRange();
                return;
              }
              if (canEdit(sel.r, sel.c) && cols[sel.c].nullable) {
                e.preventDefault();
                setCell(sel.r, sel.c, null);
                return;
              }
            }
            if (e.key.length === 1 && canEdit(sel.r, sel.c)) {
              e.preventDefault();
              beginEdit(sel.r, sel.c, e.key);
              return;
            }
          }
          const d = {
            ArrowDown: [1, 0],
            ArrowUp: [-1, 0],
            ArrowRight: [0, 1],
            ArrowLeft: [0, -1],
            PageDown: [10, 0],
            PageUp: [-10, 0],
            Tab: [0, e.shiftKey ? -1 : 1],
            Home: [0, -cols.length],
            End: [0, cols.length]
          }[e.key];
          if (!d || e.key === "Tab" && !sel) return;
          e.preventDefault();
          const extend = e.shiftKey && e.key !== "Tab";
          if (!extend) selRows = /* @__PURE__ */ new Set();
          if (mod && (e.key === "Home" || e.key === "End")) {
            moveSel(e.key === "Home" ? -total() : total(), d[1], extend);
            return;
          }
          moveSel(d[0], d[1], extend);
        });
        function snapshot() {
          const shown = [];
          for (let r = 0; r < Math.min(total(), 8); r++) shown.push(cols.map((_, c) => cellText(getVal(r, c))));
          const edState = editor ? { tag: editor.input.tagName, value: editor.input.value, start: editor.input.selectionStart, end: editor.input.selectionEnd, r: editor.r, col: cols[editor.c].name } : null;
          return {
            type: "test:state",
            mode,
            running: !ui.run.hidden,
            runText: ui.run.hidden ? "" : ui.runtext.textContent,
            runSql: ui.run.hidden ? "" : ui.runsql.textContent,
            cmd: ui.cmd.hidden ? "" : ui.cmdtext.textContent,
            rows: rows.length,
            inserts: pend.inserts.length,
            deletes: [...pend.deletes],
            editable: !!(ed && ed.editable),
            editNote,
            busy,
            editInToolbar: ui.editbtns.parentElement === ui.toolbar,
            edits: [...pend.edits].map(([r, e]) => [r, [...e].map(([c, v]) => [cols[c].name, v])]),
            sort: tbl ? tbl.sort : null,
            csort: custom.sort,
            page: tbl ? tbl.page : null,
            filter: ui.filter.value,
            note: ui.note.textContent,
            noteClass: ui.note.className,
            save: ui.save.textContent,
            saveDisabled: ui.save.disabled,
            columns: cols.map((c) => c.name),
            shown,
            lastError,
            headers: [...ui.header.querySelectorAll(".hcell[data-c] .name")].map((n) => n.textContent),
            order: order.map((i) => cols[i].name),
            widths: cols.map((c, i) => [c.name, widths[i]]),
            totalW,
            custom: [...custom.map.entries()],
            sel: sel ? { r: sel.r, col: cols[sel.c].name } : null,
            rng: rng ? { r: rng.r, col: cols[rng.c].name } : null,
            selbar: ui.selbar.hidden ? null : { text: ui.selbar.textContent, stats: selStats },
            lastCopy,
            lastRows,
            zebra,
            lastLimitMsg,
            limit: { label: ui.limit.textContent, cur: curLimit(), stats: ui.stats.textContent, more: ui.stats.classList.contains("more"), hidden: ui.limit.hidden },
            editor: edState,
            perm: perm ? perm.slice(0, 50) : null,
            find: { open: find.open, q: find.q, hits: find.hits.length, cur: find.cur, capped: find.capped, error: find.error, count: ui.findcount.textContent, cs: find.cs, re: find.re },
            side: { open: side.open, editing: !!side.editing, title: ui.sidetitle.textContent, meta: ui.sidemeta.textContent, body: ui.sidebody.textContent.slice(0, 400), colored: ui.sidebody.querySelectorAll('span[class^="j-"]').length, text: ui.sidetext.value.slice(0, 400), error: ui.sideerr.textContent, wrap: side.wrap },
            menu: ui.menu.hidden ? [] : [...ui.menu.querySelectorAll(".item")].map((i) => i.textContent + (i.classList.contains("disabled") ? " (off)" : "") + (i.classList.contains("checked") ? " (on)" : "")),
            subs: subs.map((b) => [...b.querySelectorAll(".item")].map((i) => i.textContent + (i.classList.contains("disabled") ? " (off)" : ""))),
            peeks: peeks.state(),
            fkIcons: [...ui.rows.querySelectorAll(".cell .fkgo")].map((b) => [Number(b.parentElement.dataset.r), cols[Number(b.parentElement.dataset.c)].name, b.title])
          };
        }
        function runTest(m) {
          const col = (name) => cols.findIndex((c) => c.name === name);
          const cellEl = (r, name) => ui.rows.querySelector('.cell[data-r="' + r + '"][data-c="' + col(name) + '"]');
          const hdrEl = (name) => ui.header.querySelector('.hcell[data-c="' + col(name) + '"]');
          const mouse = (el2, type, o = {}) => {
            const b = el2.getBoundingClientRect();
            el2.dispatchEvent(new MouseEvent(type, {
              bubbles: true,
              cancelable: true,
              button: 0,
              buttons: type === "mouseup" || type === "click" || type === "dblclick" ? 0 : 1,
              clientX: o.x !== void 0 ? o.x : b.left + b.width / 2,
              clientY: o.y !== void 0 ? o.y : b.top + b.height / 2,
              shiftKey: !!o.shift,
              ctrlKey: !!o.ctrl,
              detail: o.detail || 1
            }));
          };
          const click = (el2, o = {}) => {
            mouse(el2, "mousedown", o);
            mouse(el2, "mouseup", o);
            mouse(el2, "click", o);
          };
          const activeText = () => editor ? editor.input : side.editing ? ui.sidetext : null;
          switch (m.op) {
            case "edit":
              if (canEdit(m.r, col(m.col))) applyText(m.r, col(m.col), m.text);
              else lastError = "not editable";
              break;
            case "setNull":
              if (canEdit(m.r, col(m.col)) && cols[col(m.col)].nullable) setCell(m.r, col(m.col), null);
              else lastError = "not editable";
              break;
            case "addRow":
              addRow();
              break;
            case "select":
              sel = { r: m.r, c: col(m.col) };
              rng = null;
              selRows = new Set(m.rows || []);
              updateButtons();
              render();
              selectionChanged();
              break;
            case "delete":
              sel = { r: m.r, c: 0 };
              rng = null;
              selRows = /* @__PURE__ */ new Set();
              deleteRows();
              break;
            case "save":
              save();
              break;
            case "discard":
              discard();
              break;
            // aba de dados: ordena no servidor; resultado de consulta: as linhas carregadas (bloqueado com alterações pendentes)
            case "sort":
              if (tbl) requestLoad({ sort: G.nextSort(tbl.sort, m.col, !!m.shift), page: 0 });
              else if (col(m.col) >= 0) sortColumn(col(m.col), "cycle", !!m.shift);
              break;
            case "filter":
              if (tbl) {
                ui.filter.value = m.text;
                requestLoad({ page: 0 });
              }
              break;
            case "page":
              if (tbl) requestLoad({ page: Math.max(0, tbl.page + m.delta), filter: tbl.filter });
              break;
            case "goto":
              gotoFk(m.r, m.index);
              break;
            case "incoming":
              gotoIncoming(m.r, m.index);
              break;
            // espiar o registro de uma chave estrangeira: pelo ícone da célula (mouse), e o clique no ícone de uma célula de um painel
            case "peek": {
              const el2 = cellEl(m.r, m.col);
              const go = el2 && el2.querySelector(".fkgo");
              if (go) click(go);
              else lastError = "no relationship icon";
              break;
            }
            case "peekIn": {
              const p = peeks.panelEl(m.id);
              const row = p && p.querySelectorAll("tbody tr")[m.row || 0];
              const go = row && [...row.children][m.cell] && [...row.children][m.cell].querySelector(".fkgo");
              if (go) go.dispatchEvent(new MouseEvent("click", { bubbles: true }));
              else lastError = "no icon in the panel";
              break;
            }
            case "peekClose": {
              const p = peeks.panelEl(m.id);
              const x = p && p.querySelector(".pk-x");
              if (x) x.click();
              break;
            }
            case "peekOpenTab": {
              const p = peeks.panelEl(m.id);
              const b = p && p.querySelector(".pk-open");
              if (b) b.click();
              break;
            }
            case "menu":
              openMenu(40, 40, m.r, col(m.col));
              break;
            case "closeMenu":
              closeMenu();
              break;
            // arrastar a alça de verdade (eventos de mouse), e o clique que o navegador manda depois de soltar
            case "resize": {
              const grip = ui.header.querySelector('.rsz[data-c="' + col(m.col) + '"]');
              const r = grip.getBoundingClientRect();
              grip.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 1, clientX: r.left + 2, clientY: r.top + 4 }));
              doc.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1, clientX: r.left + 2 + m.dx, clientY: r.top + 4 }));
              doc.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: r.left + 2 + m.dx, clientY: r.top + 4 }));
              grip.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
              break;
            }
            case "fitDbl":
              ui.header.querySelector('.rsz[data-c="' + col(m.col) + '"]').dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
              break;
            case "headerMenu":
              openHeaderMenu(40, 40, col(m.col));
              break;
            case "menuClick": {
              const it = [ui.menu, ...subs].flatMap((b) => [...b.querySelectorAll(".item")]).find((i) => i.textContent === m.text);
              if (it) it.click();
              break;
            }
            case "rows":
              sendRows(m.action, m.format, m.scope);
              break;
            case "zebra":
              ui.zebra.click();
              break;
            case "limitMenu":
              openLimitMenu(ui.limit);
              break;
            case "limit":
              setLimit(m.value);
              break;
            // cliques e duplo clique pela mesma sequência de eventos que o navegador manda
            case "click":
              click(cellEl(m.r, m.col), { shift: m.shift, ctrl: m.ctrl });
              break;
            case "dbl": {
              const el2 = cellEl(m.r, m.col);
              const x = m.x !== void 0 ? el2.getBoundingClientRect().left + m.x : void 0;
              click(el2, { x });
              mouse(el2, "mousedown", { x, detail: 2 });
              mouse(el2, "mouseup", { x, detail: 2 });
              mouse(el2, "click", { x, detail: 2 });
              mouse(el2, "dblclick", { x, detail: 2 });
              break;
            }
            case "dragRange": {
              const a = cellEl(m.r1, m.c1), b = cellEl(m.r2, m.c2);
              mouse(a, "mousedown");
              const bb = b.getBoundingClientRect();
              doc.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1, clientX: bb.left + bb.width / 2, clientY: bb.top + bb.height / 2 }));
              doc.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: bb.left + bb.width / 2, clientY: bb.top + bb.height / 2 }));
              break;
            }
            case "headerClick":
              click(hdrEl(m.col), { shift: m.shift });
              break;
            case "moveCol": {
              const el2 = hdrEl(m.col), b = el2.getBoundingClientRect();
              const toPos = m.to;
              let x = RN_W;
              for (let p = 0; p < toPos; p++) x += widths[order[p]];
              const target = ui.scroll.getBoundingClientRect().left - ui.scroll.scrollLeft + x + (toPos < order.length ? 4 : -4);
              el2.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 1, clientX: b.left + 20, clientY: b.top + 10 }));
              doc.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1, clientX: b.left + 40, clientY: b.top + 12 }));
              doc.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1, clientX: target, clientY: b.top + 12 }));
              doc.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: target, clientY: b.top + 12 }));
              el2.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
              break;
            }
            case "key": {
              const target = activeText() || (find.open && activeEl() === ui.findq ? ui.findq : ui.scroll);
              target.dispatchEvent(new KeyboardEvent("keydown", { key: m.key, bubbles: true, cancelable: true, shiftKey: !!m.shift, ctrlKey: !!m.ctrl, altKey: !!m.alt }));
              break;
            }
            case "type": {
              const field = activeText();
              if (field) {
                field.setRangeText(m.text, field.selectionStart, field.selectionEnd, "end");
                field.dispatchEvent(new Event("input", { bubbles: true }));
              }
              break;
            }
            case "caret": {
              const field = activeText();
              if (field) field.setSelectionRange(m.start, m.end === void 0 ? m.start : m.end);
              break;
            }
            case "find":
              if (!find.open) openFind();
              if (m.cs !== void 0 && m.cs !== find.cs) ui.findcase.click();
              if (m.re !== void 0 && m.re !== find.re) ui.findre.click();
              ui.findq.value = m.q;
              runFind();
              break;
            case "findStep":
              stepFind(m.dir || 1);
              break;
            case "findClose":
              closeFind();
              break;
            case "side":
              if (m.open === false) closeSide();
              else openSide();
              break;
            case "sideEdit":
              startSideEdit();
              break;
            case "sideApply":
              commitSideEdit();
              break;
            case "sideCopy":
              ui.sidecopy.click();
              break;
            case "sideCopyFmt":
              ui.sidecopyfmt.click();
              break;
            case "export":
              post({ type: "export", view: viewInfo() });
              break;
            default:
              break;
          }
          updateSelBar();
          post(snapshot());
        }
        const unsubscribe = host.onMessage(onMessage);
        if (!lastActive) lastActive = inst;
        function dispose() {
          if (disposed) return;
          closeEditor();
          closeMenu();
          untrackDrag(true);
          if (hd) clearInterval(hd.timer);
          if (rd) clearInterval(rd.timer);
          rz = null;
          hd = null;
          rd = null;
          sd = null;
          disposed = true;
          if (typeof unsubscribe === "function") unsubscribe();
          doc.removeEventListener("keydown", onBodyKey);
          doc.removeEventListener("mousedown", onDocDown);
          if (ro) ro.disconnect();
          else win.removeEventListener("resize", scheduleRender);
          if (raf) win.cancelAnimationFrame(raf);
          raf = 0;
          clearTimeout(subTimer);
          clearTimeout(findTimer);
          clearTimeout(selBarTimer);
          clearInterval(runTimer);
          rootEl.remove();
          if (lastActive === inst) lastActive = null;
        }
        inst.dispose = dispose;
        post({ type: "ready" });
        return { dispose };
      }
      const api = { mount, skeleton };
      if (typeof module !== "undefined" && module.exports) module.exports = api;
      else root.DBaserGrid = api;
    })(typeof window !== "undefined" ? window : globalThis);
  }
});

// renderer/index.mjs
var import_i18n = __toESM(require_i18n(), 1);
var import_gridlogic = __toESM(require_gridlogic(), 1);
var import_peek = __toESM(require_peek(), 1);
var import_results = __toESM(require_results(), 1);

// media/results.css
var results_default = `/* a p\xE1gina (painel/aba): a grade ocupa a janela; num ShadowRoot (sa\xEDda de notebook) quem d\xE1 a altura \xE9 o container */\r
html, body { height: 100%; margin: 0; padding: 0; overflow: hidden; }\r
#app { height: 100%; }\r
:host { display: block; }\r
/* a raiz de cada grade montada (results.js): tudo o que flutua (menus, fantasma do arraste, pain\xE9is) fica dentro dela */\r
.dbgrid {\r
  position: relative; height: 100%; overflow: hidden; box-sizing: border-box;\r
  display: flex; flex-direction: column;\r
  color: var(--vscode-foreground);\r
  background: var(--vscode-editor-background);\r
  font-family: var(--vscode-editor-font-family, monospace);\r
  font-size: var(--vscode-editor-font-size, 13px);\r
}\r
#toolbar {\r
  display: flex; align-items: center; gap: 12px; flex: none;\r
  padding: 3px 10px; min-height: 24px;\r
  border-bottom: 1px solid var(--vscode-panel-border);\r
  font-family: var(--vscode-font-family, sans-serif); font-size: 12px;\r
}\r
#toolbar .spacer { flex: 1; }\r
/* a barra n\xE3o quebra o texto dos bot\xF5es e do contador: se faltar largura (sa\xEDda de notebook estreita), os itens passam para a linha de baixo */\r
#toolbar { flex-wrap: wrap; row-gap: 2px; }\r
#toolbar > *, #toolbar button { white-space: nowrap; }\r
#title { font-weight: 600; min-width: 0; max-width: 40%; overflow: hidden; text-overflow: ellipsis; }\r
#stats { opacity: .75; }\r
/* resultado cortado no limite ("200+ linhas"): chama aten\xE7\xE3o e abre o menu do limite ao clicar */\r
#stats.more { opacity: 1; cursor: pointer; font-weight: 600; color: var(--vscode-editorWarning-foreground, #cca700); }\r
#stats.more:hover { text-decoration: underline; }\r
button {\r
  font: inherit; color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground);\r
  border: none; padding: 2px 10px; cursor: pointer; border-radius: 2px;\r
}\r
button:hover { background: var(--vscode-button-secondaryHoverBackground); }\r
[hidden] { display: none !important; }\r
\r
#main { flex: 1; display: flex; min-height: 0; position: relative; }\r
#gridwrap { flex: 1; min-width: 0; display: flex; flex-direction: column; min-height: 0; }\r
#scroll { flex: 1; min-width: 0; overflow: auto; position: relative; outline: none; min-height: 0; }\r
#rows, #header { user-select: none; }\r
#sizer { position: relative; }\r
#header {\r
  position: sticky; top: 0; z-index: 3; display: flex;\r
  background: var(--vscode-editorGroupHeader-tabsBackground, var(--vscode-editor-background));\r
  border-bottom: 1px solid var(--vscode-panel-border);\r
}\r
#rows { position: absolute; left: 0; will-change: transform; }\r
.row { display: flex; }\r
.row:hover .cell { background: var(--vscode-list-hoverBackground); }\r
.cell, .hcell {\r
  flex: none; box-sizing: border-box; padding: 0 8px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis;\r
  border-right: 1px solid var(--vscode-editorWidget-border, rgba(128,128,128,.2));\r
}\r
.cell { border-bottom: 1px solid var(--vscode-editorWidget-border, rgba(128,128,128,.12)); }\r
/* linhas zebradas: :where() zera a especificidade, ent\xE3o sele\xE7\xE3o, busca, altera\xE7\xE3o pendente e hover (mais abaixo) sempre vencem */\r
:where(.dbgrid.zebra .row.alt) > .cell:not(.rn) { background: rgba(128, 128, 128, .07); background: color-mix(in srgb, var(--vscode-foreground) 5%, transparent); }\r
.hcell { display: flex; flex-direction: column; justify-content: center; line-height: 1.15; font-family: var(--vscode-font-family, sans-serif); }\r
.hcell .name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; }\r
.hcell .type { font-size: 10px; opacity: .6; overflow: hidden; text-overflow: ellipsis; }\r
.num { text-align: right; font-variant-numeric: tabular-nums; }\r
.hcell.num { align-items: flex-end; }\r
.null { opacity: .45; font-style: italic; }\r
.rn {\r
  position: sticky; left: 0; z-index: 2; text-align: right; opacity: 1; color: var(--vscode-descriptionForeground);\r
  background: var(--vscode-editorGroupHeader-tabsBackground, var(--vscode-editor-background));\r
}\r
.cell.sel {\r
  background: var(--vscode-list-activeSelectionBackground) !important;\r
  color: var(--vscode-list-activeSelectionForeground);\r
  outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px;\r
}\r
#note { flex: none; padding: 8px 12px; font-family: var(--vscode-font-family, sans-serif); font-size: 12px; white-space: pre-wrap; user-select: text; }\r
#note:empty { display: none; }\r
#note.error { color: var(--vscode-errorForeground); background: var(--vscode-inputValidation-errorBackground); border-top: 1px solid var(--vscode-inputValidation-errorBorder); }\r
#note.warn { color: var(--vscode-editorWarning-foreground); }\r
.dbgrid.only-note #main, .dbgrid.only-note #selbar { display: none; }\r
.dbgrid.only-note #note { flex: 1; overflow: auto; }\r
.dbgrid.only-note.has-cmd #note { flex: none; }\r
/* consulta em execu\xE7\xE3o: barra animada, tempo e o comando; o bot\xE3o cancela */\r
#run { flex: none; display: flex; flex-direction: column; gap: 8px; padding: 0 12px 10px; font-family: var(--vscode-font-family, sans-serif); font-size: 12px; }\r
#run[hidden], #cmd[hidden] { display: none; }\r
#run .runbar { position: relative; height: 2px; margin: 0 -12px; overflow: hidden; }\r
#run .runbar i { position: absolute; top: 0; bottom: 0; width: 30%; background: var(--vscode-progressBar-background, #0e70c0); animation: dbrun 1.3s ease-in-out infinite; }\r
#run .runline { display: flex; align-items: center; gap: 10px; }\r
#run .spin { width: 11px; height: 11px; flex: none; box-sizing: border-box; border: 2px solid var(--vscode-progressBar-background, #0e70c0); border-right-color: transparent; border-radius: 50%; animation: dbspin .8s linear infinite; }\r
#run #runtime { opacity: .75; font-variant-numeric: tabular-nums; }\r
#runsql, #cmdtext { margin: 0; max-height: 150px; overflow: auto; padding: 6px 8px; white-space: pre-wrap; word-break: break-word; user-select: text; font-family: var(--vscode-editor-font-family, monospace); font-size: var(--vscode-editor-font-size, 13px); background: var(--vscode-textCodeBlock-background, rgba(127, 127, 127, .12)); border-radius: 3px; }\r
#runsql[hidden] { display: none; }\r
@keyframes dbrun { 0% { left: -30%; } 100% { left: 100%; } }\r
@keyframes dbspin { to { transform: rotate(360deg); } }\r
@media (prefers-reduced-motion: reduce) { #run .runbar i, #run .spin { animation-duration: 3s; } }\r
/* o comando executado, embaixo da mensagem de um comando que n\xE3o devolve tabela */\r
#cmd { flex: 0 1 auto; min-height: 0; display: flex; flex-direction: column; gap: 4px; padding: 0 12px 10px; font-family: var(--vscode-font-family, sans-serif); font-size: 12px; }\r
#cmd .cmdhead { display: flex; align-items: center; gap: 8px; opacity: .85; }\r
#cmd .cmdhead button { padding: 0 8px; }\r
#cmdtext { flex: 0 1 auto; max-height: none; min-height: 0; }\r
\r
/* ---- aba de dados ---- */\r
#tbar {\r
  display: flex; align-items: center; gap: 6px; flex: none; padding: 3px 10px;\r
  border-bottom: 1px solid var(--vscode-panel-border);\r
  font-family: var(--vscode-font-family, sans-serif); font-size: 12px;\r
}\r
#tbar .spacer { flex: 1; }\r
/* bot\xF5es de edi\xE7\xE3o: na barra da aba de dados ou, no resultado de consulta edit\xE1vel, na barra de ferramentas */\r
#editbtns { display: inline-flex; align-items: center; gap: 6px; }\r
#filter {\r
  flex: 1 1 320px; min-width: 120px; max-width: 640px; font: inherit; font-family: var(--vscode-editor-font-family, monospace);\r
  color: var(--vscode-input-foreground); background: var(--vscode-input-background);\r
  border: 1px solid var(--vscode-input-border, transparent); padding: 2px 6px; border-radius: 2px; outline: none;\r
}\r
#filter:focus { border-color: var(--vscode-focusBorder); }\r
#pageinfo { opacity: .75; min-width: 96px; text-align: center; }\r
button:disabled { opacity: .45; cursor: default; }\r
button:disabled:hover { background: var(--vscode-button-secondaryBackground); }\r
button.primary { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }\r
button.primary:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }\r
.hcell.sortable { cursor: pointer; user-select: none; }\r
.hcell.sortable:hover { background: var(--vscode-list-hoverBackground); }\r
.hcell .badge {\r
  display: inline-block; font-size: 9px; font-weight: 700; padding: 0 3px; margin-right: 4px; border-radius: 2px; vertical-align: 1px;\r
  color: var(--vscode-badge-foreground); background: var(--vscode-badge-background);\r
}\r
.cell.dirty { background: var(--vscode-diffEditor-insertedTextBackground, rgba(80, 160, 80, .25)); }\r
.cell.dflt { opacity: .5; font-style: italic; }\r
.row.newrow .cell:not(.rn) { background: var(--vscode-diffEditor-insertedLineBackground, rgba(80, 160, 80, .12)); }\r
.row.deleted .cell:not(.rn) { text-decoration: line-through; opacity: .55; background: var(--vscode-diffEditor-removedTextBackground, rgba(200, 80, 80, .22)); }\r
.row.rsel .cell:not(.sel) { background: var(--vscode-list-inactiveSelectionBackground); }\r
.cell.fk { text-decoration: underline dotted; text-underline-offset: 3px; }\r
.cell.fk:hover { color: var(--vscode-textLink-foreground); cursor: alias; }\r
textarea.editor {\r
  position: absolute; z-index: 5; box-sizing: border-box; margin: 0; padding: 0 7px; font: inherit; line-height: 22px;\r
  resize: none; white-space: pre; overflow: hidden;\r
  color: var(--vscode-input-foreground); background: var(--vscode-input-background);\r
  border: 1px solid var(--vscode-focusBorder); outline: none;\r
}\r
textarea.editor.num { text-align: right; }\r
textarea.editor.invalid { border-color: var(--vscode-inputValidation-errorBorder, #be1100); }\r
.menu {\r
  position: absolute; z-index: 20; min-width: 220px; max-height: calc(100% - 8px); box-sizing: border-box; overflow-y: auto; padding: 4px 0; font-family: var(--vscode-font-family, sans-serif); font-size: 12px;\r
  color: var(--vscode-menu-foreground, var(--vscode-foreground)); background: var(--vscode-menu-background, var(--vscode-editorWidget-background));\r
  border: 1px solid var(--vscode-menu-border, var(--vscode-editorWidget-border, rgba(128, 128, 128, .4)));\r
  box-shadow: 0 2px 8px rgba(0, 0, 0, .35);\r
}\r
.menu.sub { z-index: 21; min-width: 180px; }\r
.menu .item { position: relative; padding: 4px 16px; cursor: pointer; white-space: nowrap; }\r
.menu .item.checked::before { content: '\\2713'; position: absolute; left: 4px; }\r
.menu .item:hover:not(.disabled), .menu .item.open { color: var(--vscode-menu-selectionForeground); background: var(--vscode-menu-selectionBackground); }\r
.menu .item.disabled { opacity: .45; cursor: default; }\r
.menu .item.has-sub::after { content: '\\25B8'; float: right; margin-left: 24px; opacity: .8; }\r
.menu .sep { height: 1px; margin: 4px 0; background: var(--vscode-menu-separatorBackground, rgba(128, 128, 128, .35)); }\r
\r
/* al\xE7a para redimensionar colunas: borda direita do cabe\xE7alho */\r
.hcell:not(.rn) { position: relative; } /* a c\xE9lula do canto (.rn) continua sticky */\r
.hcell .rsz { position: absolute; top: 0; right: 0; width: 8px; height: 100%; cursor: col-resize; z-index: 4; }\r
.hcell .rsz::after { content: ''; position: absolute; top: 18%; bottom: 18%; right: 3px; width: 2px; border-radius: 1px; background: transparent; }\r
.hcell:hover .rsz::after { background: var(--vscode-editorWidget-border, rgba(128, 128, 128, .5)); }\r
.hcell .rsz:hover::after, .hcell .rsz.active::after { background: var(--vscode-focusBorder); }\r
.dbgrid.resizing, .dbgrid.resizing * { cursor: col-resize !important; user-select: none; }\r
\r
/* ---- intervalo de c\xE9lulas ---- */\r
.cell.inr { background: var(--vscode-list-inactiveSelectionBackground); }\r
.cell.inr { box-shadow: var(--bt, 0 0 0 0 transparent), var(--bb, 0 0 0 0 transparent), var(--bl, 0 0 0 0 transparent), var(--br, 0 0 0 0 transparent); }\r
.cell.inr.et { --bt: inset 0 1px 0 0 var(--vscode-focusBorder); }\r
.cell.inr.eb { --bb: inset 0 -1px 0 0 var(--vscode-focusBorder); }\r
.cell.inr.el { --bl: inset 1px 0 0 0 var(--vscode-focusBorder); }\r
.cell.inr.er { --br: inset -1px 0 0 0 var(--vscode-focusBorder); }\r
.cell.sel { box-shadow: none; }\r
\r
/* ---- busca nas c\xE9lulas ---- */\r
.cell.hit { background: var(--vscode-editor-findMatchHighlightBackground, rgba(234, 92, 0, .33)); }\r
.cell.hitcur { background: var(--vscode-editor-findMatchBackground, #515c6a); outline: 1px solid var(--vscode-editor-findMatchBorder, #ea5c00); outline-offset: -1px; }\r
#find {\r
  flex: none; display: flex; align-items: center; gap: 4px; padding: 4px 10px;\r
  font-family: var(--vscode-font-family, sans-serif); font-size: 12px;\r
  background: var(--vscode-editorWidget-background); border-bottom: 1px solid var(--vscode-panel-border);\r
}\r
#findq {\r
  width: 240px; max-width: 40%; font: inherit; font-family: var(--vscode-editor-font-family, monospace); color: var(--vscode-input-foreground);\r
  background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); padding: 2px 6px; border-radius: 2px; outline: none;\r
}\r
#findq:focus { border-color: var(--vscode-focusBorder); }\r
#findq.bad { border-color: var(--vscode-inputValidation-errorBorder, #be1100); }\r
#findcount { min-width: 74px; text-align: center; opacity: .8; white-space: nowrap; }\r
button.tog { background: transparent; color: var(--vscode-foreground); padding: 2px 6px; }\r
button.tog:hover { background: var(--vscode-toolbar-hoverBackground, rgba(128, 128, 128, .25)); }\r
button.tog.on, button.on { background: var(--vscode-inputOption-activeBackground, rgba(0, 120, 212, .35)); outline: 1px solid var(--vscode-inputOption-activeBorder, var(--vscode-focusBorder)); outline-offset: -1px; }\r
\r
/* ---- barra da sele\xE7\xE3o (contagem, soma, m\xE9dia...) ---- */\r
#selbar {\r
  flex: none; display: flex; align-items: center; flex-wrap: wrap; gap: 4px 16px; padding: 3px 12px;\r
  font-family: var(--vscode-font-family, sans-serif); font-size: 12px;\r
  border-top: 1px solid var(--vscode-panel-border); background: var(--vscode-editorGroupHeader-tabsBackground, var(--vscode-editor-background));\r
}\r
#selbar .stat { cursor: pointer; white-space: nowrap; }\r
#selbar .stat b { font-weight: 600; opacity: .7; margin-right: 5px; }\r
#selbar .stat:hover { color: var(--vscode-textLink-foreground); }\r
#selbar .stat.copied { color: var(--vscode-charts-green, #89d185); }\r
#selbar .dim { opacity: .7; }\r
\r
/* ---- painel de valor ---- */\r
#split { flex: none; width: 5px; cursor: col-resize; margin-left: -2px; margin-right: -2px; z-index: 7; background: transparent; }\r
#split:hover, #split.active { background: var(--vscode-focusBorder); opacity: .6; }\r
#side {\r
  flex: none; width: 360px; min-width: 0; display: flex; flex-direction: column; min-height: 0;\r
  border-left: 1px solid var(--vscode-panel-border); font-family: var(--vscode-font-family, sans-serif); font-size: 12px;\r
  background: var(--vscode-editor-background);\r
}\r
#sidehead { display: flex; align-items: center; gap: 6px; flex: none; padding: 4px 8px; border-bottom: 1px solid var(--vscode-panel-border); }\r
#sidehead .spacer, #sidefoot .spacer { flex: 1; }\r
#sidetitle { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\r
#sidetitle .ty { font-weight: 400; opacity: .6; margin-left: 6px; font-size: 11px; }\r
#sidemeta { flex: none; padding: 4px 8px; opacity: .75; border-bottom: 1px solid var(--vscode-panel-border); min-height: 16px; }\r
#sidebody, #sidetext {\r
  flex: 1; min-height: 0; margin: 0; padding: 8px; overflow: auto; box-sizing: border-box; width: 100%;\r
  font-family: var(--vscode-editor-font-family, monospace); font-size: var(--vscode-editor-font-size, 13px); line-height: 1.45;\r
  white-space: pre-wrap; word-break: break-word; user-select: text; tab-size: 2;\r
}\r
#sidebody.nowrap, #sidetext.nowrap { white-space: pre; word-break: normal; }\r
#sidebody.empty { opacity: .6; font-family: var(--vscode-font-family, sans-serif); font-style: italic; }\r
#sidebody.isnull { opacity: .55; font-style: italic; }\r
#sidetext {\r
  resize: none; border: none; outline: none; color: var(--vscode-input-foreground); background: var(--vscode-input-background);\r
  border-top: 1px solid var(--vscode-focusBorder); border-bottom: 1px solid var(--vscode-focusBorder);\r
}\r
#sidefoot { display: flex; align-items: center; gap: 6px; flex: none; padding: 5px 8px; border-top: 1px solid var(--vscode-panel-border); }\r
#sideerr { color: var(--vscode-errorForeground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\r
.j-key { color: var(--vscode-symbolIcon-propertyForeground, #9cdcfe); }\r
.j-str { color: var(--vscode-debugTokenExpression-string, #ce9178); }\r
.j-num { color: var(--vscode-debugTokenExpression-number, #b5cea8); }\r
.j-bool, .j-null { color: var(--vscode-debugTokenExpression-boolean, #569cd6); }\r
.j-p { opacity: .8; }\r
\r
/* ---- reordenar colunas arrastando o cabe\xE7alho ---- */\r
.hcell.moving { opacity: .35; }\r
.hghost {\r
  position: absolute; z-index: 30; pointer-events: none; box-sizing: border-box; padding: 4px 10px; font-family: var(--vscode-font-family, sans-serif); font-weight: 600;\r
  color: var(--vscode-list-activeSelectionForeground, #fff); background: var(--vscode-list-activeSelectionBackground); border: 1px solid var(--vscode-focusBorder);\r
  box-shadow: 0 2px 8px rgba(0, 0, 0, .4); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; opacity: .92;\r
}\r
#dropmark { position: absolute; top: 0; bottom: 0; width: 3px; margin-left: -1px; background: var(--vscode-focusBorder); z-index: 6; pointer-events: none; }\r
.dbgrid.reordering, .dbgrid.reordering * { cursor: grabbing !important; user-select: none; }\r
.hcell[data-c] { cursor: grab; }\r
.hcell.sortable[data-c] { cursor: pointer; }\r
\r
/* ---- bot\xE3o de expandir do editor de c\xE9lula ---- */\r
button.editor-expand { position: absolute; z-index: 6; width: 24px; height: 24px; padding: 0; line-height: 22px; text-align: center; border: 1px solid var(--vscode-focusBorder); border-radius: 0; }\r
\r
/* ---- relacionamento (chave estrangeira): \xEDcone na c\xE9lula e pain\xE9is com o registro apontado (peek.js) ---- */\r
#gridwrap { position: relative; }\r
.cell.fkc { position: relative; padding-right: 26px; } /* o lugar do \xEDcone: ele nunca cobre o valor */\r
.fkgo {\r
  position: absolute; right: 3px; top: 50%; transform: translateY(-50%); display: none; align-items: center; justify-content: center;\r
  width: 20px; height: 20px; border-radius: 3px; cursor: pointer; line-height: 0;\r
  color: var(--vscode-textLink-foreground); background: var(--fkbg, var(--vscode-editor-background));\r
}\r
.fkgo:hover { color: var(--vscode-textLink-activeForeground, var(--vscode-textLink-foreground)); outline: 1px solid var(--vscode-focusBorder); }\r
.row:hover { --fkbg: var(--vscode-list-hoverBackground); }\r
.cell.sel { --fkbg: var(--vscode-list-activeSelectionBackground); }\r
.cell.fk:hover > .fkgo, .cell.fk.sel > .fkgo, td.fk:hover > .fkgo { display: flex; }\r
#peeks { position: absolute; inset: 0; z-index: 8; pointer-events: none; overflow: hidden; }\r
.pk {\r
  position: absolute; display: flex; flex-direction: column; box-sizing: border-box; pointer-events: auto; min-width: 280px; isolation: isolate; /* o cabe\xE7alho fixo de um painel n\xE3o passa por cima do painel de dentro */\r
  background: var(--vscode-editor-background); border: 1px solid var(--vscode-focusBorder); box-shadow: 0 6px 18px rgba(0, 0, 0, .5);\r
}\r
.pk-head {\r
  flex: none; display: flex; align-items: center; gap: 8px; padding: 3px 6px 3px 10px; font-family: var(--vscode-font-family, sans-serif); font-size: 12px;\r
  background: var(--vscode-editorGroupHeader-tabsBackground, var(--vscode-editor-background)); border-bottom: 1px solid var(--vscode-panel-border);\r
}\r
.pk-head svg { flex: none; color: var(--vscode-textLink-foreground); }\r
.pk-head .spacer { flex: 1; }\r
.pk-title { font-weight: 600; color: var(--vscode-textLink-foreground); white-space: nowrap; }\r
.pk-filter { opacity: .75; font-family: var(--vscode-editor-font-family, monospace); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }\r
.pk-x { padding: 0 6px; background: transparent; }\r
.pk-body { flex: 1; min-height: 0; overflow: auto; }\r
.pk-msg { padding: 10px 14px; font-family: var(--vscode-font-family, sans-serif); font-size: 12px; white-space: pre-wrap; }\r
.pk-msg.warn { color: var(--vscode-editorWarning-foreground, #cca700); }\r
.pk-msg.err { color: var(--vscode-errorForeground); }\r
.pk-foot { flex: none; padding: 2px 10px; font-family: var(--vscode-font-family, sans-serif); font-size: 11px; opacity: .7; border-top: 1px solid var(--vscode-panel-border); }\r
.pk-foot:empty { display: none; }\r
.pk table { border-collapse: separate; border-spacing: 0; }\r
.pk th, .pk td { box-sizing: border-box; height: 24px; padding: 0 8px; white-space: nowrap; max-width: 360px; overflow: hidden; text-overflow: ellipsis; border-right: 1px solid var(--vscode-editorWidget-border, rgba(128, 128, 128, .2)); border-bottom: 1px solid var(--vscode-editorWidget-border, rgba(128, 128, 128, .12)); }\r
.pk th { position: sticky; top: 0; z-index: 1; height: 34px; text-align: left; line-height: 1.15; font-family: var(--vscode-font-family, sans-serif); background: var(--vscode-editorGroupHeader-tabsBackground, var(--vscode-editor-background)); }\r
.pk th .n { display: block; font-weight: 600; overflow: hidden; text-overflow: ellipsis; }\r
.pk th .t { display: block; font-size: 10px; font-weight: 400; opacity: .6; overflow: hidden; text-overflow: ellipsis; }\r
.pk .num { text-align: right; font-variant-numeric: tabular-nums; }\r
.pk td.null { opacity: .45; font-style: italic; }\r
.pk td.fkc { position: relative; padding-right: 28px; }\r
.pk td.fk { text-decoration: underline dotted; text-underline-offset: 3px; }\r
.pk tbody tr:hover td { background: var(--vscode-list-hoverBackground); --fkbg: var(--vscode-list-hoverBackground); }\r
`;

// renderer/index.mjs
var { t } = import_i18n.default;
var ROW_H = 24;
var HEAD_H = 34;
var SLACK_H = 14;
var MIN_H = 150;
var MAX_H = 480;
var GRIP_H = 7;
var NOTEBOOK_CSS = [
  "#toolbar { gap: 8px; } #title { display: none; }",
  // placeholder de "executando" e comando sem tabela: ocupam só o que precisam (a altura da saída acompanha o conteúdo)
  ".dbgrid.running #toolbar { display: none; } .dbgrid.only-note #note, .dbgrid.only-note #cmd { flex: none; } #cmdtext { max-height: 160px; }"
].join(" ");
var heightFor = (rows, chrome = 32 + 22) => Math.max(MIN_H, Math.min(MAX_H, chrome + HEAD_H + SLACK_H + rows * ROW_H));
var activate = (ctx) => {
  const outputs = /* @__PURE__ */ new Map();
  const keyOf = /* @__PURE__ */ new Map();
  const latest = /* @__PURE__ */ new Map();
  const heights = /* @__PURE__ */ new Map();
  const post = (key, message) => {
    if (typeof ctx.postMessage === "function") ctx.postMessage({ ...message, key });
  };
  if (typeof ctx.onDidReceiveMessage === "function") {
    ctx.onDidReceiveMessage((message) => {
      if (!message || typeof message.key !== "string") return;
      if (message.type === "result") latest.set(message.key, message);
      outputs.get(message.key)?.send(message);
    });
  }
  function drop(key) {
    outputs.get(key)?.dispose();
    outputs.delete(key);
  }
  function render(item, element, signal) {
    const data = item.json();
    const key = data.key;
    drop(key);
    keyOf.set(item.id, key);
    import_i18n.default.configure(data.i18n || { locale: "en", catalog: {} });
    const first = latest.get(key) ?? data.message;
    const kindOf = (m) => m.type === "result" && m.result?.columns?.length > 0 ? "grid" : "note";
    let kind = kindOf(first);
    const rows = first.result?.rows?.length ?? 0;
    element.replaceChildren();
    const box = element.ownerDocument.createElement("div");
    box.style.cssText = "position:relative;display:block;width:100%;overflow:visible";
    const shadow = box.attachShadow({ mode: "open" });
    const style = element.ownerDocument.createElement("style");
    style.textContent = results_default + NOTEBOOK_CSS;
    const container = element.ownerDocument.createElement("div");
    container.style.cssText = "height:100%;width:100%";
    shadow.append(style, container);
    const grip = element.ownerDocument.createElement("div");
    grip.title = t("Drag to change the height");
    grip.style.cssText = `height:${GRIP_H}px;cursor:ns-resize;touch-action:none;background:linear-gradient(var(--vscode-panel-border,#8884),var(--vscode-panel-border,#8884)) center/32px 2px no-repeat`;
    element.append(box, grip);
    let rowsNow = rows;
    let base = heights.get(key) ?? (kind === "grid" ? heightFor(rows) : 90);
    let menuNeed = 0;
    const apply = () => {
      box.style.height = Math.max(base, menuNeed) + "px";
    };
    apply();
    const listeners = /* @__PURE__ */ new Set();
    const handle = import_results.default.mount({
      container,
      host: {
        post: (m) => {
          if (m) post(key, m);
        },
        // o `ready` também vai: é por ele que a extensão manda as preferências da grade
        onMessage: (cb) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        }
      },
      i18n: import_i18n.default,
      onMenu: (open, needed) => {
        menuNeed = open ? Math.ceil(needed) + 6 : 0;
        apply();
      }
    });
    const onDown = (e) => {
      e.preventDefault();
      const startY = e.clientY;
      const startH = base;
      grip.setPointerCapture(e.pointerId);
      const move = (ev) => {
        base = Math.max(MIN_H, startH + ev.clientY - startY);
        heights.set(key, base);
        apply();
      };
      const up = (ev) => {
        grip.releasePointerCapture(ev.pointerId);
        grip.removeEventListener("pointermove", move);
        grip.removeEventListener("pointerup", up);
      };
      grip.addEventListener("pointermove", move);
      grip.addEventListener("pointerup", up);
    };
    grip.addEventListener("pointerdown", onDown);
    const part = (id) => shadow.querySelector("#" + id);
    const toolbar = part("toolbar");
    const note = part("note");
    const high = (el) => el?.offsetHeight ?? 0;
    const fit = () => {
      if (heights.has(key)) return;
      base = kind === "grid" ? heightFor(rowsNow, high(toolbar) + high(note)) : high(toolbar) + high(part("run")) + high(note) + high(part("cmd")) + 12;
      apply();
    };
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(fit) : void 0;
    for (const el of [toolbar, note, part("run"), part("cmd")]) if (el) observer?.observe(el);
    const send = (message) => {
      if (message.type === "result" || message.type === "running") {
        kind = kindOf(message);
        rowsNow = message.result?.rows?.length ?? 0;
        fit();
      }
      for (const cb of [...listeners]) cb(message);
    };
    outputs.set(key, {
      send,
      dispose() {
        observer?.disconnect();
        grip.removeEventListener("pointerdown", onDown);
        handle.dispose();
        listeners.clear();
      }
    });
    send(first);
    signal?.addEventListener("abort", () => {
      if (outputs.get(key)?.send === send) drop(key);
    });
  }
  return {
    renderOutputItem: render,
    disposeOutputItem(id) {
      if (id === void 0) {
        for (const key2 of [...outputs.keys()]) drop(key2);
        keyOf.clear();
        return;
      }
      const key = keyOf.get(id);
      keyOf.delete(id);
      if (key !== void 0) drop(key);
    }
  };
};
export {
  activate,
  heightFor
};
