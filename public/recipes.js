// Step 2: recipe recommendation UI (options, request, cards, detail dialog).
import { getIngredients, showToast } from './app.js';

const REQUEST_TIMEOUT_MS = 100_000;
const MAX_EXCLUDE = 20;
const MAX_NAME_LEN = 30;
const MEAL_LABEL = { any: '상관없음', breakfast: '아침', lunch: '점심', dinner: '저녁', snack: '간식' };

const $ = (id) => document.getElementById(id);
const x = {
  btn: $('btn-recipes'), options: $('options'), optSummary: $('options-summary'),
  servingsValue: $('servings-value'), servingsMinus: $('servings-minus'), servingsPlus: $('servings-plus'),
  time: $('opt-time'), meal: $('opt-meal'), pantry: $('opt-pantry'),
  excludeChips: $('exclude-chips'), excludeInput: $('opt-exclude-input'),
  section: $('recipes-section'), stale: $('stale-banner'), staleBtn: $('btn-stale-refresh'),
  loading: $('recipe-loading'), cancel: $('btn-cancel-recipes'),
  err: $('recipe-error'), errText: $('recipe-error-text'), retry: $('btn-recipe-retry'),
  cards: $('recipe-cards'), actions: $('recipe-actions'),
  regen: $('btn-regenerate'), editIng: $('btn-edit-ingredients'),
  dlg: $('recipe-dialog'), dlgTitle: $('dlg-title'), dlgSummary: $('dlg-summary'), dlgMeta: $('dlg-meta'),
  dlgIng: $('dlg-ingredients'), dlgSteps: $('dlg-steps'), dlgTips: $('dlg-tips'), dlgClose: $('dlg-close'),
};

const opts = { servings: 2, maxTime: 30, mealType: 'any', exclude: [], assumePantry: true };
const st = {
  recipes: [],
  previousTitles: [],
  generating: false,
  lastKey: null, // snapshot of ingredients+options the shown recipes were made from
  lastMode: 'new', // 'new' | 'regenerate' (for retry)
};
let abortCtl = null;
let cancelledByUser = false;
let openerCard = null;
let sourceIngredients = []; // ingredients the shown recipes were generated from
let getAuthToken = async () => null;

/** auth.js supplies the signed-in user's token so the server can apply profile exclusions. */
export function setAuthTokenProvider(fn) { getAuthToken = fn; }

/** Fill the option panel from a profile (or reset to defaults when passed null). */
export function applyProfile(profile) {
  opts.servings = profile?.default_servings ?? 2;
  opts.maxTime = profile ? profile.preferred_max_time ?? 0 : 30;
  opts.exclude = [...(profile?.excluded_ingredients ?? [])];
  x.time.value = String(opts.maxTime);
  onOptionsChanged();
}

const snapshot = () => JSON.stringify({ i: getIngredients(), o: opts });
const squash = (s) => s.toLowerCase().replace(/\s+/g, '');

/* ---------------- options ---------------- */
function renderOptions() {
  x.servingsValue.textContent = String(opts.servings);
  x.servingsMinus.disabled = opts.servings <= 1;
  x.servingsPlus.disabled = opts.servings >= 6;
  x.excludeChips.textContent = '';
  for (const name of opts.exclude) {
    const li = document.createElement('li');
    li.className = 'chip manual';
    const label = document.createElement('span');
    label.className = 'chip-text';
    label.textContent = name;
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'chip-del';
    del.textContent = '✕';
    del.setAttribute('aria-label', `${name} 제외 해제`);
    del.addEventListener('click', () => {
      opts.exclude = opts.exclude.filter((n) => n !== name);
      onOptionsChanged();
    });
    li.append(label, del);
    x.excludeChips.append(li);
  }
  const time = opts.maxTime === 0 ? '시간 제한 없음' : `${opts.maxTime}분`;
  const parts = [`${opts.servings}인`, time, MEAL_LABEL[opts.mealType]];
  if (opts.exclude.length) parts.push(`제외 ${opts.exclude.length}`);
  x.optSummary.textContent = `· ${parts.join(' · ')}`;
}

