import express from 'express';
import rateLimit from 'express-rate-limit';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractIngredients, validateImageDataUrl } from './lib/ingredients.js';
import { ApiError, chatCompletion } from './lib/openrouter.js';
import { validateRecipeRequest, buildMessages, extractRecipes, processRecipes } from './lib/recipes.js';
import { supabaseConfig, bearerToken, getUserFromToken, deleteUserAccount, getExcludedIngredients } from './lib/supabase.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load .env (Node built-in). Real environment variables take precedence.
try { process.loadEnvFile(path.join(__dirname, '.env')); } catch { /* .env optional if env is injected */ }

const VISION_MODEL = process.env.VISION_MODEL || 'nvidia/nemotron-3.5-super-vl:free';
const TEXT_MODEL = process.env.TEXT_MODEL || 'nvidia/nemotron-3-ultra-550b-a55b:free';
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';

if (!process.env.OPENROUTER_API_KEY) {
  console.error('OPENROUTER_API_KEY is missing. Set it in .env (see .env.example).');
  process.exit(1);
}

/* ---------------- ingredient recognition (vision) ---------------- */
const VISION_PROMPT = [
  '이 사진은 냉장고(또는 식재료)를 찍은 것입니다.',
  '사진에서 보이는 "식재료"만 찾아 한국어 일반 명칭으로 나열하세요.',
  '- 용기, 가전, 선반, 포장지 자체는 제외하고 안에 든 식재료/식품만 포함합니다.',
  '- 같은 재료는 한 번만 적습니다. 브랜드명은 쓰지 않습니다.',
  '- 반드시 아래 JSON 형식으로만 답하고, 다른 설명은 쓰지 마세요.',
  '{"ingredients": ["달걀", "우유", "양파"]}',
  '식재료가 하나도 보이지 않으면 {"ingredients": []} 로 답하세요.',
].join('\n');

// The models are reasoning models: with reasoning on, they can spend the whole token
// budget "thinking" and return empty content. Fast path = reasoning off (small budget);
// fallback path = reasoning on with a large budget.
const VISION_MODES = [
  { reasoning: { enabled: false }, max_tokens: 1000 },
  { max_tokens: 6000 },
];
const RECIPE_MODES = [
  { reasoning: { enabled: false }, max_tokens: 4000, temperature: 0.7 },
  { max_tokens: 8000, temperature: 0.7 },
];

const RECOGNIZE_TIMEOUT_MS = 60_000;
const RECIPES_DEADLINE_MS = 90_000; // total budget for one /api/recipes request, retries included

/** Abort upstream work if the client disconnects before we respond. */
function clientAbortSignal(req, res) {
  const ctl = new AbortController();
  res.on('close', () => { if (!res.writableEnded) ctl.abort(); });
  return ctl.signal;
}

/** Only parse/shape failures and generic upstream hiccups are worth a second attempt. */
const isRetryable = (e) => e instanceof ApiError && e.code === 'UPSTREAM' && e.status === 502;

const supabase = supabaseConfig();
const authEnabled = Boolean(supabase.url && supabase.publishableKey);
if (!authEnabled) console.warn('Supabase is not configured: sign-in and saving recipes are disabled.');

const app = express();
app.disable('x-powered-by');

