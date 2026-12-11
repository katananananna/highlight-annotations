'use strict';
// Tests for the pure parts of main.js. Obsidian and CodeMirror are stubbed: only data handling
// and margin layout are checked here, the editor itself is checked by hand in Obsidian.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

class Stub {}
const stubs = {
  obsidian: {
    Plugin: Stub, PluginSettingTab: Stub, Setting: Stub, Modal: Stub, Notice: Stub, MarkdownView: Stub,
    MarkdownRenderer: {}, ItemView: Stub, TFile: Stub, Component: Stub, Keymap: {}, setIcon() {}, editorInfoField: null,
  },
  '@codemirror/view': { ViewPlugin: { fromClass() {} }, Decoration: {}, WidgetType: Stub, hoverTooltip() {} },
  '@codemirror/state': { StateEffect: { define: () => ({ of() {} }) }, EditorSelection: {} },
};
const load = Module._load;
Module._load = function (request, ...rest) { return request in stubs ? stubs[request] : load.call(this, request, ...rest); };
const { locate, sanitizeItem, sanitizeSettings, planCards, cleanTags, inFolders } = require('../main.js').internals;
Module._load = load;

test('turns a version 1 annotation into one with a passage list, tags and no position', () => {
  const v1 = {
    id: 'a1', text: 'ever-fixed mark', before: 'it is an ', after: '\nThat', color: 'blue',
    notes: [{ id: 'n1', text: 'Metaphor: lighthouse', at: 5 }], created: 1, updated: 2,
  };
  const out = sanitizeItem(v1);
  assert.deepEqual(out.ranges, [{ text: 'ever-fixed mark', before: 'it is an ', after: '\nThat' }]);
  assert.equal(out.color, 'blue');
  assert.deepEqual(out.tags, []);
  assert.equal(out.pin, null);
  assert.equal(out.notes[0].text, 'Metaphor: lighthouse');
});

test('keeps several linked passages and cleans tags', () => {
  const out = sanitizeItem({
    id: 'a2', color: 'pink', notes: [],
    ranges: [{ text: 'bark' }, { text: '' }, { text: 'Time' }],
    tags: ['#Personification', 'personification', '  deeper   meaning: love ', ''],
    pin: { side: 'left', dx: 12, dy: 1.5 },
  });
  assert.deepEqual(out.ranges.map(r => r.text), ['bark', 'Time']);
  assert.deepEqual(out.tags, ['Personification', 'deeper meaning: love']);
  assert.deepEqual(out.pin, { side: 'left', dx: 12, dy: 1.5 });
});

test('a note snapped into a margin column keeps only a true lane flag', () => {
  const pin = p => sanitizeItem({ id: 'z', text: 'bark', notes: [], pin: p }).pin;
  assert.deepEqual(pin({ side: 'right', dx: 5, dy: 2, lane: true }), { side: 'right', dx: 5, dy: 2, lane: true });
  assert.deepEqual(pin({ side: 'right', dx: 5, dy: 2, lane: 'yes' }), { side: 'right', dx: 5, dy: 2 });
});

test('drops an annotation with no passage and a pin with a bad side', () => {
  assert.equal(sanitizeItem({ id: 'x', ranges: [{ text: '' }] }), null);
  assert.equal(sanitizeItem({ id: 'y', text: 'love', notes: [], pin: { side: 'top' } }).pin, null);
});

test('cleanTags removes empty, duplicate and over-long tags', () => {
  assert.deepEqual(cleanTags(['a', 'A', '', null, 'x'.repeat(60)]), ['a', 'x'.repeat(40)]);
});

test('locate tells repeated text apart by the words saved around it', () => {
  const src = 'Remember me when I am gone away,\nRemember me when no more day by day';
  assert.equal(locate(src, { text: 'Remember me', before: 'away,\n', after: ' when no' }), 33);
  assert.equal(locate(src, { text: 'Remember me', before: '', after: '' }), -1);
  assert.equal(locate(src, { text: 'missing' }), -1);
});

test('two notes on the same line go to opposite sides when both are allowed', () => {
  const plan = planCards([{ id: 'a', want: 100, h: 40 }, { id: 'b', want: 100, h: 40 }], ['right', 'left']);
  assert.deepEqual(plan.a, { side: 'right', top: 100 });
  assert.deepEqual(plan.b, { side: 'left', top: 100 });
});

test('with one side allowed, a later note is pushed below the one above it', () => {
  const plan = planCards([{ id: 'a', want: 100, h: 40 }, { id: 'b', want: 110, h: 40 }], ['right'], 8);
  assert.equal(plan.b.top, 148);
});

test('a moved (pinned) note keeps its place and others flow around it', () => {
  const plan = planCards([
    { id: 'pinned', want: 0, h: 50, pin: { side: 'right', dx: 0, dy: 3 }, pinTop: 100 },
    { id: 'free', want: 110, h: 30 },
  ], ['right'], 8);
  assert.deepEqual(plan.pinned, { side: 'right', top: 100 });
  assert.equal(plan.free.top, 158);
});

test('settings fall back to safe values', () => {
  const s = sanitizeSettings({ margins: 'middle', cardWidth: 9999, wires: 'yes', folders: 'SCHOOL/English' });
  assert.equal(s.margins, 'both');
  assert.equal(s.cardWidth, 360);
  assert.equal(s.wires, true);
  assert.equal(s.folders, 'SCHOOL/English');
});

test('folder limit matches the folder and everything inside it only', () => {
  assert.equal(inFolders('SCHOOL/English/Lit/Sonnet.md', 'SCHOOL/English, Other'), true);
  assert.equal(inFolders('SCHOOL/Englishness.md', 'SCHOOL/English'), false);
  assert.equal(inFolders('SCHOOL/biology/a.md', ''), true);
});
