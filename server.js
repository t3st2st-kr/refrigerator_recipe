import express from 'express';
import rateLimit from 'express-rate-limit';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractIngredients, validateImageDataUrl } from './lib/ingredients.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load .env (Node built-in). Real environment variables take precedence.
try { process.loadEnvFile(path.join(__dirname, '.env')); } catch { /* .env optional if env is injected */ }

const API_KEY = process.env.OPENROUTER_API_KEY;
const BASE_URL = (process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
const VISION_MODEL = process.env.VISION_MODEL || 'nvidia/nemotron-3.5-super-vl:free';
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const UPSTREAM_TIMEOUT_MS = 60_000;

if (!API_KEY) {
  console.error('OPENROUTER_API_KEY is missing. Set it in .env (see .env.example).');
  process.exit(1);
}

const PROMPT = [
  '이 사진은 냉장고(또는 식재료)를 찍은 것입니다.',
  '사진에서 보이는 "식재료"만 찾아 한국어 일반 명칭으로 나열하세요.',
  '- 용기, 가전, 선반, 포장지 자체는 제외하고 안에 든 식재료/식품만 포함합니다.',
  '- 같은 재료는 한 번만 적습니다. 브랜드명은 쓰지 않습니다.',
  '- 반드시 아래 JSON 형식으로만 답하고, 다른 설명은 쓰지 마세요.',
  '{"ingredients": ["달걀", "우유", "양파"]}',
  '식재료가 하나도 보이지 않으면 {"ingredients": []} 로 답하세요.',
].join('\n');

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// The vision model is a reasoning model: with reasoning on, it can spend the whole token
// budget "thinking" and return empty content. Fast path = reasoning off (small budget);
// fallback path = reasoning on with a large budget.
const MODES = [
  { reasoning: { enabled: false }, max_tokens: 1000 },
  { max_tokens: 6000 },
];

async function callVision(imageDataUrl, mode) {
  let res;
  try {
    res = await fetch(`${BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: VISION_MODEL,
        ...mode,
        temperature: 0.1,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: PROMPT },
              { type: 'image_url', image_url: { url: imageDataUrl } },
            ],
          },
        ],
      }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
      throw new ApiError(504, 'UPSTREAM', '분석 시간이 너무 오래 걸려요. 다시 시도해 주세요.');
    }
    throw new ApiError(502, 'UPSTREAM', '인식 서비스에 연결할 수 없어요.');
  }

  if (res.status === 429) throw new ApiError(429, 'RATE_LIMITED', '요청이 많아요. 잠시 후 다시 시도해 주세요.');
  if (res.status === 401 || res.status === 403) {
    console.error('[openrouter] auth error', res.status); // never log the key
    throw new ApiError(500, 'CONFIG', '서버 설정 오류가 있어요. 관리자에게 문의해 주세요.');
  }
  if (!res.ok) {
    console.error('[openrouter] upstream status', res.status);
    throw new ApiError(502, 'UPSTREAM', '인식 서비스에 문제가 있어요. 잠시 후 다시 시도해 주세요.');
  }

  let data;
  try { data = await res.json(); } catch { throw new ApiError(502, 'UPSTREAM', '인식 서비스 응답을 읽을 수 없어요.'); }
  return data?.choices?.[0]?.message?.content ?? '';
}

const app = express();
app.disable('x-powered-by');

// Security headers (no inline scripts/styles are used by the frontend).
app.use((req, res, next) => {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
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

// Note: the JSON body parser is attached per-route (after the rate limiter) so that
// requests over the limit are rejected before up to 12MB of body is read and parsed.
app.use(express.static(path.join(__dirname, 'public')));

const limiter = rateLimit({
  windowMs: 60_000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) =>
    res.status(429).json({ error: { code: 'RATE_LIMITED', message: '요청이 너무 잦아요. 잠시 후 다시 시도해 주세요.' } }),
});

app.post('/api/recognize', limiter, express.json({ limit: '12mb' }), async (req, res) => {
  const v = validateImageDataUrl(req.body?.image);
  if (!v.ok) return res.status(400).json({ error: { code: 'BAD_IMAGE', message: v.reason } });

  try {
    let ingredients = null;
    for (let attempt = 0; attempt < MODES.length && ingredients === null; attempt++) {
      try {
        const text = await callVision(req.body.image, MODES[attempt]);
        ingredients = extractIngredients(text);
      } catch (e) {
        // Rate limit / auth / timeout won't be fixed by retrying with another mode.
        const retryable = e instanceof ApiError && e.code === 'UPSTREAM' && e.status === 502 && attempt < MODES.length - 1;
        if (!retryable) throw e;
      }
    }
    if (ingredients === null) {
      throw new ApiError(502, 'PARSE', '결과를 해석하지 못했어요. 다시 시도하거나 재료를 직접 추가해 주세요.');
    }
    res.json({ ingredients });
  } catch (e) {
    if (e instanceof ApiError) return res.status(e.status).json({ error: { code: e.code, message: e.message } });
    console.error('[recognize] unexpected error:', e?.message);
    res.status(500).json({ error: { code: 'INTERNAL', message: '알 수 없는 오류가 발생했어요.' } });
  }
});

// JSON error for oversized / malformed bodies.
app.use((err, req, res, next) => {
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: { code: 'BAD_IMAGE', message: '이미지가 너무 커요.' } });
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
