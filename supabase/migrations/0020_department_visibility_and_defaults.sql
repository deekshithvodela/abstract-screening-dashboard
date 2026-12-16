-- Migration 0020: Gate department visibility strictly on events.requires_department + default off for uncollected events

ALTER TABLE public.events
  ALTER COLUMN requires_department SET DEFAULT false;

-- For existing events that never collected department values on submissions, turn requires_department off
UPDATE public.events ev
SET requires_department = false
WHERE ev.requires_department = true
  AND NOT EXISTS (
    SELECT 1
    FROM public.submissions s
    WHERE s.event_id = ev.id
      AND NULLIF(trim(COALESCE(s.department, '')), '') IS NOT NULL
  );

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
    CASE
      WHEN COALESCE(ev.requires_department, false) = true
        THEN COALESCE(s.department, public.normalize_medical_department(p.department))
      ELSE NULL::text
    END AS department,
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
  v_requires_dept boolean;
BEGIN
  IF v_profile_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized';
  END IF;

  IF NOT (public.is_platform_admin() OR public.has_event_role(p_event_id, 'judge')) THEN
    RAISE EXCEPTION 'Forbidden';
  END IF;

  SELECT allow_cross_judge_scores, COALESCE(requires_department, false)
  INTO v_allow_cross, v_requires_dept
  FROM public.events WHERE id = p_event_id;

  RETURN QUERY
  SELECT
    e.id AS evaluation_id,
    s.id AS submission_id,
    s.blind_code,
    ('Submission ' || s.blind_code)::text AS title,
    CASE
      WHEN v_requires_dept = true
        THEN COALESCE(s.department, public.normalize_medical_department(p.department))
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

