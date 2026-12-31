-- 0029_allow_partial_judges_in_ranking.sql
-- Adds an optional p_include_partial parameter (default false) to get_event_rankings
-- so Admins and Team Heads can optionally include non-excluded partial judges in
-- ranking consideration without altering the default complete-judges-only baseline.

DROP FUNCTION IF EXISTS public.get_event_rankings(uuid, text);
DROP FUNCTION IF EXISTS public.get_event_rankings(uuid, text, boolean);

CREATE FUNCTION public.get_event_rankings(
  p_event_id uuid,
  p_round text DEFAULT 'prelims',
  p_include_partial boolean DEFAULT false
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
  v_total_submissions bigint := 0;
BEGIN
  IF NOT (public.is_platform_admin() OR public.has_event_role(p_event_id, 'team_head')) THEN
    RAISE EXCEPTION 'Forbidden: Admin or Team Head access required for rankings';
  END IF;

  SELECT COALESCE(requires_department, false)
  INTO v_requires_dept
  FROM public.events WHERE id = p_event_id;

  SELECT COUNT(*)
  INTO v_total_submissions
  FROM public.submissions s
  WHERE s.event_id = p_event_id
    AND s.submission_round = p_round
    AND s.status IN ('final', 'under_evaluation', 'evaluation_completed');

  RETURN QUERY
  WITH excluded_judges AS (
    SELECT rge.judge_profile_id
    FROM public.ranking_judge_exclusions rge
    WHERE rge.event_id = p_event_id
      AND rge.submission_round = p_round
  ),
  eligible_judges AS (
    SELECT e.judge_profile_id
    FROM public.evaluations e
    JOIN public.submissions s ON s.id = e.submission_id
    WHERE s.event_id = p_event_id
      AND s.submission_round = p_round
      AND s.status IN ('final', 'under_evaluation', 'evaluation_completed')
      AND e.is_active = true
      AND NOT EXISTS (
        SELECT 1 FROM excluded_judges ej WHERE ej.judge_profile_id = e.judge_profile_id
      )
    GROUP BY e.judge_profile_id
    HAVING v_total_submissions > 0
       AND (
         COALESCE(p_include_partial, false) = true
         OR COUNT(DISTINCT s.id) >= v_total_submissions
       )
  ),
  eligible_evals AS (
    SELECT
      e.id AS evaluation_id,
      e.submission_id,
      COALESCE(e.is_manual_override, false) AS is_manual_override,
      e.total_weighted_score
    FROM public.evaluations e
    JOIN public.submissions s ON s.id = e.submission_id
    JOIN eligible_judges ej ON ej.judge_profile_id = e.judge_profile_id
    WHERE s.event_id = p_event_id
      AND s.submission_round = p_round
      AND s.status IN ('final', 'under_evaluation', 'evaluation_completed')
      AND e.is_active = true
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
      ROUND(
        AVG(
          CASE
            WHEN ee.is_manual_override THEN evs.score_numeric
            ELSE evs.score_numeric * crit.weight
          END
        ),
        2
      ) AS avg_score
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

REVOKE ALL ON FUNCTION public.get_event_rankings(uuid, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_event_rankings(uuid, text, boolean) TO authenticated;
