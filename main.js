'use strict';
/* Highlight Annotations 2: margin notes for close reading.
   Plain JavaScript with no build step, so Obsidian loads this file as it is. It stays one file
   on purpose: an Obsidian plugin ships as a single main.js. */
const O = require('obsidian');
const {
  Plugin, PluginSettingTab, Setting, Modal, Notice, MarkdownView, MarkdownRenderer, ItemView, TFile,
  Component, Keymap, setIcon, editorInfoField,
} = O;
const { ViewPlugin, Decoration, WidgetType, hoverTooltip } = require('@codemirror/view');
const { StateEffect, EditorSelection } = require('@codemirror/state');

const VERSION = '2.0.0';
const VIEW_TYPE = 'ha7-annotations';
const MAX_BACKUPS = 10;
const MAX_SELECTION = 4000;
const CONTEXT_CHARS = 48;
const MAX_TAG = 40;
const OUTLINE_DEBOUNCE_MS = 300;
const SELECTION_DELAY_MS = 200;
const SLIDER_SAVE_MS = 400;
const CARD_GAP = 5;          // vertical space between two margin notes
const LANE_GAP = 28;         // space between the text and a margin note
const EDGE_GAP = 12;         // space between a margin note and the pane edge
const MIN_TEXT_WIDTH = 340;  // narrower than this, margins would squash the text: hover bubbles instead
const MIN_CARD_WIDTH = 170; // notes may shrink to this before the text is pushed aside
const MAX_SPACE_ROUNDS = 6; // give up making room after this many tries: the pane is too narrow
const DRAG_THRESHOLD = 4;
const SNAP_DISTANCE = 40; // px from a margin column at which a dragged note snaps into it
const DOUBLE_CLICK_MS = 400; // only moved notes wait this long before opening, to catch a double click
const WIRE_STAGGER = 2.5; // px between lines that leave the same text row
const SVG_NS = 'http://www.w3.org/2000/svg';
const repaint = StateEffect.define();
let scopeSeq = 0;

const COLORS = [
  { id: 'yellow', label: 'Yellow' },
  { id: 'green', label: 'Green' },
  { id: 'blue', label: 'Blue' },
  { id: 'pink', label: 'Pink' },
  { id: 'purple', label: 'Purple' },
  { id: 'orange', label: 'Orange' },
];
const COLOR_IDS = new Set(COLORS.map(c => c.id));
// Earlier category names → colours, so older annotations keep a sensible tint.
const LEGACY_CATEGORY_COLOR = {
  note: 'yellow', technique: 'blue', theme: 'purple', imagery: 'green',
  structure: 'orange', context: 'orange', vocab: 'pink', question: 'pink',
};
const MARGIN_MODES = { both: 'Both sides', right: 'Right only', left: 'Left only', off: 'Off (hover bubbles)' };
const DEFAULTS = {
  autoOpen: true, folders: '', defaultColor: 'yellow', style: 'fill', strength: 35, markers: true,
  margins: 'both', cardWidth: 240, wires: true,
};

const clone = x => JSON.parse(JSON.stringify(x));
const uid = () => Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
const clampNum = (v, lo, hi, d) => Math.min(hi, Math.max(lo, Number.isFinite(Number(v)) ? Number(v) : d));
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/* ---------- Data ---------- */