// Security headers (no inline scripts/styles are used by the frontend).
app.use((req, res, next) => {
  res.setHeader(
    'Content-Security-Policy',
    `default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; connect-src 'self'${authEnabled ? ` ${supabase.url}` : ''}; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

// Behind a reverse proxy, set TRUST_PROXY to the NUMBER OF PROXY HOPS in front of the app
// (e.g. 1) so rate limiting sees each client's real IP. Leave it unset when not proxied:
// trusting X-Forwarded-For blindly would let clients spoof their IP and dodge the limit.
if (process.env.TRUST_PROXY) {
  const v = process.env.TRUST_PROXY.trim();
  app.set('trust proxy', /^\d+$/.test(v) ? Number(v) : v);
}

// Note: JSON body parsers are attached per-route (after the rate limiter) so that
// requests over the limit are rejected before their body is read and parsed.
app.use(express.static(path.join(__dirname, 'public')));

const makeLimiter = (limit) => rateLimit({
  windowMs: 60_000,
  limit,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) =>
    res.status(429).json({ error: { code: 'RATE_LIMITED', message: '요청이 너무 잦아요. 잠시 후 다시 시도해 주세요.' } }),
});

function sendError(res, e, tag) {
  if (e instanceof ApiError) {
    if (e.code === 'CANCELLED') return; // client is gone
    return res.status(e.status).json({ error: { code: e.code, message: e.message } });
  }
  console.error(`[${tag}] unexpected error:`, e?.message);
  res.status(500).json({ error: { code: 'INTERNAL', message: '알 수 없는 오류가 발생했어요.' } });
}

app.post('/api/recognize', makeLimiter(20), express.json({ limit: '12mb' }), async (req, res) => {
  const v = validateImageDataUrl(req.body?.image);
  if (!v.ok) return res.status(400).json({ error: { code: 'BAD_IMAGE', message: v.reason } });

  const signal = clientAbortSignal(req, res);
  const messages = [{
    role: 'user',
    content: [
      { type: 'text', text: VISION_PROMPT },
      { type: 'image_url', image_url: { url: req.body.image } },
    ],
  }];

  try {
    let ingredients = null;
    for (let attempt = 0; attempt < VISION_MODES.length && ingredients === null; attempt++) {
      try {
        const text = await chatCompletion({
          model: VISION_MODEL, messages, signal, timeoutMs: RECOGNIZE_TIMEOUT_MS,
          params: { temperature: 0.1, ...VISION_MODES[attempt] },
        });
        ingredients = extractIngredients(text);
      } catch (e) {
        if (!isRetryable(e) || attempt === VISION_MODES.length - 1) throw e;
      }
    }
    if (ingredients === null) {
      throw new ApiError(502, 'PARSE', '결과를 해석하지 못했어요. 다시 시도하거나 재료를 직접 추가해 주세요.');
    }
    res.json({ ingredients });
  } catch (e) {
    sendError(res, e, 'recognize');
  }
});

/* ---------------- accounts (Supabase) ---------------- */
// The browser talks to Supabase directly with the publishable key (protected by RLS).
app.get('/api/config', (req, res) => {
  res.json(authEnabled
    ? { auth: true, supabaseUrl: supabase.url, supabasePublishableKey: supabase.publishableKey }
    : { auth: false });
});

app.get('/vendor/supabase.js', (req, res) => {
  res.sendFile(path.join(__dirname, 'node_modules', '@supabase', 'supabase-js', 'dist', 'umd', 'supabase.js'));
});

// Account deletion needs the secret key, so it goes through the server. The user is taken
// from the verified token only - never from the request body or URL.
app.delete('/api/me', makeLimiter(5), async (req, res) => {
  if (!authEnabled || !supabase.secretKey) {
    return res.status(503).json({ error: { code: 'CONFIG', message: '계정 기능이 설정되지 않았어요.' } });
  }
  const token = bearerToken(req);
  const unauthorized = () => res.status(401).json({ error: { code: 'UNAUTHORIZED', message: '다시 로그인해 주세요.' } });
  if (!token) return unauthorized();
  try {
    const user = await getUserFromToken(token);
    if (!user) return unauthorized();
    await deleteUserAccount(user.id); // profile and saved recipes cascade in the database
    res.status(204).end();
  } catch (e) {
    console.error('[delete-account] failed:', e?.status || e?.name || 'unknown');
    res.status(502).json({ error: { code: 'UPSTREAM', message: '계정을 삭제하지 못했어요. 잠시 후 다시 시도해 주세요.' } });
  }
});

/* ---------------- recipe generation (text) ---------------- */
app.post('/api/recipes', makeLimiter(10), express.json({ limit: '100kb' }), async (req, res) => {
  let body = req.body;
  // Signed in: also apply the profile's excluded ingredients (allergies) on the server.
  const token = bearerToken(req);
  if (token && body && typeof body === 'object') {
    const saved = await getExcludedIngredients(token);
    if (saved.length) {
      const asked = Array.isArray(body.options?.exclude) ? body.options.exclude : [];
      // Profile entries first so the 20-item cap never drops a saved allergy.
      body = { ...body, options: { ...body.options, exclude: [...new Set([...saved, ...asked])] } };
    }
  }
  const v = validateRecipeRequest(body);
  if (!v.ok) return res.status(400).json({ error: { code: 'BAD_REQUEST', message: v.message } });
  const input = v.value;

  const signal = clientAbortSignal(req, res);
  const messages = buildMessages(input);
  const deadline = Date.now() + RECIPES_DEADLINE_MS;

  try {
    let result = null;
    let removedByExclusion = 0;
    let lastError = null;
    for (let attempt = 0; attempt < RECIPE_MODES.length && !result; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining < 5_000) break;
      try {
        const text = await chatCompletion({
          model: TEXT_MODEL, messages, signal, timeoutMs: remaining, params: RECIPE_MODES[attempt],
        });
        const raw = extractRecipes(text);
        if (raw) {
          const processed = processRecipes(raw, input);
          removedByExclusion += processed.removedByExclusion;
          if (processed.recipes.length > 0) result = processed.recipes;
        }
      } catch (e) {
        lastError = e;
        if (!isRetryable(e)) throw e;
      }
    }
    if (!result) {
      if (lastError && !(lastError instanceof ApiError && lastError.code === 'PARSE')) throw lastError;
      if (removedByExclusion > 0) {
        throw new ApiError(502, 'NO_RESULT', '제외 조건에 맞는 레시피를 만들지 못했어요. 조건을 바꿔 다시 시도해 주세요.');
      }
      throw new ApiError(502, 'PARSE', '레시피를 만들지 못했어요. 잠시 후 다시 시도해 주세요.');
    }
    res.json({ recipes: result });
  } catch (e) {
    sendError(res, e, 'recipes');
  }
});

// JSON error for oversized / malformed bodies.
app.use((err, req, res, next) => {
  if (err?.type === 'entity.too.large') {
    const isImage = req.path.startsWith('/api/recognize');
    return res.status(413).json({
      error: { code: isImage ? 'BAD_IMAGE' : 'BAD_REQUEST', message: isImage ? '이미지가 너무 커요.' : '요청이 너무 커요.' },
    });
  }
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: { code: 'BAD_REQUEST', message: '잘못된 요청이에요.' } });
  }
  console.error('[server] error:', err?.message);
  res.status(500).json({ error: { code: 'INTERNAL', message: '알 수 없는 오류가 발생했어요.' } });
});

app.listen(PORT, HOST, () => {
  console.log(`Server running at http://${HOST}:${PORT}`);
  if (!['127.0.0.1', 'localhost', '::1'].includes(HOST)) {
    console.warn(
      'WARNING: the server is reachable from other machines but has NO authentication. ' +
      'Anyone who can reach it can spend your OpenRouter free-tier quota. ' +
      'Put it behind authentication/a firewall, or use HOST=127.0.0.1.'
    );
  }
});
