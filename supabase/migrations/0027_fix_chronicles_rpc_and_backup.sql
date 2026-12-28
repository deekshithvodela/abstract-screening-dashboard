-- 0027_fix_chronicles_rpc_and_backup.sql
-- Fixes `structure of query does not match function result type` (42804) caused by
-- `s.blind_code` (character(5)) returned without `::text` cast in get_chronicles_submissions,
-- removes the hard `submission_type = 'document'` restriction, and adds a lightweight
-- backup RPC `get_chronicles_shortlisted_candidates` for resilient shortlist recovery.

DROP FUNCTION IF EXISTS public.get_chronicles_submissions(uuid, text);

CREATE FUNCTION public.get_chronicles_submissions(
  p_event_id uuid,
  p_round text DEFAULT 'prelims'
)
RETURNS TABLE (
  submission_id uuid,
  event_id uuid,
  event_name text,
  submission_round text,
  participant_name text,
  participant_email text,
  college text,
  department text,
  team_id text,
  team_name text,
  team_members jsonb,
  blind_code text,
  title text,
  submitted_at timestamptz,
  drive_file_id text,
  drive_preview_url text,
  structured_content jsonb,
  extracted_media jsonb,
  structured_status text,
  structured_error text,
  extraction_version integer,
  chronicles_display_mode text,
  chronicles_round text,
  original_filename text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_is_chronicles boolean;
BEGIN
  SELECT COALESCE(p.is_chronicles_team AND p.is_active, false)
  INTO v_is_chronicles
  FROM public.profiles p
  WHERE p.auth_user_id = auth.uid()
  LIMIT 1;

  IF NOT (public.is_platform_admin() OR COALESCE(v_is_chronicles, false)) THEN
    RAISE EXCEPTION 'Forbidden: Administrator or Kakatiya Chronicles Team role required';
  END IF;

  RETURN QUERY
  SELECT
    s.id AS submission_id,
    s.event_id,
    ev.name::text AS event_name,
    s.submission_round::text AS submission_round,
    p.full_name::text AS participant_name,
    p.email::text AS participant_email,
    p.college::text AS college,
    CASE
      WHEN COALESCE(ev.requires_department, false) = true THEN
        COALESCE(s.department, public.normalize_medical_department(p.department), p.department)::text
      ELSE NULL::text
    END AS department,
    reg.team_id::text AS team_id,
    reg.team_name::text AS team_name,
    reg.team_members,
    s.blind_code::text AS blind_code,
    s.title::text AS title,
    s.submitted_at,
    COALESCE(s.drive_file_id, sf.object_path_or_file_id)::text AS drive_file_id,
    COALESCE(
      sf.drive_preview_url,
      CASE
        WHEN s.drive_file_id IS NOT NULL THEN 'https://drive.google.com/file/d/' || s.drive_file_id || '/preview'
        ELSE NULL
      END
    )::text AS drive_preview_url,
    sf.structured_content,
    sf.extracted_media,
    COALESCE(sf.structured_status, 'not_applicable')::text AS structured_status,
    sf.structured_error::text AS structured_error,
    COALESCE(sf.extraction_version, 1)::integer AS extraction_version,
    COALESCE(ev.chronicles_display_mode, 'structured_text')::text AS chronicles_display_mode,
    COALESCE(ev.chronicles_round, 'prelims')::text AS chronicles_round,
    sf.original_filename::text AS original_filename
  FROM public.submissions s
  JOIN public.events ev ON ev.id = s.event_id
  JOIN public.profiles p ON p.id = s.participant_id
  JOIN public.event_registrations reg
    ON reg.event_id = s.event_id
    AND reg.profile_id = s.participant_id
    AND reg.status = 'active'
    AND reg.is_finalist = true
  LEFT JOIN public.submission_files sf
    ON sf.submission_id = s.id
    AND sf.file_slot = 'primary'
    AND sf.is_current = true
  WHERE s.event_id = p_event_id
    AND s.submission_round = p_round
    AND ev.expose_in_chronicles = true
    AND (
      CASE
        WHEN ev.round_mode = 'prelims_and_finals' THEN COALESCE(ev.chronicles_round, 'prelims')
        ELSE 'prelims'
      END
    ) = p_round
    AND s.status IN ('final', 'under_evaluation', 'evaluation_completed')
  ORDER BY s.submitted_at DESC NULLS LAST, p.full_name ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_chronicles_submissions(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_chronicles_submissions(uuid, text) TO authenticated;

-- Lightweight backup RPC to fetch shortlisted finalist candidates & Drive links without heavy structured content
DROP FUNCTION IF EXISTS public.get_chronicles_shortlisted_candidates(uuid, text);

CREATE FUNCTION public.get_chronicles_shortlisted_candidates(
  p_event_id uuid,
  p_round text DEFAULT 'prelims'
)
RETURNS TABLE (
  submission_id uuid,
  event_id uuid,
  event_name text,
  submission_round text,
  participant_name text,
  participant_email text,
  college text,
  department text,
  team_id text,
  team_name text,
  team_members jsonb,
  blind_code text,
  title text,
  submitted_at timestamptz,
  drive_file_id text,
  drive_preview_url text,
  structured_content jsonb,
  extracted_media jsonb,
  structured_status text,
  structured_error text,
  extraction_version integer,
  chronicles_display_mode text,
  chronicles_round text,
  original_filename text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_is_chronicles boolean;
BEGIN
  SELECT COALESCE(p.is_chronicles_team AND p.is_active, false)
  INTO v_is_chronicles
  FROM public.profiles p
  WHERE p.auth_user_id = auth.uid()
  LIMIT 1;

  IF NOT (public.is_platform_admin() OR COALESCE(v_is_chronicles, false)) THEN
    RAISE EXCEPTION 'Forbidden: Administrator or Kakatiya Chronicles Team role required';
  END IF;

  RETURN QUERY
  SELECT
    s.id AS submission_id,
    s.event_id,
    ev.name::text AS event_name,
    s.submission_round::text AS submission_round,
    p.full_name::text AS participant_name,
    p.email::text AS participant_email,
    p.college::text AS college,
    CASE
      WHEN COALESCE(ev.requires_department, false) = true THEN
        COALESCE(s.department, public.normalize_medical_department(p.department), p.department)::text
      ELSE NULL::text
    END AS department,
    reg.team_id::text AS team_id,
    reg.team_name::text AS team_name,
    reg.team_members,
    s.blind_code::text AS blind_code,
    s.title::text AS title,
    s.submitted_at,
    COALESCE(s.drive_file_id, sf.object_path_or_file_id)::text AS drive_file_id,
    COALESCE(
      sf.drive_preview_url,
      CASE
        WHEN s.drive_file_id IS NOT NULL THEN 'https://drive.google.com/file/d/' || s.drive_file_id || '/preview'
        ELSE NULL
      END
    )::text AS drive_preview_url,
    NULL::jsonb AS structured_content,
    NULL::jsonb AS extracted_media,
    COALESCE(sf.structured_status, 'not_applicable')::text AS structured_status,
    sf.structured_error::text AS structured_error,
    COALESCE(sf.extraction_version, 1)::integer AS extraction_version,
    COALESCE(ev.chronicles_display_mode, 'structured_text')::text AS chronicles_display_mode,
    COALESCE(ev.chronicles_round, 'prelims')::text AS chronicles_round,
    sf.original_filename::text AS original_filename
  FROM public.event_registrations reg
  JOIN public.events ev ON ev.id = reg.event_id
  JOIN public.profiles p ON p.id = reg.profile_id
  JOIN public.submissions s
    ON s.event_id = reg.event_id
    AND s.participant_id = reg.profile_id
    AND s.submission_round = p_round
    AND s.status IN ('final', 'under_evaluation', 'evaluation_completed')
  LEFT JOIN public.submission_files sf
    ON sf.submission_id = s.id
    AND sf.file_slot = 'primary'
    AND sf.is_current = true
  WHERE reg.event_id = p_event_id
    AND reg.status = 'active'
    AND reg.is_finalist = true
    AND ev.expose_in_chronicles = true
  ORDER BY s.submitted_at DESC NULLS LAST, p.full_name ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_chronicles_shortlisted_candidates(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_chronicles_shortlisted_candidates(uuid, text) TO authenticated;
