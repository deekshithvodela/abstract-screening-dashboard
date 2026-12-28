-- 0025_manual_score_override.sql
-- Adds per-judge manual score entry override (bypasses min/max bounds & weight multipliers)
-- and score version audit history querying (`p_include_score_history`).

ALTER TABLE public.event_roles
  ADD COLUMN IF NOT EXISTS allow_manual_score_entry boolean NOT NULL DEFAULT false;

ALTER TABLE public.evaluations
  ADD COLUMN IF NOT EXISTS is_manual_override boolean NOT NULL DEFAULT false;

-- 1. Replace submit_judge_evaluation with optional p_manual_override parameter
DROP FUNCTION IF EXISTS public.submit_judge_evaluation(uuid, jsonb, text, boolean);
DROP FUNCTION IF EXISTS public.submit_judge_evaluation(uuid, jsonb, text, boolean, boolean);

CREATE FUNCTION public.submit_judge_evaluation(
  p_submission_id uuid,
  p_scores jsonb,
  p_overall_comment text DEFAULT NULL,
  p_is_reevaluation boolean DEFAULT false,
  p_manual_override boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_profile_id uuid := public.current_profile_id();
  v_sub record;
  v_event record;
  v_rubric_id uuid;
  v_existing_eval record;
  v_new_eval_id uuid;
  v_new_version integer := 1;
  v_total_weighted numeric(10,2) := 0;
  v_crit record;
  v_item jsonb;
  v_num_val numeric;
  v_lbl_val text;
  v_comment_val text;
  v_has_explicit boolean;
  v_is_manual boolean := COALESCE(p_manual_override, false);
  v_allow_manual boolean := false;
  v_scored_count integer := 0;
BEGIN
  IF v_profile_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized';
  END IF;

  SELECT * INTO v_sub FROM public.submissions WHERE id = p_submission_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Submission not found';
  END IF;

  IF v_sub.status NOT IN ('final', 'under_evaluation', 'evaluation_completed') THEN
    RAISE EXCEPTION 'Submission is not in an evaluable state (current: %)', v_sub.status;
  END IF;

  SELECT * INTO v_event FROM public.events WHERE id = v_sub.event_id;
  IF v_event.status = 'archived' THEN
    RAISE EXCEPTION 'Cannot evaluate submissions for an archived event';
  END IF;

  IF NOT (public.is_platform_admin() OR public.has_event_role(v_sub.event_id, 'judge')) THEN
    RAISE EXCEPTION 'Forbidden: Active judge role required';
  END IF;

  IF v_is_manual THEN
    SELECT (
      public.is_platform_admin()
      OR EXISTS (
        SELECT 1 FROM public.event_roles er
        WHERE er.event_id = v_sub.event_id
          AND er.profile_id = v_profile_id
          AND er.role = 'judge'
          AND er.is_active = true
          AND er.allow_manual_score_entry = true
      )
    ) INTO v_allow_manual;

    IF NOT v_allow_manual THEN
      RAISE EXCEPTION 'Forbidden: Manual score entry override is not enabled for this judge account';
    END IF;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.judge_assignments WHERE event_id = v_sub.event_id
  ) INTO v_has_explicit;

  IF v_has_explicit AND NOT public.is_platform_admin() THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.judge_assignments
      WHERE submission_id = p_submission_id AND judge_profile_id = v_profile_id
    ) THEN
      RAISE EXCEPTION 'Forbidden: Submission is not assigned to this judge';
    END IF;
  END IF;

  SELECT id INTO v_rubric_id
  FROM public.rubric_versions
  WHERE event_id = v_sub.event_id
    AND submission_round = v_sub.submission_round
    AND is_active = true
  LIMIT 1;

  IF v_rubric_id IS NULL THEN
    RAISE EXCEPTION 'No active rubric configured for this event round';
  END IF;

  SELECT * INTO v_existing_eval
  FROM public.evaluations
  WHERE submission_id = p_submission_id
    AND judge_profile_id = v_profile_id
    AND is_active = true;

  IF FOUND THEN
    IF NOT p_is_reevaluation THEN
      RAISE EXCEPTION 'Evaluation already exists. Use re-evaluate confirmation to submit a new version.';
    END IF;
    IF NOT v_event.allow_reevaluation AND NOT public.is_platform_admin() THEN
      RAISE EXCEPTION 'Re-evaluation is disabled for this event';
    END IF;
    v_new_version := v_existing_eval.version_number + 1;
    UPDATE public.evaluations SET is_active = false WHERE id = v_existing_eval.id;
  END IF;

  INSERT INTO public.evaluations (
    submission_id,
    judge_profile_id,
    rubric_version_id,
    version_number,
    is_active,
    is_manual_override,
    total_weighted_score,
    overall_comment,
    reevaluated_from_id
  ) VALUES (
    p_submission_id,
    v_profile_id,
    v_rubric_id,
    v_new_version,
    true,
    v_is_manual,
    0,
    NULLIF(trim(COALESCE(p_overall_comment, '')), ''),
    CASE WHEN v_existing_eval.id IS NOT NULL THEN v_existing_eval.id ELSE NULL END
  )
  RETURNING id INTO v_new_eval_id;

  FOR v_crit IN
    SELECT * FROM public.judging_criteria
    WHERE rubric_version_id = v_rubric_id
    ORDER BY sort_order ASC
  LOOP
    SELECT elem INTO v_item
    FROM jsonb_array_elements(p_scores) elem
    WHERE (elem->>'criterion_id')::uuid = v_crit.id
    LIMIT 1;

    IF v_item IS NULL THEN
      IF v_crit.is_mandatory AND NOT v_is_manual THEN
        RAISE EXCEPTION 'Missing mandatory score for criterion: %', v_crit.name;
      END IF;
      CONTINUE;
    END IF;

    v_num_val := NULL;
    v_lbl_val := NULLIF(trim(COALESCE(v_item->>'score_label', '')), '');
    v_comment_val := NULLIF(trim(COALESCE(v_item->>'comment', '')), '');

    IF v_crit.comment_required AND NOT v_is_manual AND v_comment_val IS NULL THEN
      RAISE EXCEPTION 'Comment required for criterion: %', v_crit.name;
    END IF;

    IF v_crit.criterion_type = 'numeric_scale' THEN
      IF v_item->>'score_numeric' IS NULL OR trim(v_item->>'score_numeric') = '' THEN
        IF v_crit.is_mandatory AND NOT v_is_manual THEN
          RAISE EXCEPTION 'Numeric score required for criterion: %', v_crit.name;
        END IF;
        CONTINUE;
      END IF;
      v_num_val := (v_item->>'score_numeric')::numeric;
      IF v_is_manual THEN
        IF v_num_val < 0 THEN
          RAISE EXCEPTION 'Manual score % cannot be negative for %', v_num_val, v_crit.name;
        END IF;
        v_total_weighted := v_total_weighted + v_num_val;
      ELSE
        IF v_num_val < v_crit.min_score OR v_num_val > v_crit.max_score THEN
          RAISE EXCEPTION 'Score % out of bounds (% to %) for %', v_num_val, v_crit.min_score, v_crit.max_score, v_crit.name;
        END IF;
        v_total_weighted := v_total_weighted + (v_num_val * v_crit.weight);
      END IF;
    ELSE
      IF v_lbl_val IS NULL OR v_lbl_val NOT IN ('Accept', 'Reject') THEN
        IF v_crit.is_mandatory AND NOT v_is_manual THEN
          RAISE EXCEPTION 'Decision Accept/Reject required for criterion: %', v_crit.name;
        END IF;
        CONTINUE;
      END IF;
      v_num_val := CASE WHEN v_lbl_val = 'Accept' THEN 1 ELSE 0 END;
      IF v_is_manual THEN
        v_total_weighted := v_total_weighted + v_num_val;
      ELSE
        v_total_weighted := v_total_weighted + (v_num_val * v_crit.weight);
      END IF;
    END IF;

    v_scored_count := v_scored_count + 1;

    INSERT INTO public.evaluation_scores (
      evaluation_id, criterion_id, score_numeric, score_label, comment
    ) VALUES (
      v_new_eval_id, v_crit.id, v_num_val, v_lbl_val, v_comment_val
    );
  END LOOP;

  IF v_is_manual AND v_scored_count = 0 THEN
    RAISE EXCEPTION 'Enter at least one manual score before submitting.';
  END IF;

  UPDATE public.evaluations
  SET total_weighted_score = v_total_weighted
  WHERE id = v_new_eval_id;

  INSERT INTO public.audit_logs (
    actor_profile_id, action, entity_type, entity_id, event_id, metadata
  ) VALUES (
    v_profile_id,
    CASE WHEN p_is_reevaluation THEN 'reevaluate_submission' ELSE 'submit_evaluation' END,
    'evaluation',
    v_new_eval_id,
    v_sub.event_id,
    jsonb_build_object(
      'submission_id', p_submission_id,
      'version_number', v_new_version,
      'is_manual_override', v_is_manual,
      'total_weighted_score', v_total_weighted
    )
  );

  RETURN jsonb_build_object(
    'evaluation_id', v_new_eval_id,
    'version_number', v_new_version,
    'total_weighted_score', v_total_weighted
  );
