// Glance — Add / Change by words (glance-9).
//
// Joe types or dictates ("pickleball thursday 6 to 8", "move gym to 7 tomorrow", "cancel friday's workout").
// Two steps, so nothing touches the calendar until he taps the button on the preview:
//
//   POST /api/assist { mode:'parse', text, focus:'YYYY-MM-DD'|null }
//     Gemini (free tier) reads the words against the next ~10 weeks of the calendar and proposes changes.
//     If Gemini isn't set up, is over its free limit or is down, the built-in reader (_lib/basic-parse.js) does it.
//     200 { actions:[...], question, summary, engine:'gemini'|'basic', note }        nothing is written
//   POST /api/assist { mode:'apply', actions:[...] }
//     Writes the previewed changes to Google Calendar.
//     200 { results:[{ ok, op, title, error }] }
//
// Headers: x-glance-key (passcode), x-glance-version (must match, so an old open page can't write).
// Action: { op:'add'|'change'|'delete', id (change/delete), title, start, end, all_day, location, notes,
//           repeat (add only, an RRULE), before:{title,start,end,all_day} (change/delete), clashes:[...] }
//   Times are local wall time in TZ: 'YYYY-MM-DDTHH:MM', or 'YYYY-MM-DD' for all-day (end is the day after).
// Repeating events: only one occurrence is ever changed or deleted, never the whole series.
//
// Needs the calendar shared with the service account as "Make changes to events".
// GLANCE_GEMINI_KEY (free, from Google AI Studio) turns on the smart reader; without it the basic one is used.
const G = require('./_lib/glance');
const Basic = require('./_lib/basic-parse');

const MODEL = process.env.GLANCE_AI_MODEL || 'gemini-flash-lite-latest';
const WDL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MOS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const RX_DT = /^\d{4}-\d\d-\d\dT\d\d:\d\d$/, RX_D = /^\d{4}-\d\d-\d\d$/;
const RX_RULE = /^RRULE:[A-Z0-9=;,:+-]{4,200}$/;

function send(res, code, j) { res.status(code).json(j); }
function body(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  try { return JSON.parse(req.body || '{}'); } catch (e) { return {}; }
}
function clip(s, n) { return String(s == null ? '' : s).trim().slice(0, n); }

// local wall string <-> instant
function toMs(wall, allDay) {
  if (allDay) return G.dayStartUTC(wall.slice(0, 10)).getTime();
  return G.localInstant(wall.slice(0, 10), +wall.slice(11, 13), +wall.slice(14, 16)).getTime();
}
function toWall(ms) { return G.wall(new Date(ms).toISOString()); }
function label(wallStr, allDay) {
  const d = new Date(wallStr.slice(0, 10) + 'T12:00:00Z');
  const day = WDL[d.getUTCDay()].slice(0, 3) + ' ' + MOS[d.getUTCMonth()] + ' ' + d.getUTCDate();
  if (allDay) return day;
  let h = +wallStr.slice(11, 13); const m = wallStr.slice(14, 16);
  const ap = h < 12 ? 'AM' : 'PM'; h = h % 12 || 12;
  return day + ' ' + h + ':' + m + ' ' + ap;
}
// Google event -> app shape with local wall times
function shape(e) {
  return {
    id: e.id, title: e.title, allDay: e.allDay, repeats: e.repeats, location: e.location,
    start: e.allDay ? e.start : toWall(e.start), end: e.allDay ? e.end : toWall(e.end),
    s: e.allDay ? toMs(e.start, true) : Date.parse(e.start), e: e.allDay ? toMs(e.end, true) : Date.parse(e.end)
  };
}

