# KRITI integration: ingest submissions, export results

Added 4 Dec 2026 for **kriti. 2027**. The KRITI registration site (kritikmc.com) collects abstracts; this dashboard
judges them. Two Edge Functions connect the two systems, both authenticated by a shared HMAC secret instead of a user
JWT. Nothing else in the product changes.

## Authentication

Both functions are `verify_jwt = false` in `supabase/config.toml` and check:

| Header | Value |
|---|---|
| `x-kriti-timestamp` | Unix seconds, within 300 seconds of now |
| `x-kriti-signature` | hex HMAC-SHA256 of `` `${timestamp}.${rawBody}` ``, keyed with `KRITI_INGEST_SECRET` |

Set the secret once per project:

```bash
npx supabase secrets set KRITI_INGEST_SECRET="<long random string>"
npx supabase functions deploy ingest-submission export-results --use-api
```

Errors use the project's usual shape: `{ "error": "…", "code": "…" }` (`BAD_SIGNATURE`, `STALE_SIGNATURE`,
`MISSING_SIGNATURE`, `INGEST_NOT_CONFIGURED`, `BAD_PAYLOAD`, `EVENT_NOT_FOUND`, `EVENT_NOT_ACCEPTING`, `IN_PROGRESS`,
`FILE_UNAVAILABLE`, `CHECKSUM_MISMATCH`, `EMPTY_SUBMISSION`, `INGEST_FAILED`, `EXPORT_FAILED`).

## `POST /functions/v1/ingest-submission`

One submission, or a withdrawal, from KRITI. The event is matched by `events.slug` = KRITI's event key, so create the
event here with the same slug (`ug-poster-infographics`, `ug-paper-presentation`, `pg-paper-presentation`,
`pg-poster-presentation`, `debate`, `hackathon`, `medtech-expo`, `symposium`).

```json
{
  "external_ref": "SUB-AB12CD",
  "external_source": "kriti",
  "event_key": "ug-poster-infographics",
  "round": "prelims",
  "action": "submitted",
  "submitted_at": "2026-12-10T09:30:00.000Z",
  "title": "A rare case of …",
  "participant": { "name": "Asha Rao", "email": "asha@example.invalid", "college": "GMC X" },
  "team": null,
  "texts": [{ "key": "abstract", "label": "Abstract", "text": "…" }],
  "files": [{ "item_key": "poster", "filename": "poster.pdf", "mime": "application/pdf",
              "bytes": 1200, "sha256": "…", "url": "https://<kriti>/storage/v1/object/sign/submissions/…" },
            { "item_key": "video", "filename": "video.mp4", "mime": "video/mp4",
              "bytes": 314572800, "drive_file_id": "1AbC…" }]
}
```

A file carries **either** a `url` (a file in KRITI's bucket) **or** a `drive_file_id` (a large video KRITI uploaded
straight to Drive). KRITI uploads videos with Node A's own refresh token, so they already sit in Node A's Drive.

- **Idempotent per `(external_source, external_ref)`**: a resend bumps the version and replaces the current files; it
  never creates a second submission. `submitted_at` is stored as sent.
- **Text-only submissions** are stored as a small `.txt` primary file whose `structured_content` holds the paragraphs,
  so judges read the abstract in the structured reader.
- **Participant**: a `profiles` row by email and an active `event_registrations` row; no Google account is needed.
- **Files** are downloaded from the short-lived links, checked by magic bytes, size and sha256, then stored through the
  normal storage routing. A file whose sha256 differs from the stated one is refused.
- **Drive videos** (`drive_file_id`) are never downloaded. The ingest reads Drive's metadata and copies the file inside
  Drive (`files.copy`) into `Prelims|Finals/<event>` on the KRITI Drive node (`KRITI_DRIVE_NODE_KEY`, default `node_a`),
  so the whole submission is stored on that node. Before copying it checks that the file sits in a KRITI upload folder
  (its folder's parent is `KRITI_DRIVE_FOLDER_ID`: an id alone can never copy one of this project's own stored files),
  is not trashed, has the size KRITI stated, is within the event's video limit (`video_max_file_size_bytes` /
  `finals_video_max_file_size_bytes`, default 100 MB) and is a video format the event accepts. The copy gets the same
  view-only preview access as any stored submission; KRITI's original keeps its own (private) permissions. If the
  request fails after a copy was made, the copy is deleted again. Without `KRITI_DRIVE_FOLDER_ID` every Drive file is
  refused with `503 DRIVE_NOT_CONFIGURED`, and a full node with `503 STORAGE_FULL` (KRITI retries both).
- **Attestation** files arrive with `item_key: "attestation"` and are stored as an `extra` slot (hidden from judges by
  default; add a slot with `judges_can_view` if they should see it).
- **Withdrawal** (`"action": "withdrawn"`) archives the submission.

Answers `202 { "ok": true, "status": "accepted", "external_ref": "…", "blind_code": "…", "submission_id": "…" }` as soon
as everything that can refuse the request has passed (signature, payload, event, judging not started, the stated file
types and sizes, Drive metadata, storage room) and the row is reserved as `uploading`. Downloading the linked files,
checking their bytes, copying into Drive, archiving the old version and finalising run in the background
(`EdgeRuntime.waitUntil`). A failure there rolls back like a failed request (copies deleted, the previous version
restored or the new row removed) and is logged as `kriti_ingest_error` in `audit_logs`. A resend of the same
`external_ref` while that runs gets `409 IN_PROGRESS`; an `uploading` row older than 10 minutes is taken over by the
next resend. Withdrawals stay synchronous (`200`).

## `POST /functions/v1/export-results`

```json
{ "event_keys": ["ug-poster-infographics"], "limit": 200 }
```

Answers `{ "ok": true, "results": [{ "external_ref": "…", "event_key": "…", "round": "prelims",
"status": "shortlisted" | "not_selected" | "under_review", "published_at": "…" }], "generated_at": "…" }`.

- **Shortlist truth** is `event_registrations.is_finalist && finalist_published`; `evaluation_completed` alone is never
  treated as shortlisted.
- **No personal data leaves**: no names, emails, colleges or scores.
- Results are a current snapshot; `published_at` is the latest publish for that event.

## Setup checklist

1. `npx supabase db push --remote` (migration `0017_external_submission_refs.sql`).
2. Set `KRITI_INGEST_SECRET` (the same value goes in the KRITI site's Vercel env as `SCREENING_SHARED_SECRET`).
3. For Drive videos, set `KRITI_DRIVE_FOLDER_ID` to the KRITI site's `STORAGE_NODE_A_DRIVE_FOLDER_ID` (the folder its
   per-event upload folders live in). Set `KRITI_DRIVE_NODE_KEY` only if that Drive account is not `node_a`.
4. Deploy the two functions: `npx supabase functions deploy ingest-submission export-results`. Both have
   `verify_jwt = false` in `supabase/config.toml`, because KRITI signs each call with the HMAC instead of a JWT.
5. Create the events here with slugs matching KRITI's event keys, set their preview mode to `structured_copy` for
   text-only abstracts, and set `accepted_extensions` / size limits to accept what KRITI sends (PDF, DOCX, PPTX, MP4),
   including the video limits for the video events. KRITI accepts videos up to 200 MB (MB = 1024 × 1024 bytes on
   both sides), so set **Debate** `video_max_file_size_bytes` (prelims) and **Hackathon**
   `finals_video_max_file_size_bytes` to 200 MB. Left unset, the ingest allows 100 MB and refuses a larger video.
6. Add judges (`event_roles`) with the Google accounts they will sign in with, and the rubric per event.
