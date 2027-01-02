-- 0030_finalist_drive_folder.sql
-- Tracks shared "finalist-<EventName>" Google Drive folders (anyone-with-link reader access)
-- and copied finalist submission files so Admins/Team Heads see a persistent clickable
-- Finalists folder link in Screening without duplicating files on repeated syncs.

CREATE TABLE IF NOT EXISTS public.finalist_drive_folders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  submission_round text NOT NULL DEFAULT 'prelims' CHECK (submission_round IN ('prelims', 'finals')),
  storage_node_id uuid NOT NULL REFERENCES public.storage_nodes(id) ON DELETE RESTRICT,
  folder_id text NOT NULL,
  folder_name text NOT NULL,
  anyone_shared boolean NOT NULL DEFAULT true,
  synced_files_count integer NOT NULL DEFAULT 0,
  last_synced_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_finalist_drive_folders_event_round
  ON public.finalist_drive_folders(event_id, submission_round);

ALTER TABLE public.finalist_drive_folders ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS finalist_drive_folders_read_staff ON public.finalist_drive_folders;
CREATE POLICY finalist_drive_folders_read_staff
  ON public.finalist_drive_folders
  FOR SELECT
  TO authenticated
  USING (public.is_platform_admin() OR public.has_event_role(event_id, 'team_head'));

