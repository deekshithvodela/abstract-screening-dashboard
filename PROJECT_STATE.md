# Project State

## Project Identity
- **Project name:** Centralised Multi-Event Abstract Submission, Screening & Judging Platform (initial deployment: KRITI 2027)
- **Purpose:** Production-ready, reusable multi-event platform for academic abstract & debate video submission, blinded judging, configurable rubrics, Prelims-to-Finals ranking & shortlisting, Kakatiya Chronicles structured copy-paste extraction, and analytics.
- **Current phase:** Phase 5 — Final UI/UX, Accessibility, Security & Production Readiness Hardening
- **Location:** `.` (Workspace root)
- **Technology stack:** React, Vite, TypeScript, Progressive Web App (`vite-plugin-pwa`), Supabase (PostgreSQL, Auth with Google OAuth, RLS, Edge Functions), Google Drive API v3 (OAuth Refresh Token Storage Nodes), PDF.js (`pdfjs-dist`), Recharts, QRCode (`qrcode`), Vitest.

## Project Goal
Deliver a strongly typed, database-secured, multi-event submission, screening, and judging platform preserving the visual language and interaction patterns of `deekshithvodela/assignment-screening-appscript-webapp` while replacing Google Sheets / Apps Script with Supabase PostgreSQL + RLS + Edge Functions + modular Google Drive Storage Nodes.

## Current State
- Implementation plan covers Sections 1–54 (`implementation_plan.md`).
- Schema migrations `0001`–`0017`, 13 Deno Edge Functions (the KRITI bridge adds `ingest-submission` and `export-results`, HMAC-authenticated; see `docs/kriti-integration.md`) (`verify-access`, `import-participants`, `sync-external-delegates`, `submit-abstract`, `submit-debate-video`, `submit-video-file`, `upload-extra-file`, `update-finalists`, `reopen-submission`, `storage-admin`, `extract-chronicles`), Finals round non-PII lock-only submission copy (`FINALS_ROUND_SUBMISSION_WARNING` / `FINALS_ROUND_SUBMISSION_ACK_TEXT` with Prelims blinding intact), per-slot Additional File **Prelims / Finals** round toggle checkboxes (`include_in_prelims` / `include_in_finals`), alternating delegate dashboard event cards (`.participant-event-card.is-alt`), Dark Mode contrast & native-control optimization (`--primary-ink`, `--success-card-bg`, `color-scheme: light | dark`, file input button styling), per-event Kakatiya Chronicles **High-Res Image Display** (`chronicles_display_mode`: PDF/poster/Office-to-PNG copy-paste viewer via `pdfjs-dist` + CORS-free `extract-chronicles` media proxy) and **Prelims / Finals Round** toggle (`chronicles_round`), Admin **Edit Delegate Details** modal (`updateDelegateDetails` across `profiles` & `event_registrations` in live Supabase and local sandbox), de-cluttered `Rankings & Finalists` (`RankingDashboard.tsx` with button-triggered `Judge Coverage` & `Rank Range Shortlist`, `Finalists Only` filter pills/search, fixed `Not Shortlisted` status, and dedicated `Export Finalists CSV`), participant-side `blind_code` redaction (omitted from `fetchMySubmissions`, submission Edge Function JSON responses, and delegate receipt/preview UI), KDE Plasma Breeze Light & Dark theme (`ThemeProvider` + `[data-theme="dark"]` + hairline `.data-table` + compact `.col-score`/3-line `.title-clamp-3` + database-style RBAC directory + `.plasma-meter` score/capacity bars), scrollbar-compensated `useBodyScrollLock` & consistent `.table-skeleton` loaders, restructured Admin Dashboard with URL `?tab=` sync, button-triggered Create/Edit/Rubric/Allocate/Import panels, separated `Delegates & Import` vs `Submissions` tabs, Storage Node removal (`delete_node` with active & file-reference guards), MIT `LICENSE` + LinkedIn copyright + responsive login-only Privacy Policy & Disclosure modals, Google Drive video link verification, direct browser-to-Drive resumable video file upload (`video_file` with dedicated `25/50/100/200/500 MB` selector), extended upload formats + multi-slot per-event Additional File Uploads, Admin Root / Team Head Drive folder access sync, Same-DB/External Supabase delegate & team connector, and local test sandbox (`VITE_LOCAL_TEST_BYPASS=true`, dev-only) are implemented cleanly in `.`.