/** Remove old ==highlight== pairs and %%ha:…%% markers, but never inside code or math. */
function stripOldMarkup(text) {
  let fence = null;
  return text.split('\n').map(line => {
    const f = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) { if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null; return line; }
    if (f) { fence = f[1]; return line; }
    return line.split(/(`[^`]*`|\$\$[^$]*\$\$|\$[^$\n]+\$)/).map((part, i) => (i % 2 ? part
      : part.replace(/%%ha2?:[A-Za-z0-9+/=]+%%/g, '').replace(/==(?=\S)([^=\n]*?\S)==/g, '$1'))).join('');
  }).join('\n');
}

/** Find a saved passage in the note. Repeated text is told apart by the words saved around it. */
function locate(src, r) {
  if (!r.text) return -1;
  const hits = [];
  let p = 0;
  while ((p = src.indexOf(r.text, p)) >= 0) { hits.push(p); p += r.text.length; }
  if (hits.length === 1) return hits[0];
  if (!hits.length) return -1;
  const before = r.before || '', after = r.after || '';
  if (!before && !after) return -1;
  // Score each copy by how much of the saved context still matches around it,
  // so a highlight survives edits to nearby text instead of becoming orphaned.
  const score = h => {
    let s = 0;
    while (s < before.length && h - s - 1 >= 0 && src[h - s - 1] === before[before.length - s - 1]) s++;
    let t = 0;
    const end = h + r.text.length;
    while (t < after.length && end + t < src.length && src[end + t] === after[t]) t++;
    return s + t;
  };
  const scored = hits.map(h => ({ h, s: score(h) })).sort((x, y) => y.s - x.s);
  if (scored[0].s === 0) return -1;
  if (scored.length > 1 && scored[1].s === scored[0].s) return -1;
  return scored[0].h;
}

const cleanTag = t => String(t ?? '').replace(/^#+/, '').replace(/\s+/g, ' ').trim().slice(0, MAX_TAG);
function cleanTags(list) {
  const seen = new Set(), out = [];
  for (const t of Array.isArray(list) ? list : []) {
    const c = cleanTag(t), k = c.toLowerCase();
    if (c && !seen.has(k)) { seen.add(k); out.push(c); }
  }
  return out;
}
const hasTag = (a, t) => a.tags.some(x => x.toLowerCase() === t.toLowerCase());

function sanitizeNote(n) {
  if (!n || typeof n.text !== 'string' || !n.text.trim()) return null;
  return { id: typeof n.id === 'string' ? n.id : uid(), text: n.text, at: Number(n.at) || Date.now() };
}

function sanitizeRange(r) {
  if (!r || typeof r.text !== 'string' || !r.text) return null;
  return { text: r.text, before: typeof r.before === 'string' ? r.before : '', after: typeof r.after === 'string' ? r.after : '' };
}

function sanitizePin(p) {
  if (!p || (p.side !== 'left' && p.side !== 'right')) return null;
  const pin = { side: p.side, dx: clampNum(p.dx, -4000, 4000, 0), dy: clampNum(p.dy, -1000, 1000, 0) };
  return p.lane === true ? { ...pin, lane: true } : pin;
}

function sanitizeItem(a) {
  if (!a || typeof a.id !== 'string') return null;
  // Version 1 kept one passage per annotation in text/before/after.
  const src = Array.isArray(a.ranges) ? a.ranges : [{ text: a.text, before: a.before, after: a.after }];
  const ranges = src.map(sanitizeRange).filter(Boolean);
  if (!ranges.length) return null;
  let notes, tags = [];
  if (Array.isArray(a.notes)) {
    notes = a.notes.map(sanitizeNote).filter(Boolean);
    tags = cleanTags(a.tags);
  } else {
    // Migrate the oldest data: single comment + device tags become separate notes.
    notes = [];
    const at = a.updated || a.created || Date.now();
    if (typeof a.comment === 'string' && a.comment.trim()) notes.push({ id: uid(), text: a.comment.trim(), at });
    if (Array.isArray(a.tags) && a.tags.length) notes.push({ id: uid(), text: a.tags.join(', '), at });
  }
  const color = COLOR_IDS.has(a.color) ? a.color : (LEGACY_CATEGORY_COLOR[a.category] || 'yellow');
  return {
    id: a.id, ranges, color, tags, notes, pin: sanitizePin(a.pin),
    created: a.created || Date.now(), updated: a.updated || Date.now(),
  };
}

function sanitizeSettings(raw) {
  const s = { ...DEFAULTS };
  if (typeof raw?.autoOpen === 'boolean') s.autoOpen = raw.autoOpen;
  if (typeof raw?.folders === 'string') s.folders = raw.folders;
  if (COLOR_IDS.has(raw?.defaultColor)) s.defaultColor = raw.defaultColor;
  if (raw?.style === 'fill' || raw?.style === 'underline') s.style = raw.style;
  if (raw?.strength !== undefined) s.strength = clampNum(raw.strength, 10, 70, DEFAULTS.strength);
  if (typeof raw?.markers === 'boolean') s.markers = raw.markers;
  if (raw?.margins in MARGIN_MODES) s.margins = raw.margins;
  if (raw?.cardWidth !== undefined) s.cardWidth = clampNum(raw.cardWidth, 180, 360, DEFAULTS.cardWidth);
  if (typeof raw?.wires === 'boolean') s.wires = raw.wires;
  return s;
}

/** True when the note sits in one of the comma-separated folders (or no folders are set). */
function inFolders(path, folders) {
  const list = String(folders || '').split(/[,\n]/).map(f => f.trim().replace(/^\/+|\/+$/g, '')).filter(Boolean);
  return !list.length || list.some(f => path === f || path.startsWith(f + '/'));
}

const rangeFrom = (doc, r) => ({
  text: r.text,
  before: doc.sliceString(Math.max(0, r.from - CONTEXT_CHARS), r.from),
  after: doc.sliceString(r.to, Math.min(doc.length, r.to + CONTEXT_CHARS)),
});

/**
 * Decide where each margin note goes. Pinned notes stay where they were dropped; the rest sit
 * level with their text on whichever allowed side pushes them down least. Sides after the first
 * cost `extra` more, so notes only spill over when the first side gets crowded.
 * items: [{id, want, h, pin?, pinTop?}] → {id: {side, top}}.
 */
function planCards(items, sides, gap = CARD_GAP, extra = 0) {
  const taken = { left: [], right: [] };
  const fit = (side, y, h) => {
    for (let moved = true; moved;) {
      moved = false;
      for (const iv of taken[side]) {
        if (y < iv.bottom + gap && y + h + gap > iv.top) { y = iv.bottom + gap; moved = true; }
      }
    }
    return y;
  };
  const out = {};
  for (const it of items) {
    if (!it.pin) continue;
    out[it.id] = { side: it.pin.side, top: it.pinTop };
    taken[it.pin.side].push({ top: it.pinTop, bottom: it.pinTop + it.h });
  }
  for (const it of items.filter(i => !i.pin).sort((a, b) => a.want - b.want)) {
    let best = null;
    sides.forEach((side, i) => {
      const top = fit(side, it.want, it.h);
      const cost = top - it.want + (i ? extra : 0);
      if (!best || cost < best.cost) best = { side, top, cost };
    });
    best = { side: best.side, top: best.top };
    out[it.id] = best;
    taken[best.side].push({ top: best.top, bottom: best.top + it.h });
  }
  return out;
}

/* ---------- DOM helpers ---------- */

function el(parent, tag, cls, text) {
  const n = parent.ownerDocument.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  parent.appendChild(n);
  return n;
}
function btn(parent, label, fn, cls = '') {
  const b = el(parent, 'button', `ha7-b ${cls}`.trim(), label);
  b.type = 'button';
  b.addEventListener('click', fn);
  return b;
}
function iconBtn(parent, icon, label, fn, cls = '') {
  const b = btn(parent, '', fn, `ha7-icon ${cls}`);
  setIcon(b, icon);
  b.setAttribute('aria-label', label);
  return b;
}
function tagChip(parent, t) {
  const c = el(parent, 'span', 'ha7-tag', t);
  c.dataset.tag = t;
  return c;
}
function swatches(parent, active, onPick) {
  const row = el(parent, 'div', 'ha7-swatches');
  row.setAttribute('role', 'radiogroup');
  row.setAttribute('aria-label', 'Highlight colour');
  for (const c of COLORS) {
    const s = btn(row, '', () => onPick(c.id), `ha7-swatch ha7-c-${c.id}`);
    s.dataset.color = c.id;
    s.setAttribute('role', 'radio');
    s.setAttribute('aria-label', c.label);
    s.setAttribute('aria-checked', String(c.id === active));
  }
  return row;
}
function autoGrow(t) { t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight, 220) + 'px'; }
function isMainEditor(v) {
  return !!v.dom.closest('.workspace-leaf-content[data-type="markdown"]') && !v.dom.closest('.hover-popover, .canvas-node');
}

/* ---------- Editor widgets ---------- */

class MarkerWidget extends WidgetType {
  constructor(id, count, color) { super(); this.id = id; this.count = count; this.color = color; }
  eq(o) { return o.id === this.id && o.count === this.count && o.color === this.color; }
  toDOM(view) {
    const s = view.dom.ownerDocument.createElement('span');
    s.className = `ha7-marker ha7-c-${this.color}`;
    s.dataset.ha7 = this.id;
    s.textContent = String(this.count);
    s.setAttribute('aria-label', this.count === 1 ? '1 note' : `${this.count} notes`);
    return s;
  }
  ignoreEvent() { return false; }
}

/* ---------- Margin notes (one layer per editor) ---------- */

class Margin {
  constructor(p, v) {
    this.p = p; this.v = v;
    this.cards = new Map(); this.pos = new Map(); this.heights = new Map();
    this.key = ''; this.spaceKey = ''; this.path = null; this.hot = null; this.drag = null; this.click = null;
    this.reserve = { left: 0, right: 0 }; this.base = null; this.narrow = false; this.attempt = 0; this.rounds = 0; this.geo = null;
    this.dead = false;
    const doc = v.dom.ownerDocument;
    this.scope = `ha7-s${++scopeSeq}`;
    this.root = doc.createElement('div');
    this.root.className = 'ha7-layer ha7-ui';
    this.root.style.display = 'none';
    this.style = this.root.appendChild(doc.createElement('style'));
    this.svg = this.root.appendChild(doc.createElementNS(SVG_NS, 'svg'));
    this.svg.setAttribute('class', 'ha7-wires');
    v.scrollDOM.classList.add(this.scope);
    v.scrollDOM.appendChild(this.root);
    this.root.addEventListener('pointerdown', e => this.pointerDown(e));
    this.root.addEventListener('mousedown', e => { if (e.target.closest?.('.ha7-card')) e.stopPropagation(); });
    this.root.addEventListener('pointerover', e => { const c = e.target.closest?.('.ha7-card'); if (c && !this.drag) this.setHot(c.dataset.ha7card); });
    this.root.addEventListener('pointerout', e => { if (!e.relatedTarget?.closest?.('.ha7-card') && !this.drag) this.setHot(null); });
    this.root.addEventListener('click', e => this.linkClick(e));
    // Border box: the padding this layer adds must not count as a resize.
    this.ro = new ResizeObserver(() => this.resetSpace());
    this.ro.observe(v.scrollDOM, { box: 'border-box' });
  }

  resetSpace() { this.reserve = { left: 0, right: 0 }; this.narrow = false; this.attempt = 0; this.rounds = 0; this.schedule(); }

  sync() {
    const s = this.p.data.settings;
    const path = this.p.path(this.v);
    const spaceKey = `${path}|${s.margins}|${s.cardWidth}`;
    if (spaceKey !== this.spaceKey) { this.spaceKey = spaceKey; this.reserve = { left: 0, right: 0 }; this.narrow = false; this.attempt = 0; this.rounds = 0; }
    const key = `${this.p.rev}|${path}`;
    if (key !== this.key) { this.key = key; this.path = path; this.render(); }
    this.schedule();
  }

  /** Build one card per annotation with tags or notes. Unchanged cards are kept, so they glide instead of blinking. */
  render() {
    const old = this.cards;
    this.cards = new Map();
    for (const a of (this.path && this.p.data.notes[this.path]) || []) {
      if (!a.notes.length && !a.tags.length) continue;
      const sig = JSON.stringify([a.color, a.tags, a.notes.map(n => n.text)]);
      const kept = old.get(a.id);
      if (kept && kept.dataset.sig === sig) { old.delete(a.id); this.cards.set(a.id, kept); continue; }
      const card = this.makeCard(a, sig);
      if (kept) { card.style.cssText = kept.style.cssText; card.className = kept.className; }
      this.cards.set(a.id, card);
    }
    for (const card of old.values()) this.dropCard(card);
    for (const id of [...this.pos.keys()]) if (!this.cards.has(id)) this.pos.delete(id);
    this.paintState();
  }

  makeCard(a, sig) {
    const card = el(this.root, 'div', `ha7-card ha7-c-${a.color}`);
    card.dataset.ha7card = a.id;
    card.dataset.sig = sig;
    card.style.display = 'none';
    card.comp = new Component();
    card.comp.load();
    if (a.tags.length) { const row = el(card, 'div', 'ha7-tags'); for (const t of a.tags) tagChip(row, t); }
    for (const n of a.notes) {
      const body = el(card, 'div', 'ha7-card-note');
      if (MarkdownRenderer?.render) {
        MarkdownRenderer.render(this.p.app, n.text, body, this.path, card.comp)
          .then(() => this.schedule(), () => { body.textContent = n.text; });
      } else body.textContent = n.text;
    }
    if (a.notes.length > 1) el(card, 'div', 'ha7-card-more', `+${a.notes.length - 1}`);
    return card;
  }

  dropCard(card) { card.comp?.unload(); card.remove(); }

  schedule() {
    if (!this.dead) this.v.requestMeasure({ key: this, read: () => this.read(), write: m => this.write(m) });
  }

  /** Measure again on the next frame. From inside a write, CodeMirror caps how often it re-measures. */
  later() {
    if (this.dead || this.frame) return;
    this.frame = requestAnimationFrame(() => { this.frame = 0; this.schedule(); });
  }

  read() {
    try { return this.measure(); } catch (e) { console.warn('Annotation margin:', e); return { on: false }; }
  }

  measure() {
    const p = this.p, v = this.v, s = p.data.settings, sd = v.scrollDOM;
    if (s.margins === 'off' || this.narrow || !this.cards.size || !isMainEditor(v)) return { on: false };
    if (!sd.style.paddingLeft && !sd.style.paddingRight) {
      const cs = getComputedStyle(sd);
      this.base = { left: parseFloat(cs.paddingLeft) || 0, right: parseFloat(cs.paddingRight) || 0 };
    }
    const sr = sd.getBoundingClientRect(), cr = v.contentDOM.getBoundingClientRect();
    // Layer coordinates: relative to the scrolled content, so notes move with the text.
    const ox = sd.scrollLeft - sr.left - sd.clientLeft, oy = sd.scrollTop - sr.top - sd.clientTop;
    const W = s.cardWidth, lh = v.defaultLineHeight || 24;
    const cl = cr.left + ox, cRight = cr.right + ox;
    const visL = sd.scrollLeft, visR = sd.scrollLeft + sd.clientWidth;
    const docTop = v.documentTop + oy;
    const f = p.filterTag;
    const items = p.ranges(v).filter(a => this.cards.has(a.id) && (!f || hasTag(a, f))).map(a => {
      const sp = a.spots[0];
      const c = v.coordsAtPos(sp.from, 1);
      const want = c ? c.top + oy - 3 : docTop + v.lineBlockAt(sp.from).top;
      // An open (hovered) note is taller; keep planning with its closed height so nothing jumps.
      const card = this.cards.get(a.id);
      const h = (card.classList.contains('is-hot') && this.heights.get(a.id)) || card.offsetHeight || 2 * lh;
      this.heights.set(a.id, h);
      const d = this.drag?.id === a.id ? this.drag : null;
      // While dragged, a note holds its live spot and the others flow around it.
      if (d) return { id: a.id, a, want, h, pin: { side: d.side }, drag: d, pinTop: d.top };
      return { id: a.id, a, want, h, pin: a.pin, pinTop: a.pin ? want + a.pin.dy * lh : 0 };
    });
    // Both sides if there is room, then one side, and in a pane too narrow for either, hover bubbles.
    const tries = s.margins === 'both' ? [['right', 'left'], ['right'], ['left']] : [[s.margins]];
    const plan = planCards(items, tries[Math.min(this.attempt, tries.length - 1)], CARD_GAP, 2 * lh);
    // One tidy column on the right, just past the longest line of the annotated passage.
    const spots = items.flatMap(it => it.a.spots);
    const lane = spots.length
      ? Math.min(this.textRight(ox, cRight, Math.min(...spots.map(sp => sp.from)), Math.max(...spots.map(sp => sp.to))), cRight) + LANE_GAP
      : cRight + LANE_GAP;
    // Narrow the right column to fit the pane before pushing the text aside.
    const rightW = Math.max(MIN_CARD_WIDTH, Math.min(W, visR - EDGE_GAP - lane));
    const place = [], deficit = { left: 0, right: 0 };
    const laneL = cl - LANE_GAP - W;
    let cramped = false;
    for (const it of items) {
      const { side, top } = plan[it.id];
      let x;
      const free = it.pin && !it.pin.lane; // placed by hand, not in a margin column
      if (it.drag) x = it.drag.x;
      else if (free) {
        x = side === 'right' ? cRight + it.pin.dx : cl - it.pin.dx - W;
        x = Math.max(visL + 4, Math.min(x, visR - W - 4));
      } else if (side === 'right') {
        x = lane;
        const over = x + rightW + EDGE_GAP - visR;
        // Pushing the text aside only helps when the text reaches the edge (prose); beside a short poem it cannot.
        if (over > 0.5 && lane < cRight + LANE_GAP - 1) cramped = true;
        else deficit.right = Math.max(deficit.right, over);
      } else {
        x = laneL;
        deficit.left = Math.max(deficit.left, visL + EDGE_GAP - x);
      }
      const inLane = !free && !it.drag;
      place.push({ id: it.id, side, x, top, w: side === 'right' && inLane ? rightW : W, color: it.a.color, spots: it.a.spots, pinned: !!it.pin, inLane });
    }
    if (cramped || (deficit.left > 0.5 || deficit.right > 0.5)
      && (this.rounds >= MAX_SPACE_ROUNDS || cr.width - Math.max(0, deficit.left) - Math.max(0, deficit.right) < MIN_TEXT_WIDTH)) {
      return this.attempt < tries.length - 1 ? { on: false, retry: true } : { on: false, narrow: true };
    }
    this.geo = { cl, cRight, W, lh, lane, laneL, rightW, wants: new Map(items.map(i => [i.id, i.want])) };
    const used = { left: place.some(pl => pl.side === 'left' && pl.inLane), right: place.some(pl => pl.side === 'right' && pl.inLane) };
    return { on: true, place, wires: s.wires ? this.wires(place, ox, oy) : [], deficit, used, W };
  }

  /**
   * Right edge of the text from one position's line to another's (layer coordinates). A wrapped
   * line counts as full width; lines that are not drawn yet are skipped.
   */
  textRight(ox, cRight, fromPos, toPos) {
    const v = this.v, doc = v.state.doc;
    let x = -Infinity;
    for (let n = doc.lineAt(fromPos).number, end = doc.lineAt(toPos).number; n <= end; n++) {
      const line = doc.line(n);
      if (!line.length) continue;
      const a = v.coordsAtPos(line.from, 1), b = v.coordsAtPos(line.to, -1);
      if (!a || !b) continue;
      x = Math.max(x, b.top > a.bottom - 2 ? cRight : b.right + ox);
    }
    return x === -Infinity ? cRight : x;
  }

  /**
   * One thin line per linked passage: it starts under the highlighted word, runs along the gap
   * below its text row to the edge of the text, then curves to the note.
   */
  wires(place, ox, oy) {
    const v = this.v, out = [], rows = new Map();
    for (const pl of place) {
      for (const sp of pl.spots) {
        const right = pl.side === 'right';
        const w = right ? v.coordsAtPos(sp.to, -1) : v.coordsAtPos(sp.from, 1);
        if (!w) continue;
        const edgePos = v.moveToLineBoundary(EditorSelection.cursor(right ? sp.to : sp.from), right).head;
        const edge = v.coordsAtPos(edgePos, right ? -1 : 1) || w;
        // Lines leaving the same row sit a little apart so they do not merge.
        const row = `${Math.round(w.bottom)}|${pl.side}`, n = rows.get(row) || 0;
        rows.set(row, n + 1);
        const sy = w.bottom + oy - 1 + n * WIRE_STAGGER;
        const sx = right ? w.right + ox : w.left + ox;
        const ex = right ? Math.max(edge.right + ox + 8, sx + 8) : Math.min(edge.left + ox - 8, sx - 8);
        out.push({ id: pl.id, color: pl.color, sx, sy, ex, ...this.wireEnd(pl.x, pl.top, pl.w, ex) });
      }
    }
    return out;
  }

  /** Where a line meets a note at x/top: its near edge, level with the first line of text. */
  wireEnd(x, top, w, ex) {
    return { cx: x + w / 2 >= ex ? x - 2 : x + w + 2, cy: top + 13 };
  }

  wirePath(w) {
    const dir = w.cx >= w.ex ? 1 : -1;
    const k = Math.max(16, Math.abs(w.cx - w.ex) / 2);
    return `M${w.sx},${w.sy} H${w.ex} C${w.ex + dir * k},${w.sy} ${w.cx - dir * k},${w.cy} ${w.cx},${w.cy}`;
  }

  write(m) {
    const sd = this.v.scrollDOM;
    if (m.narrow) this.narrow = true;
    // Hide the notes while the layout is still settling, so they do not jump around on screen.
    this.root.classList.toggle('is-settling', !this.drag && (!!m.retry || !!(m.deficit && (m.deficit.left > 0.5 || m.deficit.right > 0.5))));
    if (m.retry) { this.attempt++; this.rounds = 0; this.reserve = { left: 0, right: 0 }; this.setPadding(0, 0); this.later(); return; }
    sd.classList.toggle('ha7-margin-on', !!m.on);
    this.root.style.display = m.on ? '' : 'none';
    if (!m.on) { this.setPadding(0, 0); return; }
    // Hold the text still while a note is being dragged.
    const grow = this.drag ? { left: 0, right: 0 } : { left: Math.max(0, Math.ceil(m.deficit.left)), right: Math.max(0, Math.ceil(m.deficit.right)) };
    if (grow.left || grow.right) { this.rounds++; this.later(); }
    // Make room for the notes; a side with no notes gives its room back.
    if (!this.drag) this.reserve = {
      left: m.used.left ? this.reserve.left + grow.left : 0,
      right: m.used.right ? this.reserve.right + grow.right : 0,
    };
    this.setPadding(this.reserve.left, this.reserve.right);
    const shown = new Set();
    let revealed = false;
    for (const pl of m.place) {
      const card = this.cards.get(pl.id);
      if (!card) continue;
      shown.add(pl.id);
      this.pos.set(pl.id, pl);
      const first = card.style.display === 'none';
      if (first) { revealed = true; card.classList.remove('is-ready'); }
      card.style.display = '';
      card.style.width = `${pl.w}px`;
      card.classList.toggle('is-left', pl.side === 'left');
      card.classList.toggle('is-pinned', pl.pinned);
      if (this.drag?.id !== pl.id) card.style.transform = `translate(${Math.round(pl.x)}px, ${Math.round(pl.top)}px)`;
      // Glide only once a note has a place, so it fades in where it belongs instead of flying in.
      if (first) requestAnimationFrame(() => requestAnimationFrame(() => card.classList.add('is-ready')));
    }
    for (const [id, card] of this.cards) if (!shown.has(id)) card.style.display = 'none';
    this.drawWires(m.wires);
    this.paintState();
    // A note that was hidden had no height to measure: place everything again now that it has one.
    if (revealed) this.later();
  }

  /** Push the text aside by l/r pixels. When that moves the text, place everything again. */
  setPadding(l, r) {
    const sd = this.v.scrollDOM, b = this.base || { left: 0, right: 0 };
    const left = l ? `${b.left + l}px` : '', right = r ? `${b.right + r}px` : '';
    if (sd.style.paddingLeft === left && sd.style.paddingRight === right) return;
    sd.style.paddingLeft = left;
    sd.style.paddingRight = right;
    this.later();
  }

  drawWires(wires) {
    const doc = this.svg.ownerDocument;
    this.svg.replaceChildren();
    for (const w of wires) {
      const path = doc.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', this.wirePath(w));
      path.wire = w;
      path.setAttribute('class', `ha7-wire ha7-c-${w.color}`);
      path.dataset.id = w.id;
      const dot = doc.createElementNS(SVG_NS, 'circle');
      dot.setAttribute('cx', w.sx); dot.setAttribute('cy', w.sy); dot.setAttribute('r', '2.5');
      dot.setAttribute('class', `ha7-wire-dot ha7-c-${w.color}`);
      dot.dataset.id = w.id;
      this.svg.append(path, dot);
    }
  }

  setHot(id) {
    if (id === this.hot) return;
    this.hot = id;
    this.paintState();
  }

  /** Hover link and tag filter, drawn with one scoped stylesheet so the text DOM is never touched. */
  paintState() {
    const id = this.hot, f = this.p.filterTag, sc = `.${this.scope}`;
    const items = (this.path && this.p.data.notes[this.path]) || [];
    this.root.classList.toggle('has-hot', !!id && this.cards.has(id));
    for (const [cid, c] of this.cards) c.classList.toggle('is-hot', cid === id);
    for (const w of this.svg.children) w.classList.toggle('is-hot', w.dataset.id === id);
    this.v.scrollDOM.classList.toggle('ha7-filtering', !!f);
    const mark = i => `${sc} .ha7-mark[data-ha7="${CSS.escape(i)}"]`;
    let css = '';
    if (id) css += `${mark(id)}{background-color:rgba(var(--ha7-rgb),calc(var(--ha7-strength,.35) + .25));box-shadow:0 0 0 2px rgba(var(--ha7-rgb),.3)}`;
    if (f) {
      const ids = items.filter(a => hasTag(a, f)).map(a => a.id);
      if (ids.length) css += `${ids.map(mark).join(',')}{opacity:1}`;
    }
    this.style.textContent = css;
  }

  linkClick(e) {
    const a = e.target.closest?.('a');
    if (!a) return;
    e.preventDefault();
    if (a.classList.contains('internal-link')) {
      this.p.app.workspace.openLinkText(a.dataset.href || a.getAttribute('href'), this.path || '', Keymap.isModEvent(e));
    } else if (a.href) window.open(a.href);
  }

  pointerDown(e) {
    const card = e.target.closest?.('.ha7-card');
    if (!card || e.button !== 0 || e.target.closest('a')) return;
    e.preventDefault();
    e.stopPropagation();
    const id = card.dataset.ha7card, from = this.pos.get(id);
    if (!from) return;
    const tag = e.target.closest('.ha7-tag');
    const start = { x: e.clientX, y: e.clientY };
    let moved = false, last = null;
    const move = ev => {
      if (!moved && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < DRAG_THRESHOLD) return;
      if (!moved) { moved = true; card.classList.add('is-dragging'); this.root.classList.add('is-dragging'); }
      last = this.dragTo(id, card, from, from.x + ev.clientX - start.x, from.top + ev.clientY - start.y);
    };
    const up = ev => {
      card.removeEventListener('pointermove', move);
      card.removeEventListener('pointerup', up);
      card.removeEventListener('pointercancel', up);
      if (card.hasPointerCapture?.(e.pointerId)) card.releasePointerCapture(e.pointerId);
      card.classList.remove('is-dragging');
      this.root.classList.remove('is-dragging');
      if (ev.type === 'pointercancel' || (moved && !last)) { this.drag = null; this.schedule(); return; }
      if (moved) this.drop(id, last);
      else if (tag) this.p.setFilter(tag.dataset.tag);
      else this.clickCard(id, card, from.pinned);
    };
    card.setPointerCapture?.(e.pointerId);
    card.addEventListener('pointermove', move);
    card.addEventListener('pointerup', up);
    card.addEventListener('pointercancel', up);
  }

  /** Move a note under the pointer: snap it into a margin column when close, redraw its lines now, reflow the rest. */
  dragTo(id, card, from, x, top) {
    const g = this.geo;
    if (!g) return null;
    const side = x + from.w / 2 < (g.cl + g.cRight) / 2 ? 'left' : 'right';
    const col = side === 'right' ? g.lane : g.laneL;
    const lane = Math.abs(x - col) < SNAP_DISTANCE;
    if (lane) x = col;
    this.drag = { id, side, x, top, lane };
    card.style.transform = `translate(${Math.round(x)}px, ${Math.round(top)}px)`;
    for (const path of this.svg.querySelectorAll('path')) {
      if (path.dataset.id !== id || !path.wire) continue;
      path.wire = { ...path.wire, ...this.wireEnd(x, top, from.w, path.wire.ex) };
      path.setAttribute('d', this.wirePath(path.wire));
    }
    this.schedule();
    return this.drag;
  }

  /** One click opens a note; a double click on a moved note sends it back to its own place. */
  clickCard(id, card, pinned) {
    if (!pinned) { this.p.openFromCard(this.v, id, card); return; }
    if (this.click?.id === id) {
      clearTimeout(this.click.timer);
      this.click = null;
      if (this.path) this.p.setPin(this.path, id, null);
      return;
    }
    if (this.click) clearTimeout(this.click.timer);
    const timer = setTimeout(() => { this.click = null; this.p.openFromCard(this.v, id, card); }, DOUBLE_CLICK_MS);
    this.click = { id, timer };
  }

  /** Save a dragged note: which side, how far from the text edge, how many lines from its passage. */
  drop(id, d) {
    const g = this.geo, want = g?.wants.get(id);
    // Until the new place is saved, keep the note where it was let go, so it does not jump back.
    const done = () => { if (this.drag === d) this.drag = null; this.schedule(); };
    if (!g || want === undefined || !this.path) { done(); return; }
    const dx = d.side === 'right' ? d.x - g.cRight : g.cl - (d.x + g.W);
    const pin = { side: d.side, dx: Math.round(dx), dy: Math.round(((d.top - want) / g.lh) * 100) / 100 };
    this.p.setPin(this.path, id, d.lane ? { ...pin, lane: true } : pin).then(done, done);
  }

  destroy() {
    this.dead = true;
    this.ro.disconnect();
    cancelAnimationFrame(this.frame);
    if (this.click) clearTimeout(this.click.timer);
    for (const card of this.cards.values()) card.comp?.unload();
    this.root.remove();
    const sd = this.v.scrollDOM;
    sd.classList.remove(this.scope, 'ha7-margin-on', 'ha7-filtering');
    this.setPadding(0, 0);
  }
}

/* ---------- Modals ---------- */

class EditorModal extends Modal {
  constructor(p, path, id, done) { super(p.app); this.p = p; this.path = path; this.id = id; this.done = done; }
  onOpen() {
    this.modalEl.addClass('ha7-modal', 'ha7-ui');
    const a = (this.p.data.notes[this.path] || []).find(x => x.id === this.id);
    if (!a) { this.close(); new Notice('Annotation no longer exists.'); return; }
    this.p.editor(this.contentEl, { path: this.path, item: a, close: () => this.close() });
  }
  onClose() { this.contentEl.empty(); this.done?.(); }
}

class Manager extends Modal {
  constructor(p) { super(p.app); this.p = p; this.query = ''; this.color = 'all'; }
  onOpen() {
    this.modalEl.addClass('ha7-manager', 'ha7-ui');
    const c = this.contentEl;
    c.empty();
    el(c, 'div', 'ha7-title', 'Annotations');
    const search = el(c, 'input', 'ha7-search');
    search.type = 'search';
    search.placeholder = 'Search text, notes and tags';
    search.setAttribute('aria-label', 'Search annotations');
    search.oninput = () => { this.query = search.value; this.render(); };
    this.filters = el(c, 'div', 'ha7-filters');
    this.list = el(c, 'div', 'ha7-list');
    this.render();
    setTimeout(() => search.focus(), 30);
  }
  render() {
    const all = Object.entries(this.p.data.notes).flatMap(([path, items]) => items.map(a => ({ path, a })));
    this.p.colorFilter(this.filters, all.map(x => x.a), this.color, id => { this.color = id; this.render(); });
    this.list.replaceChildren();
    const q = this.query.toLowerCase();
    let count = 0;
    for (const { path, a } of all) {
      if (this.color !== 'all' && a.color !== this.color) continue;
      const hay = [path, ...a.ranges.map(r => r.text), ...a.tags, ...a.notes.map(n => n.text)].join(' ').toLowerCase();
      if (!hay.includes(q)) continue;
      count++;
      const row = this.p.itemCard(this.list, a, {
        meta: path.replace(/\.md$/, '').split('/').pop(),
        onOpen: async () => {
          const f = this.p.app.vault.getAbstractFileByPath(path);
          if (f instanceof TFile) { await this.p.app.workspace.getLeaf(false).openFile(f); this.close(); }
          else new Notice('Note not found. You can still edit or delete this annotation.');
        },
        onEdit: () => new EditorModal(this.p, path, a.id, () => this.render()).open(),
      });
      row.title = path;
    }
    if (!count) el(this.list, 'div', 'ha7-empty', q || this.color !== 'all' ? 'No results' : 'No annotations yet');
  }
  onClose() { this.contentEl.empty(); }
}

/* ---------- Sidebar ---------- */

class OutlineView extends ItemView {
  constructor(leaf, p) { super(leaf); this.p = p; this.color = 'all'; }
  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return 'Annotations'; }
  getIcon() { return 'highlighter'; }
  async onOpen() { this.render(); }
  async onClose() { this.contentEl.empty(); }
  render() {
    const p = this.p, root = this.contentEl;
    root.empty();
    root.addClass('ha7-outline', 'ha7-ui');
    const md = p.currentMarkdown();
    if (!md?.file) { el(root, 'div', 'ha7-empty', 'Open a note to see its annotations'); return; }
    const path = md.file.path;
    const cm = md.editor?.cm;
    const placed = cm ? p.ranges(cm) : [];
    const placedIds = new Set(placed.map(a => a.id));
    const orphans = (p.data.notes[path] || []).filter(a => !placedIds.has(a.id));
    const all = [...placed, ...orphans];

    const head = el(root, 'div', 'ha7-outline-head');
    const titles = el(head, 'div', 'ha7-outline-titles');
    el(titles, 'div', 'ha7-title', md.file.basename);
    el(titles, 'div', 'ha7-sub', all.length === 1 ? '1 annotation' : `${all.length} annotations`);
    const tools = el(head, 'div', 'ha7-tools');
    const quiz = iconBtn(tools, p.quiz ? 'eye' : 'eye-off', p.quiz ? 'Show notes again' : 'Test myself: blur the notes', () => p.toggleQuiz());
    quiz.classList.toggle('is-active', p.quiz);
    iconBtn(tools, 'share', 'Export to note', () => p.exportNote(path));
    iconBtn(tools, 'search', 'All annotations', () => new Manager(p).open());

    if (!all.length) {
      el(root, 'div', 'ha7-empty', 'Select text in the note to highlight it, tag it or add a note.');
      return;
    }
    p.tagFilter(el(root, 'div', 'ha7-filters ha7-tagfilters'), all);
    p.colorFilter(el(root, 'div', 'ha7-filters'), all, this.color, id => { this.color = id; this.render(); });
    const list = el(root, 'div', 'ha7-list');
    const show = a => (this.color === 'all' || a.color === this.color) && (!p.filterTag || hasTag(a, p.filterTag));
    for (const a of placed.filter(show)) {
      p.itemCard(list, a, { onOpen: () => p.jumpTo(md, a), onEdit: () => new EditorModal(p, path, a.id).open() });
    }
    const lost = orphans.filter(show);
    if (lost.length) {
      el(list, 'div', 'ha7-section', 'Text no longer found');
      for (const a of lost) p.itemCard(list, a, { orphan: true, onEdit: () => new EditorModal(p, path, a.id).open() });
    }
  }
}

/* ---------- Settings ---------- */

class Settings extends PluginSettingTab {
  constructor(p) { super(p.app, p); this.p = p; }
  display() {
    const c = this.containerEl, p = this.p, s = p.data.settings;
    c.empty();
    new Setting(c).setName('All annotations').setDesc('Search, edit or delete annotations across every note.')
      .addButton(b => b.setButtonText('Open').onClick(() => new Manager(p).open()));
    new Setting(c).setName('Show toolbar when selecting text')
      .setDesc('Off: use the command “Annotate selection” instead.')
      .addToggle(x => x.setValue(s.autoOpen).onChange(v => p.setting('autoOpen', v)));
    new Setting(c).setName('Only in these folders')
      .setDesc('Comma-separated, for example SCHOOL/English. The toolbar only appears in notes inside them. Empty: every note. The command still works everywhere.')
      .addText(x => x.setPlaceholder('SCHOOL/English').setValue(s.folders).onChange(v => p.setting('folders', v)));
    new Setting(c).setName('Margin notes')
      .setDesc('Notes sit beside the text, joined to it by a thin line. Drag a note to move it. When the pane is too narrow, hover bubbles are used instead.')
      .addDropdown(x => x.addOptions(MARGIN_MODES).setValue(s.margins).onChange(v => p.setting('margins', v)));
    new Setting(c).setName('Margin note width').addSlider(x => x
      .setLimits(180, 360, 10).setValue(s.cardWidth).setDynamicTooltip().onChange(v => p.setting('cardWidth', v)));
    new Setting(c).setName('Connecting lines')
      .addToggle(x => x.setValue(s.wires).onChange(v => p.setting('wires', v)));
    new Setting(c).setName('Default colour').addDropdown(x => x
      .addOptions(Object.fromEntries(COLORS.map(k => [k.id, k.label])))
      .setValue(s.defaultColor).onChange(v => p.setting('defaultColor', v)));
    new Setting(c).setName('Highlight style').addDropdown(x => x
      .addOptions({ fill: 'Fill', underline: 'Underline' })
      .setValue(s.style).onChange(v => p.setting('style', v)));
    new Setting(c).setName('Highlight strength').addSlider(x => x
      .setLimits(10, 70, 1).setValue(s.strength).setDynamicTooltip().onChange(v => p.setting('strength', v)));
    new Setting(c).setName('Note count after highlights')
      .setDesc('Shown only when margin notes are off or the pane is narrow.')
      .addToggle(x => x.setValue(s.markers).onChange(v => p.setting('markers', v)));
    new Setting(c).setName('Old highlight cleanup')
      .setDesc('Preview first. Backs up the note before removing ALL == delimiters and old plugin markers.')
      .addButton(x => x.setButtonText('Review…').onClick(() => p.cleanup()));
    el(c, 'p', 'setting-item-description', `Version ${VERSION}. Annotations live in this plugin’s data.json — back it up with your notes.`);
  }
}

/* ---------- Plugin ---------- */

module.exports = class Annotations extends Plugin {
  async onload() {
    const raw = await this.loadData();
    this.data = { settings: sanitizeSettings(raw?.settings), notes: {}, backups: Array.isArray(raw?.backups) ? raw.backups : [] };
    if (raw?.notes && typeof raw.notes === 'object') {
      for (const [path, items] of Object.entries(raw.notes)) {
        const clean = Array.isArray(items) ? items.map(sanitizeItem).filter(Boolean) : [];
        if (clean.length) this.data.notes[path] = clean;
      }
    }
    this.queueWrite = Promise.resolve();
    this.views = new Set();
    this.margins = new Set();
    this.cache = new WeakMap();
    this.rev = 0; this.box = null; this.timer = null; this.outlineTimer = null; this.saveTimer = null;
    this.down = false; this.markDown = null; this.suppressUntil = 0; this.lastMd = null; this.lastPath = null;
    this.filterTag = null; this.quiz = false; this.linking = null;
    this.applyLook();

    this.addSettingTab(new Settings(this));
    this.registerView(VIEW_TYPE, leaf => new OutlineView(leaf, this));
    this.addRibbonIcon('highlighter', 'Annotations', () => this.showOutline());
    this.addCommand({ id: 'annotate', name: 'Annotate selection', editorCallback: (editor, view) => {
      const cm = view.editor?.cm;
      if (cm) this.openSelection(cm, true); else new Notice('This editor is not supported.');
    } });
    this.addCommand({ id: 'outline', name: 'Show annotations sidebar', callback: () => this.showOutline() });
    this.addCommand({ id: 'manage', name: 'Search all annotations', callback: () => new Manager(this).open() });
    this.addCommand({ id: 'quiz', name: 'Test myself: blur margin notes (toggle)', callback: () => this.toggleQuiz() });
    this.addCommand({ id: 'reset-positions', name: 'Put margin notes back beside their text', callback: () => {
      const md = this.currentMarkdown();
      if (md?.file) this.resetPins(md.file.path); else new Notice('Open a note first.');
    } });
    this.addCommand({ id: 'export', name: 'Export annotations of current note', callback: () => {
      const md = this.currentMarkdown();
      if (md?.file) this.exportNote(md.file.path); else new Notice('Open a note first.');
    } });
    this.addCommand({ id: 'cleanup', name: 'Review old highlight cleanup', callback: () => this.cleanup() });

    this.registerEditorExtension(this.editorExtensions());

    this.registerDomEvent(document, 'mousedown', e => {
      if (this.box && !this.box.node.contains(e.target)) this.close('blur');
    }, true);
    this.registerDomEvent(document, 'mouseup', () => { this.down = false; });
    this.registerDomEvent(document, 'keydown', e => {
      if (e.key !== 'Escape') return;
      if (this.box) { e.preventDefault(); this.close('cancel'); } else if (this.linking) { e.preventDefault(); this.stopLink(); }
    });
    this.registerDomEvent(window, 'resize', () => this.close('blur'));
    this.registerEvent(this.app.workspace.on('active-leaf-change', leaf => {
      this.close('blur');
      if (!(leaf?.view instanceof MarkdownView)) return;
      this.lastMd = leaf.view;
      const path = leaf.view.file?.path || null;
      if (path !== this.lastPath) {
        this.lastPath = path;
        if (this.linking && this.linking.path !== path) this.stopLink();
        if (this.filterTag) this.setFilter(null);
      }
      this.renderOutline();
    }));
    this.registerEvent(this.app.workspace.on('editor-change', () => this.renderOutlineSoon()));
    this.registerEvent(this.app.vault.on('rename', (file, old) => {
      // Folder renames move every note underneath; keep annotations for all of them.
      const moves = Object.keys(this.data.notes)
        .filter(p => p === old || p.startsWith(old + '/'))
        .map(p => [p, file.path + p.slice(old.length)]);
      if (!moves.length) return;
      this.change(d => {
        for (const [from, to] of moves) {
          // Merge rather than overwrite if the new path already has annotations.
          d.notes[to] = [...(d.notes[to] || []), ...d.notes[from]];
          delete d.notes[from];
        }
      }).catch(() => {});
    }));
    this.registerEvent(this.app.vault.on('delete', file => {
      const gone = Object.keys(this.data.notes).filter(p => p === file.path || p.startsWith(file.path + '/'));
      if (gone.length) this.change(d => { for (const p of gone) delete d.notes[p]; }).catch(() => {});
    }));
    this.app.workspace.onLayoutReady(() => { this.lastMd = this.app.workspace.getActiveViewOfType(MarkdownView); this.renderOutline(); });
  }

  onunload() {
    this.close('cancel');
    this.stopLink();
    clearTimeout(this.outlineTimer);
    clearTimeout(this.saveTimer);
    document.body.classList.remove('ha7-underline', 'ha7-quiz');
    document.body.style.removeProperty('--ha7-strength');
  }

  applyLook() {
    const s = this.data.settings;
    document.body.classList.toggle('ha7-underline', s.style === 'underline');
    document.body.style.setProperty('--ha7-strength', String(clampNum(s.strength, 10, 70, DEFAULTS.strength) / 100));
  }

  /* ----- CodeMirror ----- */

  editorExtensions() {
    const p = this;
    const viewPlugin = ViewPlugin.fromClass(class {
      constructor(v) {
        this.v = v;
        p.views.add(v);
        this.margin = new Margin(p, v);
        p.margins.add(this.margin);
        this.decorations = p.build(v);
        this.margin.sync();
      }
      update(u) {
        const forced = u.transactions.some(t => t.effects.some(e => e.is(repaint)));
        if (u.docChanged || forced) this.decorations = p.build(u.view);
        if (u.docChanged && p.box?.view === u.view && p.box.isNew) p.close('blur');
        if (u.selectionSet) p.schedule(u.view);
        if (u.docChanged || forced || u.geometryChanged || u.viewportChanged) this.margin.sync();
      }
      destroy() {
        p.views.delete(this.v);
        p.margins.delete(this.margin);
        this.margin.destroy();
        if (p.box?.view === this.v) p.close('cancel');
      }
    }, {
      decorations: x => x.decorations,
      eventHandlers: {
        // A plain click on a highlight opens it; a drag that starts inside one selects text as usual,
        // so a word inside a highlighted line can get its own note.
        mousedown(e) {
          if (e.button !== 0) return false;
          const t = e.target.closest?.('[data-ha7]');
          p.markDown = t ? { id: t.dataset.ha7, x: e.clientX, y: e.clientY } : null;
          p.down = true;
          return false;
        },
        mouseup(e, v) {
          p.down = false;
          const md = p.markDown;
          p.markDown = null;
          if (md && !p.linking && v.state.selection.main.empty && Math.hypot(e.clientX - md.x, e.clientY - md.y) < DRAG_THRESHOLD) {
            const a = p.ranges(v).find(r => r.id === md.id);
            if (a) {
              clearTimeout(p.timer);
              p.suppressUntil = Date.now() + 400;
              setTimeout(() => p.openExisting(v, a), 0);
              return false;
            }
          }
          p.schedule(v);
          return false;
        },
        keyup(e, v) { if (e.key === 'Shift' || e.key.startsWith('Arrow')) p.schedule(v); return false; },
        mousemove(e) { const t = e.target.closest?.('[data-ha7]'); this.margin.setHot(t ? t.dataset.ha7 : null); return false; },
        mouseleave() { this.margin.setHot(null); return false; },
      },
    });
    const hover = hoverTooltip((v, pos, side) => {
      if (p.box || p.marginOn(v)) return null;
      const a = p.ranges(v).find(r => r.spots.some(s => pos >= s.from && pos <= s.to && !(pos === s.from && side < 0) && !(pos === s.to && side > 0)));
      if (!a || (!a.notes.length && !a.tags.length)) return null;
      const sp = a.spots.find(s => pos >= s.from && pos <= s.to) || a.spots[0];
      return { pos: sp.from, end: sp.to, above: true, create: view => ({ dom: p.hoverCard(view, a) }) };
    }, { hoverTime: 300 });
    return [viewPlugin, hover];
  }

  marginOn(v) { return v.scrollDOM.classList.contains('ha7-margin-on'); }

  hoverCard(view, a) {
    const dom = view.dom.ownerDocument.createElement('div');
    dom.className = `ha7-tip ha7-ui ha7-c-${a.color}`;
    if (a.tags.length) { const row = el(dom, 'div', 'ha7-tags'); for (const t of a.tags) tagChip(row, t); }
    for (const n of a.notes) el(dom, 'div', 'ha7-tip-note', n.text);
    el(dom, 'div', 'ha7-tip-hint', 'Click highlight to edit');
    return dom;
  }

  path(v) {
    try {
      const info = editorInfoField ? v.state.field(editorInfoField, false) : null;
      if (info?.file) return info.file.path;
    } catch (_) { /* fall through to leaf scan */ }
    for (const l of this.app.workspace.getLeavesOfType('markdown')) if (l.view.editor?.cm === v) return l.view.file?.path;
    return null;
  }

  /** Annotations of the note in this editor that can be found, each with its passages (spots) in order. */
  ranges(v) {
    const path = this.path(v);
    if (!path) return [];
    const cached = this.cache.get(v);
    if (cached && cached.doc === v.state.doc && cached.rev === this.rev && cached.path === path) return cached.items;
    const source = v.state.doc.toString();
    const items = (this.data.notes[path] || [])
      .map(a => {
        const spots = a.ranges.map((r, i) => {
          const from = locate(source, r);
          return from < 0 ? null : { from, to: from + r.text.length, i };
        }).filter(Boolean).sort((x, y) => x.from - y.from);
        return spots.length ? { ...a, spots, from: spots[0].from, to: spots[0].to } : null;
      })
      .filter(Boolean)
      .sort((x, y) => x.from - y.from);
    this.cache.set(v, { doc: v.state.doc, rev: this.rev, path, items });
    return items;
  }

  build(v) {
    const spots = this.ranges(v).flatMap(a => a.spots.map(s => ({ ...s, a })))
      // Longer passages first, so a highlighted line wraps the highlighted words inside it.
      .sort((x, y) => x.from - y.from || (y.to - y.from) - (x.to - x.from));
    const decos = [];
    for (const s of spots) {
      const outer = spots.some(o => o !== s && o.from >= s.from && o.to <= s.to && (o.to - o.from) < (s.to - s.from));
      decos.push(Decoration.mark({
        class: `ha7-mark ha7-c-${s.a.color}${outer ? ' ha7-outer' : ''}`,
        attributes: { 'data-ha7': s.a.id },
      }).range(s.from, s.to));
    }
    if (this.data.settings.markers) {
      for (const a of this.ranges(v)) {
        if (!a.notes.length) continue;
        const last = a.spots[a.spots.length - 1];
        decos.push(Decoration.widget({ widget: new MarkerWidget(a.id, a.notes.length, a.color), side: 1 }).range(last.to));
      }
    }
    return Decoration.set(decos, true);
  }

  refresh() {
    this.rev++;
    for (const v of this.views) {
      try { v.dispatch({ effects: repaint.of(null) }); } catch (e) { console.warn('Annotation redraw:', e); }
    }
    this.renderOutline();
  }

  change(fn) {
    const task = this.queueWrite.catch(() => {}).then(async () => {
      const next = clone(this.data);
      fn(next);
      await this.saveData(next);
      this.data = next;
      this.applyLook();
      this.refresh();
    });
    this.queueWrite = task;
    return task.catch(e => { console.error(e); new Notice('Could not save annotations. Your previous saved data was kept.'); throw e; });
  }

  setting(k, v) {
    if (k !== 'strength' && k !== 'cardWidth' && k !== 'folders') { this.change(d => { d.settings[k] = v; }).catch(() => {}); return; }
    // Sliders and typing: update live, but write to disk only once the user stops.
    this.data.settings[k] = v;
    this.applyLook();
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.change(d => { d.settings[k] = v; }).catch(() => {}), SLIDER_SAVE_MS);
  }

  /* ----- Filters and test mode ----- */

  setFilter(tag) {
    this.filterTag = tag && this.filterTag?.toLowerCase() !== tag.toLowerCase() ? tag : null;
    for (const m of this.margins) { m.paintState(); m.schedule(); }
    this.renderOutline();
  }

  toggleQuiz() {
    this.quiz = !this.quiz;
    document.body.classList.toggle('ha7-quiz', this.quiz);
    new Notice(this.quiz ? 'Test myself: notes are blurred. Hover one to check your answer.' : 'Notes visible again.');
    this.renderOutline();
  }

  allTags() {
    const count = new Map();
    for (const items of Object.values(this.data.notes)) {
      for (const a of items) for (const t of a.tags) count.set(t, (count.get(t) || 0) + 1);
    }
    return [...count.entries()].sort((x, y) => y[1] - x[1]).map(([t]) => t);
  }

  /** The colour most often used with this tag, so the same device keeps the same colour. */
  tagColor(tag) {
    const count = new Map();
    for (const items of Object.values(this.data.notes)) {
      for (const a of items) if (hasTag(a, tag)) count.set(a.color, (count.get(a.color) || 0) + 1);
    }
    return [...count.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] || null;
  }

  /* ----- Popovers ----- */

  schedule(v) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if ((!this.data.settings.autoOpen && !this.linking) || this.down || this.box || Date.now() < this.suppressUntil || !v.hasFocus) return;
      this.openSelection(v, false);
    }, SELECTION_DELAY_MS);
  }

  selectionInfo(v, manual) {
    const fail = msg => { if (manual) new Notice(msg); return null; };
    const picked = v.state.selection.ranges.filter(r => !r.empty);
    if (!picked.length) return fail('Select some text first.');
    const sel = picked.map(r => ({ from: r.from, to: r.to, text: v.state.doc.sliceString(r.from, r.to) })).filter(r => r.text.trim());
    if (!sel.length) return null;
    if (sel.some(r => r.text.length > MAX_SELECTION)) return fail(`Selection is too long (max ${MAX_SELECTION} characters).`);
    const path = this.path(v);
    if (!path) return null;
    return { sel, path };
  }

  openSelection(v, manual) {
    const info = this.selectionInfo(v, manual);
    if (!info) return;
    if (this.linking) { this.linkSelection(v, info); return; }
    if (!manual && !inFolders(info.path, this.data.settings.folders)) return;
    if (info.sel.length === 1) {
      const { from, to } = info.sel[0];
      const same = this.ranges(v).find(a => a.spots.some(s => s.from === from && s.to === to));
      if (same) { if (manual) this.openExisting(v, same); return; }
    }
    const ctx = { ...info, snapshot: v.state.doc, view: v };
    const node = this.popover(v, this.textAnchor(v, info.sel[0].from, info.sel[0].to), true);
    if (!node) return;
    if (manual) this.mountEditor(node, ctx);
    else this.mountToolbar(node, ctx);
  }

  openExisting(v, a, anchor) {
    this.close('blur');
    const path = this.path(v);
    if (!path) return;
    const item = (this.data.notes[path] || []).find(x => x.id === a.id);
    if (!item) return;
    const node = this.popover(v, anchor || this.textAnchor(v, a.from, a.to), false);
    if (node) this.mountEditor(node, { path, item, view: v });
  }

  openFromCard(v, id, card) {
    const a = this.ranges(v).find(r => r.id === id);
    if (!a) return;
    const r = card.getBoundingClientRect();
    this.openExisting(v, a, { start: r, end: r });
  }

  textAnchor(v, from, to) {
    const start = v.coordsAtPos(from);
    return start ? { start, end: v.coordsAtPos(to) || start } : null;
  }

  popover(v, anchor, isNew) {
    if (!anchor) return null;
    this.close('blur');
    const doc = v.dom.ownerDocument;
    const node = doc.createElement('div');
    node.className = 'ha7-pop ha7-ui';
    node.setAttribute('role', 'dialog');
    doc.body.appendChild(node);
    this.box = { node, view: v, isNew, anchor, onBlur: null };
    return node;
  }

  place() {
    if (!this.box) return;
    const { node, anchor } = this.box;
    const win = node.ownerDocument.defaultView;
    const rect = node.getBoundingClientRect();
    const gap = 10;
    const below = anchor.end.bottom + gap;
    const top = below + rect.height > win.innerHeight - 12 ? anchor.start.top - rect.height - gap : below;
    node.style.left = Math.max(12, Math.min(anchor.start.left, win.innerWidth - rect.width - 12)) + 'px';
    node.style.top = Math.max(12, top) + 'px';
  }

  close(reason) {
    clearTimeout(this.timer);
    const box = this.box;
    if (box) {
      this.box = null;
      if (reason === 'blur') box.onBlur?.();
      box.node.remove();
    }
    this.down = false;
    this.suppressUntil = Date.now() + 250;
  }

  mountToolbar(node, ctx) {
    node.classList.add('ha7-toolbar');
    node.setAttribute('aria-label', 'Highlight');
    node.addEventListener('mousedown', e => { if (e.target === node) e.preventDefault(); });
    // Picking a colour saves the highlight and opens it straight away for tags and notes.
    swatches(node, null, async color => {
      this.close('cancel');
      const id = await this.saveAnnotation(ctx, { color, notes: [], tags: [] }).catch(() => null);
      const a = id && this.ranges(ctx.view).find(r => r.id === id);
      if (a) this.openExisting(ctx.view, a);
    });
    el(node, 'span', 'ha7-divider');
    const add = btn(node, '', () => { node.replaceChildren(); node.classList.remove('ha7-toolbar'); this.mountEditor(node, ctx); }, 'ha7-pill-btn');
    setIcon(el(add, 'span', 'ha7-pill-icon'), 'message-square-plus');
    el(add, 'span', '', ctx.sel.length > 1 ? `Note (${ctx.sel.length} passages)` : 'Note');
    this.place();
  }

  mountEditor(node, ctx) {
    node.setAttribute('aria-label', ctx.item ? 'Edit annotation' : 'New annotation');
    const handle = this.editor(node, { ...ctx, close: () => this.close('cancel') });
    if (this.box?.node === node) this.box.onBlur = () => handle.commit(true);
    this.place();
    setTimeout(() => this.place(), 0);
  }

  /* ----- Linking more passages to one note ----- */

  startLink(view, path, id) {
    this.stopLink();
    const doc = view.dom.ownerDocument;
    const bar = doc.createElement('div');
    bar.className = 'ha7-linkbar ha7-ui';
    bar.setAttribute('role', 'status');
    setIcon(el(bar, 'span', 'ha7-linkbar-icon'), 'link');
    const label = el(bar, 'span', 'ha7-linkbar-text', 'Select more text to join to this note');
    btn(bar, 'Done', () => this.stopLink(), 'ha7-text-btn ha7-strong');
    doc.body.appendChild(bar);
    this.linking = { path, id, bar, label, count: 0 };
  }

  stopLink() {
    if (!this.linking) return;
    this.linking.bar.remove();
    this.linking = null;
  }

  linkSelection(v, info) {
    const link = this.linking;
    if (info.path !== link.path) { new Notice('Linking only works inside the same note.'); return; }
    this.addRanges(link.path, link.id, info.sel, v.state.doc).then(() => {
      if (this.linking !== link) return;
      link.count += info.sel.length;
      link.label.textContent = `${link.count} linked · select more, or press Done`;
      this.suppressUntil = Date.now() + 300;
      v.dispatch({ selection: { anchor: info.sel[info.sel.length - 1].to } });
    }).catch(() => {});
  }

  /* ----- Shared editor (popover + modal) ----- */

  editor(root, ctx) {
    const self = this;
    const { item } = ctx;
    let color = item?.color ?? this.data.settings.defaultColor;
    let colorTouched = !!item;
    let notes = (item?.notes ?? []).map(n => ({ ...n }));
    let tags = [...(item?.tags ?? [])];
    let ranges = item ? item.ranges.map(r => ({ ...r })) : null;
    let pin = item?.pin ?? null;
    let busy = false, armed = false, done = false;

    root.classList.add('ha7-editor');
    const setColor = id => {
      color = id;
      COLORS.forEach(c => root.classList.toggle(`ha7-c-${c.id}`, c.id === id));
      root.querySelectorAll('.ha7-swatch').forEach(s => s.setAttribute('aria-checked', String(s.dataset.color === id)));
    };

    const head = el(root, 'div', 'ha7-head');
    swatches(head, color, id => { colorTouched = true; setColor(id); });
    const tools = el(head, 'div', 'ha7-head-tools');
    if (ctx.view) {
      iconBtn(tools, 'link', 'Link more text to this note', async () => {
        const id = await commit(false);
        if (id) self.startLink(ctx.view, ctx.path, id);
      });
    }
    if (pin) {
      const back = iconBtn(tools, 'rotate-ccw', 'Put the margin note back beside its text', () => { pin = null; back.remove(); });
    }
    if (item) {
      const del = btn(tools, '', () => {
        if (!armed) { armed = true; del.classList.add('is-armed'); del.textContent = 'Remove?'; return; }
        commit(false, true);
      }, 'ha7-icon ha7-remove');
      setIcon(del, 'trash-2');
      del.setAttribute('aria-label', 'Remove highlight');
    }

    const quotes = el(root, 'div', 'ha7-quotes');
    const renderQuotes = () => {
      quotes.replaceChildren();
      const list = ranges ?? ctx.sel;
      list.forEach((r, i) => {
        const row = el(quotes, 'div', 'ha7-quote-row');
        el(row, 'div', 'ha7-quote', r.text);
        if (ranges && ranges.length > 1) {
          iconBtn(row, 'x', 'Unlink this passage', () => { ranges = ranges.filter((_, j) => j !== i); renderQuotes(); }, 'ha7-quote-del');
        }
      });
    };

    const tagRow = el(root, 'div', 'ha7-tagrow');
    const tagInput = el(tagRow, 'input', 'ha7-tag-input');
    tagInput.type = 'text';
    tagInput.placeholder = 'Add tag';
    tagInput.setAttribute('aria-label', 'Add tag, for example personification');
    const options = el(root, 'datalist');
    options.id = 'ha7-tags-' + uid();
    for (const t of this.allTags()) el(options, 'option').value = t;
    tagInput.setAttribute('list', options.id);
    const renderTags = () => {
      tagRow.querySelectorAll('.ha7-tag').forEach(n => n.remove());
      tags.forEach((t, i) => {
        const chip = tagChip(tagRow, t);
        chip.classList.add('ha7-tag-edit');
        iconBtn(chip, 'x', `Remove tag ${t}`, () => { tags = tags.filter((_, j) => j !== i); renderTags(); }, 'ha7-tag-x');
        tagRow.insertBefore(chip, tagInput);
      });
    };
    const pushTag = () => {
      const t = cleanTag(tagInput.value);
      tagInput.value = '';
      if (!t || tags.some(x => x.toLowerCase() === t.toLowerCase())) return;
      tags = [...tags, t];
      if (!colorTouched && tags.length === 1) { const known = self.tagColor(t); if (known) setColor(known); }
      renderTags();
    };
    tagInput.addEventListener('keydown', e => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.stopPropagation(); commit(false); return; }
      if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); pushTag(); return; }
      if (e.key === 'Backspace' && !tagInput.value && tags.length) { tags = tags.slice(0, -1); renderTags(); }
    });
    tagInput.addEventListener('blur', pushTag);

    const list = el(root, 'div', 'ha7-notes');
    const renderNotes = () => {
      list.replaceChildren();
      notes.forEach((n, i) => {
        const row = el(list, 'div', 'ha7-note');
        const body = el(row, 'div', 'ha7-note-text', n.text);
        body.tabIndex = 0;
        body.setAttribute('role', 'button');
        body.setAttribute('aria-label', 'Edit note');
        const startEdit = () => {
          const t = el(row, 'textarea', 'ha7-input');
          t.value = n.text;
          row.replaceChild(t, body);
          autoGrow(t);
          t.focus();
          const finish = keep => {
            if (!t.isConnected) return;
            const v = t.value.trim();
            if (keep) notes = v ? notes.map((x, j) => (j === i ? { ...x, text: v, at: Date.now() } : x)) : notes.filter((_, j) => j !== i);
            renderNotes();
          };
          t.oninput = () => autoGrow(t);
          t.onblur = () => finish(true);
          t.onkeydown = e => {
            if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) { e.preventDefault(); finish(true); compose.focus(); }
            if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
          };
        };
        body.addEventListener('click', startEdit);
        body.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); startEdit(); } });
        iconBtn(row, 'x', 'Delete note', () => { notes = notes.filter((_, j) => j !== i); renderNotes(); }, 'ha7-note-del');
      });
    };

    const compose = el(root, 'textarea', 'ha7-input ha7-compose');
    compose.rows = 1;
    compose.placeholder = notes.length ? 'Add another note' : 'Add a note ([[links]] and **bold** work)';
    compose.setAttribute('aria-label', 'Add a note');
    compose.oninput = () => autoGrow(compose);
    const pushCompose = () => {
      const v = compose.value.trim();
      if (!v) return false;
      notes = [...notes, { id: uid(), text: v, at: Date.now() }];
      compose.value = '';
      compose.placeholder = 'Add another note';
      autoGrow(compose);
      renderNotes();
      return true;
    };
    compose.addEventListener('keydown', e => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.stopPropagation(); commit(false); return; }
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); pushCompose(); }
    });

    const foot = el(root, 'div', 'ha7-foot');
    const status = el(foot, 'span', 'ha7-hint', '↵ add · ⌘↵ save');
    status.setAttribute('aria-live', 'polite');
    const actions = el(foot, 'div', 'ha7-actions');
    btn(actions, 'Cancel', () => { done = true; ctx.close(); }, 'ha7-text-btn');
    btn(actions, 'Done', () => commit(false), 'ha7-text-btn ha7-strong');

    /** Save and close. Resolves to the annotation id, or null when nothing was saved. */
    const commit = async (fromBlur, remove = false) => {
      if (busy || done) return null;
      pushCompose();
      pushTag();
      const changed = !item || remove || color !== item.color || !same(notes, item.notes)
        || !same(tags, item.tags) || !same(ranges, item.ranges) || !same(pin, item.pin);
      // A brand-new annotation dismissed by clicking away with nothing written is not saved.
      if (fromBlur && (!changed || (!item && !notes.length && !tags.length))) return null;
      if (!changed) { done = true; ctx.close(); return item.id; }
      busy = true;
      if (!fromBlur) status.textContent = remove ? 'Removing…' : 'Saving…';
      try {
        let id = item?.id ?? null;
        if (remove) { await self.removeAnnotation(ctx.path, item.id); id = null; }
        else if (item) await self.updateAnnotation(ctx.path, item.id, { color, notes, tags, ranges, pin });
        else id = await self.saveAnnotation(ctx, { color, notes, tags });
        done = true;
        if (!fromBlur) ctx.close();
        return id;
      } catch (e) {
        busy = false;
        if (fromBlur) new Notice('Annotation not saved: ' + e.message);
        else status.textContent = 'Not saved — ' + e.message;
        return null;
      }
    };

    setColor(color);
    renderQuotes();
    renderTags();
    renderNotes();
    setTimeout(() => { compose.focus(); }, 40);
    return { commit: fromBlur => commit(fromBlur) };
  }

  /* ----- Persistence ----- */

  saveAnnotation(ctx, { color, notes, tags }) {
    const { view, snapshot, path, sel } = ctx;
    if (view.state.doc !== snapshot || this.path(view) !== path) {
      new Notice('The note changed — reselect the text and try again.');
      return Promise.reject(Error('note changed'));
    }
    const id = uid();
    return this.change(d => {
      const now = Date.now();
      d.notes[path] = [...(d.notes[path] || []), {
        id, ranges: sel.map(r => rangeFrom(snapshot, r)), color, tags, notes, pin: null, created: now, updated: now,
      }];
    }).then(() => id);
  }

  addRanges(path, id, sel, snapshot) {
    return this.change(d => {
      const list = d.notes[path] || [];
      const a = list.find(x => x.id === id);
      if (!a) throw Error('Annotation was removed.');
      const add = sel.map(r => rangeFrom(snapshot, r))
        .filter(r => !a.ranges.some(x => x.text === r.text && x.before === r.before && x.after === r.after));
      if (!add.length) return;
      d.notes[path] = list.map(x => (x.id === id ? { ...x, ranges: [...x.ranges, ...add], updated: Date.now() } : x));
    });
  }

  updateAnnotation(path, id, patch) {
    return this.change(d => {
      const list = d.notes[path] || [];
      if (!list.some(a => a.id === id)) throw Error('Annotation was removed.');
      d.notes[path] = list.map(a => (a.id === id ? { ...a, ...patch, updated: Date.now() } : a));
    });
  }

  setPin(path, id, pin) { return this.updateAnnotation(path, id, { pin }).catch(() => {}); }

  resetPins(path) {
    if (!(this.data.notes[path] || []).some(a => a.pin)) { new Notice('No moved margin notes in this note.'); return; }
    this.change(d => { d.notes[path] = d.notes[path].map(a => ({ ...a, pin: null })); }).catch(() => {});
  }

  removeAnnotation(path, id) {
    return this.change(d => {
      const list = (d.notes[path] || []).filter(a => a.id !== id);
      if (list.length) d.notes[path] = list; else delete d.notes[path];
    }).then(() => new Notice('Highlight removed.'));
  }

  /* ----- Lists (sidebar + manager) ----- */

  colorFilter(container, items, active, onPick) {
    container.replaceChildren();
    const used = COLORS.filter(c => items.some(a => a.color === c.id));
    if (used.length < 2) return;
    const all = btn(container, 'All', () => onPick('all'), 'ha7-filter');
    all.setAttribute('aria-pressed', String(active === 'all'));
    for (const c of used) {
      const b = btn(container, '', () => onPick(c.id), `ha7-filter ha7-filter-dot ha7-c-${c.id}`);
      b.setAttribute('aria-label', c.label);
      b.setAttribute('aria-pressed', String(active === c.id));
    }
  }

  tagFilter(container, items) {
    const count = new Map();
    for (const a of items) for (const t of a.tags) count.set(t, (count.get(t) || 0) + 1);
    if (!count.size) return;
    const active = this.filterTag?.toLowerCase();
    const all = btn(container, 'All tags', () => this.setFilter(null), 'ha7-filter');
    all.setAttribute('aria-pressed', String(!active));
    for (const [t, n] of [...count.entries()].sort((x, y) => y[1] - x[1])) {
      const b = btn(container, `${t} ${n}`, () => this.setFilter(t), 'ha7-filter ha7-filter-tag');
      b.setAttribute('aria-pressed', String(active === t.toLowerCase()));
    }
  }

  itemCard(list, a, { meta, onOpen, onEdit, orphan } = {}) {
    const card = el(list, 'div', `ha7-item ha7-c-${a.color}${orphan ? ' is-orphan' : ''}`);
    if (onOpen) {
      card.tabIndex = 0;
      card.addEventListener('click', onOpen);
      card.addEventListener('keydown', e => { if (e.key === 'Enter') onOpen(); });
    }
    if (meta) el(card, 'div', 'ha7-item-meta', meta);
    el(card, 'div', 'ha7-item-quote', a.ranges.map(r => r.text).join('  …  '));
    if (a.tags.length) { const row = el(card, 'div', 'ha7-tags ha7-item-tags'); for (const t of a.tags) tagChip(row, t); }
    for (const n of a.notes) el(card, 'div', 'ha7-item-note', n.text);
    if (onEdit) iconBtn(card, 'pencil', 'Edit', e => { e.stopPropagation(); onEdit(); }, 'ha7-item-edit');
    return card;
  }

  currentMarkdown() {
    const active = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (active) return active;
    if (this.lastMd?.file && this.app.workspace.getLeavesOfType('markdown').some(l => l.view === this.lastMd)) return this.lastMd;
    return this.app.workspace.getLeavesOfType('markdown')[0]?.view || null;
  }

  async showOutline() {
    let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false);
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    this.app.workspace.revealLeaf(leaf);
  }

  renderOutline() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      try { leaf.view.render?.(); } catch (e) { console.warn('Annotation sidebar:', e); }
    }
  }

  renderOutlineSoon() {
    clearTimeout(this.outlineTimer);
    this.outlineTimer = setTimeout(() => this.renderOutline(), OUTLINE_DEBOUNCE_MS);
  }

  jumpTo(md, a) {
    const ed = md.editor;
    if (!ed) return;
    const from = ed.offsetToPos(a.from), to = ed.offsetToPos(a.to);
    this.suppressUntil = Date.now() + 600;
    this.app.workspace.setActiveLeaf(md.leaf, { focus: true });
    ed.setSelection(from, to);
    ed.scrollIntoView({ from, to }, true);
  }

  async exportNote(path) {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) { new Notice('Note not found.'); return; }
    const source = await this.app.vault.cachedRead(file);
    const items = (this.data.notes[path] || [])
      .map(a => ({ ...a, pos: locate(source, a.ranges[0]) }))
      .sort((x, y) => (x.pos < 0) - (y.pos < 0) || x.pos - y.pos);
    if (!items.length) { new Notice('This note has no annotations.'); return; }
    const lines = [`Annotations from [[${file.path.replace(/\.md$/, '')}|${file.basename}]]`, ''];
    for (const a of items) {
      a.ranges.forEach((r, i) => { if (i) lines.push('>', '> …', '>'); lines.push(...r.text.split('\n').map(l => `> ${l}`)); });
      lines.push('');
      if (a.tags.length) lines.push(`*${a.tags.join(' · ')}*`, '');
      for (const n of a.notes) lines.push(`- ${n.text.replace(/\n/g, '\n  ')}`);
      if (a.pos < 0) lines.push('- _(text no longer found in the note)_');
      lines.push('', '---', '');
    }
    const folder = file.parent && file.parent.path !== '/' ? file.parent.path + '/' : '';
    let target = `${folder}${file.basename} (annotations).md`;
    for (let i = 2; this.app.vault.getAbstractFileByPath(target); i++) target = `${folder}${file.basename} (annotations ${i}).md`;
    try {
      const created = await this.app.vault.create(target, lines.join('\n'));
      await this.app.workspace.getLeaf('tab').openFile(created);
      new Notice(`Exported to ${target}`);
    } catch (e) {
      console.error(e);
      new Notice('Export failed: ' + e.message);
    }
  }

  /* ----- Legacy cleanup (unchanged behaviour) ----- */

  cleanup() {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view?.file) { new Notice('Open the affected note first.'); return; }
    const path = view.file.path, original = view.editor.getValue();
    const clean = stripOldMarkup(original);
    const modal = new Modal(this.app);
    modal.onOpen = () => {
      el(modal.contentEl, 'h2', '', 'Review old highlight cleanup');
      el(modal.contentEl, 'p', '', `Note: ${path}. This removes ==highlight== pairs and old plugin markers. Code blocks, inline code and math are left alone. Current annotations are kept. A full note-text backup is stored in plugin data before the edit (the last ${MAX_BACKUPS} are kept).`);
      const changedLines = original.split('\n').map((l, i) => [l, clean.split('\n')[i]]).filter(([a, b]) => a !== b);
      el(modal.contentEl, 'p', '', changedLines.length
        ? `${changedLines.length} line(s) will change. Nothing is changed until you confirm.`
        : 'Nothing to clean in this note.');
      const preview = el(modal.contentEl, 'div', 'ha7-cleanup-preview');
      for (const [a, b] of changedLines.slice(0, 50)) {
        el(preview, 'div', 'ha7-del', '− ' + a);
        el(preview, 'div', 'ha7-add', '+ ' + b);
      }
      const row = el(modal.contentEl, 'div', 'modal-button-container');
      const ok = el(row, 'button', 'mod-warning', 'Back up and clean this note');
      ok.addEventListener('click', async () => {
        if (view.file?.path !== path || view.editor.getValue() !== original) { new Notice('The note changed. Review again.'); return; }
        try {
          await this.change(d => { d.backups = [...d.backups, { path, text: original, created: Date.now() }].slice(-MAX_BACKUPS); });
          if (view.editor.getValue() !== original) { new Notice('Note changed during backup; no cleanup applied.'); return; }
          const last = view.editor.lastLine();
          view.editor.replaceRange(clean, { line: 0, ch: 0 }, { line: last, ch: view.editor.getLine(last).length });
          modal.close();
          new Notice('Old markup removed. Backup is in plugin data.');
        } catch (_) { /* change() already showed a notice */ }
      });
      el(row, 'button', '', 'Cancel').addEventListener('click', () => modal.close());
    };
    modal.open();
  }
};

// Pure helpers, exported for the tests in test/.
module.exports.internals = { locate, sanitizeItem, sanitizeSettings, planCards, cleanTags, inFolders, stripOldMarkup };
