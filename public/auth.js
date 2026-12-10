// Step 3: sign-up / sign-in (Supabase Auth), header menu and profile settings.
import { showToast } from './app.js';
import { applyProfile, setAuthTokenProvider } from './recipes.js';
import { authErrorMessage } from './saved-data.js';

const MAX_EXCLUDE = 20;
const PROFILE_COLUMNS = 'nickname,default_servings,preferred_max_time,excluded_ingredients';
const $ = (id) => document.getElementById(id);

let client = null;
let user = null;
let profile = null;
let awaitingEmail = false;
const userListeners = new Set();

export const getClient = () => client;
export const getUser = () => user;
export const onUserChange = (fn) => userListeners.add(fn);

/* ---------------- header ---------------- */
function button(text, className, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = className;
  b.textContent = text;
  b.addEventListener('click', onClick);
  return b;
}

function renderHeader() {
  const slot = $('profile-slot');
  slot.textContent = '';
  if (!user) {
    slot.append(button('로그인 / 가입', 'btn btn-small', () => openAuth()));
    return;
  }
  const mine = button('내 레시피', 'btn btn-small', () => document.dispatchEvent(new CustomEvent('open-saved')));
  const menu = document.createElement('details');
  menu.className = 'menu';
  const summary = document.createElement('summary');
  summary.className = 'btn btn-small';
  summary.textContent = `🙂 ${profile?.nickname ?? '내 계정'} ▾`;
  const list = document.createElement('div');
  list.className = 'menu-list';
  list.append(
    button('프로필 설정', 'menu-item', () => { menu.open = false; openProfile(); }),
    button('로그아웃', 'menu-item', async () => {
      menu.open = false;
      const { error } = await client.auth.signOut();
      if (error) await client.auth.signOut({ scope: 'local' });
      showToast('로그아웃했어요.');
    }),
  );
  menu.append(summary, list);
  slot.append(mine, menu);
}

document.addEventListener('click', (e) => {
  const menu = document.querySelector('.menu[open]');
  if (menu && !menu.contains(e.target)) menu.open = false;
});

/* ---------------- auth dialog ---------------- */
const a = {
  dlg: $('auth-dialog'), title: $('auth-title'), reason: $('auth-reason'), form: $('auth-form'),
  nickRow: $('auth-nickname-row'), nick: $('auth-nickname'), email: $('auth-email'),
  pwRow: $('auth-password-row'), pw: $('auth-password'), msg: $('auth-msg'), resend: $('auth-resend'),
  submit: $('auth-submit'), toSignup: $('auth-to-signup'), toLogin: $('auth-to-login'), toReset: $('auth-to-reset'),
};
let mode = 'login';
const MODE_TEXT = { login: '로그인', signup: '가입하기', reset: '재설정 메일 보내기' };

function setMode(next) {
  mode = next;
  a.title.textContent = next === 'reset' ? '비밀번호 재설정' : next === 'signup' ? '가입' : '로그인';
  a.submit.textContent = MODE_TEXT[next];
  a.nickRow.hidden = next !== 'signup';
  a.nick.required = next === 'signup';
  a.pwRow.hidden = next === 'reset';
  a.pw.required = next !== 'reset';
  a.pw.autocomplete = next === 'signup' ? 'new-password' : 'current-password';
  a.toSignup.hidden = next === 'signup';
  a.toLogin.hidden = next === 'login';
  a.toReset.hidden = next === 'reset';
  a.msg.textContent = '';
  a.resend.hidden = true;
}

export function openAuth(reason = '') {
  if (!client) return;
  awaitingEmail = false;
  setMode('login');
  a.reason.textContent = reason;
  a.reason.hidden = !reason;
  if (!a.dlg.open) a.dlg.showModal();
}

a.toSignup.addEventListener('click', () => setMode('signup'));
a.toLogin.addEventListener('click', () => setMode('login'));
a.toReset.addEventListener('click', () => setMode('reset'));
$('auth-close').addEventListener('click', () => a.dlg.close());
a.dlg.addEventListener('close', () => {
  a.pw.value = '';
  if (!user && !awaitingEmail) document.dispatchEvent(new CustomEvent('auth-cancelled'));
});

