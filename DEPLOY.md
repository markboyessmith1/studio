# Deploying The Studio (Vercel + Supabase)

The app is a static Vite build. In production it calls the Anthropic and
ElevenLabs APIs directly from the browser; Supabase provides login, a shared
studio state (world/cast/locations/settings/history) and a shared episode
library. Without the Supabase env vars the app falls back to local-only mode
(IndexedDB, no login) — that's what local `yarn dev` uses.

## 1. Supabase (database + auth)

1. Create a free project at https://supabase.com/dashboard.
2. Open **SQL Editor → New query**, paste the contents of
   `supabase/schema.sql`, and run it. This creates the `studio_state` and
   `episodes` tables, the private `episodes` storage bucket, and
   authenticated-only access policies.
3. **Authentication → Users → Add user** to create accounts for your team
   (or let people use the "Create account" button on the login screen — to
   close that off later, disable signups under Authentication → Providers →
   Email).
4. Grab the two values the app needs from **Project Settings → API**:
   - Project URL → `VITE_SUPABASE_URL`
   - `anon` / `public` key → `VITE_SUPABASE_ANON_KEY`

## 2. Vercel (hosting)

```sh
vercel login                # once
vercel link                 # once, from the project directory
vercel env add VITE_SUPABASE_URL production       # paste the project URL
vercel env add VITE_SUPABASE_ANON_KEY production  # paste the anon key
vercel --prod               # build + deploy
```

Vercel auto-detects Vite (build `vite build`, output `dist/`). Every later
deploy is just `vercel --prod`.

## 3. First run

Sign in, open **Settings**, and paste the Anthropic and ElevenLabs API keys.
They're stored in the shared `studio_state` row, so the whole team picks them
up after signing in — they are *not* baked into the public JS bundle.

## Notes

- The anon key is safe to expose in the client; row-level security means
  nothing is readable without a signed-in user.
- Episode records (including audio stems, base64-encoded) are stored as one
  JSON object per episode in the `episodes` bucket. The free tier allows 1 GB
  of storage and 50 MB per file — a typical episode is a few MB.
- Do not set `VITE_ANTHROPIC_API_KEY` / `VITE_ELEVENLABS_API_KEY` on Vercel:
  Vite would bake them into the public bundle. Use the in-app Settings instead.
