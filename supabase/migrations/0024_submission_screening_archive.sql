-- 0024_submission_screening_archive.sql
-- Adds Admin-only Remove-from-Screening (archive) & Reinstate metadata + RPC role-wide exclusion.

ALTER TABLE public.submissions
  ADD COLUMN IF NOT EXISTS archived_previous_status text,
  ADD COLUMN IF NOT EXISTS archive_reason text,
  ADD COLUMN IF NOT EXISTS archived_at timestamptz,
  ADD COLUMN IF NOT EXISTS archived_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL;

ALTER TABLE public.submission_files
  ADD COLUMN IF NOT EXISTS pre_archive_folder_id text;

DROP FUNCTION IF EXISTS public.get_team_head_submissions(uuid, text);
DROP FUNCTION IF EXISTS public.get_team_head_submissions(uuid, text, boolean);

CREATE FUNCTION public.get_team_head_submissions(
  p_event_id uuid,
  p_round text DEFAULT 'prelims',
  p_include_archived boolean DEFAULT false
)
RETURNS TABLE (
  submission_id uuid,
  event_id uuid,
  submission_round text,
  participant_id uuid,
  participant_name text,
  participant_email text,
  phone text,
  college text,
  department text,
  team_id text,
  team_name text,
  team_role text,
  team_members jsonb,
  blind_code char(5),
  title text,
  status text,
  is_locked boolean,
  is_finalist boolean,
  submission_version integer,
  submission_type text,
  preview_mode text,
  drive_file_id text,
  drive_folder_id text,
  drive_preview_url text,
  drive_url text,
  submitted_at timestamptz,
  reopen_reason text,
  structured_content jsonb,
  extracted_media jsonb,
  structured_status text,
  extra_file_heading text,
  extra_drive_file_id text,
  extra_drive_folder_id text,
  extra_drive_preview_url text,
  extra_original_filename text,
  extra_files jsonb,
  evaluations jsonb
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
  SELECT
    s.id AS submission_id,
    s.event_id,
    s.submission_round,
    s.participant_id,
    p.full_name AS participant_name,
    p.email::text AS participant_email,
    p.phone,
    p.college,
    CASE
      WHEN COALESCE(ev.requires_department, false) = true THEN
        COALESCE(
          s.department,
          CASE WHEN p.department IS NOT NULL THEN public.normalize_medical_department(p.department) END,
          p.department
        )
      ELSE NULL::text
    END AS department,
    reg.team_id,
    reg.team_name,
    reg.team_role,
    reg.team_members,
    s.blind_code,
    s.title,
    s.status,
    s.is_locked,
    COALESCE(reg.is_finalist, false) AS is_finalist,
    s.submission_version,
    CASE WHEN s.submission_round = 'finals' THEN ev.finals_submission_type ELSE ev.submission_type END AS submission_type,
    ev.preview_mode,
    COALESCE(s.drive_file_id, sf.object_path_or_file_id) AS drive_file_id,
    CASE WHEN sn.provider_type = 'google_drive' THEN sf.bucket_or_folder_id ELSE NULL END AS drive_folder_id,
    COALESCE(
      sf.drive_preview_url,
      CASE
        WHEN s.drive_file_id IS NOT NULL THEN 'https://drive.google.com/file/d/' || s.drive_file_id || '/preview'
        ELSE NULL
      END
    ) AS drive_preview_url,
    s.drive_url,
    s.submitted_at,
    s.reopen_reason,
    sf.structured_content,
    sf.extracted_media,
    COALESCE(sf.structured_status, 'not_applicable') AS structured_status,
    (ef.all_extra_files->0->>'heading')::text AS extra_file_heading,
    (ef.all_extra_files->0->>'drive_file_id')::text AS extra_drive_file_id,
    (ef.all_extra_files->0->>'drive_folder_id')::text AS extra_drive_folder_id,
    (ef.all_extra_files->0->>'drive_preview_url')::text AS extra_drive_preview_url,
    (ef.all_extra_files->0->>'original_filename')::text AS extra_original_filename,
    COALESCE(ef.all_extra_files, '[]'::jsonb) AS extra_files,
    COALESCE(
      (
        SELECT jsonb_agg(
          jsonb_build_object(
            'evaluation_id', e.id,
            'judge_profile_id', e.judge_profile_id,
            'judge_name', jp.full_name,
            'judge_email', jp.email::text,
            'version_number', e.version_number,
            'total_weighted_score', e.total_weighted_score,
            'overall_comment', e.overall_comment,
            'submitted_at', e.submitted_at,
            'scores', COALESCE(
              (
                SELECT jsonb_agg(
                  jsonb_build_object(
                    'criterion_id', es.criterion_id,
                    'score_numeric', es.score_numeric,
                    'score_label', es.score_label,
                    'comment', es.comment
                  )
                )
                FROM public.evaluation_scores es
                WHERE es.evaluation_id = e.id
              ),
              '[]'::jsonb
            )
          ) ORDER BY e.submitted_at DESC
        )
        FROM public.evaluations e
        JOIN public.profiles jp ON jp.id = e.judge_profile_id
        WHERE e.submission_id = s.id AND e.is_active = true
      ),
      '[]'::jsonb
    ) AS evaluations
  FROM public.submissions s
  JOIN public.events ev ON ev.id = s.event_id
  JOIN public.profiles p ON p.id = s.participant_id
  LEFT JOIN public.event_registrations reg
    ON reg.event_id = s.event_id AND reg.profile_id = s.participant_id
  LEFT JOIN public.submission_files sf
    ON sf.submission_id = s.id
    AND sf.file_slot = 'primary'
    AND sf.is_current = true
  LEFT JOIN public.storage_nodes sn
    ON sn.id = sf.storage_node_id
  LEFT JOIN LATERAL (
    SELECT jsonb_agg(
      jsonb_build_object(
        'slot_key', sf_e.file_slot_key,
        'heading', COALESCE(NULLIF(trim(COALESCE(sf_e.slot_heading, '')), ''), slot_cfg.heading, ev.extra_upload_heading, 'Additional File'),
        'drive_file_id', sf_e.object_path_or_file_id,
        'drive_folder_id', CASE WHEN sn_e.provider_type = 'google_drive' THEN sf_e.bucket_or_folder_id ELSE NULL END,
        'drive_preview_url', sf_e.drive_preview_url,
        'original_filename', sf_e.original_filename
      )
      ORDER BY COALESCE(slot_cfg.ord, 9999), sf_e.uploaded_at ASC
    ) AS all_extra_files
    FROM public.submission_files sf_e
    LEFT JOIN public.storage_nodes sn_e
      ON sn_e.id = sf_e.storage_node_id
    LEFT JOIN LATERAL (
      SELECT
        (elem->>'heading') AS heading,
        ord
      FROM jsonb_array_elements(COALESCE(ev.extra_upload_slots, '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
      WHERE elem->>'id' = sf_e.file_slot_key
         OR (
           sf_e.slot_heading IS NOT NULL
           AND lower(trim(COALESCE(elem->>'heading', ''))) = lower(trim(sf_e.slot_heading))
         )
      ORDER BY CASE WHEN elem->>'id' = sf_e.file_slot_key THEN 0 ELSE 1 END, ord ASC
      LIMIT 1
    ) slot_cfg ON true
    WHERE sf_e.submission_id = s.id
      AND sf_e.file_slot = 'extra'
      AND sf_e.is_current = true
  ) ef ON true
  WHERE s.event_id = p_event_id
    AND s.submission_round = p_round
    AND s.status <> 'uploading'
    AND (
      (COALESCE(p_include_archived, false) = true AND public.is_platform_admin())
      OR s.status <> 'archived'
    )
  ORDER BY s.submitted_at DESC NULLS LAST, p.full_name ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_team_head_submissions(uuid, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_team_head_submissions(uuid, text, boolean) TO authenticated;

CREATE OR REPLACE FUNCTION public.get_judge_scores(
  p_event_id uuid,
  p_round text DEFAULT 'prelims'
)
RETURNS TABLE (
  evaluation_id uuid,
  submission_id uuid,
  blind_code char(5),
  title text,
  department text,
  is_own_evaluation boolean,
  judge_label text,
  version_number integer,
  total_weighted_score numeric,
  submitted_at timestamptz,
  scores jsonb
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_profile_id uuid := public.current_profile_id();
  v_allow_cross boolean;
BEGIN
  IF v_profile_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized';
  END IF;

  IF NOT (public.is_platform_admin() OR public.has_event_role(p_event_id, 'judge')) THEN
    RAISE EXCEPTION 'Forbidden';
  END IF;

  SELECT allow_cross_judge_scores INTO v_allow_cross
  FROM public.events WHERE id = p_event_id;

  RETURN QUERY
  SELECT
    e.id AS evaluation_id,
    s.id AS submission_id,
    s.blind_code,
    ('Submission ' || s.blind_code)::text AS title,
    CASE
      WHEN COALESCE(ev.requires_department, false) = true THEN
        COALESCE(s.department, public.normalize_medical_department(p.department))
      ELSE NULL::text
    END AS department,
    (e.judge_profile_id = v_profile_id) AS is_own_evaluation,
    CASE
      WHEN e.judge_profile_id = v_profile_id THEN 'You'
      ELSE 'Peer Judge'
    END AS judge_label,
    e.version_number,
    e.total_weighted_score,
    e.submitted_at,
    COALESCE(
      (
        SELECT jsonb_agg(
          jsonb_build_object(
            'criterion_id', es.criterion_id,
            'score_numeric', es.score_numeric,
            'score_label', es.score_label
          )
        )
        FROM public.evaluation_scores es
        WHERE es.evaluation_id = e.id
      ),
      '[]'::jsonb
    ) AS scores
  FROM public.submissions s
  JOIN public.events ev ON ev.id = s.event_id
  JOIN public.profiles p ON p.id = s.participant_id
  JOIN public.evaluations e
    ON e.submission_id = s.id AND e.is_active = true
  WHERE s.event_id = p_event_id
    AND s.submission_round = p_round
    AND s.status IN ('final', 'under_evaluation', 'evaluation_completed')
    AND (
      e.judge_profile_id = v_profile_id
      OR COALESCE(v_allow_cross, false) = true
      OR public.is_platform_admin()
    )
  ORDER BY s.blind_code ASC, e.submitted_at DESC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_judge_scores(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_judge_scores(uuid, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.get_team_head_drive_folders(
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
      ae.folder_id,
      CASE
        WHEN ae.cnt > 1 AND ae.rn > 1 THEN ae.raw_heading || ' (Earlier ' || ae.rn || ')'
        ELSE ae.raw_heading
      END AS label,
      'extra'::text AS scope,
      ae.node_name,
      2 AS sort_group,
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
      3 AS sort_group,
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

CREATE OR REPLACE FUNCTION public.get_event_analytics(
  p_event_id uuid DEFAULT NULL,
  p_round text DEFAULT 'prelims'
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_total_registered bigint := 0;
  v_total_submissions bigint := 0;
  v_pending_submissions bigint := 0;
  v_completed_submissions bigint := 0;
  v_pending_evaluations bigint := 0;
  v_completed_evaluations bigint := 0;
  v_avg_score numeric := 0;
  v_eval_pct numeric := 0;
  v_distribution jsonb := '[]'::jsonb;
  v_judge_progress jsonb := '[]'::jsonb;
BEGIN
  IF p_event_id IS NULL THEN
    IF NOT public.is_platform_admin() THEN
      RAISE EXCEPTION 'Forbidden: Platform Admin required for cross-event analytics';
    END IF;
  ELSE
    IF NOT (public.is_platform_admin() OR public.has_event_role(p_event_id, 'team_head')) THEN
      RAISE EXCEPTION 'Forbidden: Admin or Team Head required';
    END IF;
  END IF;

  SELECT COUNT(*) INTO v_total_registered
  FROM public.event_registrations reg
  WHERE reg.status = 'active'
    AND (p_event_id IS NULL OR reg.event_id = p_event_id)
    AND (p_round = 'prelims' OR reg.is_finalist = true);

  SELECT COUNT(*) INTO v_total_submissions
  FROM public.submissions s
  WHERE s.submission_round = p_round
    AND s.status IN ('final', 'under_evaluation', 'evaluation_completed')
    AND (p_event_id IS NULL OR s.event_id = p_event_id);

  v_completed_submissions := v_total_submissions;
  v_pending_submissions := GREATEST(v_total_registered - v_total_submissions, 0);

  SELECT COUNT(*) INTO v_completed_evaluations
  FROM public.submissions s
  WHERE s.submission_round = p_round
    AND s.status IN ('final', 'under_evaluation', 'evaluation_completed')
    AND (p_event_id IS NULL OR s.event_id = p_event_id)
    AND EXISTS (
      SELECT 1 FROM public.evaluations e
      WHERE e.submission_id = s.id AND e.is_active = true
    );

  v_pending_evaluations := GREATEST(v_total_submissions - v_completed_evaluations, 0);

  IF v_total_submissions > 0 THEN
    v_eval_pct := ROUND((v_completed_evaluations::numeric / v_total_submissions::numeric) * 100, 1);
  END IF;

  SELECT COALESCE(ROUND(AVG(e.total_weighted_score), 2), 0) INTO v_avg_score
  FROM public.evaluations e
  JOIN public.submissions s ON s.id = e.submission_id
  WHERE e.is_active = true
    AND s.submission_round = p_round
    AND s.status IN ('final', 'under_evaluation', 'evaluation_completed')
    AND (p_event_id IS NULL OR s.event_id = p_event_id);

  SELECT COALESCE(jsonb_agg(jsonb_build_object('range', bucket_label, 'count', cnt) ORDER BY bucket_order), '[]'::jsonb)
  INTO v_distribution
  FROM (
    SELECT
      CASE
        WHEN e.total_weighted_score < 10 THEN '0–9'
        WHEN e.total_weighted_score < 20 THEN '10–19'
        WHEN e.total_weighted_score < 30 THEN '20–29'
        WHEN e.total_weighted_score < 40 THEN '30–39'
        ELSE '40+'
      END AS bucket_label,
      CASE
        WHEN e.total_weighted_score < 10 THEN 1
        WHEN e.total_weighted_score < 20 THEN 2
        WHEN e.total_weighted_score < 30 THEN 3
        WHEN e.total_weighted_score < 40 THEN 4
        ELSE 5
      END AS bucket_order,
      COUNT(*) AS cnt
    FROM public.evaluations e
    JOIN public.submissions s ON s.id = e.submission_id
    WHERE e.is_active = true
      AND s.submission_round = p_round
      AND s.status IN ('final', 'under_evaluation', 'evaluation_completed')
      AND (p_event_id IS NULL OR s.event_id = p_event_id)
    GROUP BY bucket_label, bucket_order
  ) dist;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'judge_id', jp.id,
        'judge_name', jp.full_name,
        'judge_email', jp.email::text,
        'completed_count', COALESCE(jc.completed_cnt, 0),
        'total_submissions', v_total_submissions
      ) ORDER BY jp.full_name
    ),
    '[]'::jsonb
  ) INTO v_judge_progress
  FROM (
    SELECT DISTINCT er.profile_id
    FROM public.event_roles er
    WHERE er.role = 'judge'
      AND er.is_active = true
      AND (p_event_id IS NULL OR er.event_id = p_event_id)
  ) judges
  JOIN public.profiles jp ON jp.id = judges.profile_id
  LEFT JOIN (
    SELECT e.judge_profile_id, COUNT(*) AS completed_cnt
    FROM public.evaluations e
    JOIN public.submissions s ON s.id = e.submission_id
    WHERE e.is_active = true
      AND s.submission_round = p_round
      AND s.status IN ('final', 'under_evaluation', 'evaluation_completed')
      AND (p_event_id IS NULL OR s.event_id = p_event_id)
    GROUP BY e.judge_profile_id
  ) jc ON jc.judge_profile_id = jp.id;

  RETURN jsonb_build_object(
    'total_registered', v_total_registered,
    'total_submissions', v_total_submissions,
    'pending_submissions', v_pending_submissions,
    'completed_submissions', v_completed_submissions,
    'pending_evaluations', v_pending_evaluations,
    'completed_evaluations', v_completed_evaluations,
    'evaluation_completion_pct', v_eval_pct,
    'average_score', v_avg_score,
    'score_distribution', v_distribution,
    'judge_progress', v_judge_progress
  );
END;
$$;
