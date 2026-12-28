// Passcode lockout, shared by Joe's apps (Section 8, Dec 27, 2026). Same file in each repo: change them together.
// 5 different wrong passcodes in 15 minutes lock that device out of this app (15 min, then 1, 4, 16, 24 hours).
// Only the network that's guessing is locked, so a stranger can't lock Joe out. Repeating the same wrong passcode
// counts once. Stored in Supabase Builds (hub_sign_in_tries) as keyed fingerprints, never an address or a passcode.
// If Supabase can't be reached, it lets the normal passcode check decide.
const crypto = require('crypto');

const APP = 'glance';
const CLEAR_MS = 60e3;            // how long one server copy trusts "not locked" before asking again
const seen = new Map();           // who -> { until, at, row }

const env = (k) => String(process.env[k] || '').trim().replace(/^['"]|['"]$/g, '').trim();
const key = () => env('SUPABASE_SECRET_KEY') || env('SUPABASE_SERVICE_ROLE_KEY');
const mark = (v) => crypto.createHmac('sha256', key() || 'x').update(APP + '|' + v).digest('hex').slice(0, 24);

function who(req) {
  const h = req.headers || {};
  let ip = String(h['x-vercel-forwarded-for'] || h['x-real-ip'] || h['x-forwarded-for'] || 'none').split(',')[0].trim().toLowerCase();
  if (ip.includes(':') && !ip.includes('.')) {   // IPv6: one home gets a whole /64, so count it as one
    const [a, b = ''] = ip.split('::'), l = a ? a.split(':') : [], r = b ? b.split(':') : [];
    const full = ip.includes('::') ? [...l, ...Array(Math.max(0, 8 - l.length - r.length)).fill('0'), ...r] : l;
    ip = full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, '')).join(':');
  }
  return mark('ip|' + ip);
}

async function db(path, opts = {}) {
  const k = key(), headers = { apikey: k, 'Content-Type': 'application/json' };
  if (k.startsWith('eyJ')) headers.Authorization = 'Bearer ' + k;
  const r = await fetch(env('SUPABASE_URL').replace(/\/+$/, '') + '/rest/v1/' + path, { ...opts, headers, signal: AbortSignal.timeout(2500) });
  const t = await r.text();
  if (!r.ok) throw new Error('lockout ' + r.status);
  return t ? JSON.parse(t) : null;
}

// Seconds this device still has to wait, or 0. Call it before checking the passcode.
async function lockedFor(req) {
  const w = who(req), c = seen.get(w), now = Date.now();
  if (c && (c.until > now || now - c.at < CLEAR_MS)) return Math.max(0, Math.ceil((c.until - now) / 1000));
  try {
    const rows = await db(`hub_sign_in_tries?select=locked_until&app=eq.${APP}&who=eq.${w}`);
    const until = rows && rows[0] && rows[0].locked_until ? Date.parse(rows[0].locked_until) : 0;
    if (seen.size > 500) seen.clear();
    seen.set(w, { until, at: now, row: !!(rows && rows[0]) });
    return Math.max(0, Math.ceil((until - now) / 1000));
  } catch (e) { console.error(e.message); return 0; }
}

// Records a wrong passcode. Returns the seconds to wait if that locked the device, or 0. An empty one isn't a guess.
async function wrongTry(req, guess) {
  const g = String(guess || '').trim(); if (!g) return 0;
  const w = who(req);
  try {
    const s = Number(await db('rpc/hub_sign_in_wrong', { method: 'POST', body: JSON.stringify({ p_app: APP, p_who: w, p_guess: mark('try|' + g) }) })) || 0;
    seen.set(w, { until: s ? Date.now() + s * 1000 : 0, at: Date.now(), row: true });
    return s;
  } catch (e) { console.error(e.message); return 0; }
}

// The right passcode clears this device's count.
async function rightTry(req) {
  const w = who(req), c = seen.get(w);
  if (!c || !c.row) return;
  try { await db(`hub_sign_in_tries?app=eq.${APP}&who=eq.${w}`, { method: 'DELETE' }); seen.set(w, { until: 0, at: Date.now(), row: false }); }
  catch (e) { console.error(e.message); }
}

function waitText(s) {
  const m = Math.ceil(s / 60), h = Math.round(m / 60);
  return `Too many wrong tries. Try again in ${m < 60 ? `${m} minute${m === 1 ? '' : 's'}` : `${h} hour${h === 1 ? '' : 's'}`}.`;
}

module.exports = { lockedFor, wrongTry, rightTry, waitText };