a.form.addEventListener('submit', async (e) => {
  e.preventDefault();
  a.msg.textContent = '';
  a.resend.hidden = true;
  const email = a.email.value.trim();
  const password = a.pw.value;
  a.submit.disabled = true;
  try {
    if (mode === 'login') {
      const { error } = await client.auth.signInWithPassword({ email, password });
      if (error) {
        a.msg.textContent = authErrorMessage(error);
        a.resend.hidden = !(error.code === 'email_not_confirmed' || /not confirmed/i.test(error.message));
      }
    } else if (mode === 'signup') {
      const nickname = a.nick.value.trim();
      if (nickname.length < 2) { a.msg.textContent = '닉네임은 2자 이상이어야 해요.'; return; }
      const { data, error } = await client.auth.signUp({
        email, password, options: { data: { nickname }, emailRedirectTo: location.origin },
      });
      if (error) {
        a.msg.textContent = authErrorMessage(error);
      } else if (data.user && data.user.identities?.length === 0) {
        // With email confirmation on, Supabase hides duplicates behind an identity-less user.
        a.msg.textContent = '이미 가입된 이메일이에요.';
      } else if (!data.session) {
        awaitingEmail = true;
        setMode('login');
        a.msg.textContent = '확인 메일을 보냈어요. 메일의 링크를 누른 뒤 로그인해 주세요.';
      }
    } else {
      const { error } = await client.auth.resetPasswordForEmail(email, { redirectTo: location.origin });
      a.msg.textContent = error ? authErrorMessage(error) : '가입된 주소라면 재설정 메일이 도착해요.';
    }
  } catch (err) {
    a.msg.textContent = authErrorMessage(err);
  } finally {
    a.submit.disabled = false;
  }
});

a.resend.addEventListener('click', async () => {
  const { error } = await client.auth.resend({
    type: 'signup', email: a.email.value.trim(), options: { emailRedirectTo: location.origin },
  });
  a.msg.textContent = error ? authErrorMessage(error) : '확인 메일을 다시 보냈어요.';
});

/* ---------------- profile dialog ---------------- */
const p = {
  dlg: $('profile-dialog'), form: $('profile-form'), nick: $('pf-nickname'), servings: $('pf-servings'),
  time: $('pf-time'), exInput: $('pf-exclude-input'), chips: $('pf-exclude-chips'), msg: $('pf-msg'),
  pwForm: $('password-form'), pw: $('pf-password'), pwMsg: $('pw-msg'),
  del: $('btn-delete-account'), delMsg: $('del-msg'),
};
let excluded = [];

function renderExcluded() {
  p.chips.textContent = '';
  for (const name of excluded) {
    const li = document.createElement('li');
    li.className = 'chip manual';
    const label = document.createElement('span');
    label.className = 'chip-text';
    label.textContent = name;
    const del = button('✕', 'chip-del', () => { excluded = excluded.filter((n) => n !== name); renderExcluded(); });
    del.setAttribute('aria-label', `${name} 삭제`);
    li.append(label, del);
    p.chips.append(li);
  }
}

function flushExcludeInput() {
  const parts = p.exInput.value.split(/[,，、]/).map((s) => s.replace(/\s+/g, ' ').trim().slice(0, 30)).filter(Boolean);
  for (const part of parts) {
    if (excluded.length >= MAX_EXCLUDE) { p.msg.textContent = `제외 재료는 최대 ${MAX_EXCLUDE}개예요.`; break; }
    if (!excluded.includes(part)) excluded.push(part);
  }
  p.exInput.value = '';
  renderExcluded();
}

p.exInput.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.isComposing) return; // isComposing: Korean IME still typing
  e.preventDefault();
  flushExcludeInput();
});

async function loadProfile() {
  const { data, error } = await client.from('profiles').select(PROFILE_COLUMNS).eq('id', user.id).maybeSingle();
  if (error) { showToast('프로필을 불러오지 못했어요.'); return; }
  profile = data;
  renderHeader();
}

