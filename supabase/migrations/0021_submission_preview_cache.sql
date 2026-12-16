-- Migration 0021: Private Supabase Storage preview cache for instant pre-converted & prefetched screening documents

INSERT INTO storage.buckets (id, name, public)
VALUES ('submission-previews', 'submission-previews', false)
ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.submission_files
  ADD COLUMN IF NOT EXISTS preview_cache_path text,
  ADD COLUMN IF NOT EXISTS preview_cache_mime text,
  ADD COLUMN IF NOT EXISTS preview_cache_status text NOT NULL DEFAULT 'pending';

CREATE INDEX IF NOT EXISTS idx_submission_files_preview_cache_pending
  ON public.submission_files (submission_id, is_current)
  WHERE is_current = true AND preview_cache_status <> 'ready';

