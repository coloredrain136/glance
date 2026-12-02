// Glance — the no-AI reader for Add / Change (glance-9).
// Used when Gemini isn't set up, is over its free limit, or is down. Handles one thing per message:
//   add     "gym tomorrow 6pm", "pickleball thursday 6 to 8 at the fenton club", "dentist nov 24 at 9:30 for an hour"
//   change  "move gym to 7am friday", "push pickleball back an hour", "rename gym to leg day"
//   delete  "cancel friday's workout", "delete pickleball thursday"
// Returns the same shape the AI does: { actions:[{op, ref, title, start, end, all_day, location}], question, summary }
// with refs into the event list ("e1" = events[0]), so api/assist.js checks both the same way.
const G = require('./glance');

const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const DAY_RX = /\b(?:next\s+week\s+|this\s+|next\s+|on\s+)?(sun|mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?)(?:day)?(?:'s|s)?\b/;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MON_RX = /\b(?:on\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/;
const SMALL = { a: 1, an: 1, the: 1, of: 1, and: 1, or: 1, to: 1, in: 1, on: 1, at: 1, for: 1, with: 1 };
const STOP = new Set(('a an the my of and or to in on at for with from by is it this that next week day today tonight tomorrow ' +
  'move moved reschedule push pushed change shift delete cancel remove drop rename put add schedule please can you could ' +
  'i im i\'m have got event events calendar back later earlier forward hour hours min mins minutes am pm').split(' '));
const PM_HINT = /\b(tonight|evening|night|after work|dinner|supper|drinks|movie|party|hang|date)\b/;
const AM_HINT = /\b(morning|breakfast|coffee|before work)\b/;

const pad = (n) => String(n).padStart(2, '0');
const dow = (d) => new Date(d + 'T12:00:00Z').getUTCDay();
function titleCase(s, types) {
  const fixed = {};
  (types || []).forEach((t) => (t.words || []).forEach((w) => { fixed[String(w).toLowerCase()] = w; }));
  return s.split(/\s+/).filter(Boolean).map((w, i) => {
    const l = w.toLowerCase();
    if (fixed[l]) return fixed[l];
    if (i && SMALL[l]) return l;
    return w.charAt(0).toUpperCase() + w.slice(1);
  }).join(' ');
}

// First date in the text. Returns { date, rest } with the date words cut out, or { date:null, rest }.
function takeDate(text, today) {
  let m;
  const cut = (mm) => (text.slice(0, mm.index) + ' ' + text.slice(mm.index + mm[0].length)).replace(/\s+/g, ' ').trim();
  if ((m = /\bday after tomorrow\b/.exec(text))) return { date: G.addDays(today, 2), rest: cut(m) };
  if ((m = /\b(?:tomorrow|tmrw|tmr)(?:'s)?\b/.exec(text))) return { date: G.addDays(today, 1), rest: cut(m) };
  if ((m = /\b(?:today|tonight|this (?:morning|afternoon|evening))(?:'s)?\b/.exec(text))) {
    const keep = /tonight|evening/.test(m[0]) ? ' tonight' : /morning/.test(m[0]) ? ' morning' : '';
    return { date: today, rest: cut(m) + keep };
  }
  if ((m = /\bin (\d{1,2}|a|one|two|three) (day|week)s?\b/.exec(text))) {
    const n = { a: 1, one: 1, two: 2, three: 3 }[m[1]] || +m[1];
    return { date: G.addDays(today, n * (m[2] === 'week' ? 7 : 1)), rest: cut(m) };
  }
  if ((m = MON_RX.exec(text))) {
    const mo = MONTHS.indexOf(m[1].slice(0, 3)), day = +m[2];
    let y = +today.slice(0, 4);
    let d = y + '-' + pad(mo + 1) + '-' + pad(day);
    if (d < today) d = (y + 1) + '-' + pad(mo + 1) + '-' + pad(day);
    return { date: d, rest: cut(m) };
  }
  if ((m = /\b(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?\b/.exec(text))) {
    let y = +today.slice(0, 4), d = y + '-' + pad(+m[1]) + '-' + pad(+m[2]);
    if (d < today) d = (y + 1) + '-' + pad(+m[1]) + '-' + pad(+m[2]);
    return { date: d, rest: cut(m) };
  }
  if ((m = /\b(?:on )?the (\d{1,2})(?:st|nd|rd|th)\b/.exec(text))) {
    let y = +today.slice(0, 4), mo = +today.slice(5, 7), day = +m[1];
    let d = y + '-' + pad(mo) + '-' + pad(day);
    if (d < today) { mo++; if (mo > 12) { mo = 1; y++; } d = y + '-' + pad(mo) + '-' + pad(day); }
    return { date: d, rest: cut(m) };
  }
  if ((m = DAY_RX.exec(text))) {
    const key = m[1].slice(0, 3), want = DAYS.findIndex((d) => d.startsWith(key));
    let n = (want - dow(today) + 7) % 7;
    if (/next\s+week/.test(m[0])) n += 7;
    return { date: G.addDays(today, n), rest: cut(m) };
  }
  return { date: null, rest: text };
}

// Times. Returns { start:'HH:MM', end:'HH:MM'|null, durMin, allDay, rest }
const T = '(\\d{1,2})(?::(\\d{2}))?\\s*(a\\.?m\\.?|p\\.?m\\.?|a|p)?';
function hm(h, m, ap, hint) {
  h = +h; m = +(m || 0);
  if (h > 23 || m > 59) return null;
  if (ap) { const pm = ap[0] === 'p'; if (h === 12) h = pm ? 12 : 0; else if (pm) h += 12; return { h, m, set: true }; }
  if (h >= 13 || h === 0) return { h, m, set: true };
  if (hint === 'am') return { h: h === 12 ? 0 : h, m, set: false };
  if (hint === 'pm') return { h: h === 12 ? 12 : h + 12, m, set: false };
  return { h: h === 12 ? 12 : (h <= 7 ? h + 12 : h), m, set: false }; // 1–7 → PM, 8–11 → AM, 12 → noon
}
function takeTimes(text) {
  let m, rest = text;
  const cut = (mm) => { rest = (rest.slice(0, mm.index) + ' ' + rest.slice(mm.index + mm[0].length)).replace(/\s+/g, ' ').trim(); };
  const hint = AM_HINT.test(text) ? 'am' : PM_HINT.test(text) ? 'pm' : null;
  if ((m = /\ball[ -]day\b/.exec(rest))) { cut(m); return { allDay: true, rest }; }
  rest = rest.replace(/\bnoon\b/g, '12pm').replace(/\bmidnight\b/g, '12am');
  let durMin = 0;
  if ((m = /\bfor (?:(an?|one|\d+(?:\.\d+)?|half an?)\s*)?(hours?|hrs?|h|minutes?|mins?|m)\b/.exec(rest))) {
    const q = m[1] || 'a', unit = m[2][0] === 'h' ? 60 : 1;
    const n = /half/.test(q) ? 0.5 : (q === 'a' || q === 'an' || q === 'one') ? 1 : +q;
    durMin = Math.round(n * unit); cut(m);
  }
  const range = new RegExp('\\b(?:from\\s+)?' + T + '\\s*(?:-|–|to|till|til|until)\\s*' + T + '\\b');
  if ((m = range.exec(rest))) {
    let a = hm(m[1], m[2], m[3], hint), b = hm(m[4], m[5], m[6], hint);
    if (a && b) {
      if (!a.set && b.set) { const pmB = b.h >= 12; const alt = hm(m[1], m[2], pmB ? 'p' : 'a'); if (alt && alt.h * 60 + alt.m < b.h * 60 + b.m) a = alt; }
      if (!b.set && b.h * 60 + b.m <= a.h * 60 + a.m && b.h + 12 < 24) b.h += 12;
      cut(m);
      return { start: pad(a.h) + ':' + pad(a.m), end: pad(b.h) + ':' + pad(b.m), durMin, rest };
    }
  }
  const single = new RegExp('(?:\\b(?:at|@)\\s*' + T + '\\b)|(?:\\b(\\d{1,2}):(\\d{2})\\s*(a\\.?m\\.?|p\\.?m\\.?|a|p)?\\b)|(?:\\b(\\d{1,2})\\s*(a\\.?m\\.?|p\\.?m\\.?)(?=\\s|$))');
  if ((m = single.exec(rest))) {
    const a = m[1] ? hm(m[1], m[2], m[3], hint) : m[4] ? hm(m[4], m[5], m[6], hint) : hm(m[7], 0, m[8], hint);
    if (a) { cut(m); return { start: pad(a.h) + ':' + pad(a.m), end: null, durMin, rest }; }
  }
  // a bare number left over ("gym tomorrow 6")
  if ((m = /(?:^|\s)(\d{1,2})(?=\s|$)/.exec(rest))) {
    const a = hm(m[1], 0, null, hint);
    if (a && +m[1] >= 1 && +m[1] <= 12) { cut(m); return { start: pad(a.h) + ':' + pad(a.m), end: null, durMin, rest }; }
  }
  return { start: null, end: null, durMin, rest };
}

function addMin(date, hhmm, min) {
  const t = +hhmm.slice(0, 2) * 60 + +hhmm.slice(3, 5) + min;
  const d = G.addDays(date, Math.floor(t / 1440)), r = ((t % 1440) + 1440) % 1440;
  return d + 'T' + pad(Math.floor(r / 60)) + ':' + pad(r % 60);
}
const clean = (s) => s.replace(/'s\b/g, '').replace(/[,.!?]+/g, ' ').replace(/\s+/g, ' ').trim();
const words = (s) => clean(s).toLowerCase().split(' ').filter((w) => w.length > 1 && !STOP.has(w) && !/^\d/.test(w));

// Best upcoming event for the words (and date) given. Matches titles, and kinds: "gym" finds "Planet Fitness Workout".
function findEvent(src, date, events, types, nowMs) {
  const ws = words(src);
  if (!ws.length) return null;
  const kinds = types.filter((t) => (t.words || []).concat(t.name).some((w) => ws.indexOf(String(w).toLowerCase()) > -1 ||
    ws.some((x) => String(w).toLowerCase().split(' ').indexOf(x) > -1)));
  let best = null;
  events.forEach((e, i) => {
    if (date ? e.start.slice(0, 10) !== date : e.e <= nowMs) return;
    const tw = words(e.title);
    let score = ws.filter((w) => tw.indexOf(w) > -1 || tw.some((t) => t.startsWith(w) && w.length >= 4)).length * 2;
    const ty = G.typeOf(types, e.title);
    if (ty && kinds.indexOf(ty) > -1) score += 2;
    if (score > 0 && (!best || score > best.score || (score === best.score && e.s < best.e.s))) best = { i, e, score };
  });
  return best;
}

function parse(raw, ctx) {
  const types = ctx.types, today = ctx.today, now = ctx.nowMs;
  let text = ' ' + String(raw).toLowerCase().replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim() + ' ';
  text = text.replace(/\b(um+|uh+|like|so|okay|ok|hey glance)\b/g, ' ').replace(/\s+/g, ' ').trim();
  const q = (msg) => ({ actions: [], question: msg, summary: '' });

  // ---- delete
  const LEAD = '^(?:please\\s+)?(?:can you\\s+|could you\\s+|go ahead and\\s+)?';
  if (new RegExp(LEAD + '(?:delete|cancel|remove|get rid of|clear|scratch)\\b').test(text)) {
    const d = takeDate(text, today);
    const hit = findEvent(d.rest, d.date || null, ctx.events, types, now);
    if (!hit) return q('Couldn\'t find which event to delete. Say its name and the day, like "cancel gym friday".');
    return { actions: [{ op: 'delete', ref: 'e' + (hit.i + 1) }], summary: 'Delete ' + hit.e.title + '.' };
  }

  // ---- rename
  let m;
  if ((m = /\brename\s+(.+?)\s+(?:to|as)\s+(.+)$/.exec(text))) {
    const d = takeDate(m[1], today);
    const hit = findEvent(d.rest, d.date, ctx.events, types, now);
    if (!hit) return q('Couldn\'t find which event to rename.');
    return { actions: [{ op: 'change', ref: 'e' + (hit.i + 1), title: titleCase(clean(m[2]), types) }], summary: 'Rename ' + hit.e.title + '.' };
  }

  // ---- move / change time
  if (new RegExp(LEAD + '(?:move|reschedule|push|change|shift|bump|switch)\\b').test(text)) {
    let src = text, tgt = '';
    const rel = /\b(back|later|forward|earlier|up)\s+(?:by\s+)?(an?|half an?|\d+(?:\.\d+)?)\s*(hours?|hrs?|minutes?|mins?)\b/.exec(text);
    const sp = /\s(?:to|until|till)\s(?!.*\s(?:to|until|till)\s)/.exec(text) || /\s(?:to|until|till)\s/.exec(text);
    if (!rel && sp) { src = text.slice(0, sp.index); tgt = text.slice(sp.index + sp[0].length); }
    if (rel) src = text.slice(0, rel.index);
    const sd = takeDate(src, today);
    const hit = findEvent(sd.rest, sd.date, ctx.events, types, now);
    if (!hit) return q('Couldn\'t find which event to move. Say its name, like "move gym to 7am friday".');
    const ev = hit.e, ref = 'e' + (hit.i + 1);
    const lenMin = Math.round((ev.e - ev.s) / 60000);
    if (rel) {
      const n = /half/.test(rel[2]) ? 0.5 : /^an?$/.test(rel[2]) ? 1 : +rel[2];
      const mins = Math.round(n * (rel[3][0] === 'h' ? 60 : 1)) * (/back|later/.test(rel[1]) ? 1 : -1);
      if (ev.allDay) return q('That one\'s all day, so there\'s no time to push. Say the new day instead.');
      return { actions: [{ op: 'change', ref, start: addMin(ev.start.slice(0, 10), ev.start.slice(11, 16), mins), end: addMin(ev.end.slice(0, 10), ev.end.slice(11, 16), mins) }], summary: 'Move ' + ev.title + '.' };
    }
    const td = takeDate(tgt, today), tt = takeTimes(td.rest);
    if (!td.date && !tt.start) return q('Couldn\'t tell when to move ' + ev.title + ' to. Try "move ' + (words(sd.rest)[0] || words(ev.title)[0]) + ' to 7pm friday".');
    const date = td.date || ev.start.slice(0, 10);
    if (ev.allDay && !tt.start) return { actions: [{ op: 'change', ref, start: date, end: G.addDays(date, 1), all_day: true }], summary: 'Move ' + ev.title + '.' };
    const st = tt.start || ev.start.slice(11, 16);
    const start = date + 'T' + st;
    const end = tt.end ? date + 'T' + tt.end : addMin(date, st, tt.durMin || (ev.allDay ? 60 : lenMin));
    return { actions: [{ op: 'change', ref, start, end, all_day: false }], summary: 'Move ' + ev.title + '.' };
  }

  // ---- add
  let body = text.replace(/^(?:(?:please|i|i'd|we|let's|lets|just|and)\s+)*(?:(?:wanna|want to|need to|gotta|have to|like to|would like to|can you|could you|go ahead and)\s+)*/, '')
    .replace(/^(add|put|schedule|create|make|book|set up|new|have|i have|i've got|i got|got|there's)\s+(an?\s+|my\s+)?/, '')
    .replace(/\b(on|to|in)\s+(my|the)\s+calendar\b/g, ' ').replace(/\b(event|appointment)\s+for\b/g, ' ');
  const d = takeDate(body, today), t = takeTimes(d.rest);
  let rest = t.rest, location = '';
  if ((m = /\s(?:at|@)\s+(?:the\s+)?([a-z][a-z0-9' &.-]*(?:\s+[a-z0-9' &.-]+)*)$/.exec(' ' + rest))) {
    location = titleCase(clean(m[1]), types); rest = (' ' + rest).slice(0, m.index).trim();
  }
  rest = clean(rest.replace(/\b(morning|tonight|evening|afternoon|after work|before work)\b/g, ' ')).replace(/^(for|on|at|the|a|an)\s+/g, '').replace(/\s+(on|at|for|from|to|the|and|with)$/g, '');
  const title = titleCase(rest, types);
  if (!title) return q('What should the event be called? Like "gym tomorrow at 6".');
  if (!d.date && !t.start && !t.allDay) return q('When is ' + title + '? Add a day or a time, like "' + rest + ' friday at 6".');
  const date = d.date || (ctx.focus || today);
  if (t.allDay || !t.start) return { actions: [{ op: 'add', title, start: date, end: G.addDays(date, 1), all_day: true, location }], summary: 'Add ' + title + ' (all day).' };
  const start = date + 'T' + t.start;
  const end = t.end ? date + 'T' + t.end : addMin(date, t.start, t.durMin || 60);
  return { actions: [{ op: 'add', title, start, end, all_day: false, location }], summary: 'Add ' + title + '.' };
}

module.exports = { parse };