END;
$$;

REVOKE ALL ON FUNCTION public.submit_judge_evaluation(uuid, jsonb, text, boolean, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.submit_judge_evaluation(uuid, jsonb, text, boolean, boolean) TO authenticated;

-- 2. Replace admin_edit_evaluation so edits preserve is_manual_override scoring behavior
CREATE OR REPLACE FUNCTION public.admin_edit_evaluation(
  p_evaluation_id uuid,
  p_scores jsonb,
  p_overall_comment text,
  p_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_admin_id uuid := public.current_profile_id();
  v_old_eval record;
  v_sub record;
  v_new_eval_id uuid;
  v_new_version integer;
  v_total_weighted numeric(10,2) := 0;
  v_crit record;
  v_item jsonb;
  v_num_val numeric;
  v_lbl_val text;
  v_comment_val text;
  v_is_manual boolean := false;
  v_scored_count integer := 0;
BEGIN
  IF NOT public.is_platform_admin() OR v_admin_id IS NULL THEN
    RAISE EXCEPTION 'Forbidden: Platform administrator required';
  END IF;

  IF p_reason IS NULL OR length(trim(p_reason)) < 5 THEN
    RAISE EXCEPTION 'Administrative edit reason (minimum 5 characters) is required';
  END IF;

  SELECT * INTO v_old_eval FROM public.evaluations WHERE id = p_evaluation_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Evaluation not found';
  END IF;

  IF NOT v_old_eval.is_active THEN
    RAISE EXCEPTION 'Only the currently active evaluation version can be edited';
  END IF;

  v_is_manual := COALESCE(v_old_eval.is_manual_override, false);
  SELECT * INTO v_sub FROM public.submissions WHERE id = v_old_eval.submission_id;

  v_new_version := v_old_eval.version_number + 1;
  UPDATE public.evaluations SET is_active = false WHERE id = v_old_eval.id;

  INSERT INTO public.evaluations (
    submission_id,
    judge_profile_id,
    rubric_version_id,
    version_number,
    is_active,
    is_manual_override,
    total_weighted_score,
    overall_comment,
    reevaluated_from_id
  ) VALUES (
    v_old_eval.submission_id,
    v_old_eval.judge_profile_id,
    v_old_eval.rubric_version_id,
    v_new_version,
    true,
    v_is_manual,
    0,
    NULLIF(trim(COALESCE(p_overall_comment, '')), ''),
    v_old_eval.id
  )
  RETURNING id INTO v_new_eval_id;

  FOR v_crit IN
    SELECT * FROM public.judging_criteria
    WHERE rubric_version_id = v_old_eval.rubric_version_id
    ORDER BY sort_order ASC
  LOOP
    SELECT elem INTO v_item
    FROM jsonb_array_elements(p_scores) elem
    WHERE (elem->>'criterion_id')::uuid = v_crit.id
    LIMIT 1;

    IF v_item IS NULL THEN
      IF v_crit.is_mandatory AND NOT v_is_manual THEN
        RAISE EXCEPTION 'Missing mandatory score for criterion: %', v_crit.name;
      END IF;
      CONTINUE;
    END IF;

    v_num_val := NULL;
    v_lbl_val := NULLIF(trim(COALESCE(v_item->>'score_label', '')), '');
    v_comment_val := NULLIF(trim(COALESCE(v_item->>'comment', '')), '');

    IF v_crit.criterion_type = 'numeric_scale' THEN
      IF v_item->>'score_numeric' IS NULL OR trim(v_item->>'score_numeric') = '' THEN
        IF v_crit.is_mandatory AND NOT v_is_manual THEN
          RAISE EXCEPTION 'Numeric score required for criterion: %', v_crit.name;
        END IF;
        CONTINUE;
      END IF;
      v_num_val := (v_item->>'score_numeric')::numeric;
      IF v_is_manual THEN
        IF v_num_val < 0 THEN
          RAISE EXCEPTION 'Manual score % cannot be negative for %', v_num_val, v_crit.name;
        END IF;
        v_total_weighted := v_total_weighted + v_num_val;
      ELSE
        IF v_num_val < v_crit.min_score OR v_num_val > v_crit.max_score THEN
          RAISE EXCEPTION 'Score % out of bounds (% to %) for %', v_num_val, v_crit.min_score, v_crit.max_score, v_crit.name;
        END IF;
        v_total_weighted := v_total_weighted + (v_num_val * v_crit.weight);
      END IF;
    ELSE
      IF v_lbl_val IS NULL OR v_lbl_val NOT IN ('Accept', 'Reject') THEN
        IF v_crit.is_mandatory AND NOT v_is_manual THEN
          RAISE EXCEPTION 'Decision Accept/Reject required for criterion: %', v_crit.name;
        END IF;
        CONTINUE;
      END IF;
      v_num_val := CASE WHEN v_lbl_val = 'Accept' THEN 1 ELSE 0 END;
      IF v_is_manual THEN
        v_total_weighted := v_total_weighted + v_num_val;
      ELSE
        v_total_weighted := v_total_weighted + (v_num_val * v_crit.weight);
      END IF;
    END IF;

    v_scored_count := v_scored_count + 1;

    INSERT INTO public.evaluation_scores (
      evaluation_id, criterion_id, score_numeric, score_label, comment
    ) VALUES (
      v_new_eval_id, v_crit.id, v_num_val, v_lbl_val, v_comment_val
    );
  END LOOP;

  IF v_is_manual AND v_scored_count = 0 THEN
    RAISE EXCEPTION 'Enter at least one manual score before saving.';
  END IF;

  UPDATE public.evaluations
  SET total_weighted_score = v_total_weighted
  WHERE id = v_new_eval_id;

  INSERT INTO public.audit_logs (
    actor_profile_id, action, entity_type, entity_id, event_id, metadata
  ) VALUES (
    v_admin_id,
    'admin_edit_evaluation',
    'evaluation',
    v_new_eval_id,
    v_sub.event_id,
    jsonb_build_object(
      'previous_evaluation_id', v_old_eval.id,
      'submission_id', v_sub.id,
      'version_number', v_new_version,
      'is_manual_override', v_is_manual,
      'previous_total', v_old_eval.total_weighted_score,
      'new_total', v_total_weighted,
      'reason', trim(p_reason)
    )
  );

  RETURN jsonb_build_object(
    'evaluation_id', v_new_eval_id,
    'version_number', v_new_version,
    'total_weighted_score', v_total_weighted
  );
END;
$$;

-- 3. Update get_team_head_submissions to expose is_manual_override, is_active, and optional score history
DROP FUNCTION IF EXISTS public.get_team_head_submissions(uuid, text, boolean);
DROP FUNCTION IF EXISTS public.get_team_head_submissions(uuid, text, boolean, boolean);

CREATE FUNCTION public.get_team_head_submissions(
  p_event_id uuid,
  p_round text DEFAULT 'prelims',
  p_include_archived boolean DEFAULT false,
  p_include_score_history boolean DEFAULT false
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
            'is_active', e.is_active,
            'is_manual_override', COALESCE(e.is_manual_override, false),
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
          ) ORDER BY e.is_active DESC, e.version_number DESC, e.submitted_at DESC
        )
        FROM public.evaluations e
        JOIN public.profiles jp ON jp.id = e.judge_profile_id
        WHERE e.submission_id = s.id
          AND (COALESCE(p_include_score_history, false) = true OR e.is_active = true)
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

REVOKE ALL ON FUNCTION public.get_team_head_submissions(uuid, text, boolean, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_team_head_submissions(uuid, text, boolean, boolean) TO authenticated;

-- 4. Update get_judge_scores to support optional historical version audit toggle
DROP FUNCTION IF EXISTS public.get_judge_scores(uuid, text);
DROP FUNCTION IF EXISTS public.get_judge_scores(uuid, text, boolean);

CREATE FUNCTION public.get_judge_scores(
  p_event_id uuid,
  p_round text DEFAULT 'prelims',
  p_include_score_history boolean DEFAULT false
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
  is_active boolean,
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
    e.is_active,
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
    ON e.submission_id = s.id
   AND (COALESCE(p_include_score_history, false) = true OR e.is_active = true)
  WHERE s.event_id = p_event_id
    AND s.submission_round = p_round
    AND s.status IN ('final', 'under_evaluation', 'evaluation_completed')
    AND (
      e.judge_profile_id = v_profile_id
      OR COALESCE(v_allow_cross, false) = true
      OR public.is_platform_admin()
    )
  ORDER BY s.blind_code ASC, e.is_active DESC, e.version_number DESC, e.submitted_at DESC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_judge_scores(uuid, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_judge_scores(uuid, text, boolean) TO authenticated;
