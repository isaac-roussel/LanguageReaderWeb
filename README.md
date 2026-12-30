# Language Reader Web

A web-native, invite-only, multi-user version of Language Reader.
http://bit.ly/4ysYdIe

## Local setup

1. Create a Supabase project.
2. Run `supabase/schema.sql` in the Supabase SQL editor.
3. Copy `.env.example` to `.env.local` and fill in `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY`.
   These are the only Supabase values the web app needs for normal sign-in and reader use.
4. Run `npm install` and `npm run dev`.

## Production activation

The Codex Sites app is already deployed. To activate the live app:

1. Create a Supabase project.
2. Run `supabase/schema.sql` in the Supabase SQL editor.
3. In Codex Sites, set these production environment variables:
   - `VITE_SUPABASE_URL`
   - `VITE_SUPABASE_ANON_KEY`
   - `VITE_LOCAL_LLM_OWNER_EMAIL` (optional; enables the local translation panel for that signed-in email; the existing `VITE_LIBRETRANSLATE_OWNER_EMAIL` remains supported)
4. Redeploy the saved Sites version so the environment variables are applied.
5. Add invite rows to the `invites` table for beta users.

The browser app will show a setup screen until the Supabase environment variables are present.

## Updating an existing database

If the project was created before text books were added, run `supabase/migrations/20260929135402_add_text_books.sql` once in the Supabase SQL editor before deploying the updated app. Existing texts are preserved and appear as **Unfiled**.

## Translation policy

V1 does not call a paid translation API. The reader opens DeepL or Google Translate lookup URLs for selected words or phrases, with source and target languages prefilled when possible. Each user's preferred service is saved in their account settings, with DeepL as the default.

The optional owner-only local translation tools use Gemma 3 4B through LM Studio's OpenAI-compatible API at `http://127.0.0.1:1234/v1` directly from the browser. Existing saved LibreTranslate preferences automatically select the new local provider.

1. Open LM Studio and load Gemma 3 4B Instruct.
2. In the Developer tab, configure the server to listen on port `1234` with **Enable CORS** on and **Serve on Local Network** off. Enable API authentication, create a token, and keep both MCP access settings disabled. Start the server.
3. Open the reader on the same PC. In the local translation panel, enter your LM Studio API token (it is kept only in the current page session) and click **Test connection**. Allow local network access if the browser asks.
4. Choose **Local Gemma 3 4B** in a word/phrase popup, use **Translate sentence**, or run **Fill new definitions**. For individual words and auto-fill, Gemma receives the surrounding sentence to choose the intended meaning without translating the entire sentence. Review automated definitions before relying on them.

Translation requests and API tokens go directly to the local server, not through the hosted app. Definitions you save continue to sync through Supabase as before. The local server is not needed for DeepL or Google Translate.

## Desktop compatibility

The app imports and exports the desktop lexicon JSON shape:

```json
{
  "meta": { "language": "es", "nativeLang": "en" },
  "entries": [
    { "target": "palabra", "native": ["word"], "status": 2, "scope": "word", "notes": "" }
  ]
}
```

## Import existing desktop lexicons

Small or one-off imports can be done in the app after login: create/select a lexicon and use the Import button.

For bulk migration from the desktop folder, use:

```powershell
$env:SUPABASE_URL="https://your-project.supabase.co"
$env:SUPABASE_SERVICE_ROLE_KEY="your-service-role-key"
$env:OWNER_ID="the-auth-user-uuid"
npm run import:lexicons -- --dir "C:\Users\isaac\Documents\Language\Lexicons"
```

The importer preserves target terms, definitions, status `0-4`, word/phrase scope, notes, and review metadata when present.
The service-role key is only needed for this optional importer; do not put it in the deployed web app.
