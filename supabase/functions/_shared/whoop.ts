// WHOOP: connect a client's account (OAuth), keep tokens fresh, and copy daily recovery,
// sleep and strain into public.whoop_days. Tokens never leave the private schema.
import { sql } from "./db.ts";

const API = "https://api.prod.whoop.com/developer";
const AUTH_URL = "https://api.prod.whoop.com/oauth/oauth2/auth";
const TOKEN_URL = "https://api.prod.whoop.com/oauth/oauth2/token";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "https://ktpztiyqyoalrwnqtqme.supabase.co";
export const WHOOP_REDIRECT = `${SUPABASE_URL}/functions/v1/whoop`;
const SCOPES = "offline read:recovery read:cycles read:sleep read:workout read:profile read:body_measurement";

const clientId = () => Deno.env.get("WHOOP_CLIENT_ID") ?? "";
const clientSecret = () => Deno.env.get("WHOOP_CLIENT_SECRET") ?? "";
export const whoopConfigured = () => !!(clientId() && clientSecret());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class WhoopError extends Error {
  constructor(msg: string, public status = 0, public reconnect = false) { super(msg); }
}

// ---------------------------------------------------------------------------- connecting
export async function whoopStartUrl(userId: string): Promise<string> {
  if (!whoopConfigured()) throw new Error("WHOOP isn't set up yet");
  // WHOOP wants an 8-character state.
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  const state = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => abc[b % abc.length]).join("");
  await sql`delete from private.whoop_states where created_at < now() - interval '1 hour' or user_id = ${userId}`;
  await sql`insert into private.whoop_states (state, user_id) values (${state}, ${userId})`;
  const q = new URLSearchParams({ response_type: "code", client_id: clientId(), redirect_uri: WHOOP_REDIRECT, scope: SCOPES, state });
  return `${AUTH_URL}?${q}`;
}

async function tokenRequest(fields: Record<string, string>) {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: clientId(), client_secret: clientSecret(), ...fields }),
  });
  const text = await res.text();
  let body: any = {};
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  if (!res.ok || !body.access_token) {
    const bad = res.status === 400 || res.status === 401;
    throw new WhoopError(`WHOOP token request failed (${res.status}): ${body.error ?? text.slice(0, 200)}`, res.status, bad);
  }
  return body as { access_token: string; refresh_token?: string; expires_in?: number; scope?: string };
}

// The OAuth return: swap the code for tokens, remember who this is, then pull the last 30 days.
export async function whoopFinishConnect(code: string, state: string): Promise<string> {
  const [s] = await sql`delete from private.whoop_states where state = ${state} and created_at > now() - interval '30 minutes'
                        returning user_id`;
  if (!s) throw new Error("expired or unknown state");
  const userId = s.user_id as string;
  const t = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: WHOOP_REDIRECT });
  const prof = await fetch(`${API}/v2/user/profile/basic`, { headers: { Authorization: `Bearer ${t.access_token}` } });
  if (!prof.ok) throw new Error(`WHOOP profile failed (${prof.status})`);
  const { user_id: whoopUser } = await prof.json();
  const expires = new Date(Date.now() + (t.expires_in ?? 3600) * 1000);
  await sql.begin(async (tx) => {
    // The same WHOOP account can only feed one BraticaFit account.
    await tx`delete from private.whoop_links where whoop_user_id = ${whoopUser} and user_id <> ${userId}`;
    await tx`insert into private.whoop_links (user_id, whoop_user_id, access_token, refresh_token, expires_at, scope)
             values (${userId}, ${whoopUser}, ${t.access_token}, ${t.refresh_token ?? null}, ${expires}, ${t.scope ?? SCOPES})
             on conflict (user_id) do update set whoop_user_id = excluded.whoop_user_id, access_token = excluded.access_token,
               refresh_token = excluded.refresh_token, expires_at = excluded.expires_at, scope = excluded.scope,
               connected_at = now(), sync_error = null, lock_at = null`;
  });
  try { await whoopSyncUser(userId, 30); } catch (e) { console.error("first whoop sync failed", (e as Error).message); }
  return userId;
}

export async function whoopDisconnect(userId: string) {
  try {
    const token = await accessToken(userId);
    await fetch(`${API}/v2/user/access`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } });
  } catch (e) { console.error("whoop revoke failed", (e as Error).message); }
  await sql`delete from private.whoop_links where user_id = ${userId}`;
  await sql`delete from public.whoop_days where user_id = ${userId}`;
}

