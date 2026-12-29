import { SupabaseClient } from 'npm:@supabase/supabase-js@2.49.1';

export interface SyncTeamMemberInput {
  full_name: string;
  email: string;
  college?: string | null;
  department?: string | null;
  role?: string | null;
}

export interface SyncDelegateRowInput {
  fullName: string;
  email: string;
  eventNames: string[];
  phone?: string;
  college?: string;
  department?: string;
  teamId?: string;
  teamName?: string;
  teamRole?: string;
  teamMembers?: SyncTeamMemberInput[];
}

export interface SyncDelegateResult {
  profilesUpserted: number;
  registrationsActivated: number;
  registrationsRemoved: number;
  invalidRows: Array<{ rowNumber: number; email: string; reason: string }>;
}

const CHUNK_SIZE = 200;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function syncDelegatesBatch(params: {
  adminClient: SupabaseClient;
  actorProfileId: string;
  mode: 'append_update' | 'synchronise';
  syncEventIds?: string[];
  rows: SyncDelegateRowInput[];
  auditAction: string;
  extraMetadata?: Record<string, unknown>;
}): Promise<SyncDelegateResult> {
  const { adminClient, actorProfileId, mode, syncEventIds, rows, auditAction, extraMetadata } =
    params;

  const { data: allEvents, error: eventsErr } = await adminClient
    .from('events')
    .select('id, name, slug');
  if (eventsErr) throw new Error(eventsErr.message);

  const eventByName = new Map<string, { id: string; name: string }>();
  for (const ev of allEvents ?? []) {
    if (ev.slug) {
      eventByName.set(ev.slug.trim().toLowerCase(), { id: ev.id, name: ev.name });
    }
  }
  for (const ev of allEvents ?? []) {
    eventByName.set(ev.name.trim().toLowerCase(), { id: ev.id, name: ev.name });
  }

  interface RegEntryInput {
    email: string;
    fullName: string;
    eventId: string;
    phone?: string;
    college?: string;
    department?: string;
    teamId?: string;
    teamName?: string;
    teamRole?: string;
    teamMembers?: SyncTeamMemberInput[];
  }

  const profileRowsByEmail = new Map<string, SyncDelegateRowInput>();
  const regEntriesByPair = new Map<string, RegEntryInput>();
  const invalidRows: Array<{ rowNumber: number; email: string; reason: string }> = [];

  rows.forEach((raw, idx) => {
    const normalizedEmail = (raw.email ?? '').trim().toLowerCase();
    const fullName = (raw.fullName ?? '').trim();
    if (!fullName) {
      invalidRows.push({
        rowNumber: idx + 1,
        email: normalizedEmail,
        reason: 'Missing Delegate Name',
      });
      return;
    }
    if (!EMAIL_REGEX.test(normalizedEmail)) {
      invalidRows.push({
        rowNumber: idx + 1,
        email: normalizedEmail,
        reason: 'Invalid email address',
      });
      return;
    }
    const eventList = (raw.eventNames ?? []).map((n) => n.trim()).filter(Boolean);
    if (eventList.length === 0) {
      invalidRows.push({
        rowNumber: idx + 1,
        email: normalizedEmail,
        reason: 'No events specified',
      });
      return;
    }
    const unknownEvents = eventList.filter((n) => !eventByName.has(n.toLowerCase()));
    if (unknownEvents.length > 0) {
      invalidRows.push({
        rowNumber: idx + 1,
        email: normalizedEmail,
        reason: `Unknown event(s): ${unknownEvents.join(', ')}`,
      });
      return;
    }

    const prevProf = profileRowsByEmail.get(normalizedEmail);
    if (prevProf) {
      profileRowsByEmail.set(normalizedEmail, {
        ...prevProf,
        eventNames: Array.from(new Set([...prevProf.eventNames, ...eventList])),
        phone: prevProf.phone || raw.phone?.trim() || undefined,
        college: prevProf.college || raw.college?.trim() || undefined,
        department: prevProf.department || raw.department?.trim() || undefined,
      });
    } else {
      profileRowsByEmail.set(normalizedEmail, {
        fullName,
        email: normalizedEmail,
        eventNames: eventList,
        phone: raw.phone?.trim() || undefined,
        college: raw.college?.trim() || undefined,
        department: raw.department?.trim() || undefined,
      });
    }

    for (const evName of eventList) {
      const ev = eventByName.get(evName.toLowerCase());
      if (!ev) continue;
      const pairKey = `${normalizedEmail}::${ev.id}`;
      const prevReg = regEntriesByPair.get(pairKey);
      if (prevReg) {
        regEntriesByPair.set(pairKey, {
          ...prevReg,
          phone: prevReg.phone || raw.phone?.trim() || undefined,
          college: prevReg.college || raw.college?.trim() || undefined,
          department: prevReg.department || raw.department?.trim() || undefined,
          teamId: prevReg.teamId || raw.teamId?.trim() || undefined,
          teamName: prevReg.teamName || raw.teamName?.trim() || undefined,
          teamRole: prevReg.teamRole || raw.teamRole?.trim() || undefined,
          teamMembers: prevReg.teamMembers?.length ? prevReg.teamMembers : raw.teamMembers,
        });
      } else {
        regEntriesByPair.set(pairKey, {
          email: normalizedEmail,
          fullName,
          eventId: ev.id,
          phone: raw.phone?.trim() || undefined,
          college: raw.college?.trim() || undefined,
          department: raw.department?.trim() || undefined,
          teamId: raw.teamId?.trim() || undefined,
          teamName: raw.teamName?.trim() || undefined,
          teamRole: raw.teamRole?.trim() || undefined,
          teamMembers: raw.teamMembers,
        });
      }
    }
  });

  let profilesUpserted = 0;
  let registrationsActivated = 0;
  let registrationsRemoved = 0;
  const touchedEventIds = new Set<string>(syncEventIds ?? []);
  const desiredPairs = new Set<string>();

  const allRows = Array.from(profileRowsByEmail.values());
  const existingByEmail = new Map<
    string,
    { id: string; phone: string | null; college: string | null; department: string | null }
  >();

  for (let i = 0; i < allRows.length; i += CHUNK_SIZE) {
    const emailsChunk = allRows.slice(i, i + CHUNK_SIZE).map((r) => r.email);
    const { data: existingRows, error: fetchProfErr } = await adminClient
      .from('profiles')
      .select('id, email, phone, college, department')
      .in('email', emailsChunk);
    if (fetchProfErr) throw new Error(fetchProfErr.message);

    for (const ep of existingRows ?? []) {
      existingByEmail.set(String(ep.email).toLowerCase(), {
        id: ep.id,
        phone: ep.phone,
        college: ep.college,
        department: ep.department,
      });
    }
  }

  const profilePayloads = allRows.map((row) => {
    const prev = existingByEmail.get(row.email);
    return {
      email: row.email,
      full_name: row.fullName,
      phone: row.phone ?? prev?.phone ?? null,
      college: row.college ?? prev?.college ?? null,
      department: row.department ?? prev?.department ?? null,
      is_active: true,
    };
  });

  const profileIdByEmail = new Map<string, string>();
  for (let i = 0; i < profilePayloads.length; i += CHUNK_SIZE) {
    const chunk = profilePayloads.slice(i, i + CHUNK_SIZE);
    const { data: upsertedRows, error: upProfErr } = await adminClient
      .from('profiles')
      .upsert(chunk, { onConflict: 'email' })
      .select('id, email');
    if (upProfErr) throw new Error(upProfErr.message);

    for (const p of upsertedRows ?? []) {
      profileIdByEmail.set(String(p.email).toLowerCase(), p.id);
    }
    profilesUpserted += (upsertedRows ?? []).length;
  }

  // Pre-aggregate team rosters per (eventId, teamKey) so every co-registered member
  // gets the complete normalized team_members array on their registration record
  // without leaking team assignments across different events for the same delegate.
  const allRegEntries = Array.from(regEntriesByPair.values());
  const teamRosterByEventAndKey = new Map<string, Map<string, SyncTeamMemberInput>>();
  for (const regRow of allRegEntries) {
    const teamKey = (regRow.teamId || regRow.teamName || '').trim().toLowerCase();
    if (!teamKey) continue;

    const bucketKey = `${regRow.eventId}:${teamKey}`;
    let memberMap = teamRosterByEventAndKey.get(bucketKey);
    if (!memberMap) {
      memberMap = new Map<string, SyncTeamMemberInput>();
      teamRosterByEventAndKey.set(bucketKey, memberMap);
    }

    for (const extraMember of regRow.teamMembers ?? []) {
      const extraKey = (extraMember.email || extraMember.full_name || '').trim().toLowerCase();
      if (!extraKey || memberMap.has(extraKey)) continue;
      memberMap.set(extraKey, {
        full_name: extraMember.full_name,
        email: extraMember.email ?? '',
        college: extraMember.college ?? null,
        department: extraMember.department ?? null,
        role: extraMember.role ?? null,
      });
    }
    if (!memberMap.has(regRow.email)) {
      memberMap.set(regRow.email, {
        full_name: regRow.fullName,
        email: regRow.email,
        college: regRow.college ?? null,
        department: regRow.department ?? null,
        role: regRow.teamRole ?? null,
      });
    }
  }

  const registrationPayloads: Array<{
    event_id: string;
    profile_id: string;
    registration_source: 'import';
    status: 'active';
    team_id?: string | null;
    team_name?: string | null;
    team_role?: string | null;
    team_members?: SyncTeamMemberInput[] | null;
  }> = [];

  for (const regRow of allRegEntries) {
    const profileId = profileIdByEmail.get(regRow.email);
    if (!profileId) continue;

    const teamKey = (regRow.teamId || regRow.teamName || '').trim().toLowerCase();
    touchedEventIds.add(regRow.eventId);
    desiredPairs.add(`${regRow.eventId}:${profileId}`);
    const bucketMembers = teamKey
      ? Array.from(teamRosterByEventAndKey.get(`${regRow.eventId}:${teamKey}`)?.values() ?? [])
      : regRow.teamMembers ?? [];
    registrationPayloads.push({
      event_id: regRow.eventId,
      profile_id: profileId,
      registration_source: 'import',
      status: 'active',
      ...(regRow.teamId !== undefined ? { team_id: regRow.teamId || null } : {}),
      ...(regRow.teamName !== undefined ? { team_name: regRow.teamName || null } : {}),
      ...(regRow.teamRole !== undefined ? { team_role: regRow.teamRole || null } : {}),
      ...(bucketMembers.length > 0 ? { team_members: bucketMembers } : {}),
    });
  }

  for (let i = 0; i < registrationPayloads.length; i += CHUNK_SIZE) {
    const regChunk = registrationPayloads.slice(i, i + CHUNK_SIZE);
    const { error: regErr } = await adminClient
      .from('event_registrations')
      .upsert(regChunk, { onConflict: 'event_id,profile_id' });
    if (regErr) throw new Error(regErr.message);
    registrationsActivated += regChunk.length;
  }

  if (mode === 'synchronise' && touchedEventIds.size > 0) {
    const eventIdsArr = Array.from(touchedEventIds);
    const { data: existingRegs } = await adminClient
      .from('event_registrations')
      .select('id, event_id, profile_id, status')
      .in('event_id', eventIdsArr)
      .eq('status', 'active');

    const toRemoveIds: string[] = [];
    for (const reg of existingRegs ?? []) {
      if (!desiredPairs.has(`${reg.event_id}:${reg.profile_id}`)) {
        toRemoveIds.push(reg.id);
      }
    }

    for (let i = 0; i < toRemoveIds.length; i += CHUNK_SIZE) {
      const remChunk = toRemoveIds.slice(i, i + CHUNK_SIZE);
      const { error: remErr } = await adminClient
        .from('event_registrations')
        .update({ status: 'removed' })
        .in('id', remChunk);
      if (remErr) throw new Error(remErr.message);
      registrationsRemoved += remChunk.length;
    }
  }

  await adminClient.from('audit_logs').insert({
    actor_profile_id: actorProfileId,
    action: auditAction,
    entity_type: 'event_registrations',
    metadata: {
      profilesUpserted,
      registrationsActivated,
      registrationsRemoved,
      invalidCount: invalidRows.length,
      ...(extraMetadata ?? {}),
    },
  });

  return {
    profilesUpserted,
    registrationsActivated,
    registrationsRemoved,
    invalidRows,
  };
}

