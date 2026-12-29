import fs from 'node:fs';
import path from 'node:path';
import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { KakatiyaChroniclesPage } from '../../src/components/chronicles/KakatiyaChroniclesPage';
import * as evaluationService from '../../src/services/evaluationService';
import {
  localSandbox,
  resetLocalSandbox,
  setLocalTestPersona,
} from '../../src/testing/localSandbox';
import { parseDelegatePasteInput } from '../../src/utils/importParser';

vi.mock('../../src/testing/localSandbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/testing/localSandbox')>();
  return {
    ...actual,
    isLocalSandboxActive: () => true,
  };
});

vi.mock('../../src/hooks/useAuth', () => ({
  useAuth: () => ({
    profile: {
      id: 'prof-admin',
      full_name: 'Dr. Admin Coordinator',
      email: 'admin@kriti2027.local',
      is_platform_admin: true,
      is_chronicles_team: true,
    },
    eventRoles: [],
    registrations: [],
    hasRoleForEvent: () => true,
    revalidate: vi.fn(async () => {}),
    signOut: vi.fn(),
  }),
}));

vi.mock('../../src/hooks/useEventContext', () => ({
  useEventContext: () => ({
    events: localSandbox.fetchAccessibleEvents(),
    selectedEventId: 'ev-kriti',
    selectedEvent: localSandbox.fetchAccessibleEvents()[0] ?? null,
    selectedRound: 'prelims' as const,
    setSelectedEventId: vi.fn(),
    setSelectedRound: vi.fn(),
    refreshEvents: vi.fn(async () => {}),
  }),
}));

