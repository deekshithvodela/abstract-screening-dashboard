import {
  EventRecord,
  EventRoleAssignment,
  EventRoleType,
  JudgingCriterion,
  Profile,
  RubricVersion,
  SubmissionRound,
} from '../types/domain';
import { isLocalSandboxActive, localSandbox } from '../testing/localSandbox';
import { getSupabaseClient, invokeEdgeFunction } from './supabaseClient';

export async function fetchAccessibleEvents(): Promise<EventRecord[]> {
  if (isLocalSandboxActive()) return localSandbox.fetchAccessibleEvents();
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from('events')
    .select('*')
    .order('submission_deadline', { ascending: true });
  if (error) throw new Error(error.message);
  return (data ?? []) as EventRecord[];
}

export async function upsertEvent(payload: Partial<EventRecord> & { id?: string }): Promise<EventRecord> {
  if (isLocalSandboxActive()) return localSandbox.upsertEvent(payload);
  const supabase = getSupabaseClient();
  if (payload.id) {
    const { data, error } = await supabase
      .from('events')
      .update(payload)
      .eq('id', payload.id)
      .select('*')
      .single();
    if (error) throw new Error(error.message);
    return data as EventRecord;
  }

  const { data, error } = await supabase.from('events').insert(payload).select('*').single();
  if (error) throw new Error(error.message);
  return data as EventRecord;
}

export async function fetchActiveRubric(
  eventId: string,
  submissionRound: SubmissionRound = 'prelims',
): Promise<RubricVersion | null> {
  if (isLocalSandboxActive()) return localSandbox.fetchActiveRubric(eventId, submissionRound);
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from('rubric_versions')
    .select('*, judging_criteria(*)')
    .eq('event_id', eventId)
    .eq('submission_round', submissionRound)
    .eq('is_active', true)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!data) return null;

  const rubric = data as RubricVersion;
  rubric.judging_criteria = (rubric.judging_criteria ?? []).sort(
    (a, b) => a.sort_order - b.sort_order,
  );
  return rubric;
}

export async function fetchRubricVersions(
  eventId: string,
  submissionRound: SubmissionRound,
): Promise<RubricVersion[]> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from('rubric_versions')
    .select('*, judging_criteria(*)')
    .eq('event_id', eventId)
    .eq('submission_round', submissionRound)
    .order('version_number', { ascending: false });

  if (error) throw new Error(error.message);
  return ((data ?? []) as RubricVersion[]).map((rv) => ({
    ...rv,
    judging_criteria: (rv.judging_criteria ?? []).sort((a, b) => a.sort_order - b.sort_order),
  }));
}

export async function publishNewRubricVersion(params: {
  eventId: string;
  submissionRound: SubmissionRound;
  title: string;
  criteria: Array<Omit<JudgingCriterion, 'id' | 'rubric_version_id'>>;
}): Promise<RubricVersion> {
  if (isLocalSandboxActive()) {
    return localSandbox.publishNewRubricVersion({
      ...params,
      criteria: params.criteria.map((c) => ({ ...c, description: c.description ?? '' })),
    });
  }
  const supabase = getSupabaseClient();

  const { data: latest } = await supabase
    .from('rubric_versions')
    .select('version_number')
    .eq('event_id', params.eventId)
    .eq('submission_round', params.submissionRound)
    .order('version_number', { ascending: false })
    .limit(1)
    .maybeSingle();

  const nextVersion = Number(latest?.version_number ?? 0) + 1;

  // Deactivate previous active rubric for this event + round (historical evaluations keep FK to old version!)
  await supabase
    .from('rubric_versions')
    .update({ is_active: false })
    .eq('event_id', params.eventId)
    .eq('submission_round', params.submissionRound)
    .eq('is_active', true);

  const { data: created, error: rvErr } = await supabase
    .from('rubric_versions')
    .insert({
      event_id: params.eventId,
      submission_round: params.submissionRound,
      version_number: nextVersion,
      title: params.title,
      is_active: true,
    })
    .select('*')
    .single();

  if (rvErr || !created) throw new Error(rvErr?.message ?? 'Failed to create rubric version');

  if (params.criteria.length > 0) {
    const rows = params.criteria.map((c, idx) => ({
      rubric_version_id: created.id,
      name: c.name,
      description: c.description,
      criterion_type: c.criterion_type,
      min_score: c.min_score,
      max_score: c.max_score,
      weight: c.weight,
      is_mandatory: c.is_mandatory,
      comment_required: c.comment_required,
      sort_order: idx,
    }));
    const { error: critErr } = await supabase.from('judging_criteria').insert(rows);
    if (critErr) throw new Error(critErr.message);
  }

  return (await fetchActiveRubric(params.eventId, params.submissionRound))!;
}