CREATE TABLE IF NOT EXISTS public.finalist_drive_copies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  submission_round text NOT NULL DEFAULT 'prelims' CHECK (submission_round IN ('prelims', 'finals')),
  submission_id uuid NOT NULL REFERENCES public.submissions(id) ON DELETE CASCADE,
  source_file_id text NOT NULL,
  target_folder_id text NOT NULL,
  target_file_id text NOT NULL,
  copied_filename text NOT NULL,
  storage_node_id uuid NOT NULL REFERENCES public.storage_nodes(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_finalist_drive_copies_event_round_sub
  ON public.finalist_drive_copies(event_id, submission_round, submission_id);

ALTER TABLE public.finalist_drive_copies ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS finalist_drive_copies_read_staff ON public.finalist_drive_copies;
CREATE POLICY finalist_drive_copies_read_staff
  ON public.finalist_drive_copies
  FOR SELECT
  TO authenticated
  USING (public.is_platform_admin() OR public.has_event_role(event_id, 'team_head'));

-- Expose shared Finalists Drive folder link alongside Active Submissions, Extra, and Archive
-- in Screening -> Google Drive Folders (Admins & Team Heads only).
DROP FUNCTION IF EXISTS public.get_team_head_drive_folders(uuid, text);

CREATE FUNCTION public.get_team_head_drive_folders(
  p_event_id uuid,
  p_round text DEFAULT 'prelims'
)
RETURNS TABLE (
  folder_id text,
  label text,
  scope text,
  node_name text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT (public.is_platform_admin() OR public.has_event_role(p_event_id, 'team_head')) THEN
    RAISE EXCEPTION 'Forbidden: Admin or Team Head role required';
  END IF;

  RETURN QUERY
  WITH base_rows AS (
    SELECT
      sf.bucket_or_folder_id AS fid,
      sf.file_slot,
      sf.is_current,
      s.status AS sub_status,
      NULLIF(trim(COALESCE(sf.slot_heading, '')), '') AS heading,
      sn.node_name AS n_name,
      sf.uploaded_at
    FROM public.submission_files sf
    JOIN public.submissions s ON s.id = sf.submission_id
    JOIN public.storage_nodes sn ON sn.id = sf.storage_node_id
    WHERE s.event_id = p_event_id
      AND s.submission_round = p_round
      AND sn.provider_type = 'google_drive'
      AND sf.bucket_or_folder_id IS NOT NULL
      AND NOT sf.bucket_or_folder_id LIKE 'CONFIGURE_%'
  ),
  active_primary AS (
    SELECT
      br.fid AS folder_id,
      MAX(br.n_name) AS node_name,
      MAX(br.uploaded_at) AS latest_at,
      ROW_NUMBER() OVER (ORDER BY MAX(br.uploaded_at) DESC, br.fid ASC) AS rn,
      COUNT(*) OVER () AS cnt
    FROM base_rows br
    WHERE br.is_current = true AND br.sub_status <> 'archived' AND br.file_slot <> 'extra'
    GROUP BY br.fid
  ),
  finalists_folder AS (
    SELECT
      fdf.folder_id,
      fdf.folder_name AS label,
      'finalists'::text AS scope,
      sn.node_name,
      2 AS sort_group,
      1::bigint AS sort_ord
    FROM public.finalist_drive_folders fdf
    JOIN public.storage_nodes sn ON sn.id = fdf.storage_node_id
    WHERE fdf.event_id = p_event_id
      AND fdf.submission_round = p_round
  ),
  active_extra_raw AS (
    SELECT
      br.fid AS folder_id,
      COALESCE(MAX(br.heading), 'Additional File') AS raw_heading,
      MAX(br.n_name) AS node_name,
      MAX(br.uploaded_at) AS latest_at
    FROM base_rows br
    WHERE br.is_current = true
      AND br.sub_status <> 'archived'
      AND br.file_slot = 'extra'
      AND NOT EXISTS (SELECT 1 FROM active_primary ap WHERE ap.folder_id = br.fid)
    GROUP BY br.fid
  ),
  active_extra AS (
    SELECT
      aer.folder_id,
      aer.raw_heading,
      aer.node_name,
      aer.latest_at,
      ROW_NUMBER() OVER (PARTITION BY lower(aer.raw_heading) ORDER BY aer.latest_at DESC, aer.folder_id ASC) AS rn,
      COUNT(*) OVER (PARTITION BY lower(aer.raw_heading)) AS cnt
    FROM active_extra_raw aer
  ),
  archive_folders AS (
    SELECT
      br.fid AS folder_id,
      MAX(br.n_name) AS node_name,
      MAX(br.uploaded_at) AS latest_at,
      ROW_NUMBER() OVER (ORDER BY MAX(br.uploaded_at) DESC, br.fid ASC) AS rn,
      COUNT(*) OVER () AS cnt
    FROM base_rows br
    WHERE (br.is_current = false OR br.sub_status = 'archived')
      AND NOT EXISTS (SELECT 1 FROM active_primary ap WHERE ap.folder_id = br.fid)
      AND NOT EXISTS (SELECT 1 FROM active_extra ae WHERE ae.folder_id = br.fid)
    GROUP BY br.fid
  ),
  combined AS (
    SELECT
      ap.folder_id,
      CASE
        WHEN ap.cnt > 1 AND ap.rn > 1 THEN 'Active Submissions (Earlier ' || ap.rn || ')'
        ELSE 'Active Submissions'
      END AS label,
      'event_round'::text AS scope,
      ap.node_name,
      1 AS sort_group,
      ap.rn AS sort_ord
    FROM active_primary ap
    UNION ALL
    SELECT
      ff.folder_id,
      ff.label,
      ff.scope,
      ff.node_name,
      ff.sort_group,
      ff.sort_ord
    FROM finalists_folder ff
    UNION ALL
    SELECT
      ae.folder_id,
      CASE
        WHEN ae.cnt > 1 AND ae.rn > 1 THEN ae.raw_heading || ' (Earlier ' || ae.rn || ')'
        ELSE ae.raw_heading
      END AS label,
      'extra'::text AS scope,
      ae.node_name,
      3 AS sort_group,
      ae.rn AS sort_ord
    FROM active_extra ae
    UNION ALL
    SELECT
      af.folder_id,
      CASE
        WHEN af.cnt > 1 AND af.rn > 1 THEN 'Archive (Older Versions ' || af.rn || ')'
        ELSE 'Archive (Older Versions)'
      END AS label,
      'archive'::text AS scope,
      af.node_name,
      4 AS sort_group,
      af.rn AS sort_ord
    FROM archive_folders af
  )
  SELECT
    c.folder_id,
    c.label,
    c.scope,
    c.node_name
  FROM combined c
  ORDER BY c.sort_group ASC, c.sort_ord ASC, c.label ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_team_head_drive_folders(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_team_head_drive_folders(uuid, text) TO authenticated;
