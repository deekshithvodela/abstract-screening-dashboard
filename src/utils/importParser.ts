import { EventRecord, TeamMemberSummary } from '../types/domain';

export interface ParsedDelegateRow {
  rowNumber: number;
  fullName: string;
  email: string;
  rawEvents: string[];
  matchedEventIds: string[];
  matchedEventNames: string[];
  phone?: string;
  college?: string;
  department?: string;
  teamId?: string;
  teamName?: string;
  teamRole?: string;
  teamMembers?: TeamMemberSummary[];
}

export interface InvalidDelegateRow {
  rowNumber: number;
  rawLine: string;
  fullName: string;
  email: string;
  reason: string;
  unknownEvents?: string[];
}

export interface DuplicateDelegateNotice {
  email: string;
  rowNumbers: number[];
  mergedEvents: string[];
}

export interface ImportParseResult {
  format: 'tsv' | 'csv';
  headerDetected: boolean;
  validRows: ParsedDelegateRow[];
  invalidRows: InvalidDelegateRow[];
  unknownEventNames: string[];
  duplicates: DuplicateDelegateNotice[];
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parseCsvLine(line: string, delimiter: ',' | '\t'): string[] {
  if (delimiter === '\t') {
    return line.split('\t').map((cell) => {
      const trimmed = cell.trim();
      if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
        return trimmed.slice(1, -1).replace(/""/g, '"').trim();
      }
      return trimmed;
    });
  }
  const result: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

function isHeaderRow(cells: string[]): boolean {
  const joined = cells.map((c) => c.toLowerCase()).join('|');
  return (
    (joined.includes('name') || joined.includes('delegate')) &&
    joined.includes('email') &&
    joined.includes('event')
  );
}

function parseTeamMembersCell(rawMembers: string | undefined): TeamMemberSummary[] | undefined {
  const trimmed = rawMembers?.trim();
  if (!trimmed) return undefined;

  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        const normalized: TeamMemberSummary[] = [];
        for (const item of parsed) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const fullName = String(rec.full_name ?? rec.name ?? '').trim();
          if (!fullName) continue;
          normalized.push({
            full_name: fullName,
            email: String(rec.email ?? '').trim().toLowerCase(),
            ...(rec.college ? { college: String(rec.college).trim() } : {}),
            ...(rec.department ? { department: String(rec.department).trim() } : {}),
            ...(rec.role ? { role: String(rec.role).trim() } : {}),
          });
        }
        return normalized.length > 0 ? normalized : undefined;
      }
    } catch {
      // Fall through to plain delimiter-separated names if JSON parsing fails.
    }
  }

  const parts = trimmed
    .split(/[,;]/)
    .map((m) => m.trim())
    .filter(Boolean)
    .map((m) => ({ full_name: m, email: '' }));
  return parts.length > 0 ? parts : undefined;
}

