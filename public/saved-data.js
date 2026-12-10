// Pure helpers for saved recipes and auth messages (no DOM, unit-testable).

const clip = (s, n) => Array.from(String(s ?? '')).slice(0, n).join('');
const squash = (s) => String(s).toLowerCase().replace(/\s+/g, '');
const clampInt = (v, min, max, fallback) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

/** Same title + same set of ingredient names = same recipe. */
export function fingerprintSource(recipe) {
  const names = recipe.ingredients.map((i) => squash(i.name)).sort();
  return `${squash(recipe.title)}|${names.join(',')}`;
}

export async function fingerprint(recipe) {
  const bytes = new TextEncoder().encode(fingerprintSource(recipe));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Recipe object (Step 2 schema) -> database row. user_id is filled by the database. */
export async function toRow(recipe, sourceIngredients = []) {
  const ingredients = recipe.ingredients.slice(0, 40).map((i) => ({
    name: clip(i.name, 30), amount: clip(i.amount, 20), have: i.have === true,
  }));
  return {
    title: clip(recipe.title, 60),
    summary: clip(recipe.summary, 200),
    servings: clampInt(recipe.servings, 1, 20, 2),
    cook_time_min: clampInt(recipe.cook_time_min, 1, 600, 30),
    difficulty: ['쉬움', '보통', '어려움'].includes(recipe.difficulty) ? recipe.difficulty : '보통',
    ingredients,
    steps: recipe.steps.slice(0, 20).map((s) => clip(s, 300)),
    tips: clip(recipe.tips, 300),
    source_ingredients: sourceIngredients.slice(0, 50).map((s) => clip(s, 30)),
    search_text: clip([recipe.title, ...ingredients.map((i) => i.name)].join(' '), 2000),
    fingerprint: await fingerprint(recipe),
    schema_version: 1,
  };
}

/** Database row -> recipe object used by the detail dialog. */
export function fromRow(row) {
  return {
    title: row.title,
    summary: row.summary ?? '',
    servings: row.servings,
    cook_time_min: row.cook_time_min,
    difficulty: row.difficulty,
    ingredients: Array.isArray(row.ingredients) ? row.ingredients.filter((i) => i && typeof i.name === 'string') : [],
    steps: Array.isArray(row.steps) ? row.steps.filter((s) => typeof s === 'string') : [],
    tips: row.tips ?? '',
  };
}

/** Escape LIKE wildcards so a search for "100%" is literal. */
export const escapeLike = (q) => String(q).replace(/[\\%_]/g, '\\$&');

/** Supabase auth error -> Korean message. Never reveals whether the email or password was wrong. */
export function authErrorMessage(error) {
  const code = error?.code ?? '';
  const msg = String(error?.message ?? '');
  if (code === 'invalid_credentials' || /invalid login credentials/i.test(msg)) return '이메일 또는 비밀번호를 확인해 주세요.';
  if (code === 'email_not_confirmed' || /email not confirmed/i.test(msg)) return '메일함에서 이메일 확인을 완료해 주세요.';
  if (code === 'user_already_exists' || /already registered/i.test(msg)) return '이미 가입된 이메일이에요.';
  if (code === 'weak_password') return '비밀번호가 너무 약해요. 8자 이상으로 더 복잡하게 만들어 주세요.';
  if (code === 'same_password') return '이전과 다른 비밀번호를 입력해 주세요.';
  if (code === 'email_address_invalid' || code === 'validation_failed') return '이메일 주소를 확인해 주세요.';
  if (code === 'email_address_not_authorized') return '이 주소로는 확인 메일을 보낼 수 없어요. 프로젝트의 메일(SMTP) 설정이 필요해요.';
  if (code === 'signup_disabled') return '지금은 가입할 수 없어요.';
  if (error?.status === 429 || /rate limit/i.test(code)) return '요청이 많아요. 잠시 후 다시 시도해 주세요.';
  if (code === 'reauthentication_needed') return '보안을 위해 다시 로그인한 뒤 시도해 주세요.';
  if (/failed to fetch|network/i.test(msg)) return '연결에 문제가 있어요. 네트워크를 확인해 주세요.';
  return '처리하지 못했어요. 잠시 후 다시 시도해 주세요.';
}