// ---------------------------------------------------------------------------- tokens
// WHOOP refresh tokens are single-use, so only one refresh runs at a time per person.
async function accessToken(userId: string, force = false): Promise<string> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const [l] = await sql`select access_token, refresh_token, expires_at, lock_at from private.whoop_links where user_id = ${userId}`;
    if (!l) throw new WhoopError("not connected", 0, true);
    if (!force && new Date(l.expires_at).getTime() > Date.now() + 60_000) return l.access_token;
    if (!l.refresh_token) throw new WhoopError("no refresh token", 0, true);
    // Claim the refresh, unless someone else holds it or has just finished one.
    const [got] = await sql`update private.whoop_links set lock_at = now()
                            where user_id = ${userId} and (lock_at is null or lock_at < now() - interval '30 seconds')
                              and (${force} or expires_at <= now() + interval '60 seconds')
                            returning refresh_token`;
    if (!got) { await sleep(attempt ? 1500 : 300); force = false; continue; }   // wait, then reuse the new token
    try {
      const t = await tokenRequest({ grant_type: "refresh_token", refresh_token: got.refresh_token, scope: "offline" });
      const expires = new Date(Date.now() + (t.expires_in ?? 3600) * 1000);
      await sql`update private.whoop_links set access_token = ${t.access_token},
                  refresh_token = ${t.refresh_token ?? got.refresh_token}, expires_at = ${expires}, lock_at = null
                where user_id = ${userId}`;
      return t.access_token;
    } catch (e) {
      const err = e as WhoopError;
      await sql`update private.whoop_links set lock_at = null,
                  sync_error = ${err.reconnect ? "reconnect" : err.message.slice(0, 200)} where user_id = ${userId}`;
      throw e;
    }
  }
  throw new WhoopError("token refresh timed out");
}

async function whoopGet(userId: string, path: string, params: Record<string, string> = {}): Promise<any> {
  const url = `${API}${path}${Object.keys(params).length ? "?" + new URLSearchParams(params) : ""}`;
  for (let i = 0; i < 2; i++) {
    const token = await accessToken(userId, i === 1);
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (res.status === 401 && i === 0) continue;                 // expired early: refresh once and retry
    if (res.status === 429) { await sleep(2000); continue; }
    if (!res.ok) throw new WhoopError(`WHOOP ${path} failed (${res.status})`, res.status);
    return await res.json();
  }
  throw new WhoopError(`WHOOP ${path} failed`);
}

async function collection(userId: string, path: string, start: string): Promise<any[]> {
  const out: any[] = [];
  let next: string | undefined;
  for (let page = 0; page < 10; page++) {
    const r = await whoopGet(userId, path, { limit: "25", start, ...(next ? { nextToken: next } : {}) });
    out.push(...(r.records ?? []));
    next = r.next_token;
    if (!next) break;
  }
  return out;
}

// ---------------------------------------------------------------------------- syncing
// "-05:00" → minutes
function offsetMin(tz: string | undefined): number {
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec(tz ?? "");
  return m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
}
// A WHOOP cycle starts when you fall asleep; label it with the day you wake up into.
export function cycleDay(start: string, tz?: string): string {
  const local = new Date(new Date(start).getTime() + offsetMin(tz) * 60_000 + 12 * 3600_000);
  return local.toISOString().slice(0, 10);
}
const num = (v: unknown, d = 1) => (typeof v === "number" && isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);