export function parseDelegatePasteInput(
  rawText: string,
  existingEvents: Array<Pick<EventRecord, 'id' | 'name'> & { slug?: string }>,
): ImportParseResult {
  const lines = rawText
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);

  if (lines.length === 0) {
    return {
      format: 'tsv',
      headerDetected: false,
      validRows: [],
      invalidRows: [],
      unknownEventNames: [],
      duplicates: [],
    };
  }

  const format: 'tsv' | 'csv' = lines[0].includes('\t') ? 'tsv' : 'csv';
  const eventMap = new Map<string, { id: string; name: string }>();
  for (const ev of existingEvents) {
    if (ev.slug) {
      eventMap.set(ev.slug.trim().toLowerCase(), { id: ev.id, name: ev.name });
    }
  }
  for (const ev of existingEvents) {
    eventMap.set(ev.name.trim().toLowerCase(), { id: ev.id, name: ev.name });
  }

  const firstCells = parseCsvLine(lines[0], format === 'tsv' ? '\t' : ',');
  const headerDetected = isHeaderRow(firstCells);

  // Detect optional column indices if header exists
  let colMap = {
    name: 0,
    email: 1,
    events: 2,
    phone: -1,
    college: -1,
    department: -1,
    teamId: -1,
    teamName: -1,
    teamRole: -1,
    teamMembers: -1,
  };

  if (headerDetected) {
    const lower = firstCells.map((c) => c.toLowerCase().trim());
    colMap = {
      name: lower.findIndex((h) => h.includes('name') || h.includes('delegate')),
      email: lower.findIndex((h) => h.includes('email')),
      events: lower.findIndex((h) => h.includes('event')),
      phone: lower.findIndex((h) => h.includes('phone') || h.includes('mobile')),
      college: lower.findIndex((h) => h.includes('college') || h.includes('institution')),
      department: lower.findIndex((h) => h.includes('department') || h.includes('dept')),
      teamId: lower.findIndex((h) => h === 'team id' || h === 'team_id'),
      teamName: lower.findIndex(
        (h) => h === 'team' || h === 'team name' || h === 'team_name',
      ),
      teamRole: lower.findIndex((h) => h === 'team role' || h === 'team_role'),
      teamMembers: lower.findIndex(
        (h) => h === 'team members' || h === 'team_members' || h === 'teammates',
      ),
    };
  }

  const startIdx = headerDetected ? 1 : 0;
  const deduped = new Map<string, ParsedDelegateRow>();
  const rowTracker = new Map<string, number[]>();
  const invalidRows: InvalidDelegateRow[] = [];
  const unknownEventsSet = new Map<string, string>();

  for (let i = startIdx; i < lines.length; i++) {
    const rowNumber = i + 1;
    const rawLine = lines[i];
    const cells = parseCsvLine(rawLine, format === 'tsv' ? '\t' : ',');

    const fullName = (cells[colMap.name] ?? '').trim();
    const email = (cells[colMap.email] ?? '').trim().toLowerCase();
    const eventsCell = (cells[colMap.events] ?? '').trim();

    if (!fullName) {
      invalidRows.push({ rowNumber, rawLine, fullName, email, reason: 'Missing Delegate Name' });
      continue;
    }
    if (!EMAIL_REGEX.test(email)) {
      invalidRows.push({
        rowNumber,
        rawLine,
        fullName,
        email,
        reason: 'Invalid or missing Email address',
      });
      continue;
    }

    const rawEvents = eventsCell
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    if (rawEvents.length === 0) {
      invalidRows.push({ rowNumber, rawLine, fullName, email, reason: 'No events specified' });
      continue;
    }

    const unknownEvents: string[] = [];
    const matchedIds: string[] = [];
    const matchedNames: string[] = [];

    for (const evName of rawEvents) {
      const found = eventMap.get(evName.toLowerCase());
      if (!found) {
        unknownEvents.push(evName);
        if (!unknownEventsSet.has(evName.toLowerCase())) {
          unknownEventsSet.set(evName.toLowerCase(), evName);
        }
      } else if (!matchedIds.includes(found.id)) {
        matchedIds.push(found.id);
        matchedNames.push(found.name);
      }
    }

    if (unknownEvents.length > 0) {
      invalidRows.push({
        rowNumber,
        rawLine,
        fullName,
        email,
        reason: `Unknown event(s): ${unknownEvents.join(', ')}. Create the event or fix the spelling.`,
        unknownEvents,
      });
      continue;
    }

    const phone = colMap.phone >= 0 ? cells[colMap.phone]?.trim() || undefined : undefined;
    const college = colMap.college >= 0 ? cells[colMap.college]?.trim() || undefined : undefined;
    const department =
      colMap.department >= 0 ? cells[colMap.department]?.trim() || undefined : undefined;
    const teamId = colMap.teamId >= 0 ? cells[colMap.teamId]?.trim() || undefined : undefined;
    const teamName = colMap.teamName >= 0 ? cells[colMap.teamName]?.trim() || undefined : undefined;
    const teamRole = colMap.teamRole >= 0 ? cells[colMap.teamRole]?.trim() || undefined : undefined;
    const rawMembers =
      colMap.teamMembers >= 0 ? cells[colMap.teamMembers]?.trim() || undefined : undefined;
    const teamMembers = parseTeamMembersCell(rawMembers);

    const tracked = rowTracker.get(email) ?? [];
    tracked.push(rowNumber);
    rowTracker.set(email, tracked);

    // Key deduplication by email + team signature so a multi-event delegate with
    // different teams across events retains each event's own team assignment.
    const teamSig =
      teamId || teamName || teamRole || (teamMembers && teamMembers.length > 0)
        ? [
            (teamId ?? '').toLowerCase(),
            (teamName ?? '').toLowerCase(),
            (teamRole ?? '').toLowerCase(),
            JSON.stringify(teamMembers ?? []).toLowerCase(),
          ].join('|')
        : '';
    const dedupeKey = `${email}::${teamSig}`;

    const existing = deduped.get(dedupeKey);
    if (existing) {
      const mergedNames = Array.from(new Set([...existing.matchedEventNames, ...matchedNames]));
      const mergedIds = Array.from(new Set([...existing.matchedEventIds, ...matchedIds]));
      deduped.set(dedupeKey, {
        ...existing,
        matchedEventIds: mergedIds,
        matchedEventNames: mergedNames,
        rawEvents: mergedNames,
        phone: existing.phone ?? phone,
        college: existing.college ?? college,
        department: existing.department ?? department,
        teamId: existing.teamId ?? teamId,
        teamName: existing.teamName ?? teamName,
        teamRole: existing.teamRole ?? teamRole,
        teamMembers: existing.teamMembers ?? teamMembers,
      });
    } else {
      deduped.set(dedupeKey, {
        rowNumber,
        fullName,
        email,
        rawEvents: matchedNames,
        matchedEventIds: matchedIds,
        matchedEventNames: matchedNames,
        phone,
        college,
        department,
        teamId,
        teamName,
        teamRole,
        teamMembers,
      });
    }
  }

  const validRowsList = Array.from(deduped.values());
  const duplicates: DuplicateDelegateNotice[] = [];
  for (const [email, rows] of rowTracker.entries()) {
    if (rows.length > 1) {
      const mergedEvents = Array.from(
        new Set(validRowsList.filter((r) => r.email === email).flatMap((r) => r.matchedEventNames)),
      );
      duplicates.push({
        email,
        rowNumbers: rows,
        mergedEvents,
      });
    }
  }

  return {
    format,
    headerDetected,
    validRows: validRowsList,
    invalidRows,
    unknownEventNames: Array.from(unknownEventsSet.values()),
    duplicates,
  };
}