describe('Section 72 — Per-(Email, Event) Team Import, Migration 0028 & Intercollegiate Chronicles Attribution', () => {
  beforeEach(() => {
    resetLocalSandbox();
    setLocalTestPersona('admin');
    vi.restoreAllMocks();
  });

  it('preserves distinct teams per (email, event) and full structured JSON team_members in parseDelegatePasteInput', () => {
    const events = [
      { id: 'ev-deb', name: 'Debate', slug: 'debate' },
      { id: 'ev-hack', name: 'Hackathon', slug: 'hackathon' },
    ];
    const mDebate = JSON.stringify([
      {
        full_name: 'Abhijna Mandapati',
        email: 'mandapatiabhijna@gmail.com',
        college: 'Gandhi Medical College, Secunderabad',
        role: 'Captain',
      },
      {
        full_name: 'Anil Rama Dunna',
        email: 'anildunna1@gmail.com',
        college: 'Gandhi Medical College, Secunderabad',
        role: 'Member',
      },
    ]);
    const mHack = JSON.stringify([
      {
        full_name: 'Abhijna Mandapati',
        email: 'mandapatiabhijna@gmail.com',
        college: 'Gandhi Medical College, Secunderabad',
        role: 'Captain',
      },
      {
        full_name: 'Ananya Rao',
        email: 'ananya@college.edu',
        college: 'Kakatiya Medical College, Warangal',
        role: 'Member',
      },
    ]);

    const tsv = [
      'Delegate Name\tEmail\tEvent\tTeam ID\tTeam Name\tTeam Role\tTeam Members',
      `Abhijna Mandapati\tmandapatiabhijna@gmail.com\tDebate\tTM-M4STKW\tDouble Jeopardy\tCaptain\t${mDebate}`,
      `Abhijna Mandapati\tmandapatiabhijna@gmail.com\tHackathon\tTM-470JJE\tSapphire\tCaptain\t${mHack}`,
    ].join('\n');

    const parsed = parseDelegatePasteInput(tsv, events);
    expect(parsed.invalidRows).toHaveLength(0);
    expect(parsed.validRows).toHaveLength(2);
    expect(parsed.validRows[0].matchedEventNames).toEqual(['Debate']);
    expect(parsed.validRows[0].teamId).toBe('TM-M4STKW');
    expect(parsed.validRows[0].teamMembers).toHaveLength(2);
    expect(parsed.validRows[1].matchedEventNames).toEqual(['Hackathon']);
    expect(parsed.validRows[1].teamId).toBe('TM-470JJE');
    expect(parsed.validRows[1].teamMembers?.[1]).toEqual({
      full_name: 'Ananya Rao',
      email: 'ananya@college.edu',
      college: 'Kakatiya Medical College, Warangal',
      role: 'Member',
    });
  });

  it('persists per-event team rosters accurately through localSandbox.runParticipantImport', () => {
    const events = localSandbox.fetchAccessibleEvents();
    const ev1 = events[0];
    const ev2 = events[1];
    expect(ev1 && ev2).toBeTruthy();

    const tsv = [
      'Delegate Name\tEmail\tEvent\tTeam ID\tTeam Name\tTeam Role\tTeam Members',
      `Multi Delegate\tmulti@kriti.test\t${ev1.name}\tTM-ONE\tAlpha\tCaptain\t[{"full_name":"Multi Delegate","email":"multi@kriti.test","college":"College A","role":"Captain"}]`,
      `Multi Delegate\tmulti@kriti.test\t${ev2.name}\tTM-TWO\tBeta\tMember\t[{"full_name":"Leader X","email":"leaderx@kriti.test","college":"College B","role":"Captain"},{"full_name":"Multi Delegate","email":"multi@kriti.test","college":"College A","role":"Member"}]`,
    ].join('\n');

    const parsed = parseDelegatePasteInput(tsv, events);
    const res = localSandbox.runParticipantImport({
      mode: 'append_update',
      rows: parsed.validRows,
    });
    expect(res.registrationsActivated).toBe(2);

    const regs = localSandbox
      .fetchRegistrationsWithProfiles()
      .filter((r) => (r.profiles as { email?: string })?.email === 'multi@kriti.test');
    const regEv1 = regs.find((r) => r.event_id === ev1.id);
    const regEv2 = regs.find((r) => r.event_id === ev2.id);
    expect(regEv1?.team_id).toBe('TM-ONE');
    expect(regEv1?.team_name).toBe('Alpha');
    expect(regEv2?.team_id).toBe('TM-TWO');
    expect(regEv2?.team_name).toBe('Beta');
    expect((regEv2?.team_members as Array<{ full_name: string }>)?.map((m) => m.full_name)).toEqual([
      'Leader X',
      'Multi Delegate',
    ]);
  });

  it('displays Intercollegiate attribution, per-member colleges, and deduplicated college lists in KakatiyaChroniclesPage', async () => {
    vi.spyOn(evaluationService, 'fetchChroniclesSubmissions').mockResolvedValue([
      {
        submission_id: 'sub-inter-1',
        event_id: 'ev-kriti',
        event_name: 'KRITI 2027 Case Conference',
        submission_round: 'prelims',
        chronicles_display_mode: 'structured_text',
        participant_name: 'Atika Zainab',
        participant_email: 'atika@kriti.test',
        college: 'Gandhi Medical College, Secunderabad',
        department: 'Medicine',
        team_name: 'MarZee',
        team_members: [
          {
            full_name: 'Atika Zainab',
            email: 'atika@kriti.test',
            college: 'Gandhi Medical College, Secunderabad',
            role: 'Captain',
          },
          {
            full_name: 'Mariyam Fatima',
            email: 'mariyam@kriti.test',
            college: 'Stanley College of Engineering and Technology for Women',
            role: 'Member',
          },
          {
            full_name: 'Atika Copy Case',
            email: 'copy@kriti.test',
            college: 'gandhi medical college, secunderabad',
            role: 'Member',
          },
        ],
        title: 'MarZee Diagnostic Bridge',
        blind_code: 'MRZ01',
        submitted_at: '2026-12-29T10:00:00Z',
        drive_file_id: 'file-inter-1',
        drive_preview_url: 'https://drive.google.com/file/d/file-inter-1/preview',
        structured_content: [{ type: 'paragraph', index: 0, text: 'Intercollegiate innovation abstract.' }],
        extracted_media: null,
        structured_status: 'ready',
        structured_error: null,
      },
    ]);

    render(<KakatiyaChroniclesPage />);

    await waitFor(() => {
      expect(screen.getAllByText('MarZee Diagnostic Bridge').length).toBeGreaterThanOrEqual(1);
    });

    expect(screen.getByText('Intercollegiate')).toBeTruthy();
    expect(
      screen.getAllByText(/Gandhi Medical College, Secunderabad; Stanley College of Engineering and Technology for Women/).length,
    ).toBeGreaterThanOrEqual(2);
    expect(
      screen.getByText(/Mariyam Fatima — Stanley College of Engineering and Technology for Women/),
    ).toBeTruthy();
  });

  it('verifies generated migration 0028 is strictly non-destructive UPDATE-only on team columns and covers all 300 audit rows', () => {
    const sqlPath = path.resolve(
      process.cwd(),
      'supabase/migrations/0028_backfill_kriti_delegate_teams.sql',
    );
    const matchedPath = path.resolve(
      process.cwd(),
      'output/team_enrichment/team_enrichment_matched.csv',
    );
    const unmatchedPath = path.resolve(
      process.cwd(),
      'output/team_enrichment/team_enrichment_unmatched_and_solo.csv',
    );

    const sql = fs.readFileSync(sqlPath, 'utf8');
    expect(sql).toContain('UPDATE public.event_registrations AS er');
    expect(sql).toContain('SET');
    expect(sql).toContain('team_id = tp.team_id');
    expect(sql).toContain('team_members = tp.team_members');
    expect(sql).not.toMatch(/INSERT\s+INTO\s+public\.profiles/i);
    expect(sql).not.toMatch(/INSERT\s+INTO\s+public\.event_registrations/i);
    expect(sql).not.toMatch(/is_finalist\s*=/i);

    const matchedLines = fs.readFileSync(matchedPath, 'utf8').trim().split('\n');
    const unmatchedLines = fs.readFileSync(unmatchedPath, 'utf8').trim().split('\n');
    // 245 matched + 55 (30 solo + 24 non-team + 1 withdrawn) = 300 total data rows
    expect(matchedLines.length - 1).toBe(245);
    expect(unmatchedLines.length - 1).toBe(55);
    expect(unmatchedLines.some((l) => l.includes('nandithaaa105@gmail.com'))).toBe(true);
  });
});