export async function whoopSyncUser(userId: string, days = 3) {
  const start = new Date(Date.now() - (days + 1) * 86400_000).toISOString();
  const cycles = await collection(userId, "/v2/cycle", start);   // first call settles the token before the parallel ones
  const [recoveries, sleeps] = await Promise.all([
    collection(userId, "/v2/recovery", start),
    collection(userId, "/v2/activity/sleep", start),
  ]);

  type Row = Record<string, unknown> & { day: string; cycle_id: number; cstart: number };
  const byCycle = new Map<number, Row>();
  for (const c of cycles) {
    byCycle.set(c.id, {
      day: cycleDay(c.start, c.timezone_offset), cycle_id: c.id, cstart: new Date(c.start).getTime(),
      strain: c.score_state === "SCORED" ? num(c.score?.strain) : null,
    });
  }
  for (const r of recoveries) {
    const row = byCycle.get(r.cycle_id);
    if (!row || r.score_state !== "SCORED" || !r.score) continue;
    Object.assign(row, {
      recovery: num(r.score.recovery_score, 0), hrv: num(r.score.hrv_rmssd_milli), rhr: num(r.score.resting_heart_rate, 0),
      spo2: num(r.score.spo2_percentage), skin_temp: num(r.score.skin_temp_celsius, 2), calibrating: !!r.score.user_calibrating,
    });
  }
  for (const s of sleeps) {
    const row = byCycle.get(s.cycle_id);
    if (!row || s.nap || s.score_state !== "SCORED" || !s.score) continue;
    const st = s.score.stage_summary ?? {};
    const asleep = (st.total_light_sleep_time_milli ?? 0) + (st.total_slow_wave_sleep_time_milli ?? 0) + (st.total_rem_sleep_time_milli ?? 0);
    Object.assign(row, {
      sleep_hours: asleep ? num(asleep / 3_600_000, 2) : null,
      sleep_perf: num(s.score.sleep_performance_percentage, 0), sleep_eff: num(s.score.sleep_efficiency_percentage, 0),
    });
  }
  // One row per day: if two cycles land on the same day, keep the later one.
  const byDay = new Map<string, Row>();
  for (const r of byCycle.values()) if (!byDay.has(r.day) || byDay.get(r.day)!.cstart < r.cstart) byDay.set(r.day, r);

  const cols = ["recovery", "hrv", "rhr", "spo2", "skin_temp", "calibrating", "sleep_hours", "sleep_perf", "sleep_eff", "strain"];
  const rows = [...byDay.values()].map((r) => ({ user_id: userId, day: r.day, cycle_id: r.cycle_id, ...Object.fromEntries(cols.map((k) => [k, r[k] ?? null])) }));
  if (rows.length) {
    await sql`insert into public.whoop_days ${sql(rows as any, ["user_id", "day", "cycle_id", ...cols] as any)}
              on conflict (user_id, day) do update set
                cycle_id = excluded.cycle_id,
                recovery = coalesce(excluded.recovery, whoop_days.recovery), hrv = coalesce(excluded.hrv, whoop_days.hrv),
                rhr = coalesce(excluded.rhr, whoop_days.rhr), spo2 = coalesce(excluded.spo2, whoop_days.spo2),
                skin_temp = coalesce(excluded.skin_temp, whoop_days.skin_temp), calibrating = coalesce(excluded.calibrating, whoop_days.calibrating),
                sleep_hours = coalesce(excluded.sleep_hours, whoop_days.sleep_hours), sleep_perf = coalesce(excluded.sleep_perf, whoop_days.sleep_perf),
                sleep_eff = coalesce(excluded.sleep_eff, whoop_days.sleep_eff), strain = coalesce(excluded.strain, whoop_days.strain),
                updated_at = now()`;
  }
  await sql`update private.whoop_links set last_sync_at = now(), sync_error = null where user_id = ${userId}`;
  return { days: rows.length };
}

export async function whoopSyncAll() {
  if (!whoopConfigured()) return { skipped: "not configured" };
  const links = await sql`select user_id from private.whoop_links where coalesce(sync_error, '') <> 'reconnect'`;
  let ok = 0, failed = 0;
  for (const l of links) {
    try { await whoopSyncUser(l.user_id, 3); ok++; }
    catch (e) {
      failed++;
      console.error("whoop sync", l.user_id, (e as Error).message);
      if (!(e as WhoopError).reconnect) await sql`update private.whoop_links set sync_error = ${(e as Error).message.slice(0, 200)} where user_id = ${l.user_id}`;
    }
  }
  return { ok, failed };
}

// ---------------------------------------------------------------------------- webhooks
export async function whoopVerify(raw: string, timestamp: string | null, signature: string | null): Promise<boolean> {
  if (!timestamp || !signature || !clientSecret()) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(clientSecret()), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(timestamp + raw)));
  const expected = btoa(String.fromCharCode(...mac));
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

export async function whoopWebhook(payload: { user_id?: number; type?: string }) {
  if (!payload?.user_id || !/^(recovery|sleep|workout)\./.test(payload.type ?? "")) return;
  const [l] = await sql`select user_id from private.whoop_links where whoop_user_id = ${payload.user_id}`;
  if (l) await whoopSyncUser(l.user_id, 3);
}
