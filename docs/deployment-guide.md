# Clean-Slate Production Deployment & Beginner Setup Guide

This guide walks you step by step through deploying the **Centralised Multi-Event Abstract Submission, Screening & Judging Platform** (`KRITI Central`) from a **completely clean slate**—assuming you have no existing database, cloud project, or hosting setup yet.

> **Looking for how database migrations or future code updates work?** Those are covered at the **end of this guide** in [Section 10: Database Migrations, Upgrades & Troubleshooting](#10-database-migrations-upgrades--troubleshooting). Start with Step 1 below if you are setting this up for the first time.

---

## Plain-English Overview: What Are You Connecting?

Your platform runs across three connected pieces:

1. **Supabase (Backend & Database):** Stores events, delegate registrations, rubrics, scores, and audit logs; handles "Sign in with Google"; and runs 11 secure server-side Edge Functions.
2. **Google Cloud & Storage Gmail Account(s):** Lets users sign in with their Google account, and stores uploaded delegate abstract files cleanly inside folders (`Prelims/<Event Name>/` and `Finals/<Event Name>/`) on a dedicated Storage Gmail's Google Drive.
3. **Vercel / Netlify / Cloudflare Pages (Website Host):** Serves the React web app URL that delegates, judges, team heads, and admins open in their browser.

---

## Before You Begin: Checklist & Security Rule

Make sure you have:
- **Node.js `20.x` or newer** and a terminal/command prompt
- A copy of this repository on GitHub (or locally on your machine)
- A free **Supabase** account ([supabase.com](https://supabase.com))
- A **Google Cloud Console** account ([console.cloud.google.com](https://console.cloud.google.com))
- **One dedicated `@gmail.com` account** created purely to store uploaded abstract files in Google Drive (e.g., `kriti.storage.nodea@gmail.com`)
- A **Vercel**, **Netlify**, or **Cloudflare Pages** account for hosting the website

> **Golden Security Rule (Public Keys vs Private Secrets):**
> - Any variable starting with `VITE_` gets bundled into browser JavaScript—anyone visiting your website can see it. **Only `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, and `VITE_LOCAL_TEST_BYPASS` use `VITE_`.**
> - **Never** put `SUPABASE_SERVICE_ROLE_KEY`, `GOOGLE_OAUTH_CLIENT_SECRET`, or Google Drive refresh tokens into `.env.local` or Vercel/Netlify environment variables. Those belong **exclusively in Supabase Edge Function Secrets** (Step 6).

---

## Step 1 — Create a Brand-New Supabase Project & Find Your Public Keys

1. Sign in to [supabase.com/dashboard](https://supabase.com/dashboard) and click **New Project**.
2. Pick your organization, give it a name (e.g., `kriti-abstract-platform`), generate/save a strong Database Password, choose a region close to your users, and click **Create new project**. Wait ~2 minutes for provisioning.
3. Locate and note down these **3 values** inside your Supabase Dashboard:

| What You Need | Where to Click in Supabase Dashboard | What It Looks Like |
| :--- | :--- | :--- |
| **Project Reference ID** (`<YOUR_PROJECT_REF>`) | **Project Settings** *(gear icon, bottom-left sidebar)* → **General** → **Reference ID** *(also the 20-letter ID in your browser URL `supabase.com/dashboard/project/<id>`)* | `abcdefghijklmnopqrst` |
| **`VITE_SUPABASE_URL`** | **Project Settings** → **Data API** → **Project URL** *(or click **Connect** in top bar)* | `https://abcdefghijklmnopqrst.supabase.co` |
| **`VITE_SUPABASE_ANON_KEY`** | **Project Settings** → **API Keys** → copy the **`anon`** / **`public`** key *(or `sb_publishable_...`)* | Long JWT / `sb_publishable_...` string |

*(Note: On **Project Settings → API Keys** you will also see a **`service_role` (`secret`)** key. You do **not** need to copy that into Edge Functions or the frontend—Supabase automatically injects `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` inside your backend Edge Functions.)*

---

## Step 2 — Set Up the Database Tables in Supabase (Clean Slate)

Pick **either** Option A (faster, via terminal) **or** Option B (click-and-paste inside the Supabase website—no CLI install required).

### Option A — Automated Setup via Terminal (Supabase CLI)

From the root folder of this project, run:
```bash
npx supabase login
npx supabase link --project-ref <YOUR_PROJECT_REF>
npx supabase db push --remote
```
When asked for your database password, enter the Database Password you created in Step 1. Passing `--remote` tells the Supabase CLI to apply the schema to your linked cloud Supabase project instead of a local Docker database. Running `supabase db push --remote` automatically executes all 15 schema files (`0001` through `0015`) in order.

Then open **Supabase Dashboard → SQL Editor → New Query**, paste the contents of `supabase/seed.sql`, and click **Run** *(this inserts baseline standby rows for Storage Node A and Node B so you can activate Node A in Step 8)*.

### Option B — Manual Setup in Supabase Web Dashboard (No CLI Needed)

1. In Supabase Dashboard left sidebar, click **SQL Editor** → **New query**.
2. Open each file in `supabase/migrations/` **one by one in exact numeric order (`0001` first, `0015` last)**, paste its SQL into the editor, and click **Run**:
   1. `supabase/migrations/0001_initial_schema.sql`
   2. `supabase/migrations/0002_rls_and_security_functions.sql`
   3. `supabase/migrations/0003_analytics_and_team_head_rpcs.sql`
   4. `supabase/migrations/0004_iteration2_refinements.sql`
   5. `supabase/migrations/0005_iteration3_chronicles_and_storage.sql`
   6. `supabase/migrations/0006_canonical_departments.sql`
   7. `supabase/migrations/0007_ranking_judge_exclusions.sql`
   8. `supabase/migrations/0008_publishable_evaluation_status.sql`
   9. `supabase/migrations/0009_security_and_performance_hardening.sql`
   10. `supabase/migrations/0010_external_delegate_sources.sql`
   11. `supabase/migrations/0011_restrict_team_head_drive_folders.sql`
   12. `supabase/migrations/0012_teams_and_extraction_version.sql`
   13. `supabase/migrations/0013_file_types_and_extra_upload.sql`
   14. `supabase/migrations/0014_multi_extra_uploads_and_judge_visibility.sql`
   15. `supabase/migrations/0015_video_file_submission_type.sql`
   16. `supabase/migrations/0016_chronicles_display_options.sql`
   17. `supabase/migrations/0017_external_submission_refs.sql`
3. Finally, run `supabase/seed.sql` in a New Query to create the baseline `node_a` and `node_b` storage slots.

### Verify Database Setup
Click **Table Editor** in Supabase's left sidebar. You should see tables including `profiles`, `events`, `event_registrations`, `event_roles`, `submissions`, `submission_files`, `evaluations`, `storage_nodes`, `departments`, and `external_delegate_sources`.

---

## Step 3 — Set Up Google Cloud (Google Login & Google Drive API)

1. Open [console.cloud.google.com](https://console.cloud.google.com/) and create a new project (e.g., `KRITI Abstract Platform`) or select an existing one.
2. **Enable Google Drive API:**
   - Top search bar or left menu → **APIs & Services → Library**.
   - Search **`Google Drive API`**, open it, and click **Enable**.
3. **Configure OAuth Consent Screen:**
   - Go to **Google Auth Platform → Branding** *(or **APIs & Services → OAuth consent screen**)*.
   - Fill in **App name** (e.g., `KRITI Abstract Platform`), **User support email**, and **Developer contact email**, then Save.
   - Open **Audience** → ensure User Type is **External**, then click **Publish App** so **Publishing status** reads **`In production`**.
   > **CRITICAL WARNING:** Do **NOT** leave Publishing status in `Testing`. In `Testing` mode, Google automatically expires OAuth Refresh Tokens every **7 days**, which will break file uploads mid-event. You do **not** need to submit for Google app verification just to authorize your own Storage Node Gmail account.
4. **Create OAuth Client ID & Secret:**
   - Go to **Google Auth Platform → Clients** *(or **Credentials → + Create Credentials → OAuth client ID**)*.
   - Choose **Application type: Web application**.
   - Under **Authorised redirect URIs**, add both of these exact URLs:
     1. `https://<YOUR_PROJECT_REF>.supabase.co/auth/v1/callback` *(used by Supabase for user login)*
     2. `https://developers.google.com/oauthplayground` *(temporary—used once in Step 5 to generate your storage token)*
   - Click **Create**, then copy and safely store:
     - **Client ID** → this is your `GOOGLE_OAUTH_CLIENT_ID`
     - **Client Secret** → this is your `GOOGLE_OAUTH_CLIENT_SECRET`
5. *(Optional — Debate Video checks automatically fall back to your Node A OAuth client if omitted; add an API Key only if you don't configure Node A OAuth or want a separate read-only key)*:
   - Go to **APIs & Services → Credentials → + Create Credentials → API Key**.
   - Click **Edit API Key** → leave **Application restrictions** as **None** *(Edge Functions call it server-to-server)*, and under **API restrictions**, restrict it to **Google Drive API**.
   - Copy this key as `GOOGLE_DRIVE_API_KEY`.

---

## Step 4 — Turn On "Sign in with Google" Inside Supabase

1. Open your **Supabase Dashboard → Authentication** (left sidebar) → **Sign In / Providers**.
2. Click **Google**, toggle **Enable Sign in with Google** ON.
3. Paste the **Client ID** (`GOOGLE_OAUTH_CLIENT_ID`) and **Client Secret** (`GOOGLE_OAUTH_CLIENT_SECRET`) from Step 3, then click **Save**.
   *(Double-check that the **Callback URL** displayed on that screen matches `https://<YOUR_PROJECT_REF>.supabase.co/auth/v1/callback`.)*
4. Go to **Authentication → URL Configuration**:
   - **Site URL:** If testing locally first, enter `http://localhost:5173`. (Once you deploy to Vercel/Netlify in Step 7, come back and change this to your live `https://...` URL.)
   - **Redirect URLs → Add URL:** Add `http://localhost:5173/**` (and later your live `https://your-site.vercel.app/**`). Click **Save**.

---

## Step 5 — Set Up Your Storage Gmail Folder & Mint the Google Drive Refresh Token

Because free GCP Service Accounts have **0 GB** of Google Drive storage quota on `@gmail.com` accounts, the platform uploads abstracts into a folder owned by a dedicated Gmail account via an OAuth Refresh Token.

1. **Create a Drive Folder:**
   - Sign in to [drive.google.com](https://drive.google.com/) using your dedicated **Storage Node A Gmail** (e.g., `kriti.storage.nodea@gmail.com`).
   - Click **+ New → New folder**, name it (e.g., `KRITI_Platform_Storage_NodeA`), and open it.
   - Look at your browser's address bar (`https://drive.google.com/drive/folders/1AbCdEf...`). Copy everything after `/folders/` — that is your **`STORAGE_NODE_A_DRIVE_FOLDER_ID`**.
   - *(Leave this Gmail signed in in your browser for the next step.)*
2. **Generate the Refresh Token in OAuth Playground:**
   - Open [developers.google.com/oauthplayground](https://developers.google.com/oauthplayground).
   - Click the **Settings gear icon** (top-right corner) → check **Use your own OAuth credentials**.
   - Paste your **`GOOGLE_OAUTH_CLIENT_ID`** and **`GOOGLE_OAUTH_CLIENT_SECRET`** from Step 3, then close Settings.
   - In **Step 1 (Select & authorize APIs)** on the left, scroll to the bottom input box labeled **"Input your own scopes"** and type:
     ```text
     https://www.googleapis.com/auth/drive
     ```
     *(Using full `drive` scope allows both file/folder creation and reading remaining Drive free quota via `about.get`.)*
   - Click **Authorize APIs**. When Google asks you to sign in, choose your **Storage Node A Gmail** (`kriti.storage.nodea@gmail.com`).
     *(If Google shows "Google hasn't verified this app", click **Advanced → Go to <Your App Name> (unsafe)** — this is normal and safe because you own the GCP project and are authorizing your own storage account.)*
   - In **Step 2 (Exchange authorization code for tokens)**, click **Exchange authorization code for tokens**.
   - Copy the **Refresh token** value (usually starts with `1//0...`) — that is your **`STORAGE_NODE_A_DRIVE_REFRESH_TOKEN`**.
3. **Clean Up (Recommended):**
   - Return to Google Cloud Console (**Google Auth Platform → Clients → your Web client**) and remove `https://developers.google.com/oauthplayground` from Authorised redirect URIs.

*(Optional extras you can configure later if needed: repeat Step 5 with a second Gmail for standby **Node B** using `STORAGE_NODE_B_DRIVE_REFRESH_TOKEN` + `STORAGE_NODE_B_DRIVE_FOLDER_ID`, or check [docs/google-drive-node-setup.md](./google-drive-node-setup.md).)*

---

## Step 6 — Upload Backend Secrets & Deploy All 11 Supabase Edge Functions

In your terminal (inside this project folder), set your backend secrets on Supabase. These are encrypted and stored inside Supabase, completely invisible to browsers:

```bash
npx supabase secrets set \
  INITIAL_ADMIN_EMAILS="your.admin.email@gmail.com,co.admin@college.edu" \
  ALLOWED_ORIGINS="http://localhost:5173" \
  GOOGLE_OAUTH_CLIENT_ID="paste-client-id-from-step-3" \
  GOOGLE_OAUTH_CLIENT_SECRET="paste-client-secret-from-step-3" \
  STORAGE_NODE_A_DRIVE_REFRESH_TOKEN="paste-refresh-token-from-step-5" \
  STORAGE_NODE_A_DRIVE_FOLDER_ID="paste-folder-id-from-step-5"
```

- **`INITIAL_ADMIN_EMAILS`**: Comma-separated lowercase Google email(s) of people who should automatically receive **Platform Admin** access the first time they sign in.
- **`ALLOWED_ORIGINS`**: Comma-separated browser URLs allowed to call your Edge Functions. We start with `http://localhost:5173` and add your live domain in Step 7. *(You can always verify configured secret names later in **Supabase Dashboard → Edge Functions → Secrets**.)*
- *(Optional: If you created a separate **Google Drive API** key in Step 3.5 for Debate Video checks, also set `GOOGLE_DRIVE_API_KEY="AIza..."` — never set dummy placeholder text. If omitted, Debate Video verification uses your configured Node A OAuth credentials automatically.)*
- *(Optional: If using the **Connect Existing Supabase Delegate Table** feature against an external Supabase project, also set `EXTERNAL_DELEGATES_SUPABASE_SERVICE_KEY="that-projects-service-role-key"`.)*

Now deploy all **11 Edge Functions** in one command (pass `--use-api` so Supabase bundles them on its servers without needing Docker installed/running locally):
```bash
npx supabase functions deploy --use-api
```
*(Or deploy individually with `--use-api`: `verify-access`, `import-participants`, `sync-external-delegates`, `submit-abstract`, `submit-debate-video`, `submit-video-file`, `upload-extra-file`, `update-finalists`, `reopen-submission`, `storage-admin`, `extract-chronicles`.)*

All 13 functions are configured in `supabase/config.toml`. Eleven keep `verify_jwt = true`; `ingest-submission` and `export-results` (the KRITI bridge, see `docs/kriti-integration.md`) use `verify_jwt = false` and verify an HMAC secret instead. In **Supabase Dashboard → Edge Functions**, you should see all 13 listed, along with a **Logs** tab on each function for debugging.

---

## Step 7 — Run Locally & Deploy the Website Frontend

### 7A. Test Locally First (Recommended)

1. In the project root, copy `.env.example` to `.env.local`:
   ```bash
   cp .env.example .env.local
   ```
2. Open `.env.local` and fill in your two keys from **Step 1**:
   ```env
   VITE_SUPABASE_URL=https://<YOUR_PROJECT_REF>.supabase.co
   VITE_SUPABASE_ANON_KEY=your-anon-public-key
   VITE_LOCAL_TEST_BYPASS=false
   ```
   *(If you ever want to preview the UI completely offline with fake sample data in dev mode only, set `VITE_LOCAL_TEST_BYPASS=true`—production builds ignore that flag automatically.)*
3. Install packages and start the local server:
   ```bash
   npm install
   npm run dev
   ```
   Open `http://localhost:5173` in your browser and verify the login screen loads cleanly.

### 7B. Deploy Live to Vercel (or Netlify / Cloudflare Pages)

**Vercel (Recommended — `vercel.json` is already pre-configured with SPA routes & security headers):**
1. Push your code to your GitHub repository.
2. Open [vercel.com](https://vercel.com) → **Add New… → Project** → select your repository.
3. Verify settings:
   - **Framework Preset:** `Vite`
   - **Build Command:** `npm run build`
   - **Output Directory:** `dist`
4. Open **Environment Variables** and add these exact 3 variables:
   - `VITE_SUPABASE_URL` = *(your Project URL from Step 1)*
   - `VITE_SUPABASE_ANON_KEY` = *(your `anon` / `public` key from Step 1)*
   - `VITE_LOCAL_TEST_BYPASS` = `false`
5. Click **Deploy** and copy your live website URL (e.g., `https://kriti-abstracts.vercel.app`).

*(Using **Netlify** or **Cloudflare Pages** instead? Use Build Command `npm run build`, Output Directory `dist`, Node `20.x`, and the same 3 environment variables—`public/_redirects` is already included for SPA routing.)*

### 7C. Connect Your Live Website URL Back to Supabase

Once your website URL is live (e.g., `https://kriti-abstracts.vercel.app`):
1. **Update Supabase Auth URLs:** In **Supabase Dashboard → Authentication → URL Configuration**, set:
   - **Site URL:** `https://kriti-abstracts.vercel.app`
   - **Redirect URLs:** Add `https://kriti-abstracts.vercel.app/**` (keep `http://localhost:5173/**` if developing locally).
2. **Update `ALLOWED_ORIGINS` Secret:** Run in your terminal:
   ```bash
   npx supabase secrets set ALLOWED_ORIGINS="https://kriti-abstracts.vercel.app,http://localhost:5173"
   ```

---

## Step 8 — First-Time App Setup & Quick Live Verification

1. **First Admin Sign-In:** Visit your live URL and click **Sign in with Google** using an email you listed in `INITIAL_ADMIN_EMAILS`. You will land directly on the **Admin** dashboard.
2. **Activate Storage Node A:**
   - Go to **Admin → Storage Nodes**.
   - Check that the readiness indicators (`OAuth Client`, `Refresh Token`, `Folder ID`) show ready/green.
   - If using `seed.sql`, edit `Node A` and paste your real Drive Folder ID (`STORAGE_NODE_A_DRIVE_FOLDER_ID`) + storage Gmail address, save, then click **Activate**. *(The server tests Google Drive API access, reads free Drive space live, and automatically grants view-only Root Folder access to active Admins.)*
   - *(Whenever you assign new Admins or Team Heads, or after existing abstracts have created event folders, click **Sync Folder Access** in **Admin → Storage Nodes** if you need an immediate full folder-permission pass: Admins get view-only access to the Root Folder, and Team Heads get view-only access strictly to their assigned Event Round folders.)*
3. **Create Events, Rubrics & Add Delegates:**
   - Create an Event in **Admin → Events** and publish a scoring Rubric.
   - Add judges/team heads under **Admin → Users & Roles**.
   - Add participants either in **Admin → Import & Submissions** (Excel/CSV paste or **Connect Existing Supabase Delegate Table**) or in bulk via SQL Editor using [docs/sql-population-guide.md](./sql-population-guide.md).
4. **3-Minute End-to-End Test:**
   - Sign in as a registered delegate, upload a test submission (e.g., `.docx`, `.pptx`, `.pdf`, or image per event format settings) with an Abstract Title & Department, and confirm the Zero-PII + Final Submission lock prompt works.
   - Verify in your Storage Node A Google Drive that it automatically created `Prelims/<Your Event Name>/<Your Abstract Title>.<ext>` (and `Prelims/<Your Event Name>/<Additional Upload Heading>/` if the event has Additional File Upload enabled).
   - Open Judge Screening to confirm the judge sees **no name/email/folder links**, and open Team Head Oversight to confirm the Team Head sees **only that event-round's Drive folder link** (never the root folder).

---

## 9. Master Environment Variables Cheat Sheet ("Where Everything Lives")

### A. Frontend Variables (`.env.local` locally + Vercel / Netlify / Cloudflare Dashboard)

| Variable | Required | What It Does | Where to Find It |
| :--- | :--- | :--- | :--- |
| `VITE_SUPABASE_URL` | **Yes** | Your Supabase API endpoint | Supabase Dashboard → **Project Settings → Data API → Project URL** |
| `VITE_SUPABASE_ANON_KEY` | **Yes** | Public client API key (`anon` / `sb_publishable_...`) | Supabase Dashboard → **Project Settings → API Keys → `anon` / `public`** |
| `VITE_LOCAL_TEST_BYPASS` | No | Set `false` in production (only `true` locally to use offline sandbox) | Set manually in hosting dashboard / `.env.local` |

### B. Supabase Auto-Injected Edge Function Variables (No Manual Setup Needed)

Supabase provides these automatically inside every deployed Edge Function:
- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`

### C. Backend Edge Function Secrets (`npx supabase secrets set KEY="value"`)

Viewed in **Supabase Dashboard → Edge Functions → Secrets**.

| Secret Name | Required | What It Does | Where to Find / Generate It |
| :--- | :--- | :--- | :--- |
| `INITIAL_ADMIN_EMAILS` | **Yes** | Comma-separated lowercase emails auto-granted Admin on first login | Your admin Google email(s) |
| `ALLOWED_ORIGINS` | Recommended | Comma-separated frontend URLs allowed by Edge Function CORS (`*` if unset) | Your Vercel/Netlify URL + `http://localhost:5173` |
| `GOOGLE_OAUTH_CLIENT_ID` | **Yes** *(for Drive upload/extract)* | OAuth Web Client ID | Google Cloud → **Google Auth Platform → Clients → Client ID** |
| `GOOGLE_OAUTH_CLIENT_SECRET` | **Yes** *(for Drive upload/extract)* | Paired OAuth Web Client Secret | Google Cloud → **Google Auth Platform → Clients → Client secret** |
| `STORAGE_NODE_A_DRIVE_REFRESH_TOKEN` | **Yes** *(for Document uploads)* | Long-lived refresh token for Node A storage Gmail | **Google OAuth Playground** (Step 5) |
| `STORAGE_NODE_A_DRIVE_FOLDER_ID` | Recommended | Root Google Drive folder ID for Node A (also editable in Admin UI) | Browser URL after `/folders/` when viewing Node A folder |
| `GOOGLE_DRIVE_API_KEY` | Optional | Optional dedicated Drive API key (`AIza...`, App restriction: None, API restriction: Google Drive API) for Debate Video checks; omits/falls back to Node A OAuth if unset | Google Cloud → **APIs & Services → Credentials → API Keys** |
| `STORAGE_NODE_B_DRIVE_REFRESH_TOKEN` | Optional | Standby Node B refresh token when Node A nears capacity | Repeat Step 5 signed into Node B Gmail |
| `STORAGE_NODE_B_DRIVE_FOLDER_ID` | Optional | Standby Node B root Google Drive folder ID | Browser URL after `/folders/` for Node B folder |
| `EXTERNAL_DELEGATES_SUPABASE_SERVICE_KEY` *(or custom `secret_env_key`)* | Optional | Service role key if syncing delegates from a *separate* Supabase project | That external Supabase project's **Project Settings → API Keys → `service_role`** |
| `STORAGE_<NODE_KEY>_URL` & `STORAGE_<NODE_KEY>_SERVICE_ROLE_KEY` | Optional *(Supabase storage nodes only)* | URL & service role key if creating a secondary `provider_type = 'supabase'` storage node | That storage Supabase project's **Project Settings → Data API / API Keys** |

---

## 10. Database Migrations, Upgrades & Troubleshooting

### What Are Database Migrations? (Clean Slate vs Future Updates)

The `supabase/migrations/` folder contains **17 numbered SQL scripts (`0001` through `0017`)** that build your database tables, security policies (RLS), blinded judge queries, ranking logic, team fields, extended file validation, and storage tables.

- **If you started from a clean slate (Steps 1–8 above):** You already ran **all** migrations (`0001`–`0017`) plus `supabase/seed.sql` in Step 2. You do not need to run them again.
- **If you already have a live deployment and pull new code updates later:**
  1. Pull the latest repository (`git pull`).
  2. Apply **only the new migration files** you haven't run yet:
     - **Via CLI:** `npx supabase db push --remote` *(Supabase tracks which files already ran in `supabase_migrations.schema_migrations` and runs only new ones automatically against your linked cloud project)*.
     - **Via Web SQL Editor:** Paste and run only the newly added `.sql` files in numeric order. Do **not** re-run old files or wipe tables.
  3. Redeploy Edge Functions if any changed: `npx supabase functions deploy --use-api`.
  4. Push/redeploy your frontend on Vercel/Netlify.

### All Schema Migrations & Seed Files Summary

| File | Purpose |
| :--- | :--- |
| `0001_initial_schema.sql` | Core tables (`profiles`, `events`, `event_registrations`, `event_roles`, `rubrics`, `submissions`, `submission_files`, `evaluations`, `audit_logs`) |
| `0002_rls_and_security_functions.sql` | Row Level Security (RLS) policies + strictly blinded Judge SQL functions |
| `0003_analytics_and_team_head_rpcs.sql` | Team Head queues, Analytics RPCs, and Prelims → Finals ranking (`RANK()`) RPCs |
| `0004_iteration2_refinements.sql` | Chronicles cross-event access, admin score edits, re-evaluations |
| `0005_iteration3_chronicles_and_storage.sql` | Multi-node storage config/alerts/logs (`storage_nodes`) & Chronicles extracted media columns |
| `0006_canonical_departments.sql` | `departments` registry and `normalize_medical_department()` normalization |
| `0007_ranking_judge_exclusions.sql` | Partial judge exclusion controls & coverage stats in Ranking |
| `0008_publishable_evaluation_status.sql` | Manual shortlist publish/revoke workflow gating participant `Evaluation completed` visibility |
| `0009_security_and_performance_hardening.sql` | Composite indexes, RPC security tightening, and constraint hardening |
| `0010_external_delegate_sources.sql` | `external_delegate_sources` connector config table & Team Head Drive folder metadata |
| `0011_restrict_team_head_drive_folders.sql` | Restricts `get_team_head_drive_folders` strictly to event-round folders (no root folder exposure) |
| `0012_teams_and_extraction_version.sql` | Extraction v2 auto-upgrade tracking, team columns on registrations, and team info in Team Head / Ranking / Chronicles RPCs |
| `0013_file_types_and_extra_upload.sql` | Extended upload format support & per-event Additional File Upload (`file_slot`, `slot_heading`, custom Heading Drive subfolder, and updated RPCs) |
| `0014_multi_extra_uploads_and_judge_visibility.sql` | Multiple additional upload slots (`extra_upload_slots`, `file_slot_key`) and per-slot DB-filtered judge visibility (`judges_can_view`) |
| `0015_video_file_submission_type.sql` | Adds `video_file` submission type and per-event `video_max_file_size_bytes` / `finals_video_max_file_size_bytes` limits |
| `0016_chronicles_display_options.sql` | Per-event Kakatiya Chronicles display mode (`chronicles_display_mode`) and round (`chronicles_round`), plus the updated `get_chronicles_submissions` RPC |
| `0017_external_submission_refs.sql` | External submission references for the KRITI bridge (`external_ref`, `external_source`, unique index) |
| `supabase/seed.sql` | Inserts standby placeholder rows for `node_a` and `node_b` storage nodes (`ON CONFLICT DO NOTHING`) |

### Common Troubleshooting

| Symptom | Likely Cause | Fix |
| :--- | :--- | :--- |
| `403 NOT_WHITELISTED` on Google login | User email isn't in `profiles` and isn't in `INITIAL_ADMIN_EMAILS` | Import or add the user via **Admin → Import**, **Users & Roles**, or [sql-population-guide.md](./sql-population-guide.md) (lowercase email) |
| `403 NOT_AUTHORISED` on login | Profile exists (`is_active = true`), but has no active event registration, event role, admin, or chronicles flag | Assign an active registration or role in Admin UI / SQL Editor |
| Drive upload fails after 7 days (`invalid_grant`) | Google Cloud OAuth Consent Screen stayed in **Testing** | Switch **Google Auth Platform → Audience** to **In production** (Step 3) and mint a new refresh token (Step 5) |
| Storage node shows `0 B` quota or fails activation | Playground authorized `drive.file` instead of full `drive`, or Folder ID belongs to a different Gmail | Re-run Step 5 using `https://www.googleapis.com/auth/drive` signed into that exact node's Gmail |
| Edge Function returns `401 Invalid JWT` | Stale login session or mismatched `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` | Verify Vercel/local `.env.local` values match Step 1 of the **same** Supabase project, then sign out & sign back in |
| Browser shows CORS error calling Edge Function | Live website URL missing from `ALLOWED_ORIGINS` secret | Run `npx supabase secrets set ALLOWED_ORIGINS="https://your-live-url,http://localhost:5173"` |
| `Submission upload failed. Please retry shortly.` & empty Drive folder | `storage_nodes` has no `active` node (`seed.sql` not run or **Node A** is still in `standby`) | Run `supabase/seed.sql` in **SQL Editor** (or click **+ Register Storage Node**), then open **Admin → Storage Nodes**, edit Node A's Drive Folder ID if needed, and click **Activate** |
| `Google Drive verification error (400): API key not valid` on Debate video link submit | `GOOGLE_DRIVE_API_KEY` secret holds a placeholder (e.g. `optional-api-key-or-omit`), typo, or non-Drive API key | Set a valid `AIza...` Google Drive API key (`npx supabase secrets set GOOGLE_DRIVE_API_KEY="AIza..."`) and redeploy `submit-debate-video` (`npx supabase functions deploy submit-debate-video --use-api`) so OAuth fallback & clean errors are active |
| Admin or Team Head sees Drive *"Request access"* when opening an Event/Root folder | Drive folder reader permissions have not been synced for that Google account yet (or email is not a valid Google account) | Open **Admin → Storage Nodes** and click **Sync Folder Access** (ensure `storage-admin` and `submit-abstract` are deployed; Admin gets view-only Root Folder access, Team Head gets Event Folder view-only access) |
| External Delegate Connector says `Secret Missing` | Secret name saved in connector UI hasn't been uploaded to Supabase secrets | Run `npx supabase secrets set <SECRET_ENV_KEY>="<external-service-role-key>"` |

---

## 11. Linking Another Supabase Database for Delegate & Team Information

If your delegates and event teams are already stored in another table (either **inside this same Supabase database** or in a **completely separate Supabase project**), you can connect it without exporting/pasting CSVs manually.

### Step A: Choose Your Connection Mode

1. **Same DB Table (Current Supabase Project):** Use this if your other registration website or team-formation system shares this exact Supabase database (`postgres`) under a different table name (for example `website_registrations`). **No extra secret key is needed.**
2. **External Supabase Project:** Use this if delegate registrations and teams live in a **different** Supabase project.

### Step B: Find Keys & Set the Secret (External Supabase Project Only)

Open the **other (external)** Supabase project dashboard in your browser:
1. **Find its URL:** **Project Settings → Data API → Project URL** (looks like `https://otherprojectref.supabase.co`).
2. **Find its Secret Key:** **Project Settings → API Keys → copy the `service_role` (`secret`) key**. *(Never put this key into `.env.local` or Vercel.)*
3. In your terminal inside *this* platform's project folder, save that key as a Supabase Edge Function secret:
   ```bash
   npx supabase secrets set EXTERNAL_DELEGATES_SUPABASE_SERVICE_KEY="paste-external-service-role-key-here"
   ```
   *(If connecting more than one external database, give each its own custom name like `SECOND_EVENT_DB_KEY`.)*

### Step C: Map Your Columns & Teams in the Admin UI

1. Sign in as Admin and open **Admin → Import & Submissions → Connect Existing Supabase Delegate Table**.
2. Fill in the connection details:
   - **Source Name:** Friendly label (e.g., `Kriti Main Website DB`).
   - **Connection Mode:** Choose **Same DB Table** or **External Supabase Project**. *(For External, paste the Project URL and the Edge Function Secret Name you used in Step B.)*
   - **Source Table Name:** Exact name of your delegates/registrations table (e.g., `registrations`).
   - **Full Name Column** & **Email Column:** Exact column names in that table (e.g., `full_name`, `email`).
   - **Events Column** *(or choose a **Default Fallback Event** if every row in that table belongs to a single event)*.
   - **Optional Profile Columns:** `Phone Column`, `College Column`, `Department Column`.
   - **Optional Filter Column = Value:** Useful if you only want paid/confirmed rows (e.g., `payment_status` = `paid`).
3. **Include Team Formation Info (Optional — Two Ways Supported):**
   - **If team info is a column on the same table:** Enter **Team Name Column** (e.g., `team_name`), **Team ID Column** (`team_id`), and/or **Team Members Column** (`team_members`).
   - **If your teams live in separate tables (`teams` + `team_members`):** Enter **Companion Teams Table** (e.g., `teams`) and/or **Companion Team Members Table** (e.g., `team_members`). The connector automatically matches teammates by email/team ID and groups all team members cleanly for Team Heads, Rankings, Delegates, and Kakatiya Chronicles *(while keeping Judges strictly blinded)*.
4. Click **Save Source Configuration**.

### Step D: Preview Safely & Sync

1. Click **Preview Rows** on your saved connector. Check that names, emails, matched events, and team names look accurate.
2. Choose your **Sync Mode**:
   - **Append / Update:** Safely adds new delegates and updates names/teams without removing anyone already registered.
   - **Synchronise:** Makes registrations for the synced event(s) match the external table (removing delegates dropped from the external table).
3. Click **Sync Now**. Synced delegates immediately appear in **Registered Delegates** and can sign in right away with their Google account.

