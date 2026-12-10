import test from 'node:test';
import assert from 'node:assert/strict';
import { extractIngredients, normalizeIngredients, validateImageDataUrl } from '../lib/ingredients.js';

test('extracts plain JSON object', () => {
  assert.deepEqual(extractIngredients('{"ingredients":["달걀","우유"]}'), ['달걀', '우유']);
});

test('extracts JSON from code fence and surrounding prose', () => {
  const t = '결과입니다:\n```json\n{"ingredients": ["양파", "대파"]}\n```\n끝';
  assert.deepEqual(extractIngredients(t), ['양파', '대파']);
});

test('ignores <think> blocks and accepts bare arrays', () => {
  assert.deepEqual(extractIngredients('<think>{"x":1}</think>["두부","김치"]'), ['두부', '김치']);
});

test('accepts objects with name fields', () => {
  assert.deepEqual(extractIngredients('{"ingredients":[{"name":"치즈"},{"name":"햄"}]}'), ['치즈', '햄']);
});

test('empty list is valid, garbage is null', () => {
  assert.deepEqual(extractIngredients('{"ingredients": []}'), []);
  assert.equal(extractIngredients('죄송합니다 모르겠어요'), null);
  assert.equal(extractIngredients(null), null);
});

test('normalize trims, dedupes (case/space-insensitive), caps length', () => {
  assert.deepEqual(normalizeIngredients([' 달걀 ', '달 걀', 'Milk', 'milk', '', 5]), ['달걀', 'Milk']);
  assert.equal(normalizeIngredients(['a'.repeat(100)])[0].length, 30);
});

test('validates image data URLs by type and magic bytes', () => {
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)]).toString('base64');
  assert.equal(validateImageDataUrl(`data:image/jpeg;base64,${jpeg}`).ok, true);
  assert.equal(validateImageDataUrl(`data:image/png;base64,${jpeg}`).ok, false); // wrong magic
  assert.equal(validateImageDataUrl('data:text/html;base64,AAAA').ok, false);
  assert.equal(validateImageDataUrl('hello').ok, false);
  assert.equal(validateImageDataUrl(undefined).ok, false);
});
