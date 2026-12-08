/**
 * Pure renderer for the static, self-contained ingest review page (no fs, no network).
 * All data is embedded as escaped JSON and rendered in the browser via textContent only.
 */
import { createHash } from "node:crypto";

export type ReviewHtmlItem = {
  key: string;
  groupId: string;
  pdfPageIndex: number;
  printedPageLabel: string | null;
  kind: string;
  reason: string;
  question: string;
  flags: string[];
  /** normalised 0..1 page fraction, origin top-left; null if unknown */
  bbox: { x: number; y: number; width: number; height: number } | null;
  /** relative URL (from the html file) of the source crop image, or null */
  cropSrc: string | null;
  /** relative URL of the normalised product image staged by this run (WebP), and its quality class; optional */
  imageSrc?: string | null;
  imageQuality?: string | null;
  /** extracted values to display (name, brand, priceCents, ...). Values are untrusted PDF text. */
  fields: Record<string, unknown>;
  missing: string[];
  conflicts: string[];
  confidence: number | null;
  alternatives: { label: string; detail: string }[];
  /** exactly the CSV row the CLI exports for this item: column name -> raw cell value */
  csvRow: Record<string, string>;
};
export type ReviewHtmlPage = { pdfPageIndex: number; src: string; width: number; height: number };
export type ReviewHtmlInput = {
  runId: string;
  catalogId: string;
  sourceFile: string;
  generatedAt: string;
  columns: readonly string[];
  pages: ReviewHtmlPage[];
  items: ReviewHtmlItem[];
  applyCommand: string;
};

