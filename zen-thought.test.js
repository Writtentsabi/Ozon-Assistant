import test from 'node:test';
import assert from 'node:assert/strict';
import { extractThought, withThought, normalizeThoughtMode } from './zen-thought.js';

test('structured markers', () => {
  const r = extractThought('[[ZEN_THOUGHT]]plan **a**[[/ZEN_THOUGHT]]Answer');
  assert.equal(r.thought, 'plan **a**');
  assert.equal(r.text, 'Answer');
});

test('legacy div variants', () => {
  for (const raw of [
    '<div class="thought">why</div><p>Hi</p>',
    "<div id='x' class='zen thought big'>why</div>Hi",
    '<DIV CLASS="thought">why</DIV>Hi',
  ]) {
    const r = extractThought(raw);
    assert.equal(r.thought, 'why', raw);
    assert.ok(!r.text.includes('why'), raw);
  }
});

test('thought tag, fence, heading, json', () => {
  assert.equal(extractThought('<thought>w</thought>A').thought, 'w');
  assert.equal(extractThought('```thinking\nw\n```\nA').thought, 'w');
  assert.equal(extractThought('Σκέψη: w\n---\nA').thought, 'w');
  const j = extractThought('{"thought":"w","text":"A"}');
  assert.deepEqual(j, { text: 'A', thought: 'w' });
});

test('missing thought stays empty, answer untouched', () => {
  assert.deepEqual(extractThought('Just **answer**'), { text: 'Just **answer**', thought: '' });
});

test('duplicate blocks stripped, first kept', () => {
  const r = extractThought('<div class="thought">one</div>mid<div class="thought">two</div>end');
  assert.equal(r.thought, 'one');
  assert.equal(r.text, 'midend');
});

test('mode never drops thought, invalid mode defaults hidden', () => {
  assert.equal(withThought({ text: '<div class="thought">w</div>A' }, 'never').thought, '');
  assert.equal(withThought({ text: '<div class="thought">w</div>A' }, 'bogus').thought, 'w');
  assert.equal(normalizeThoughtMode('OPEN'), 'open');
});