export async function fetchAllProfiles(): Promise<Profile[]> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from('profiles')
    .select('*')
    .order('full_name', { ascending: true });
  if (error) throw new Error(error.message);
  return (data ?? []) as Profile[];
}

export async function fetchEventRoles(eventId: string): Promise<
  Array<EventRoleAssignment & { profiles?: Pick<Profile, 'id' | 'full_name' | 'email'> }>
> {
  if (isLocalSandboxActive()) return localSandbox.fetchEventRoles(eventId);
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from('event_roles')
    .select('*, profiles!event_roles_profile_id_fkey(id, full_name, email)')
    .eq('event_id', eventId)
    .order('created_at', { ascending: false });
  if (error) throw new Error(error.message);
  return (data ?? []) as Array<
    EventRoleAssignment & { profiles?: Pick<Profile, 'id' | 'full_name' | 'email'> }
  >;
}

export async function assignEventRoleByEmail(params: {
  eventId: string;
  email: string;
  fullName: string;
  role: EventRoleType;
}): Promise<void> {
  if (isLocalSandboxActive()) {
    localSandbox.assignEventRoleByEmail(params);
    return;
  }
  const supabase = getSupabaseClient();
  const normalizedEmail = params.email.trim().toLowerCase();

  let { data: prof } = await supabase
    .from('profiles')
    .select('id')
    .eq('email', normalizedEmail)
    .maybeSingle();

  if (!prof) {
    const { data: created, error: cErr } = await supabase
      .from('profiles')
      .insert({
        email: normalizedEmail,
        full_name: params.fullName.trim() || normalizedEmail.split('@')[0],
        is_active: true,
      })
      .select('id')
      .single();
    if (cErr || !created) throw new Error(cErr?.message ?? 'Failed to create staff profile');
    prof = created;
  }

  const { error: roleErr } = await supabase.from('event_roles').upsert(
    {
      event_id: params.eventId,
      profile_id: prof.id,
      role: params.role,
      is_active: true,
      revoked_at: null,
    },
    { onConflict: 'event_id,profile_id,role' },
  );

  if (roleErr) throw new Error(roleErr.message);
}

export async function revokeEventRole(roleId: string): Promise<void> {
  if (isLocalSandboxActive()) {
    localSandbox.revokeEventRole(roleId);
    return;
  }
  const supabase = getSupabaseClient();
  const { error } = await supabase
    .from('event_roles')
    .update({ is_active: false, revoked_at: new Date().toISOString() })
    .eq('id', roleId);
  if (error) throw new Error(error.message);
}

export async function fetchChroniclesTeamMembers(): Promise<Profile[]> {
  if (isLocalSandboxActive()) return localSandbox.fetchChroniclesTeamMembers();
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from('profiles')
    .select('*')
    .eq('is_chronicles_team', true)
    .eq('is_active', true)
    .order('full_name', { ascending: true });
  if (error) throw new Error(error.message);
  return (data ?? []) as Profile[];
}

