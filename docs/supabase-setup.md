# Supabase Quick-Reference Setup Checklist

> For the full beginner step-by-step clean-slate walkthrough (including where to find every key in Supabase and Google Cloud), see [docs/deployment-guide.md](./deployment-guide.md).

## 1. Primary Supabase Project & Schema Setup
1. Create a Supabase project (PostgreSQL + Auth + Edge Functions).
2. Run all **16 SQL migrations** in numeric order via Supabase CLI (`npx supabase db push --remote`) or **SQL Editor**:
   - `supabase/migrations/0001_initial_schema.sql` through `supabase/migrations/0015_video_file_submission_type.sql`
   - Optional baseline node placeholders: `supabase/seed.sql`

## 2. Google OAuth Configuration (Authentication)
1. In **Google Cloud Console → Google Auth Platform**, set **Audience** to **External** and publish to **In production**, then create an **OAuth 2.0 Client ID** (**Web application**).
2. Add your Supabase callback URL (`https://<project-ref>.supabase.co/auth/v1/callback`) to **Authorised redirect URIs**.
3. Enable **Google** provider in **Supabase Dashboard → Authentication → Sign In / Providers** with the Client ID and Client Secret.
4. Set **Site URL** and **Redirect URLs** in **Authentication → URL Configuration** to your frontend domain (e.g., `https://your-app.vercel.app/**` and `http://localhost:5173/**`).

## 3. Edge Function Secrets & Deployment
Configure server-only secrets (never put these in `.env.local` or frontend hosting with `VITE_`):
```bash
npx supabase secrets set \
  INITIAL_ADMIN_EMAILS="admin@example.com" \
  ALLOWED_ORIGINS="https://your-app.vercel.app,http://localhost:5173" \
  GOOGLE_OAUTH_CLIENT_ID="your-client-id" \
  GOOGLE_OAUTH_CLIENT_SECRET="your-client-secret" \
  STORAGE_NODE_A_DRIVE_REFRESH_TOKEN="your-node-a-refresh-token" \
  STORAGE_NODE_A_DRIVE_FOLDER_ID="your-node-a-folder-id"
# Optional for Debate Video checks if not relying on Node A OAuth fallback:
#   GOOGLE_DRIVE_API_KEY="AIza..."

npx supabase functions deploy --use-api
```
All 11 Edge Functions (`verify-access`, `import-participants`, `sync-external-delegates`, `submit-abstract`, `submit-debate-video`, `submit-video-file`, `upload-extra-file`, `update-finalists`, `reopen-submission`, `storage-admin`, `extract-chronicles`) have `verify_jwt = true` in `supabase/config.toml`.

## 4. Frontend Deployment (Vercel / Netlify / Cloudflare Pages)
- Build command: `npm run build`
- Output directory: `dist`
- Node version: `20.x`
- Environment variables:
  - `VITE_SUPABASE_URL`
  - `VITE_SUPABASE_ANON_KEY`
  - `VITE_LOCAL_TEST_BYPASS=false`