## Architecture
- **Single Primary Supabase Project:** Holds all PostgreSQL tables, RLS policies, `SECURITY DEFINER` Judge-blinded RPCs, Auth, and Deno Edge Functions.
- **Modular Storage Abstraction (`StorageService`):** Routes uploads across dedicated Gmail-backed Google Drive Storage Nodes (`Node A` active, `Node B` standby) via server-side OAuth 2.0 Refresh Tokens (`provider_type: 'google_drive'`), with `SupabaseStorageProvider` supported behind the same interface.
- **Document Preview & Kakatiya Chronicles:**
  - Standard abstract events use blind-named (`<blind_code>_<uuid>.<ext>`), view-only (`anyone` + `reader`) Google Drive `/preview` embeds.
  - Kakatiya Chronicles (`preview_mode = 'structured_copy'`) renders clean plain-text paragraph cards with per-paragraph Copy + extracted image Copy/Download buttons in a zero-overlap/zero-layout-shift layout, plus an `"Open Original Preview ↗"` header link.
- **Prelims & Finals:** Events support `'single_round'` or `'prelims_and_finals'`, round-scoped rubrics, Ranking Dashboard (`RANK()`), Rank X–Y group shortlisting + individual finalist toggles, and gated Finals submission.

## Core Decisions
| Decision | Reason | Status | Affected Area |
| :--- | :--- | :--- | :--- |
| Primary DB + Auth on single Supabase project | Single source of truth, normalized schema, strict RLS | Active | `supabase/migrations`, `src/services` |
| Google Drive Storage Nodes via dedicated Gmail OAuth Refresh Tokens | User has no Workspace Shared Drive; abstracts are view-only blind-named; avoids external Gotenberg/CloudConvert server | Active | `supabase/functions/_shared/storage` |
| Strict DB-enforced Judge Blinding via `SECURITY DEFINER` RPCs | Prevents PII leakage even on direct PostgREST queries; Judges see only Blind ID, Title, and Canonical Department | Active | `supabase/migrations`, `src/services` |
| Kakatiya Chronicles `structured_copy` clean reader + original preview link + QR code | Dedicated `is_chronicles_team` workspace showing shortlisted participants across Prelims/Finals with Canva copy & Drive preview QR | Active | `docxExtractor.ts`, `StructuredCopyReader.tsx`, `KakatiyaChroniclesPage.tsx` |
| Prelims → Finals with Group Range + Individual Shortlisting & Manual Publish/Revoke | Supports multi-stage events with cutoff shortlisting (e.g. Rank 1–25), manual delegate notification push/revoke | Active | `RankingDashboard.tsx`, `update-finalists` |
| Canonical Medical Department Normalization | `departments` table + `normalize_medical_department()` DB trigger + Edge/frontend canonical registry ensures one normalized value per specialty | Active | `0006_canonical_departments.sql`, `departments.ts`, `FinalSubmissionWizard.tsx` |

## Constraints
- Never expose `service_role` keys or Google OAuth secrets in frontend code or `PROJECT_STATE.md`.
- Judges must NEVER receive participant PII (`participant_id`, name, email, phone, college, registration IDs).
- One final submission per participant per event round (`submission_round`), permanently read-only unless explicitly reopened by an administrator with audit logging.
- Default max file size 5 MB (configurable formats across `.doc`, `.docx`, `.ppt`, `.pptx`, `.pdf`, `.jpg`, `.jpeg`, `.png`, `.webp`, and per-event limits/extra upload slots).
- PWA service worker must NEVER cache API responses, signed URLs, documents, PII, or scores (`NetworkOnly`).
- Never execute mutating git commands without explicit per-prompt user authorization.

## Preserve / Do Not Touch
- Reference screening design tokens (`#1f7e8c` teal palette, 2-panel desktop grid / mobile stack, Previous/Next navigation, dynamic rubric grid, re-evaluation workflow).