export async function setChroniclesTeamAccessByEmail(params: {
  email: string;
  fullName?: string;
  granted: boolean;
}): Promise<void> {
  if (isLocalSandboxActive()) {
    localSandbox.setChroniclesTeamAccessByEmail(params);
    return;
  }
  const supabase = getSupabaseClient();
  const cleanEmail = params.email.trim().toLowerCase();
  const { data: existing } = await supabase
    .from('profiles')
    .select('id')
    .eq('email', cleanEmail)
    .maybeSingle();

  if (!existing) {
    if (!params.granted) return;
    const { error } = await supabase.from('profiles').insert({
      email: cleanEmail,
      full_name: params.fullName?.trim() || cleanEmail.split('@')[0],
      is_chronicles_team: true,
      is_active: true,
    });
    if (error) throw new Error(error.message);
  } else {
    const { error } = await supabase
      .from('profiles')
      .update({ is_chronicles_team: params.granted })
      .eq('id', existing.id);
    if (error) throw new Error(error.message);
  }
}

export interface MemberWithRoles {
  profile: Profile;
  eventRoles: Array<
    EventRoleAssignment & { events?: Pick<EventRecord, 'id' | 'name' | 'slug' | 'status'> }
  >;
  registrations: Array<{ event_id: string; event_name: string; is_finalist: boolean }>;
}

export interface MemberRoleAllocationInput {
  email: string;
  fullName?: string;
  isPlatformAdmin: boolean;
  isChroniclesTeam: boolean;
  isActive?: boolean;
  eventRoleSelections: Array<{
    eventId: string;
    role: EventRoleType;
    allowManualScoreEntry?: boolean;
  }>;
}

export async function fetchAllMembersWithRoles(): Promise<MemberWithRoles[]> {
  if (isLocalSandboxActive()) return localSandbox.fetchAllMembersWithRoles();
  const supabase = getSupabaseClient();

  const [{ data: profiles, error: pErr }, { data: roles, error: rErr }, { data: regs, error: regErr }] =
    await Promise.all([
      supabase.from('profiles').select('*').order('full_name', { ascending: true }),
      supabase
        .from('event_roles')
        .select('*, events(id, name, slug, status)')
        .eq('is_active', true),
      supabase
        .from('event_registrations')
        .select('profile_id, event_id, is_finalist, events(name)')
        .eq('status', 'active'),
    ]);

  if (pErr) throw new Error(pErr.message);
  if (rErr) throw new Error(rErr.message);
  if (regErr) throw new Error(regErr.message);

  const rolesByProfile = new Map<string, MemberWithRoles['eventRoles']>();
  for (const r of (roles ?? []) as MemberWithRoles['eventRoles']) {
    const list = rolesByProfile.get(r.profile_id) ?? [];
    list.push(r);
    rolesByProfile.set(r.profile_id, list);
  }

  const regsByProfile = new Map<string, MemberWithRoles['registrations']>();
  for (const reg of (regs ?? []) as Array<{
    profile_id: string;
    event_id: string;
    is_finalist: boolean;
    events?: { name?: string } | Array<{ name?: string }>;
  }>) {
    const evObj = Array.isArray(reg.events) ? reg.events[0] : reg.events;
    const list = regsByProfile.get(reg.profile_id) ?? [];
    list.push({
      event_id: reg.event_id,
      event_name: evObj?.name ?? reg.event_id,
      is_finalist: Boolean(reg.is_finalist),
    });
    regsByProfile.set(reg.profile_id, list);
  }

  return ((profiles ?? []) as Profile[]).map((profile) => ({
    profile,
    eventRoles: rolesByProfile.get(profile.id) ?? [],
    registrations: regsByProfile.get(profile.id) ?? [],
  }));
}

export interface BatchUsernameAccountInput {
  fullName: string;
  username: string;
  password: string;
}

export interface CreateUsernameStaffBatchInput {
  accounts: BatchUsernameAccountInput[];
  isPlatformAdmin: boolean;
  isChroniclesTeam: boolean;
  assignments: Array<{
    eventId: string;
    role: EventRoleType;
    allowManualScoreEntry?: boolean;
  }>;
}

export interface CreatedUsernameStaffAccount {
  profileId: string;
  fullName: string;
  username: string;
  email: string;
}

export async function createUsernameStaffBatch(
  params: CreateUsernameStaffBatchInput,
): Promise<CreatedUsernameStaffAccount[]> {
  if (isLocalSandboxActive()) {
    return localSandbox.createUsernameStaffBatch(params);
  }
  const res = await invokeEdgeFunction<{ created: CreatedUsernameStaffAccount[] }>(
    'manage-staff-auth',
    {
      action: 'create_batch',
      ...params,
    },
  );
  return res.created ?? [];
}

