-- 0023_preview_cache_drive_freshness.sql
-- Tracks the Google Drive modifiedTime snapshot stored in submission-previews so in-place Google Docs edits auto-refresh.

ALTER TABLE public.submission_files
  ADD COLUMN IF NOT EXISTS preview_drive_modified_at text;