async function openProfile({ focusPassword = false } = {}) {
  if (!user) return;
  if (!profile) await loadProfile();
  for (const m of [p.msg, p.pwMsg, p.delMsg]) m.textContent = '';
  p.nick.value = profile?.nickname ?? '';
  p.servings.value = String(profile?.default_servings ?? 2);
  p.time.value = String(profile ? profile.preferred_max_time ?? 0 : 30);
  excluded = [...(profile?.excluded_ingredients ?? [])];
  p.exInput.value = '';
  p.pw.value = '';
  renderExcluded();
  if (!p.dlg.open) p.dlg.showModal();
  if (focusPassword) { p.pwMsg.textContent = '새 비밀번호를 입력해 주세요.'; p.pw.focus(); }
}

$('profile-close').addEventListener('click', () => p.dlg.close());

p.form.addEventListener('submit', async (e) => {
  e.preventDefault();
  p.msg.textContent = '';
  flushExcludeInput();
  const nickname = p.nick.value.trim();
  if (nickname.length < 2) { p.msg.textContent = '닉네임은 2자 이상이어야 해요.'; return; }
  const { data, error } = await client.from('profiles')
    .update({
      nickname,
      default_servings: Number(p.servings.value),
      preferred_max_time: Number(p.time.value) || null,
      excluded_ingredients: excluded,
    })
    .eq('id', user.id).select(PROFILE_COLUMNS).single();
  if (error) { p.msg.textContent = '저장하지 못했어요. 다시 시도해 주세요.'; return; }
  profile = data;
  applyProfile(profile);
  renderHeader();
  p.msg.textContent = '저장했어요. 추천 조건에 바로 반영돼요.';
});

p.pwForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const { error } = await client.auth.updateUser({ password: p.pw.value });
  p.pwMsg.textContent = error ? authErrorMessage(error) : '비밀번호를 변경했어요.';
  if (!error) p.pw.value = '';
});

p.del.addEventListener('click', async () => {
  if (!confirm('저장한 레시피도 모두 삭제되며 되돌릴 수 없어요. 프로필을 삭제할까요?')) return;
  p.del.disabled = true;
  p.delMsg.textContent = '';
  try {
    const token = (await client.auth.getSession()).data.session?.access_token;
    const res = await fetch('/api/me', { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      p.delMsg.textContent = body?.error?.message ?? '계정을 삭제하지 못했어요.';
      return;
    }
    p.dlg.close();
    await client.auth.signOut({ scope: 'local' });
    showToast('프로필과 저장한 레시피를 삭제했어요.');
  } catch {
    p.delMsg.textContent = '연결에 문제가 있어요. 다시 시도해 주세요.';
  } finally {
    p.del.disabled = false;
  }
});

/* ---------------- session ---------------- */
async function handleAuth(event, session) {
  const next = session?.user ?? null;
  const changed = next?.id !== user?.id;
  user = next;
  if (changed) {
    profile = null;
    renderHeader();
    if (user) {
      if (a.dlg.open) a.dlg.close();
      await loadProfile();
      if (profile) applyProfile(profile);
    } else {
      if (p.dlg.open) p.dlg.close();
      applyProfile(null); // don't leave the previous user's allergies in the option panel
    }
    for (const fn of userListeners) fn(user);
  }
  if (event === 'PASSWORD_RECOVERY') openProfile({ focusPassword: true });
}

/** Resolves true when accounts are available. */
export const authReady = (async () => {
  let cfg;
  try { cfg = await (await fetch('/api/config')).json(); } catch { return false; }
  if (!cfg.auth || !window.supabase) return false;
  client = window.supabase.createClient(cfg.supabaseUrl, cfg.supabasePublishableKey);
  setAuthTokenProvider(async () => (await client.auth.getSession()).data.session?.access_token ?? null);
  renderHeader();
  // Supabase calls made inside this callback can deadlock, so defer the work.
  client.auth.onAuthStateChange((event, session) => { setTimeout(() => handleAuth(event, session), 0); });
  return true;
})();
