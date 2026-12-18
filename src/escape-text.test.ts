import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapeText, plainText } from './escape-text.js';

test('shared escaping replaces controls and escapes special characters once', () => {
  assert.equal(escapeText('a\r\nb\t@<x> *'), 'a  b @​&lt;x&gt; \\*');
  assert.equal(escapeText('<title>\\', false), '&lt;title&gt;\\');
  assert.equal(plainText('a\r\nb\t', 120), 'ab');
});
