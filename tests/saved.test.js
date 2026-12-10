import test from 'node:test';
import assert from 'node:assert/strict';
import { toRow, fromRow, fingerprint, escapeLike, authErrorMessage } from '../public/saved-data.js';
import { supabaseConfig, bearerToken } from '../lib/supabase.js';

const recipe = {
  title: '토마토 달걀 볶음', summary: '간단', servings: 2, cook_time_min: 15, difficulty: '쉬움',
  ingredients: [{ name: '달걀', amount: '3개', have: true }, { name: '토마토', amount: '2개', have: true }],
  steps: ['볶는다.'], tips: '',
};

test('fingerprint ignores ingredient order, spacing and amounts', async () => {
  const same = { ...recipe, title: '토마토  달걀볶음', ingredients: [{ name: '토마토' }, { name: '달 걀', amount: '9개' }] };
  assert.equal(await fingerprint(recipe), await fingerprint(same));
  assert.match(await fingerprint(recipe), /^[0-9a-f]{64}$/);
  assert.notEqual(await fingerprint(recipe), await fingerprint({ ...recipe, title: '달걀국' }));
});

test('toRow fits the database constraints', async () => {
  const row = await toRow({ ...recipe, title: 'x'.repeat(100), servings: 99, cook_time_min: 0, difficulty: '??', tips: 't'.repeat(999) }, ['달걀']);
  assert.equal(row.title.length, 60);
  assert.equal(row.servings, 20);
  assert.equal(row.cook_time_min, 1);
  assert.equal(row.difficulty, '보통');
  assert.equal(row.tips.length, 300);
  assert.ok(row.search_text.includes('토마토'));
  assert.equal('user_id' in row, false); // the database fills it from the session
});

test('row -> recipe round trip', async () => {
  assert.deepEqual(fromRow(await toRow(recipe)), recipe);
});

test('escapeLike neutralizes wildcards', () => {
  const backslash = String.fromCharCode(92);
  assert.equal(escapeLike(`100%_${backslash}`), ['100', '%', '_', backslash].join(backslash));
});

test('login errors do not reveal which field was wrong', () => {
  assert.equal(authErrorMessage({ code: 'invalid_credentials' }), '이메일 또는 비밀번호를 확인해 주세요.');
  assert.match(authErrorMessage({ code: 'email_not_confirmed' }), /메일함/);
  assert.match(authErrorMessage({ status: 429 }), /잠시 후/);
  assert.match(authErrorMessage(new TypeError('Failed to fetch')), /연결/);
});

test('a secret key is never offered to the browser', () => {
  const before = { ...process.env };
  process.env.SUPABASE_URL = 'https://x.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_abc';
  process.env.SUPABASE_PUBLISHABLE_KEY = 'sb_secret_abc';
  assert.equal(supabaseConfig().publishableKey, '');
  process.env.SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_ok';
  assert.equal(supabaseConfig().publishableKey, 'sb_publishable_ok');
  process.env = before;
});

test('bearerToken parses only well-formed headers', () => {
  const req = (h) => ({ get: () => h });
  assert.equal(bearerToken(req('Bearer ' + 'a'.repeat(40))), 'a'.repeat(40));
  assert.equal(bearerToken(req('Basic abc')), null);
  assert.equal(bearerToken(req(undefined)), null);
  assert.equal(bearerToken(req('Bearer undefined')), null);
});
