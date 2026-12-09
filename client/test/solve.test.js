import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closeBrackets } from '@codemirror/autocomplete';
import { EditorSelection, EditorState } from '@codemirror/state';
import { marks } from '../src/pages/coding/runPython.js';
import { canSolve, keyPress, KEYS, nextUp } from '../src/pages/coding/solve.js';

const at = (doc, pos = doc.length) => EditorState.create({ doc, selection: EditorSelection.cursor(pos), extensions: [closeBrackets()] });
const press = (state, ...keys) => keys.reduce((now, key) => keyPress(now, key).state, state);
const shown = (state) => { const pos = state.selection.main.head; return `${state.doc.sliceString(0, pos)}|${state.doc.sliceString(pos)}`; };

test('keys type where the cursor is, and brackets and quotes close themselves', () => {
  assert.equal(shown(press(at('n = int'), '(')), 'n = int(|)');
  assert.equal(shown(press(at('print'), '(', '"')), 'print("|")');
  assert.equal(shown(press(at('if n % 2 == 0'), ':')), 'if n % 2 == 0:|');
  assert.equal(shown(press(at('a'), '[', ']')), 'a[]|');
});

test('two sets of two rows hold every symbol the old three rows had', () => {
  const old = ['Tab', '(', ')', ':', '"', '=', '[', ']', ',', '.', '+', '-', '*', '%', '<', '>', '{', '}', "'", '#', '_', '/', '!', '\\'];
  const all = KEYS.flat(2);
  for (const key of old) assert.ok(all.includes(key), key);
  assert.equal(KEYS.length, 2);
  assert.ok(KEYS.every((set) => set.length === 2 && set[0].length === 9 && set[1].length === 8), 'the last place in row 2 is the switch');
  for (const set of KEYS) assert.equal(new Set(set.flat()).size, set.flat().length, 'no key twice in one set');
  assert.equal(shown(press(at('d = '), '{')), 'd = {|}');
  assert.equal(shown(press(at('d = '), "'")), "d = '|'");
  assert.equal(shown(press(at('x '), '!', '=')), 'x !=|');
});

test('Tab is four spaces, and a key replaces what is selected', () => {
  assert.equal(shown(press(at(''), 'Tab')), '    |');
  const picked = EditorState.create({ doc: 'a b', selection: EditorSelection.range(1, 2) });
  assert.equal(shown(press(picked, '+')), 'a+|b');
});

test('a key is typing, so the big-paste guard lets it through', () => {
  const tr = keyPress(at('x'), '=');
  assert.ok(tr.isUserEvent('input'));
  assert.ok(tr.changes.length < 40);
});

test('Run marks the examples as the server will, silent ones included', () => {
  const wants = ['Lucky number', '(nothing is printed)'];
  const run = (...outs) => marks(outs.map((out) => ({ out })), wants);
  assert.deepEqual(run('Lucky number\n', ''), [true, true]);
  assert.deepEqual(run('Riya\nLucky number\n', 'Riya\n'), [true, true]);
  assert.deepEqual(run('Lucky number\n', 'Lucky number\n'), [true, false]);
  assert.deepEqual(run('Lucky number\nLucky number\n', 'Lucky number\n'), [true, false]);
  assert.deepEqual(run('', ''), [false, true]);
  assert.deepEqual(marks([{ out: 'Odd\n', error: 'ValueError' }], ['Odd']), [false]);
});

test('Run keeps the spaces that shape a pattern, as the server does', () => {
  const pyramid = '  *\n ***\n*****';
  const run = (out, want = pyramid) => marks([{ out }], [want])[0];
  assert.equal(run(`Riya\n${pyramid}\n`), true);
  assert.equal(run('*\n ***\n*****\n'), false);
  assert.equal(run('a\n\nb\n', 'a\n\nb'), true);
});

test('next problem: the same topic first, then any other, never a solved or waiting one', () => {
  const items = [
    { id: 1, topicId: 'a', codeCheck: true, status: 'open' },
    { id: 2, topicId: 'b', codeCheck: true, status: 'open' },
    { id: 3, topicId: 'a', codeCheck: true, status: 'solved' },
    { id: 4, topicId: 'a', codeCheck: true, status: 'rejected' },
    { id: 5, topicId: 'a', codeCheck: false, status: 'open' },
  ];
  assert.equal(nextUp(items, items[0]).id, 4);
  assert.equal(nextUp(items, items[3]).id, 1);
  assert.equal(nextUp(items, items[1]).id, 1);
  assert.equal(nextUp([items[0]], items[0]), null);
  assert.equal(canSolve(items[4]), false);
  assert.equal(canSolve({ ...items[0], auto: true }), false);
});
