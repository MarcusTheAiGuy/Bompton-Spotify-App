# Bompton-Spotify-App

A small Next.js site so the Bompton crew can connect their Spotify accounts
and share what they're listening to — top tracks, top artists, recently
played, and the Bompton Playlist. Switch between crew members' dashboards
with the tabs at the top.

## Stack
- Next.js 15 (App Router) + TypeScript
- Tailwind CSS with a Spotify-inspired palette
- Auth.js (NextAuth v5) with the Spotify provider
- Prisma + Neon Postgres
- Deployed on Vercel

## Getting started

```bash
npm install
cp .env.example .env.local   # fill in values
npm run db:push              # create tables in your Neon DB
npm run dev
```

Visit <http://localhost:3000>.

### Environment variables
See `.env.example`. In production, set these in the Vercel dashboard.

| Var | Purpose |
|---|---|
| `SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET` | From <https://developer.spotify.com/dashboard> |
| `NEXTAUTH_SECRET` | `openssl rand -base64 32` |
| `NEXTAUTH_URL` | `http://localhost:3000` locally; Vercel URL in prod |
| `DATABASE_URL` | Neon connection string |
| `ALLOWED_EMAILS` | Comma-separated list of Spotify account emails allowed to sign in |
| `LASTFM_API_KEY` | Optional. Powers the genre tracker stats card — register a free key at <https://www.last.fm/api/account/create>. Without it, the genre card shows an empty state pointing back here. |
| `CLAUDE_EMAIL_FIRE_URL` / `CLAUDE_EMAIL_FIRE_TOKEN` | Optional. The API trigger of the Claude scheduled task that writes the reminder emails (`docs/claude-emails.md`). Without them every email goes out pre-written. |

### Spotify app setup
Add these redirect URIs in the Spotify dashboard:
- `http://localhost:3000/api/auth/callback/spotify`
- `https://<your-vercel-domain>/api/auth/callback/spotify`

## Genre tracker / Last.fm
Spotify's Feb-2026 Dev-Mode rules return HTTP 403 on `/v1/artists` for
apps under default quota (the Extended Quota Mode gate is 250k MAU and
unreachable for a private crew app), so the genre tracker stats card
now sources tags from Last.fm instead.

- Set `LASTFM_API_KEY` from <https://www.last.fm/api/account/create>.
- `lib/lastfm.ts` calls `artist.getTopTags` per artist (no batch
  endpoint exists). Throttled to ~4 req/s to stay under the 5/s limit.
- Tags are cached in the `Artist` table keyed by Spotify artist id with
  a 60-day staleness window. To avoid 60-second renders for hundreds of
  uncached artists, each stats render fetches at most 30 — subsequent
  reloads fill in the rest.
- `/troubleshooting` has a `Reset Artist genre cache` button that
  truncates the table so the next render starts fresh from Last.fm.

## Bompton playlist sync
Spotify's Feb-2026 Dev-Mode rules let the playlist **owner** read full track
data (including `added_at` / `added_by`) via the regular Web API, but
non-owners get metadata only. Each Bompton season's playlist is owned by
one of the crew, so syncs only succeed when that owner's session triggers
them.

- Sync runs server-side via `POST /api/playlists/sync`
  (`lib/playlist-sync.ts`), writing into the shared `Playlist` /
  `PlaylistTrack` tables.
- `BomptonAutoSync` on `/bompton-playlist` auto-fires on page load for
  any Bompton playlist in the caller's library that hasn't been synced
  in the last hour. The "Refresh all 4 Bompton playlists" button on
  that page forces a fresh pull regardless of staleness.
- `/troubleshooting` exposes per-playlist sync state, a reset button,
  and one-shot DDL utilities for new Prisma tables.
- Historical note: an earlier version used a Chrome extension that
  scraped the open.spotify.com web player. That path is retired; the
  legacy writer survives as `applyExtensionSync` in
  `lib/extension-sync.ts`, now reused by the server-side sync.

## Listening archive
Spotify's endpoints are point-in-time: `recently-played` only returns the
last 50 plays, and top tracks/artists, the saved library, and followed
artists only ever report *current* state. To build a longitudinal picture
Spotify itself doesn't offer, we archive as much as we can each day.

- **Recently played → `ListeningPlay`** (append-only). Every play is upserted
  (deduped on `userId + trackSpotifyId + playedAt`) so the table fills over
  time. Written by `lib/listening-history.ts`.
- **Daily snapshots → `ListeningSnapshot`** (one row per UTC day per
  `(user, kind)`). Captures top tracks/artists (all three ranges), the full
  saved library (tracks, albums, shows, episodes, audiobooks), followed
  artists, playlists, and the profile (follower count / product tier). Each
  row stores a trimmed projection, not the raw blob. Written by
  `lib/listening-archive.ts`.
- **Capture triggers:** `POST /api/archive-listening` walks every linked
  account (each with its own token) and is called once a day by the
  `/api/cron/daily-sync` cron; snapshots are *also* taken opportunistically
  whenever the relevant dashboard data is fetched. Snapshots are idempotent
  per UTC day, so the two paths collapse to one row.
- New table: run `npm run db:push`, or click **Initialize ListeningSnapshot
  table** on `/troubleshooting` in prod.

## Reminder emails
Two emails go out through Resend, each rotating through a list of personas:

- **Friday reminder** (`lib/friday-reminder-email.ts`) — crew-wide, every
  Friday at 15:00 UTC.
- **Late-add roast** (`lib/late-add-email.ts`) — to anyone more than 3 days
  behind on the current season, CC'ing the rest of the crew, at most once
  every 24 hours.

A persona that has never been sent goes out before any that has, so a batch
appended to either list is next in line; after that it's whichever persona
has waited longest (`lib/persona-rotation.ts`). `/troubleshooting` lists
what's up next for both.

Some personas quote what is true on the day: who owes what, how many roasts
somebody has had this season, what they've been playing since the Friday
they missed. Those are read when the email is sent and passed in alongside
the rest of the input.

**Written by Claude.** With `CLAUDE_EMAIL_FIRE_URL` and
`CLAUDE_EMAIL_FIRE_TOKEN` set, each email is asked of a Claude scheduled task
instead, which writes it fresh from the latest listening in the voice of the
persona whose turn it is. The pre-written persona goes out whenever Claude
can't be asked or doesn't answer. `docs/claude-emails.md` has how it works,
the setup, and the instructions the task follows.

To write new personas against what the crew actually listens to, press
**Create export link** on `/troubleshooting`. It gives a 24-hour link to a
JSON export (`lib/crew-export.ts`) of every Bompton add, each member's
archived plays and Spotify snapshots, and the emails sent so far.
`docs/crew-lore.md` holds the facts already mined, which persona has used
each, and the rules for using them. New personas are written once, as blocks
(`lib/email-blocks.ts`), and rendered into both the text and HTML parts.

## Deployment
Push to `main` → Vercel auto-deploys. Preview deploys are created for each PR.

## Roadmap
1. ✅ Scaffold + landing + placeholder playlist page
2. ✅ Auth (Spotify OAuth + email allowlist) + `/dashboard` skeleton
3. Per-user `/dashboard/[userId]` with tabs, Spotify API client, and full profile data
4. Top tracks + top artists (short / medium / long term)
5. Recently played + currently playing + playback state
6. Saved tracks, saved albums, followed artists
7. Playlists + audio-feature aggregates
8. Derived listening stats
