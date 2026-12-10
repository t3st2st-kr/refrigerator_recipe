// Step 3: save / unsave from the detail dialog, and the "내 레시피" list.
import { showToast } from './app.js';
import { openDetail } from './recipes.js';
import { authReady, getClient, getUser, onUserChange, openAuth } from './auth.js';
import { toRow, fromRow, fingerprint, escapeLike } from './saved-data.js';

const PAGE_SIZE = 20;
const PENDING_KEY = 'fridge.pendingSave';
const PENDING_TTL_MS = 60 * 60 * 1000;
const $ = (id) => document.getElementById(id);

const dlg = $('recipe-dialog');
const saveBtn = $('btn-save-recipe');
const deleteBtn = $('btn-delete-recipe');
const dlgMsg = $('dlg-msg');

let authAvailable = false;
let current = null; // { recipe, saved, sourceIngredients, savedId }

/* ---------------- save button in the detail dialog ---------------- */
function paintSaveButton() {
  const on = Boolean(current?.savedId);
  saveBtn.textContent = on ? '♥ 저장됨' : '♡ 저장';
  saveBtn.setAttribute('aria-pressed', String(on));
}

async function findSavedId(recipe) {
  const { data } = await getClient().from('saved_recipes').select('id').eq('fingerprint', await fingerprint(recipe)).maybeSingle();
  return data?.id ?? null;
}

async function refreshSaveState() {
  const target = current;
  if (!target || target.saved || !getUser()) { paintSaveButton(); return; }
  const id = await findSavedId(target.recipe);
  if (current === target) { target.savedId = id; paintSaveButton(); }
}

document.addEventListener('recipe-opened', (e) => {
  current = { ...e.detail, savedId: null };
  dlgMsg.textContent = '';
  saveBtn.hidden = !authAvailable || Boolean(current.saved);
  deleteBtn.hidden = !authAvailable || !current.saved;
  paintSaveButton();
  if (authAvailable) refreshSaveState();
});

/** Insert a recipe. Returns { id, message }. */
async function insertRecipe(recipe, sourceIngredients) {
  const { data, error } = await getClient().from('saved_recipes')
    .insert(await toRow(recipe, sourceIngredients)).select('id').single();
  if (!error) return { id: data.id, message: '내 레시피에 저장했어요.' };
  if (error.code === '23505') return { id: await findSavedId(recipe), message: '이미 저장된 레시피예요.' };
  if (/SAVED_LIMIT/.test(error.message)) return { id: null, message: '저장은 최대 200개까지예요. 안 쓰는 레시피를 지워 주세요.' };
  if (error.code === 'PGRST301' || /jwt/i.test(error.message)) return { id: null, message: '로그인이 만료됐어요.', expired: true };
  return { id: null, message: '저장하지 못했어요. 다시 눌러 주세요.' };
}

function setPending(value) {
  try {
    if (value) localStorage.setItem(PENDING_KEY, JSON.stringify({ ...value, at: Date.now() }));
    else localStorage.removeItem(PENDING_KEY);
  } catch { /* storage unavailable: the user can press save again */ }
}

function takePending() {
  try {
    const v = JSON.parse(localStorage.getItem(PENDING_KEY) || 'null');
    localStorage.removeItem(PENDING_KEY);
    return v && Date.now() - v.at < PENDING_TTL_MS && v.recipe ? v : null;
  } catch {
    return null;
  }
}

function askLoginThenSave(target) {
  setPending({ recipe: target.recipe, sourceIngredients: target.sourceIngredients });
  openAuth('레시피를 저장하려면 로그인해 주세요. 로그인하면 바로 저장돼요.');
}

saveBtn.addEventListener('click', async () => {
  const target = current;
  if (!target) return;
  if (!getUser()) { askLoginThenSave(target); return; }
  saveBtn.disabled = true;
  try {
    if (target.savedId) {
      const { error } = await getClient().from('saved_recipes').delete().eq('id', target.savedId);
      if (error) dlgMsg.textContent = '저장을 취소하지 못했어요. 다시 눌러 주세요.';
      else { target.savedId = null; dlgMsg.textContent = '저장을 취소했어요.'; }
    } else {
      const r = await insertRecipe(target.recipe, target.sourceIngredients);
      target.savedId = r.id;
      dlgMsg.textContent = r.message;
      if (r.expired) askLoginThenSave(target);
    }
  } catch {
    dlgMsg.textContent = '연결에 문제가 있어요. 다시 눌러 주세요.';
  } finally {
    saveBtn.disabled = false;
    paintSaveButton();
  }
});

document.addEventListener('auth-cancelled', () => setPending(null));