CREATE OR REPLACE FUNCTION public.get_team_head_submissions(
  p_event_id uuid,
  p_round text DEFAULT 'prelims'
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
  ORDER BY s.submitted_at DESC NULLS LAST, p.full_name ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_team_head_submissions(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_team_head_submissions(uuid, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.get_event_rankings(
  p_event_id uuid,
  p_round text DEFAULT 'prelims'
)
RETURNS TABLE (
  rank_position bigint,
  is_tied boolean,
  submission_id uuid,
  registration_id uuid,
  participant_id uuid,
  participant_name text,
  participant_email text,
  college text,
  department text,
  team_id text,
  team_name text,
  team_members jsonb,
  blind_code char(5),
  title text,
  submission_status text,
  submitted_at timestamptz,
  evaluations_count bigint,
  avg_weighted_score numeric,
  total_score_sum numeric,
  min_score numeric,
  max_score numeric,
  is_finalist boolean,
  finalist_published boolean,
  finalist_published_at timestamptz,
  finalist_selection_method text,
  finalist_selected_at timestamptz,
  criterion_averages jsonb
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_requires_dept boolean;
BEGIN
  IF NOT (public.is_platform_admin() OR public.has_event_role(p_event_id, 'team_head')) THEN
    RAISE EXCEPTION 'Forbidden: Admin or Team Head access required for rankings';
  END IF;

  SELECT COALESCE(requires_department, false)
  INTO v_requires_dept
  FROM public.events WHERE id = p_event_id;

  RETURN QUERY
  WITH excluded_judges AS (
    SELECT rge.judge_profile_id
    FROM public.ranking_judge_exclusions rge
    WHERE rge.event_id = p_event_id
      AND rge.submission_round = p_round
  ),
  eligible_evals AS (
    SELECT
      e.id AS evaluation_id,
      e.submission_id,
      e.total_weighted_score
    FROM public.evaluations e
    JOIN public.submissions s ON s.id = e.submission_id
    WHERE s.event_id = p_event_id
      AND s.submission_round = p_round
      AND s.status IN ('final', 'under_evaluation', 'evaluation_completed')
      AND e.is_active = true
      AND NOT EXISTS (
        SELECT 1 FROM excluded_judges ej WHERE ej.judge_profile_id = e.judge_profile_id
      )
  ),
  eval_stats AS (
    SELECT
      s.id AS sub_id,
      COUNT(ee.evaluation_id) AS eval_cnt,
      ROUND(AVG(ee.total_weighted_score), 2) AS avg_score,
      ROUND(COALESCE(SUM(ee.total_weighted_score), 0), 2) AS sum_score,
      MIN(ee.total_weighted_score) AS min_sc,
      MAX(ee.total_weighted_score) AS max_sc
    FROM public.submissions s
    LEFT JOIN eligible_evals ee ON ee.submission_id = s.id
    WHERE s.event_id = p_event_id
      AND s.submission_round = p_round
      AND s.status IN ('final', 'under_evaluation', 'evaluation_completed')
    GROUP BY s.id
  ),
  crit_per_sub AS (
    SELECT
      ee.submission_id AS sub_id,
      crit.id AS criterion_id,
      crit.name AS criterion_name,
      crit.sort_order,
      ROUND(AVG(evs.score_numeric), 2) AS avg_score
    FROM eligible_evals ee
    JOIN public.evaluation_scores evs ON evs.evaluation_id = ee.evaluation_id
    JOIN public.judging_criteria crit ON crit.id = evs.criterion_id
    GROUP BY ee.submission_id, crit.id, crit.name, crit.sort_order
  ),
  crit_agg_by_sub AS (
    SELECT
      cps.sub_id,
      jsonb_agg(
        jsonb_build_object(
          'criterion_id', cps.criterion_id,
          'criterion_name', cps.criterion_name,
          'avg_score', cps.avg_score
        ) ORDER BY cps.sort_order
      ) AS criterion_averages
    FROM crit_per_sub cps
    GROUP BY cps.sub_id
  ),
  ranked AS (
    SELECT
      RANK() OVER (
        ORDER BY es.avg_score DESC NULLS LAST, s.submitted_at ASC
      ) AS rnk,
      s.id AS sub_id,
      reg.id AS reg_id,
      p.id AS prof_id,
      p.full_name,
      p.email::text AS email_txt,
      p.college,
      CASE
        WHEN v_requires_dept = true THEN
          COALESCE(
            s.department,
            CASE WHEN p.department IS NOT NULL THEN public.normalize_medical_department(p.department) END,
            p.department
          )
        ELSE NULL::text
      END AS dept_txt,
      reg.team_id AS t_id,
      reg.team_name AS t_name,
      reg.team_members AS t_members,
      s.blind_code,
      s.title,
      s.status AS sub_status,
      s.submitted_at,
      es.eval_cnt,
      es.avg_score,
      es.sum_score,
      es.min_sc,
      es.max_sc,
      COALESCE(reg.is_finalist, false) AS finalist_flag,
      COALESCE(reg.finalist_published, false) AS finalist_pub_flag,
      reg.finalist_published_at,
      reg.finalist_selection_method,
      reg.finalist_selected_at
    FROM eval_stats es
    JOIN public.submissions s ON s.id = es.sub_id
    JOIN public.profiles p ON p.id = s.participant_id
    LEFT JOIN public.event_registrations reg
      ON reg.event_id = s.event_id AND reg.profile_id = s.participant_id
  ),
  tie_counts AS (
    SELECT rnk, COUNT(*) AS cnt FROM ranked GROUP BY rnk
  )
  SELECT
    r.rnk AS rank_position,
    (tc.cnt > 1 AND r.avg_score IS NOT NULL) AS is_tied,
    r.sub_id AS submission_id,
    r.reg_id AS registration_id,
    r.prof_id AS participant_id,
    r.full_name AS participant_name,
    r.email_txt AS participant_email,
    r.college,
    r.dept_txt AS department,
    r.t_id AS team_id,
    r.t_name AS team_name,
    r.t_members AS team_members,
    r.blind_code,
    r.title,
    r.sub_status AS submission_status,
    r.submitted_at,
    r.eval_cnt AS evaluations_count,
    r.avg_score AS avg_weighted_score,
    r.sum_score AS total_score_sum,
    r.min_sc AS min_score,
    r.max_sc AS max_score,
    r.finalist_flag AS is_finalist,
    r.finalist_pub_flag AS finalist_published,
    r.finalist_published_at,
    r.finalist_selection_method,
    r.finalist_selected_at,
    COALESCE(ca.criterion_averages, '[]'::jsonb) AS criterion_averages
  FROM ranked r
  JOIN tie_counts tc ON tc.rnk = r.rnk
  LEFT JOIN crit_agg_by_sub ca ON ca.sub_id = r.sub_id
  ORDER BY r.rnk ASC, r.submitted_at ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_event_rankings(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_event_rankings(uuid, text) TO authenticated;

