// Server-side Supabase helpers. The secret (service role) key is used ONLY to delete an
// account, after the caller's own JWT has been verified. Everything else runs with the
// user's token, so row level security applies.
import { createClient } from '@supabase/supabase-js';

const noSession = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false };

export function supabaseConfig() {
  const url = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY || '';
  const secretKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  // Never hand a secret key to the browser, even if it was pasted into the wrong variable.
  const publishableIsSafe = publishableKey && !publishableKey.startsWith('sb_secret_') && publishableKey !== secretKey;
  return { url, publishableKey: publishableIsSafe ? publishableKey : '', secretKey };
}

export const bearerToken = (req) => /^Bearer ([A-Za-z0-9._-]{20,4000})$/.exec(req.get('authorization') || '')?.[1] ?? null;

/** Returns the user for a valid access token, otherwise null. Throws if Supabase is unreachable. */
export async function getUserFromToken(token) {
  const { url, publishableKey } = supabaseConfig();
  const client = createClient(url, publishableKey, { auth: noSession });
  const { data, error } = await client.auth.getUser(token);
  if (error) {
    if (error.status && error.status < 500) return null;
    throw error;
  }
  return data.user ?? null;
}

export async function deleteUserAccount(userId) {
  const { url, secretKey } = supabaseConfig();
  const admin = createClient(url, secretKey, { auth: noSession });
  const { error } = await admin.auth.admin.deleteUser(userId);
  if (error) throw error;
}

/** The signed-in user's excluded ingredients (RLS-scoped). Best effort: [] on any failure. */
export async function getExcludedIngredients(token) {
  const { url, publishableKey } = supabaseConfig();
  if (!url || !publishableKey) return [];
  try {
    const client = createClient(url, publishableKey, {
      auth: noSession,
      global: { headers: { Authorization: `Bearer ${token}` } },
    });
    const { data, error } = await client.from('profiles').select('excluded_ingredients').maybeSingle()
      .abortSignal(AbortSignal.timeout(5_000));
    return error ? [] : data?.excluded_ingredients ?? [];
  } catch {
    return [];
  }
}
