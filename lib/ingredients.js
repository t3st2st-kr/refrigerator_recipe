// Helpers for parsing/normalizing the vision model's ingredient output.

const MAX_NAME_LEN = 30;
const MAX_ITEMS = 50;

/** Normalize a list of names: trim, collapse spaces, drop empty, dedupe (case/space-insensitive). */
export function normalizeIngredients(list) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    if (typeof raw !== 'string') continue;
    const name = raw.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LEN);
    if (!name) continue;
    const key = name.toLowerCase().replace(/\s/g, '');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
    if (out.length >= MAX_ITEMS) break;
  }
  return out;
}

/** Pull the ingredient array out of messy model text. Returns null if nothing parseable. */
export function extractIngredients(text) {
  if (typeof text !== 'string') return null;
  let t = text.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/```(?:json)?/gi, '');

  const candidates = [];
  const objStart = t.indexOf('{');
  const objEnd = t.lastIndexOf('}');
  if (objStart !== -1 && objEnd > objStart) candidates.push(t.slice(objStart, objEnd + 1));
  const arrStart = t.indexOf('[');
  const arrEnd = t.lastIndexOf(']');
  if (arrStart !== -1 && arrEnd > arrStart) candidates.push(t.slice(arrStart, arrEnd + 1));

  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c);
      const list = Array.isArray(parsed) ? parsed : parsed?.ingredients;
      if (Array.isArray(list)) {
        return normalizeIngredients(
          list.map((x) => (typeof x === 'string' ? x : x && typeof x.name === 'string' ? x.name : null))
        );
      }
    } catch {
      /* try next candidate */
    }
  }
  return null;
}

const MAGIC = {
  jpeg: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  png: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
  webp: (b) => b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP',
};

/** Validate a data URL image. Returns {ok:true} or {ok:false,reason}. */
export function validateImageDataUrl(dataUrl, maxBytes = 10 * 1024 * 1024) {
  if (typeof dataUrl !== 'string') return { ok: false, reason: '이미지가 없습니다.' };
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=\r\n]+)$/.exec(dataUrl);
  if (!m) return { ok: false, reason: 'JPG, PNG, WEBP 이미지만 지원해요.' };
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length < 12) return { ok: false, reason: '이미지 데이터가 올바르지 않아요.' };
  if (buf.length > maxBytes) return { ok: false, reason: '이미지가 너무 커요 (최대 10MB).' };
  if (!MAGIC[m[1]](buf)) return { ok: false, reason: '이미지 파일이 손상되었거나 형식이 달라요.' };
  return { ok: true };
}