function onOptionsChanged() {
  renderOptions();
  updateStale();
}

x.servingsMinus.addEventListener('click', () => { opts.servings = Math.max(1, opts.servings - 1); onOptionsChanged(); });
x.servingsPlus.addEventListener('click', () => { opts.servings = Math.min(6, opts.servings + 1); onOptionsChanged(); });
x.time.addEventListener('change', () => { opts.maxTime = Number(x.time.value); onOptionsChanged(); });
x.meal.addEventListener('change', () => { opts.mealType = x.meal.value; onOptionsChanged(); });
x.pantry.addEventListener('change', () => { opts.assumePantry = x.pantry.checked; onOptionsChanged(); });
x.excludeInput.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.isComposing) return; // isComposing: Korean IME still typing
  e.preventDefault();
  const parts = x.excludeInput.value.split(/[,，、]/).map((s) => s.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LEN)).filter(Boolean);
  for (const p of parts) {
    if (opts.exclude.length >= MAX_EXCLUDE) break;
    if (!opts.exclude.some((n) => squash(n) === squash(p))) opts.exclude.push(p);
  }
  x.excludeInput.value = '';
  onOptionsChanged();
});

/* ---------------- state sync with the ingredient list ---------------- */
function updateButton() {
  x.btn.disabled = st.generating || getIngredients().length === 0;
  x.btn.textContent = st.generating ? '생성 중…' : '레시피 추천받기 ▶';
}

function updateStale() {
  x.stale.hidden = !(st.recipes.length > 0 && !st.generating && st.lastKey !== null && st.lastKey !== snapshot());
}

window.addEventListener('ingredients-changed', () => { updateButton(); updateStale(); });

/* ---------------- generate ---------------- */
function setGenerating(on) {
  st.generating = on;
  x.loading.hidden = !on;
  x.regen.disabled = on;
  updateButton();
  if (on) { x.err.hidden = true; x.stale.hidden = true; }
  else updateStale();
}

function friendlyMessage(e) {
  if (e?.name === 'AbortError') return '생성이 너무 오래 걸려 중단했어요. 다시 시도해 주세요.';
  if (e instanceof TypeError) return '연결에 문제가 있어요. 네트워크를 확인하고 다시 시도해 주세요.';
  return e?.message || '레시피를 만들지 못했어요. 다시 시도해 주세요.';
}

async function generate(mode) {
  if (st.generating) return;
  const ingredients = getIngredients();
  if (ingredients.length === 0) { showToast('재료를 먼저 추가해 주세요.'); return; }

  st.lastMode = mode;
  const previousTitles = mode === 'regenerate'
    ? [...new Set([...st.previousTitles, ...st.recipes.map((r) => r.title)])].slice(-30)
    : [];

  x.section.hidden = false;
  setGenerating(true);
  x.section.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const requestSnapshot = snapshot();
  abortCtl = new AbortController();
  cancelledByUser = false;
  const timer = setTimeout(() => abortCtl.abort(), REQUEST_TIMEOUT_MS);
  try {
    const token = await getAuthToken().catch(() => null);
    const res = await fetch('/api/recipes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ ingredients, options: opts, previousTitles }),
      signal: abortCtl.signal,
    });
    let data = null;
    try { data = await res.json(); } catch { /* non-JSON */ }
    if (!res.ok) throw new Error(data?.error?.message || '레시피를 만들지 못했어요. 다시 시도해 주세요.');
    const list = Array.isArray(data?.recipes) ? data.recipes : [];
    if (list.length === 0) throw new Error('레시피를 만들지 못했어요. 다시 시도해 주세요.');
    st.recipes = list;
    st.previousTitles = previousTitles;
    st.lastKey = requestSnapshot;
    sourceIngredients = ingredients;
    renderCards();
  } catch (e) {
    if (e?.name === 'AbortError' && cancelledByUser) {
      showToast('레시피 생성을 취소했어요.');
    } else {
      x.errText.textContent = friendlyMessage(e);
      x.err.hidden = false;
    }
  } finally {
    clearTimeout(timer);
    abortCtl = null;
    setGenerating(false);
    x.actions.hidden = st.recipes.length === 0;
  }
}

