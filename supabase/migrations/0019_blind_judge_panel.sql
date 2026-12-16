-- Migration 0019: Strict Judge title blinding + decluttered/differentiated Active vs Archive Team Head Drive folders

CREATE OR REPLACE FUNCTION public.get_judge_submissions(
  p_event_id uuid,
  p_round text DEFAULT 'prelims'
)
RETURNS TABLE (
  submission_id uuid,
  event_id uuid,
  submission_round text,
  blind_code char(5),
  title text,
  department text,
  status text,
  submission_type text,
  preview_mode text,
  drive_file_id text,
  drive_preview_url text,
  drive_url text,
  submitted_at timestamptz,
  structured_content jsonb,
  extracted_media jsonb,
  structured_status text,
  extra_file_heading text,
  extra_drive_file_id text,
  extra_drive_preview_url text,
  extra_original_filename text,
  extra_files jsonb,
  my_evaluation_id uuid,
  my_total_weighted_score numeric,
  my_overall_comment text,
  my_evaluated_at timestamptz,
  my_scores jsonb
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_profile_id uuid := public.current_profile_id();
  v_has_explicit_assignments boolean;
BEGIN
  IF v_profile_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized';
  END IF;

  IF NOT (public.is_platform_admin() OR public.has_event_role(p_event_id, 'judge')) THEN
    RAISE EXCEPTION 'Forbidden: Judge role required for event';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.judge_assignments ja
    WHERE ja.event_id = p_event_id
  ) INTO v_has_explicit_assignments;

  RETURN QUERY
  SELECT
    s.id AS submission_id,
    s.event_id,
    s.submission_round,
    s.blind_code,
    ('Submission ' || s.blind_code)::text AS title,
    COALESCE(s.department, public.normalize_medical_department(p.department)) AS department,
    s.status,
    CASE WHEN s.submission_round = 'finals' THEN ev.finals_submission_type ELSE ev.submission_type END AS submission_type,
    ev.preview_mode,
    COALESCE(s.drive_file_id, sf.object_path_or_file_id) AS drive_file_id,
    COALESCE(
      sf.drive_preview_url,
      CASE
        WHEN s.drive_file_id IS NOT NULL THEN 'https://drive.google.com/file/d/' || s.drive_file_id || '/preview'
        ELSE NULL
      END
    ) AS drive_preview_url,
    s.drive_url,
    s.submitted_at,
    sf.structured_content,
    sf.extracted_media,
    COALESCE(sf.structured_status, 'not_applicable') AS structured_status,
    (ef.visible_extra_files->0->>'heading')::text AS extra_file_heading,
    (ef.visible_extra_files->0->>'drive_file_id')::text AS extra_drive_file_id,
    (ef.visible_extra_files->0->>'drive_preview_url')::text AS extra_drive_preview_url,
    (ef.visible_extra_files->0->>'original_filename')::text AS extra_original_filename,
    COALESCE(ef.visible_extra_files, '[]'::jsonb) AS extra_files,
    e.id AS my_evaluation_id,
    e.total_weighted_score AS my_total_weighted_score,
    e.overall_comment AS my_overall_comment,
    e.submitted_at AS my_evaluated_at,
    COALESCE(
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
    ) AS my_scores
  FROM public.submissions s
  JOIN public.events ev ON ev.id = s.event_id
  JOIN public.profiles p ON p.id = s.participant_id
  LEFT JOIN public.submission_files sf
    ON sf.submission_id = s.id
    AND sf.file_slot = 'primary'
    AND sf.is_current = true
  LEFT JOIN LATERAL (
    SELECT jsonb_agg(
      jsonb_build_object(
        'slot_key', sf_e.file_slot_key,
        'heading', COALESCE(NULLIF(trim(COALESCE(sf_e.slot_heading, '')), ''), slot_cfg.heading, ev.extra_upload_heading, 'Additional File'),
        'drive_file_id', sf_e.object_path_or_file_id,
        'drive_preview_url', sf_e.drive_preview_url,
        'original_filename', sf_e.original_filename
      )
      ORDER BY COALESCE(slot_cfg.ord, 9999), sf_e.uploaded_at ASC
    ) AS visible_extra_files
    FROM public.submission_files sf_e
    LEFT JOIN LATERAL (
      SELECT
        (elem->>'heading') AS heading,
        COALESCE((elem->>'judges_can_view')::boolean, false) AS judges_can_view,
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
      AND (
        CASE
          WHEN jsonb_array_length(COALESCE(ev.extra_upload_slots, '[]'::jsonb)) > 0
            THEN COALESCE(
              slot_cfg.judges_can_view,
              (
                s.external_source IS NOT NULL
                AND NOT public.is_sensitive_extra_slot(sf_e.file_slot_key, sf_e.slot_heading)
              )
            )
          ELSE (
            COALESCE(ev.extra_upload_enabled, false)
            OR (
              s.external_source IS NOT NULL
              AND NOT public.is_sensitive_extra_slot(sf_e.file_slot_key, sf_e.slot_heading)
            )
          )
        END
      )
  ) ef ON true
  LEFT JOIN public.evaluations e
    ON e.submission_id = s.id
    AND e.judge_profile_id = v_profile_id
    AND e.is_active = true
  WHERE s.event_id = p_event_id
    AND s.submission_round = p_round
    AND s.status IN ('final', 'under_evaluation', 'evaluation_completed')
    AND (
      NOT v_has_explicit_assignments
      OR public.is_platform_admin()
      OR EXISTS (
        SELECT 1 FROM public.judge_assignments ja
        WHERE ja.event_id = p_event_id
          AND ja.judge_profile_id = v_profile_id
          AND (ja.submission_id = s.id OR ja.submission_id IS NULL)
      )
    )
  ORDER BY s.submitted_at ASC, s.blind_code ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_judge_submissions(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_judge_submissions(uuid, text) TO authenticated;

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
    COALESCE(s.department, public.normalize_medical_department(p.department)) AS department,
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
  JOIN public.profiles p ON p.id = s.participant_id
  JOIN public.evaluations e
    ON e.submission_id = s.id AND e.is_active = true
  WHERE s.event_id = p_event_id
    AND s.submission_round = p_round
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
    WHERE br.is_current = true AND br.file_slot <> 'extra'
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
    WHERE br.is_current = false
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