/** Same escaping as audit.csvCell for strings (formula-injection guard + quoting). */
export function csvCellBrowser(v: string): string {
  let s = v;
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Only plain relative paths are usable as image sources; anything else yields null. */
export function safeRelSrc(src: string | null): string | null {
  if (typeof src !== "string" || src === "") return null;
  if (!/^[A-Za-z0-9._/-]+$/.test(src)) return null;
  if (src.includes("..") || src.startsWith("/")) return null;
  return src;
}

function embedJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

const CSS = String.raw`
body{font:14px system-ui,sans-serif;margin:0;color:#1a1a1a;background:#f6f6f4}
header{padding:10px 16px;background:#fff;border-bottom:1px solid #ddd}
header h1{font-size:16px;margin:0 0 4px}
.meta span{margin-right:14px}
.hint{color:#8a4b00;font-size:12px;margin-top:4px}
#toolbar{padding:8px 16px;background:#fff;border-bottom:1px solid #ddd;display:flex;gap:10px;align-items:center;flex-wrap:wrap}
code{background:#eee;padding:2px 4px;border-radius:3px;word-break:break-all}
main{display:flex;gap:12px;padding:12px 16px;align-items:flex-start}
#list{width:300px;flex:none;max-height:85vh;overflow:auto;background:#fff;border:1px solid #ddd}
#list button{display:block;width:100%;text-align:left;border:0;border-bottom:1px solid #eee;background:#fff;padding:6px 8px;cursor:pointer;font:inherit}
#list button.sel{background:#dde9ff}
#list button.done{border-left:4px solid #2a8a2a}
#detail{flex:1;min-width:0}
.card{background:#fff;border:1px solid #ddd;padding:10px;margin-bottom:10px}
.pagewrap{position:relative;display:inline-block;max-width:100%}
.pagewrap img{display:block;max-width:100%;height:auto}
.bbox{position:absolute;border:2px solid #e00;box-shadow:0 0 0 1px #fff;pointer-events:none}
table{border-collapse:collapse}
td,th{border:1px solid #ddd;padding:3px 6px;text-align:left;vertical-align:top}
.bad{background:#ffe0e0;color:#900;font-weight:600}
.warn{background:#fff1c9}
.tag{display:inline-block;background:#eee;border-radius:3px;padding:1px 5px;margin:1px}
label{display:block;margin:6px 0 2px}
input[type=text],textarea,select{font:inherit;width:100%;max-width:520px;box-sizing:border-box}
`;

const APP = String.raw`(function () {
'use strict';
var D = JSON.parse(document.getElementById('data').textContent);
var FIELD_FROM = D.columns.indexOf('name');
var FIELD_TO = D.columns.indexOf('category');
var FIELDS = FIELD_FROM >= 0 && FIELD_TO >= FIELD_FROM ? D.columns.slice(FIELD_FROM, FIELD_TO + 1) : [];
var DEC_COLS = ['decision', 'field', 'value', 'note'];
var STORE = 'sparko-review:' + D.runId;
var state = {};
try { state = JSON.parse(localStorage.getItem(STORE) || '{}') || {}; } catch (e) { state = {}; }
var selected = null;
var filterReason = '';
var undecidedOnly = false;

function safeRelSrc(src) {
  if (typeof src !== 'string' || src === '') return null;
  if (!/^[A-Za-z0-9._\/-]+$/.test(src)) return null;
  if (src.indexOf('..') !== -1 || src.charAt(0) === '/') return null;
  return src;
}
function csvCell(s) {
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function el(tag, text, cls) {
  var e = document.createElement(tag);
  if (text !== undefined && text !== null) e.textContent = String(text);
  if (cls) e.className = cls;
  return e;
}
function save() { try { localStorage.setItem(STORE, JSON.stringify(state)); } catch (e) { /* ignore */ } }
function get(key) { return state[key] || { decision: '', field: '', value: '', note: '' }; }
function set(key, patch) {
  var cur = get(key);
  for (var k in patch) if (Object.prototype.hasOwnProperty.call(patch, k)) cur[k] = patch[k];
  state[key] = cur;
  save();
}
function isDone(it) { var s = get(it.key); return s.decision !== '' || s.field !== '' || s.value !== '' || s.note !== ''; }
function fmt(v) {
  if (v === null || v === undefined) return '';
  return typeof v === 'string' ? v : JSON.stringify(v);
}
function img(src, alt) {
  var s = safeRelSrc(src);
  if (!s) return null;
  var i = document.createElement('img');
  i.setAttribute('src', s);
  i.setAttribute('alt', alt);
  return i;
}

var root = document.getElementById('app');
document.title = 'Review ' + D.runId;

// header
var header = el('header');
header.appendChild(el('h1', 'Review: ' + D.runId));
var meta = el('div', null, 'meta');
meta.appendChild(el('span', 'catalog: ' + D.catalogId));
meta.appendChild(el('span', 'source: ' + D.sourceFile));
meta.appendChild(el('span', 'generated: ' + D.generatedAt));
meta.appendChild(el('span', 'items: ' + D.items.length));
header.appendChild(meta);
var counts = {};
D.items.forEach(function (it) { counts[it.reason] = (counts[it.reason] || 0) + 1; });
header.appendChild(el('div', 'reasons: ' + Object.keys(counts).map(function (r) { return r + '=' + counts[r]; }).join(', ')));
header.appendChild(el('div', 'Iz te strani se nic ne objavi; odlocitve so samo CSV za uvoz. / Nothing is published from this page; decisions are only exported as CSV.', 'hint'));
root.appendChild(header);

// toolbar
var bar = el('div'); bar.id = 'toolbar';
var reasonSel = document.createElement('select');
reasonSel.style.width = 'auto';
var o0 = el('option', 'all reasons'); o0.value = ''; reasonSel.appendChild(o0);
Object.keys(counts).sort().forEach(function (r) { var o = el('option', r + ' (' + counts[r] + ')'); o.value = r; reasonSel.appendChild(o); });
bar.appendChild(reasonSel);
var undLabel = el('label'); undLabel.style.display = 'inline';
var undBox = document.createElement('input'); undBox.setAttribute('type', 'checkbox');
undLabel.appendChild(undBox); undLabel.appendChild(document.createTextNode(' undecided only'));
bar.appendChild(undLabel);
var dl = el('button', 'Download CSV'); dl.setAttribute('type', 'button');
var clr = el('button', 'Clear decisions'); clr.setAttribute('type', 'button');
bar.appendChild(dl); bar.appendChild(clr);
bar.appendChild(el('span', 'then run:'));
bar.appendChild(el('code', D.applyCommand));
root.appendChild(bar);

var main = el('main');
var list = el('div'); list.id = 'list';
var detail = el('div'); detail.id = 'detail';
main.appendChild(list); main.appendChild(detail);
root.appendChild(main);

function visible() {
  return D.items.filter(function (it) {
    if (filterReason && it.reason !== filterReason) return false;
    if (undecidedOnly && isDone(it)) return false;
    return true;
  });
}
function renderList() {
  list.textContent = '';
  visible().forEach(function (it) {
    var b = el('button', it.reason + ' | p' + (it.printedPageLabel || it.pdfPageIndex) + ' | ' + fmt(it.fields.name || it.key));
    b.setAttribute('type', 'button');
    var cls = [];
    if (selected === it.key) cls.push('sel');
    if (isDone(it)) cls.push('done');
    b.className = cls.join(' ');
    b.addEventListener('click', function () { selected = it.key; renderList(); renderDetail(); });
    list.appendChild(b);
  });
}
function findItem(key) { for (var i = 0; i < D.items.length; i++) if (D.items[i].key === key) return D.items[i]; return null; }

function renderDetail() {
  detail.textContent = '';
  var it = selected === null ? null : findItem(selected);
  if (!it) { detail.appendChild(el('p', 'Select an item.')); return; }

  var c0 = el('div', null, 'card');
  c0.appendChild(el('strong', it.kind + ' / ' + it.reason));
  c0.appendChild(el('div', 'group ' + it.groupId + ', pdf page ' + it.pdfPageIndex + ', printed ' + (it.printedPageLabel || '-')));
  c0.appendChild(el('p', it.question));
  c0.appendChild(el('div', 'confidence: ' + (it.confidence === null ? 'unknown' : it.confidence)));
  if (it.flags.length) { var f = el('div', 'flags: '); it.flags.forEach(function (x) { f.appendChild(el('span', x, 'tag')); }); c0.appendChild(f); }
  if (it.missing.length) c0.appendChild(el('div', 'MISSING: ' + it.missing.join(', '), 'bad'));
  it.conflicts.forEach(function (x) { c0.appendChild(el('div', 'CONFLICT: ' + x, 'bad')); });
  detail.appendChild(c0);

  var c1 = el('div', null, 'card');
  var page = null;
  D.pages.forEach(function (p) { if (p.pdfPageIndex === it.pdfPageIndex) page = p; });
  var pimg = page ? img(page.src, 'page ' + it.pdfPageIndex) : null;
  if (pimg) {
    var wrap = el('div', null, 'pagewrap');
    wrap.appendChild(pimg);
    if (it.bbox) {
      var bb = el('div', null, 'bbox');
      bb.style.left = (it.bbox.x * 100) + '%';
      bb.style.top = (it.bbox.y * 100) + '%';
      bb.style.width = (it.bbox.width * 100) + '%';
      bb.style.height = (it.bbox.height * 100) + '%';
      wrap.appendChild(bb);
    }
    c1.appendChild(wrap);
  } else c1.appendChild(el('div', 'page image unavailable'));
  var cimg = img(it.cropSrc, 'crop');
  if (cimg) { c1.appendChild(el('div', 'source crop:')); c1.appendChild(cimg); }
  var nimg = img(it.imageSrc || null, 'crop');
  if (nimg) { c1.appendChild(el('div', 'normalised image (' + (it.imageQuality || 'acceptable_source') + '):')); c1.appendChild(nimg); }
  else c1.appendChild(el('div', 'normalised image: not staged (record awaiting review, or image missing; an image failure never drops a valid offer)'));
  detail.appendChild(c1);

  var c2 = el('div', null, 'card');
  var t = el('table');
  Object.keys(it.fields).forEach(function (k) {
    var tr = el('tr');
    tr.appendChild(el('th', k));
    var td = el('td', fmt(it.fields[k]));
    if (it.missing.indexOf(k) !== -1) td.className = 'bad';
    tr.appendChild(td); t.appendChild(tr);
  });
  c2.appendChild(t);
  if (it.alternatives.length) {
    c2.appendChild(el('div', 'Alternatives:'));
    it.alternatives.forEach(function (a) { c2.appendChild(el('div', a.label + ': ' + a.detail, 'warn')); });
  }
  detail.appendChild(c2);

  var c3 = el('div', null, 'card');
  var s = get(it.key);
  c3.appendChild(el('label', 'Decision'));
  var dsel = document.createElement('select');
  [['', '(undecided)'], ['accept', 'accept'], ['reject', 'reject']].forEach(function (p) {
    var o = el('option', p[1]); o.value = p[0]; dsel.appendChild(o);
  });
  dsel.value = s.decision;
  dsel.addEventListener('change', function () { set(it.key, { decision: dsel.value }); renderList(); });
  c3.appendChild(dsel);
  c3.appendChild(el('label', 'Correction field (optional)'));
  var fsel = document.createElement('select');
  var fo = el('option', '(none)'); fo.value = ''; fsel.appendChild(fo);
  FIELDS.forEach(function (n) { var o = el('option', n); o.value = n; fsel.appendChild(o); });
  fsel.value = s.field;
  fsel.addEventListener('change', function () { set(it.key, { field: fsel.value }); renderList(); });
  c3.appendChild(fsel);
  function txt(label, prop) {
    c3.appendChild(el('label', label));
    var i = document.createElement('input'); i.setAttribute('type', 'text'); i.value = s[prop];
    i.addEventListener('input', function () { var p = {}; p[prop] = i.value; set(it.key, p); renderList(); });
    c3.appendChild(i);
  }
  txt('Corrected value', 'value');
  txt('Note', 'note');
  detail.appendChild(c3);
}

function buildCsv() {
  var lines = [D.columns.join(',')];
  D.items.forEach(function (it) {
    var s = get(it.key);
    lines.push(D.columns.map(function (col) {
      var v = DEC_COLS.indexOf(col) !== -1 ? s[col] : it.csvRow[col];
      return csvCell(typeof v === 'string' ? v : '');
    }).join(','));
  });
  return lines.join('\r\n') + '\r\n';
}
dl.addEventListener('click', function () {
  var blob = new Blob([buildCsv()], { type: 'text/csv;charset=utf-8' });
  var url = URL.createObjectURL(blob);
  var a = document.createElement('a');
  a.setAttribute('href', url);
  a.setAttribute('download', 'review-' + D.runId + '.csv');
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
});
clr.addEventListener('click', function () {
  if (!window.confirm('Clear all decisions?')) return;
  state = {}; save(); renderList(); renderDetail();
});
reasonSel.addEventListener('change', function () { filterReason = reasonSel.value; renderList(); });
undBox.addEventListener('change', function () { undecidedOnly = undBox.checked; renderList(); });

renderList();
renderDetail();
})();`;

export function buildReviewHtml(input: ReviewHtmlInput): string {
  const hash = createHash("sha256").update(APP, "utf8").digest("base64");
  const csp = [
    "default-src 'none'",
    "img-src 'self' data: blob:",
    "style-src 'unsafe-inline'",
    `script-src 'sha256-${hash}'`,
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");
  return [
    "<!DOCTYPE html>",
    '<html lang="sl"><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    "<title>SPARko review</title>",
    `<style>${CSS}</style></head><body>`,
    '<div id="app"></div>',
    `<script type="application/json" id="data">${embedJson(input)}</script>`,
    `<script>${APP}</script>`,
    "</body></html>",
    "",
  ].join("\n");
}