x.btn.addEventListener('click', () => generate('new'));
x.regen.addEventListener('click', () => generate('regenerate'));
x.retry.addEventListener('click', () => generate(st.lastMode));
x.staleBtn.addEventListener('click', () => generate('new'));
x.cancel.addEventListener('click', () => { cancelledByUser = true; abortCtl?.abort(); });
x.editIng.addEventListener('click', () => {
  document.getElementById('step2-title').scrollIntoView({ behavior: 'smooth', block: 'start' });
  document.getElementById('add-input').focus({ preventScroll: true });
});

/* ---------------- render cards ---------------- */
function haveCount(r) { return r.ingredients.filter((i) => i.have).length; }

function renderCards() {
  x.cards.textContent = '';
  st.recipes.forEach((r) => {
    const have = haveCount(r), total = r.ingredients.length;
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'recipe-card';
    card.setAttribute('aria-haspopup', 'dialog');

    const h = document.createElement('h3');
    h.textContent = r.title;
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = r.summary;
    const meta = document.createElement('div');
    meta.className = 'card-meta';
    const m1 = document.createElement('span');
    m1.textContent = `⏱ ${r.cook_time_min}분 · ${r.difficulty}`;
    const badge = document.createElement('span');
    const full = have === total;
    badge.className = `badge ${full ? 'badge-full' : have / total >= 0.6 ? 'badge-most' : 'badge-low'}`;
    badge.textContent = `보유 ${have}/${total}`;
    meta.append(m1, badge);
    card.append(h, p, meta);
    card.addEventListener('click', () => openDetail(r, card));
    x.cards.append(card);
  });
}

/* ---------------- detail dialog ---------------- */
/**
 * Open the detail dialog. `saved` is set when opened from "내 레시피" (the database row).
 * saved.js listens for "recipe-opened" to set up the save / delete buttons.
 */
export function openDetail(r, card, saved = null) {
  openerCard = card;
  document.dispatchEvent(new CustomEvent('recipe-opened', {
    detail: { recipe: r, saved, sourceIngredients: saved?.source_ingredients ?? sourceIngredients },
  }));
  x.dlgTitle.textContent = r.title;
  x.dlgSummary.textContent = r.summary;
  x.dlgMeta.textContent = `${r.servings}인분 · ⏱ ${r.cook_time_min}분 · 난이도 ${r.difficulty} · 보유 ${haveCount(r)}/${r.ingredients.length}`;
  x.dlgIng.textContent = '';
  for (const i of r.ingredients) {
    const li = document.createElement('li');
    li.className = i.have ? 'ing-have' : 'ing-missing';
    const mark = document.createElement('span');
    mark.className = 'ing-mark';
    mark.textContent = i.have ? '✓' : '＋';
    mark.setAttribute('aria-label', i.have ? '보유' : '추가로 필요');
    const name = document.createElement('span');
    name.textContent = i.amount ? `${i.name} ${i.amount}` : i.name;
    li.append(mark, name);
    x.dlgIng.append(li);
  }
  x.dlgSteps.textContent = '';
  for (const s of r.steps) {
    const li = document.createElement('li');
    li.textContent = s;
    x.dlgSteps.append(li);
  }
  x.dlgTips.hidden = !r.tips;
  x.dlgTips.textContent = r.tips ? `💡 ${r.tips}` : '';
  x.dlg.showModal();
}

x.dlgClose.addEventListener('click', () => x.dlg.close());
x.dlg.addEventListener('click', (e) => { if (e.target === x.dlg) x.dlg.close(); }); // backdrop click
x.dlg.addEventListener('close', () => { openerCard?.focus(); openerCard = null; });

renderOptions();
updateButton();