export async function resetStaffPassword(
  profileId: string,
  newPassword: string,
): Promise<void> {
  if (isLocalSandboxActive()) {
    localSandbox.resetStaffPassword(profileId, newPassword);
    return;
  }
  await invokeEdgeFunction<{ success: boolean }>('manage-staff-auth', {
    action: 'reset_password',
    profileId,
    newPassword,
  });
}

export async function saveMemberRoleAllocations(
  params: MemberRoleAllocationInput,
): Promise<void> {
  if (isLocalSandboxActive()) {
    localSandbox.saveMemberRoleAllocations(params);
    return;
  }
  const supabase = getSupabaseClient();
  const cleanEmail = params.email.trim().toLowerCase();
  if (!cleanEmail) throw new Error('Google email is required.');

  const { data: userRes } = await supabase.auth.getUser();
  const currentUserEmail = userRes?.user?.email?.trim().toLowerCase();
  if (currentUserEmail && currentUserEmail === cleanEmail && !params.isPlatformAdmin) {
    throw new Error('You cannot revoke your own Platform Administrator access while signed in.');
  }

  const { data: existing, error: lookupErr } = await supabase
    .from('profiles')
    .select('*')
    .eq('email', cleanEmail)
    .maybeSingle();
  if (lookupErr) throw new Error(lookupErr.message);

  let profileId: string;
  if (!existing) {
    const { data: created, error: createErr } = await supabase
      .from('profiles')
      .insert({
        email: cleanEmail,
        full_name: params.fullName?.trim() || cleanEmail.split('@')[0],
        is_platform_admin: params.isPlatformAdmin,
        is_chronicles_team: params.isChroniclesTeam,
        is_active: params.isActive ?? true,
      })
      .select('id')
      .single();
    if (createErr || !created) throw new Error(createErr?.message ?? 'Failed to create member');
    profileId = created.id;
  } else {
    const { error: upErr } = await supabase
      .from('profiles')
      .update({
        full_name: params.fullName?.trim() || existing.full_name,
        is_platform_admin: params.isPlatformAdmin,
        is_chronicles_team: params.isChroniclesTeam,
        is_active: params.isActive ?? existing.is_active,
      })
      .eq('id', existing.id);
    if (upErr) throw new Error(upErr.message);
    profileId = existing.id;
  }

  const { data: existingRoles, error: rolesErr } = await supabase
    .from('event_roles')
    .select('id, event_id, role, is_active')
    .eq('profile_id', profileId);
  if (rolesErr) throw new Error(rolesErr.message);

  const desiredKeys = new Set(params.eventRoleSelections.map((s) => `${s.eventId}:${s.role}`));

  // Activate selected pairs
  for (const sel of params.eventRoleSelections) {
    const { error: upRoleErr } = await supabase.from('event_roles').upsert(
      {
        event_id: sel.eventId,
        profile_id: profileId,
        role: sel.role,
        allow_manual_score_entry:
          sel.role === 'judge' ? Boolean(sel.allowManualScoreEntry) : false,
        is_active: true,
        revoked_at: null,
      },
      { onConflict: 'event_id,profile_id,role' },
    );
    if (upRoleErr) throw new Error(upRoleErr.message);
  }

  // Deactivate unchecked active event roles non-destructively
  const toRevokeIds = ((existingRoles ?? []) as Array<{
    id: string;
    event_id: string;
    role: EventRoleType;
    is_active: boolean;
  }>)
    .filter((r) => r.is_active && !desiredKeys.has(`${r.event_id}:${r.role}`))
    .map((r) => r.id);

  if (toRevokeIds.length > 0) {
    const { error: revErr } = await supabase
      .from('event_roles')
      .update({ is_active: false, revoked_at: new Date().toISOString() })
      .in('id', toRevokeIds);
    if (revErr) throw new Error(revErr.message);
  }
}