/* ---------- Gemini (free tier) ---------- */
const S_STR = (d) => ({ type: 'STRING', description: d });
const SCHEMA = {
  type: 'OBJECT',
  properties: {
    actions: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          op: S_STR('One of: add, change, delete.'),
          ref: S_STR('For change/delete: the event ref from the list, like e12.'),
          title: S_STR('Event title.'),
          start: S_STR('Local time YYYY-MM-DDTHH:MM, or YYYY-MM-DD for all-day.'),
          end: S_STR('Local time YYYY-MM-DDTHH:MM, or YYYY-MM-DD (the day AFTER the last day) for all-day.'),
          all_day: { type: 'BOOLEAN' },
          location: S_STR('Place, if he said one.'),
          notes: S_STR('Extra details, if any.'),
          repeat: S_STR('Add only, when he says it repeats: an RRULE like RRULE:FREQ=WEEKLY;BYDAY=MO.')
        },
        required: ['op']
      }
    },
    question: S_STR('Only if you truly can\'t tell what he means. One short question. Otherwise empty.'),
    summary: S_STR('One short line of what you\'re proposing, in plain words.')
  },
  required: ['actions', 'summary']
};
let modelInUse = null; // found once per warm function if the default name isn't served

async function gemini(key, model, system, text) {
  const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', {
    method: 'POST',
    headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text }] }],
      generationConfig: { temperature: 0.1, responseMimeType: 'application/json', responseSchema: SCHEMA }
    })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error((j.error && j.error.message) || ('Gemini error ' + r.status)); e.status = r.status; e.reason = j.error && j.error.status; throw e; }
  const part = (((j.candidates || [])[0] || {}).content || {}).parts || [];
  const raw = part.map((x) => x.text || '').join('');
  try { return JSON.parse(raw); } catch (e) { throw Object.assign(new Error('Gemini sent back something unreadable.'), { status: 502 }); }
}
// If the model name isn't served (404), pick a free Flash-Lite / Flash model from the list once.
async function pickModel(key) {
  const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers: { 'x-goog-api-key': key } });
  const j = await r.json().catch(() => ({}));
  const ok = (j.models || []).filter((m) => (m.supportedGenerationMethods || []).indexOf('generateContent') > -1 &&
    /flash/.test(m.name) && !/image|tts|audio|live|exp|preview|thinking/.test(m.name)).map((m) => m.name.replace(/^models\//, ''));
  return ok.find((n) => /lite/.test(n)) || ok[0] || null;
}
async function askAI(key, system, text) {
  const first = modelInUse || MODEL;
  try { return await gemini(key, first, system, text); } catch (e) {
    if (e.status !== 404) throw e;
    const alt = await pickModel(key);
    if (!alt || alt === first) throw e;
    modelInUse = alt;
    return gemini(key, alt, system, text);
  }
}
function aiTrouble(e) {
  if (e.status === 429) return 'Gemini\'s free limit is used up for now, so this was read without AI.';
  if (e.status === 400 || e.status === 401 || e.status === 403) return 'Gemini didn\'t accept GLANCE_GEMINI_KEY, so this was read without AI.';
  return 'Gemini didn\'t answer, so this was read without AI.';
}

function prompt(ctx) {
  const types = ctx.types.filter((t) => t.show !== 'hide').map((t) =>
    '- ' + t.name + ': title contains ' + (t.words || []).map((w) => '"' + w + '"').join(' or ') + (t.show === 'note' ? ' (day note, no time)' : '')).join('\n');
  return [
    'You turn what Joe says into changes to his Google Calendar. Reply with JSON only. He often dictates, so expect run-on speech and dictation mistakes.',
    'Now: ' + ctx.nowLabel + ' (' + G.TZ + '). Today is ' + ctx.today + '.' + (ctx.focus ? ' He is looking at ' + label(ctx.focus, true) + ' (' + ctx.focus + ') in the app; if he doesn\'t name a day, he means that day.' : ''),
    '',
    'Rules:',
    '- add = a new event. change = move/rename/edit an existing event (use its ref). delete = remove an existing event (use its ref).',
    '- Days without a date mean the next one coming (on ' + WDL[new Date(ctx.today + 'T12:00:00Z').getUTCDay()] + ', "Friday" means the coming Friday). "Tonight" is today.',
    '- Times without am/pm: pick the sensible one (gym 6 → 6 AM only if he says morning, else PM for most plans; work shifts as he says).',
    '- No end time: 1 hour, unless the kind of thing obviously runs longer (a work shift he gives hours for, a game night).',
    '- On a change, keep the event\'s length unless he gives a new end. Only send the fields that change, plus start AND end if the time moves.',
    '- Titles: short, Title Case. Put the place in location, not the title. If the event is one of his kinds below, the title must contain one of that kind\'s words so the app colors it right (e.g. "Pickleball", "Gym").',
    '- Only use refs from the list. Match loosely ("gym" matches "Planet Fitness Workout"). If several events match and he didn\'t say which, ask.',
    '- Events marked (repeats) are one occurrence of a repeating series. You can only change or delete that one occurrence. If he wants the whole series changed, say so in question and tell him to do it in Google Calendar.',
    '- Several things in one message = several actions.',
    '- If it isn\'t about his calendar or you can\'t tell, return no actions and a short question.',
    '',
    'His kinds of events (Glance colors by title words):',
    types || '(none)',
    '',
    'His calendar (ref | when | title):',
    ctx.list || '(nothing coming up)'
  ].join('\n');
}

/* ---------- Turn the reader's answer into checked previews ---------- */
function plusHour(wallStr) { return toWall(toMs(wallStr) + 3600000); }
function buildActions(out, events, types) {
  const byRef = {}; events.forEach((e, i) => { byRef['e' + (i + 1)] = e; });
  const actions = [], problems = [];
  for (const a of (Array.isArray(out.actions) ? out.actions : []).slice(0, 8)) {
    const op = a.op;
    if (op === 'delete' || op === 'change') {
      const ev = byRef[String(a.ref || '').trim()];
      if (!ev) { problems.push('Couldn\'t find which event to ' + (op === 'delete' ? 'delete' : 'change') + '.'); continue; }
      const before = { title: ev.title, start: ev.start, end: ev.end, all_day: ev.allDay };
      if (op === 'delete') { actions.push({ op, id: ev.id, title: ev.title, start: ev.start, end: ev.end, all_day: ev.allDay, repeats: ev.repeats, before }); continue; }
      const allDay = typeof a.all_day === 'boolean' ? a.all_day : ev.allDay;
      let start = a.start || ev.start, end = a.end;
      if (allDay) { start = start.slice(0, 10); if (!end) end = a.start ? G.addDays(start, 1) : ev.end; end = end.slice(0, 10); }
      else {
        if (RX_D.test(start)) start += 'T' + (ev.allDay ? '09:00' : ev.start.slice(11, 16));
        if (!end) end = a.start && !ev.allDay ? toWall(toMs(start) + (ev.e - ev.s)) : (ev.allDay ? plusHour(start) : ev.end);
      }
      const act = { op, id: ev.id, title: clip(a.title || ev.title, 200), start, end, all_day: allDay, repeats: ev.repeats, before };
      if (a.location != null) act.location = clip(a.location, 300);
      if (a.notes != null) act.notes = clip(a.notes, 2000);
      actions.push(act);
    } else if (op === 'add') {
      const allDay = !!a.all_day || RX_D.test(a.start || '');
      let start = String(a.start || ''), end = String(a.end || '');
      if (allDay) { start = start.slice(0, 10); end = RX_D.test(end.slice(0, 10)) && end.slice(0, 10) > start ? end.slice(0, 10) : G.addDays(start, 1); }
      else if (!end) end = RX_DT.test(start) ? plusHour(start) : '';
      const act = { op, title: clip(a.title, 200) || 'New Event', start, end, all_day: allDay };
      if (a.location) act.location = clip(a.location, 300);
      if (a.notes) act.notes = clip(a.notes, 2000);
      if (a.repeat && RX_RULE.test(a.repeat)) act.repeat = a.repeat;
      actions.push(act);
    }
  }
  // Check every time, and fix a backwards end (an overnight shift "7pm to 7am")
  const ok = [];
  for (const a of actions) {
    const rx = a.all_day ? RX_D : RX_DT;
    if (!rx.test(a.start) || !rx.test(a.end)) { problems.push('Couldn\'t work out the time for "' + a.title + '".'); continue; }
    if (!a.all_day && toMs(a.end) <= toMs(a.start)) a.end = toWall(toMs(a.end) + 864e5);
    if (a.all_day && a.end <= a.start) a.end = G.addDays(a.start, 1);
    ok.push(a);
  }
  // What each add/change would overlap (timed events only, not day notes, not itself)
  for (const a of ok) {
    if (a.op === 'delete' || a.all_day) continue;
    const s = toMs(a.start), e = toMs(a.end);
    a.clashes = events.filter((x) => {
      if (x.id === a.id || x.allDay) return false;
      const t = G.typeOf(types, x.title);
      if (t && (t.show === 'note' || t.show === 'hide')) return false;
      return x.s < e && x.e > s;
    }).slice(0, 4).map((x) => ({ title: x.title, start: x.start, end: x.end }));
  }
  return { actions: ok, problems };
}

/* ---------- Google writes ---------- */
function splitId(id, cals) {
  const i = String(id || '').lastIndexOf(':');
  if (i < 1) return null;
  const cal = id.slice(0, i), ev = id.slice(i + 1);
  return cals.indexOf(cal) > -1 && /^[A-Za-z0-9_-]+$/.test(ev) ? { cal, ev } : null;
}
function when(wallStr, allDay) {
  return allDay ? { date: wallStr.slice(0, 10) } : { dateTime: wallStr + ':00', timeZone: G.TZ };
}
async function gcal(token, method, path, payload) {
  const r = await fetch('https://www.googleapis.com/calendar/v3/calendars/' + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: payload ? JSON.stringify(payload) : undefined
  });
  if (r.status === 204) return {};
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error((j.error && j.error.message) || ('Google error ' + r.status)); e.status = r.status; throw e; }
  return j;
}
function writeError(e, acct) {
  if (e.status === 403 || e.status === 401) return 'Google won\'t let Glance change your calendar yet. In Google Calendar → Settings → your calendar → Shared With Specific People, set ' + acct.client_email + ' to "Make changes to events".';
  if (e.status === 404 || e.status === 410) return 'That event isn\'t on the calendar anymore. Pull down to refresh.';
  return e.message;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return send(res, 405, { error: 'post_only' });
  const pass = process.env.GLANCE_PASSCODE, acct = G.loadAccount(), cals = G.calendarIds();
  if (!pass) return send(res, 503, { error: 'not_configured', message: 'GLANCE_PASSCODE is missing in Vercel.' });
  if (!G.safeEqual(req.headers['x-glance-key'], pass)) return send(res, 401, { error: 'bad_passcode' });
  if (req.headers['x-glance-version'] !== G.VERSION) return send(res, 409, { error: 'old_version', message: 'Glance updated. Reload to use Add.' });
  if (!acct || !cals.length) return send(res, 503, { error: 'not_configured', message: 'Google isn\'t set up in Vercel.' });

  const b = body(req);
  let types = G.DEFAULT_TYPES;
  try { const st = await G.readSettings(); if (st && Array.isArray(st.types)) types = st.types; } catch (e) { /* defaults are fine */ }

  if (b.mode === 'parse') {
    const key = process.env.GLANCE_GEMINI_KEY;
    const text = clip(b.text, 1000);
    if (!text) return send(res, 400, { error: 'empty' });
    const nowMs = Date.now(), nowW = toWall(nowMs), today = nowW.slice(0, 10);
    const focus = RX_D.test(b.focus || '') ? b.focus : null;
    let events;
    try {
      const token = await G.getToken(acct);
      const from = G.dayStartUTC(G.addDays(today, -3)).toISOString(), to = G.dayStartUTC(G.addDays(today, 75)).toISOString();
      const lists = await Promise.all(cals.map((c) => G.listEvents(token, c, from, to)));
      events = lists.flat().map(shape).sort((x, y) => x.s - y.s).slice(0, 450);
    } catch (e) { return send(res, 502, { error: 'google', message: G.googleError(e, acct) }); }
    const list = events.map((e, i) => {
      const w = e.allDay ? label(e.start, true) + ' all day' + (G.addDays(e.start, 1) < e.end ? ' to ' + label(G.addDays(e.end, -1), true) : '')
        : label(e.start) + ' – ' + (e.end.slice(0, 10) === e.start.slice(0, 10) ? label(e.end).split(' ').slice(3).join(' ') : label(e.end));
      return 'e' + (i + 1) + ' | ' + w + ' | ' + e.title + (e.location ? ' @ ' + e.location.split(',')[0] : '') + (e.repeats ? ' (repeats)' : '');
    }).join('\n');
    let out, engine = 'gemini', note = '';
    if (key) {
      try { out = await askAI(key, prompt({ types, today, focus, list, nowLabel: label(nowW) }), text); }
      catch (e) { note = aiTrouble(e); console.error('gemini', e.status, e.message); }
    } else note = 'Read without AI (GLANCE_GEMINI_KEY isn\'t set up).';
    if (!out) { engine = 'basic'; out = Basic.parse(text, { types, today, focus, events, nowMs }); }
    const built = buildActions(out, events, types);
    return send(res, 200, {
      engine, note,
      actions: built.actions,
      question: clip(out.question, 300) || (built.actions.length ? '' : (built.problems[0] || 'I couldn\'t tell what to change. Try saying it another way.')),
      problems: built.problems,
      summary: clip(out.summary, 200)
    });
  }

  if (b.mode === 'apply') {
    const list = Array.isArray(b.actions) ? b.actions.slice(0, 8) : [];
    if (!list.length) return send(res, 400, { error: 'empty' });
    let token;
    try { token = await G.getToken(acct, G.WRITE); } catch (e) { return send(res, 502, { error: 'google', message: e.message }); }
    const results = [];
    for (const a of list) {
      const title = clip(a.title, 200) || 'New Event';
      try {
        if (a.op === 'add' || a.op === 'change') {
          const rx = a.all_day ? RX_D : RX_DT;
          if (!rx.test(a.start || '') || !rx.test(a.end || '')) throw Object.assign(new Error('Bad time on "' + title + '".'), { status: 400 });
          const ev = { summary: title, start: when(a.start, a.all_day), end: when(a.end, a.all_day) };
          if (a.location != null) ev.location = clip(a.location, 300);
          if (a.notes != null) ev.description = clip(a.notes, 2000);
          if (a.op === 'add') {
            if (a.repeat && RX_RULE.test(a.repeat)) ev.recurrence = [a.repeat];
            await gcal(token, 'POST', encodeURIComponent(cals[0]) + '/events', ev);
          } else {
            const p = splitId(a.id, cals); if (!p) throw Object.assign(new Error('Unknown event.'), { status: 400 });
            await gcal(token, 'PATCH', encodeURIComponent(p.cal) + '/events/' + p.ev, ev);
          }
        } else if (a.op === 'delete') {
          const p = splitId(a.id, cals); if (!p) throw Object.assign(new Error('Unknown event.'), { status: 400 });
          await gcal(token, 'DELETE', encodeURIComponent(p.cal) + '/events/' + p.ev);
        } else throw Object.assign(new Error('Unknown change.'), { status: 400 });
        results.push({ ok: true, op: a.op, title });
      } catch (e) {
        results.push({ ok: false, op: a.op, title, error: e.status === 400 ? e.message : writeError(e, acct) });
        if (e.status === 403 || e.status === 401) break; // the rest would fail the same way
      }
    }
    return send(res, 200, { results });
  }

  send(res, 400, { error: 'bad_mode' });
};
