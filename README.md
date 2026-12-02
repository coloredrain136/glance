# Glance

Display for one Google Calendar, plus Add / Change by words (from glance-9). Google Calendar stays the source of truth.

## Files
| File | What it is |
|---|---|
| `index.html` | The whole app (CSS + JS inline, no build step) |
| `api/events.js` | Vercel function. Checks the passcode, then reads Google Calendar with a read-only service account |
| `api/settings.js` | Vercel function. Checks the passcode, then reads/writes settings in Supabase |
| `api/share.js` | Vercel function. Gives Nova Joe's schedule for the Together tab (needs the shared key) |
| `api/partner.js` | Vercel function. Reads Irina's schedule from Nova for the Together tab |
| `api/assist.js` | Vercel function. Add / Change by words: Gemini (free tier, with a built-in no-AI fallback) reads what Joe typed or dictated against the calendar and proposes adds, moves and deletes (`mode:'parse'`); nothing is written until he taps the button on the preview (`mode:'apply'`). Only touches one occurrence of a repeating event |
| `api/widget.js` | Vercel function. Read-only feed for Pocket's iPhone widgets: 7 days of events, free time, day notes, next payday (needs `GLANCE_WIDGET_KEY`) |
| `version.json` | Current build (`glance-9`), checked after each deploy. The app shows "Update Ready · Tap to Reload" when it changes, and `/api/assist` refuses writes from an older open page |
| `api/_lib/glance.js` | Shared helpers for the functions (not a route) |
| `supabase/schema.sql` | Run once in the Supabase SQL editor (Loop's project). Creates `glance_settings` |
| `manifest.webmanifest`, icons | Home-screen app setup |
| `vercel.json` | Cache headers so updates show up right away |

## Env vars (Vercel → Settings → Environment Variables)
| Name | Value |
|---|---|
| `GLANCE_PASSCODE` | Anything you want. Typed once per device |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | The entire contents of the service account's JSON key file |
| `GOOGLE_CALENDAR_ID` | The calendar's ID (Google Calendar → calendar settings → Integrate calendar). Several IDs can be separated by commas |
| `SUPABASE_URL` | Optional. Loop's project URL. Without it, settings stay on each device |
| `SUPABASE_SECRET_KEY` | Optional. Loop's secret key (`sb_secret_…`, or the legacy `service_role` key) |
| `SHARE_KEY` | Together tab. A long random secret, exactly the same in Glance and Nova |
| `PARTNER_URL` | Together tab. Nova's web address, e.g. `https://nova-xxxx.vercel.app` |
| `GLANCE_WIDGET_KEY` | Widget feed. A long random secret; the same value goes in the iPhone keychain as `glance_widget_key` (Pocket's Scriptable script asks for it) |
| `GLANCE_GEMINI_KEY` | Optional. Add / Change's smart reader: a free Gemini API key (aistudio.google.com). Without it, or if Gemini is over its free limit or down, the built-in reader (`api/_lib/basic-parse.js`) handles clean phrasing. Optional `GLANCE_AI_MODEL` (default `gemini-flash-lite-latest`; if that name isn't served, a free Flash-Lite model is picked automatically) |
| `TIMEZONE` | Optional. Defaults to `America/Detroit` |

**Env var changes need a manual Redeploy in Vercel.**

## How Google access works
A service account is a robot Google account with its own email address. Since glance-9 the calendar is
shared with that address as "Make changes to events", so Add / Change can write. Everything except
`api/assist.js` still asks Google for the read-only scope. There's no sign-in screen and nothing expires.
If the share is still "See all event details", reading works and Add shows how to fix the share.

## Together tab
Glance and Nova each expose `GET /api/share?from=YYYY-MM-DD&to=YYYY-MM-DD` (header `x-share-key`), and each
reads the other through its own `/api/partner`. The free-time math lives between `TOGETHER-CORE-START` and
`TOGETHER-CORE-END` in `index.html`, and Nova uses the same block word for word.