/* ---------------- "내 레시피" view ---------------- */
const v = {
  view: $('saved-view'), main: $('main-view'), title: $('saved-title'), search: $('saved-search'), sort: $('saved-sort'),
  status: $('saved-status'), err: $('saved-error'), errText: $('saved-error-text'), retry: $('btn-saved-retry'),
  empty: $('saved-empty'), emptyText: $('saved-empty-text'), emptyGo: $('btn-saved-empty-go'),
  cards: $('saved-cards'), more: $('btn-saved-more'),
};
let loaded = 0;
let requestNo = 0;

function showMain() {
  v.view.hidden = true;
  v.main.hidden = false;
}

function showSaved() {
  v.main.hidden = true;
  v.view.hidden = false;
  v.search.value = '';
  v.title.focus();
  load(true);
}

function savedCard(row) {
  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'recipe-card';
  card.setAttribute('aria-haspopup', 'dialog');
  const h = document.createElement('h3');
  h.textContent = row.title;
  const s = document.createElement('p');
  s.className = 'muted';
  s.textContent = row.summary;
  const meta = document.createElement('div');
  meta.className = 'card-meta';
  const left = document.createElement('span');
  left.textContent = `⏱ ${row.cook_time_min}분 · ${row.difficulty}`;
  const date = document.createElement('span');
  date.className = 'muted';
  date.textContent = `${new Date(row.created_at).toLocaleDateString('ko-KR')} 저장`;
  meta.append(left, date);
  card.append(h, s, meta);
  card.addEventListener('click', () => openDetail(fromRow(row), card, row));
  return card;
}

async function load(reset) {
  const mine = ++requestNo;
  if (reset) { loaded = 0; v.cards.textContent = ''; v.empty.hidden = true; v.more.hidden = true; }
  v.err.hidden = true;
  v.more.disabled = true;
  v.status.textContent = '불러오는 중…';

  const q = v.search.value.trim();
  let query = getClient().from('saved_recipes').select('*', { count: 'exact' });
  if (q) query = query.ilike('search_text', `%${escapeLike(q)}%`);
  if (v.sort.value === 'time') query = query.order('cook_time_min', { ascending: true });
  query = query.order('created_at', { ascending: v.sort.value === 'old' }).order('id').range(loaded, loaded + PAGE_SIZE - 1);

  let result;
  try { result = await query; } catch (e) { result = { error: e }; }
  if (mine !== requestNo) return; // a newer search/sort replaced this one
  v.more.disabled = false;
  if (result.error) {
    v.status.textContent = '';
    v.errText.textContent = '저장한 레시피를 불러오지 못했어요.';
    v.err.hidden = false;
    return;
  }
  for (const row of result.data) v.cards.append(savedCard(row));
  loaded += result.data.length;
  const total = result.count ?? loaded;
  v.status.textContent = total ? `총 ${total}개` : '';
  v.empty.hidden = total > 0;
  v.emptyText.textContent = q ? '검색 결과가 없어요.' : '아직 저장한 레시피가 없어요.';
  v.emptyGo.hidden = Boolean(q);
  v.more.hidden = loaded >= total || result.data.length === 0;
}

let searchTimer = null;
v.search.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => load(true), 300); });
v.sort.addEventListener('change', () => load(true));
v.more.addEventListener('click', () => load(false));
v.retry.addEventListener('click', () => load(true));
v.emptyGo.addEventListener('click', showMain);
$('btn-saved-back').addEventListener('click', showMain);
document.addEventListener('open-saved', showSaved);

deleteBtn.addEventListener('click', async () => {
  const row = current?.saved;
  if (!row || !confirm(`'${row.title}' 레시피를 삭제할까요?`)) return;
  deleteBtn.disabled = true;
  const { error } = await getClient().from('saved_recipes').delete().eq('id', row.id);
  deleteBtn.disabled = false;
  if (error) { dlgMsg.textContent = '삭제하지 못했어요. 다시 시도해 주세요.'; return; }
  dlg.close();
  load(true);
  showToast(`'${row.title}' 삭제됨`, '실행 취소', async () => {
    const { error: restoreError } = await getClient().from('saved_recipes').insert(row);
    if (restoreError) showToast('되돌리지 못했어요.');
    else load(true);
  }, 10_000);
});

/* ---------------- react to sign-in / sign-out ---------------- */
onUserChange(async (user) => {
  if (!user) {
    if (!v.view.hidden) showMain();
    if (current) { current.savedId = null; paintSaveButton(); }
    if (dlg.open && current?.saved) dlg.close();
    return;
  }
  const pending = takePending();
  if (pending) {
    const r = await insertRecipe(pending.recipe, pending.sourceIngredients);
    if (dlg.open) { dlgMsg.textContent = r.message; await refreshSaveState(); }
    showToast(r.message);
  } else if (dlg.open) {
    await refreshSaveState();
  }
});

authReady.then((ok) => { authAvailable = ok; });