## Completed
- Phase 1: Workspace & GitHub reference repo audit.
- Phase 2: Approved architecture & implementation plan.
- Phase 3: Full PostgreSQL migrations (`0001`–`0017`) + RLS + blinded/ranking/analytics RPCs, Deno Edge Functions, Google Drive Storage Node abstraction, Kakatiya Chronicles `StructuredCopyReader`, Prelims/Finals submission & ranking/shortlisting workflow, React/Vite/TS PWA UI, and unit/component tests.
- Refinements & Hardening (Sections 10–54): Cross-event Kakatiya Chronicles (`is_chronicles_team`, v2 extraction metadata/lists, auto-upgrade, per-event `chronicles_display_mode` High-Res Image PNG rendering for PDFs/posters via `pdfjs-dist` & CORS-free Edge proxy, per-event `chronicles_round` Prelims/Finals toggle), Finals round non-PII lock-only submission messaging (retaining Prelims blinded notices), per-slot Additional File Prelims/Finals round toggle checkboxes, alternating delegate event card shading, Dark Mode contrast & native control optimization, Judge View Scores Re-evaluate & filtering, Admin Edit Scores tab (with judge/edited/search filters), manual Publish/Revoke shortlist notifications, canonical Department dropdown + DB normalization, Same-DB / External Supabase delegate & team formation connector (`sync-external-delegates`), Admin Edit Delegate Details modal (`ParticipantImport.tsx` + `importExportService.ts`), de-cluttered `Rankings & Finalists` + dedicated `Export Finalists CSV` (`RankingDashboard.tsx`), MIT `LICENSE` + hyperlinked `Deekshith Vodela` copyright + responsive login-only Privacy Policy & Disclosure modals (`LoginLegalModal.tsx`), Google Drive video verifier placeholder guard + Node A/B OAuth fallback (`GoogleDriveVerifier.ts`), direct video file upload (`video_file`, Drive resumable upload via `submit-video-file`, dedicated `25–500 MB` video size selector, `.mp4`/`.mov`/`.webm`/`.mkv`/`.avi`/`.m4v` magic-byte checks), KDE Plasma Breeze Light & Dark Mode UI + non-chunky hairline tables + compact score columns & 3-line title clamp + inline score/capacity meters, Admin Dashboard tab audit & restructure (`Submissions` split out into dedicated `SubmissionManagement.tsx`, CSV file upload + button-triggered Import & External DB panels in `ParticipantImport.tsx`, button-triggered Event Editor & Rubric Builder + Archive `ConfirmModal` + aligned Rubric rows in `EventManager.tsx`, database-style RBAC directory + button-triggered Allocate panel in `RoleManager.tsx`, Remove Storage Node in `StorageManagement.tsx` + `storage-admin`), full participant `blind_code` redaction (UI, PostgREST query, submit Edge Functions, sandbox), scrollbar-compensated `useBodyScrollLock` & `.table-skeleton` layout-shift fixes, and aligned deployment/setup documentation (`docs/`).

## In Progress
- Deployment provisioning (Supabase project setup, Google OAuth, Gmail Storage Node refresh tokens).

## Open Issues
- None yet.

## Known Findings
- Standard GCP Service Accounts have 0 GB Drive quota on `@gmail.com`; dedicated Gmail accounts with OAuth Refresh Tokens (and GCP OAuth Consent Screen set to "In Production") avoid 7-day token expiry and quota errors.

## Important Files / Components
- `supabase/migrations/` — PostgreSQL schema, constraints, RLS, blinded RPCs, ranking RPCs.
- `supabase/functions/` — Deno Edge Functions for auth whitelist, import, atomic submission, Drive storage routing, DOCX extraction, finalists, reopening, storage admin.
- `src/` — React + TypeScript PWA organized into `styles/`, `types/`, `config/`, `services/`, `hooks/`, `utils/`, `components/`, `pages/`.

## Dependencies / External Systems
- Primary Supabase Project (PostgreSQL, Auth Google OAuth, Edge Functions).
- Google Cloud Console Project (OAuth Client ID/Secret in Production mode, Drive API v3).
- Dedicated Gmail Drive Node A & Node B accounts.

## Verification Status
- TypeScript (`npm run typecheck`): PASS (`tsc --noEmit`)
- Unit & Component Tests (`npx vitest run --reporter=dot`): PASS (26 test files, 96 tests passed; mocked `npm:jszip@3.10.1` and fetch/Supabase where noted)
- Production Build + PWA (`npm run build`): PASS (`tsc -b && vite build`, 2168 modules transformed, 50 PWA precache entries)
- Live Supabase RLS / OAuth / Drive E2E: NOT RUN (managed live in user's Supabase project / Vercel deployment)

## Next Direction
- Push migrations `0014_multi_extra_uploads_and_judge_visibility.sql` & `0015_video_file_submission_type.sql` (`npx supabase db push --remote`) and deploy Edge Functions (`submit-abstract`, `submit-debate-video`, `submit-video-file`, `upload-extra-file`, `storage-admin`) with `npx supabase functions deploy ... --use-api`, then commit/push when authorized.
