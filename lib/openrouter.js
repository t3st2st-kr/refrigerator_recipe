// Thin OpenRouter chat-completions client shared by the vision and text endpoints.
// The API key is read from the environment at call time and never logged.

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * Call chat completions and return the assistant text ('' if the model returned none).
 * @param {object} o
 * @param {string} o.model
 * @param {Array}  o.messages
 * @param {object} [o.params]    extra body params (max_tokens, reasoning, temperature…)
 * @param {number} [o.timeoutMs]
 * @param {AbortSignal} [o.signal] aborts the upstream call (e.g. the client went away)
 */
export async function chatCompletion({ model, messages, params = {}, timeoutMs = 60_000, signal }) {
  const key = process.env.OPENROUTER_API_KEY;
  const base = (process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
  if (!key) throw new ApiError(500, 'CONFIG', '서버 설정 오류가 있어요. 관리자에게 문의해 주세요.');

  const signals = [AbortSignal.timeout(timeoutMs)];
  if (signal) signals.push(signal);

  let res;
  try {
    res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages, ...params }),
      signal: AbortSignal.any(signals),
    });
  } catch (e) {
    if (signal?.aborted) throw new ApiError(499, 'CANCELLED', '요청이 취소되었어요.');
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
      throw new ApiError(504, 'UPSTREAM', '응답 시간이 너무 오래 걸려요. 다시 시도해 주세요.');
    }
    console.error('[openrouter] fetch failed:', e?.cause?.code || e?.name || 'unknown');
    throw new ApiError(502, 'UPSTREAM', 'AI 서비스에 연결할 수 없어요.');
  }

  if (res.status === 429) throw new ApiError(429, 'RATE_LIMITED', '요청이 많아요. 잠시 후 다시 시도해 주세요.');
  if (res.status === 401 || res.status === 403) {
    console.error('[openrouter] auth error', res.status); // never log the key
    throw new ApiError(500, 'CONFIG', '서버 설정 오류가 있어요. 관리자에게 문의해 주세요.');
  }
  if (!res.ok) {
    console.error('[openrouter] upstream status', res.status);
    throw new ApiError(502, 'UPSTREAM', 'AI 서비스에 문제가 있어요. 잠시 후 다시 시도해 주세요.');
  }

  let data;
  try {
    data = await res.json();
  } catch {
    throw new ApiError(502, 'UPSTREAM', 'AI 서비스 응답을 읽을 수 없어요.');
  }

  // OpenRouter can answer HTTP 200 with an error body (provider error, rate limit…).
  if (data?.error) {
    const code = Number(data.error.code);
    console.error('[openrouter] error body, code', Number.isFinite(code) ? code : 'n/a');
    if (code === 429) throw new ApiError(429, 'RATE_LIMITED', '요청이 많아요. 잠시 후 다시 시도해 주세요.');
    throw new ApiError(502, 'UPSTREAM', 'AI 서비스에 문제가 있어요. 잠시 후 다시 시도해 주세요.');
  }
  return data?.choices?.[0]?.message?.content ?? '';
}
