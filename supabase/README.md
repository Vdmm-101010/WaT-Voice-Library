# Supabase backend

The hosted project is the dedicated project named **Slovnik**.

## Deployed functions

- `wat-admin` — checks the signed-in user's UUID against the server-only `WAT_ADMIN_USER_IDS` secret and handles catalogue, voice setup, test samples, and audio listing.
- `wat-tts` — generates one MP3 for a private phrase or up to five approved shared catalogue entries.

Both functions require a valid Supabase Auth JWT.

## Secrets to configure manually

In Supabase Dashboard → Edge Functions → Secrets:

- `WAT_ADMIN_USER_IDS` — UUID shown in the panel after signing in.
- `ELEVENLABS_API_KEY` — keep private; never store in GitHub or browser code.

Optional WaT limits:
- `WAT_TTS_MONTHLY_CHARACTER_LIMIT` (default 2500)
- `WAT_TTS_USER_DAILY_CHARACTER_LIMIT` (default 500)
- `WAT_TTS_USER_DAILY_GENERATION_LIMIT` (default 20)

The seven language Voice IDs are written to `public.wat_tts_voice_config` by the protected admin function. No Voice ID map secret is required.

## Database

`setup.sql` documents the full schema for a fresh dedicated project. The existing project already has the schema applied; do not re-run setup there without a reason.

The Storage bucket `wat-audio` is private and stores MP3 files. The browser receives signed, temporary playback URLs from the functions.
