import fs from 'node:fs';
import path from 'node:path';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RankingDashboard } from '../../src/components/admin/RankingDashboard';
import * as rankingService from '../../src/services/rankingService';
import { localSandbox, resetLocalSandbox, setLocalTestPersona } from '../../src/testing/localSandbox';
import { downloadCsv } from '../../src/utils/exportCsv';

const MOCK_AUTH = {
  persona: 'admin' as 'admin' | 'team_head' | 'judge',
};

vi.mock('../../src/utils/exportCsv', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/exportCsv')>();
  return {
    ...actual,
    downloadCsv: vi.fn(),
  };
});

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
      id:
        MOCK_AUTH.persona === 'admin'
          ? 'prof-admin'
          : MOCK_AUTH.persona === 'team_head'
            ? 'prof-teamhead'
            : 'prof-judge',
      full_name:
        MOCK_AUTH.persona === 'admin'
          ? 'Dr. Kavitha Admin'
          : MOCK_AUTH.persona === 'team_head'
            ? 'Prof. Team Head'
            : 'Dr. Reviewer Judge',
      email: `${MOCK_AUTH.persona}@kriti2027.local`,
      is_platform_admin: MOCK_AUTH.persona === 'admin',
      is_chronicles_team: false,
    },
    eventRoles: [],
    registrations: [],
    hasRoleForEvent: (_eventId: string, role: string) =>
      MOCK_AUTH.persona === 'team_head' && role === 'team_head',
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

describe('Section 80 — Optional Partial Judges Consideration in Ranking (Admin & Team Head Only)', () => {
  beforeEach(() => {
    MOCK_AUTH.persona = 'admin';
    resetLocalSandbox();
    setLocalTestPersona('admin');
    vi.restoreAllMocks();
    vi.mocked(downloadCsv).mockClear();
  });

  it('defaults to complete judges only, allows Admin to toggle partial judges into rankings & CSV, and still respects manual Admin exclusions', async () => {
    const fetchSpy = vi.spyOn(rankingService, 'fetchEventRankings');
    const batchSpy = vi.spyOn(rankingService, 'updateFinalistsBatchRange');

    render(
      <MemoryRouter>
        <RankingDashboard />
      </MemoryRouter>,
    );

    expect(await screen.findByText('A7K2P')).toBeInTheDocument();

    // Default mode: Allow Partial Judges checkbox is unchecked and shows count of partial non-excluded judges (1)
    const toggleCheckbox = screen.getByRole('checkbox', {
      name: /Allow Partial Judges in Ranking/i,
    }) as HTMLInputElement;
    expect(toggleCheckbox.checked).toBe(false);
    expect(toggleCheckbox.closest('label')).toHaveTextContent('(2)');

    // Open Judge Coverage: partial judges show "Omitted (Partial)" when OFF
    fireEvent.click(screen.getByRole('button', { name: /Judge Coverage/i }));
    expect((await screen.findAllByText('Omitted (Partial)')).length).toBeGreaterThanOrEqual(1);

    // Default CSV export omits partial judge columns
    fireEvent.click(screen.getByRole('button', { name: /Export All Rankings/i }));
    expect(downloadCsv).toHaveBeenCalledTimes(1);
    expect(vi.mocked(downloadCsv).mock.calls[0][1]).not.toContain('Dr. Reviewer Judge — Total');

    // Toggle ON: re-fetches rankings with includePartialJudges: true and updates coverage badge & banner
    fireEvent.click(toggleCheckbox);
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenLastCalledWith('ev-kriti', 'prelims', {
        includePartialJudges: true,
      });
    });
    expect(await screen.findByText(/Partial Judges Included:/i)).toBeInTheDocument();
    expect((await screen.findAllByText('Included (Partial)')).length).toBeGreaterThanOrEqual(1);

    // Export CSV now includes partial judge breakdown columns
    fireEvent.click(screen.getByRole('button', { name: /Export All Rankings/i }));
    expect(downloadCsv).toHaveBeenCalledTimes(2);
    expect(vi.mocked(downloadCsv).mock.calls[1][1]).toContain('Dr. Reviewer Judge — Total');

    // Rank Range Shortlist forwards includePartialJudges: true cleanly
    fireEvent.click(screen.getByRole('button', { name: /Rank Range Shortlist/i }));
    fireEvent.click(screen.getByRole('button', { name: /Add Ranks 1–25 to Shortlist/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Apply Shortlist/i }));
    await waitFor(() => {
      expect(batchSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          eventId: 'ev-kriti',
          mode: 'add_range',
          includePartialJudges: true,
        }),
      );
    });

    // If Admin explicitly excludes a partial judge, they stay "Excluded by Admin" even when toggle is ON
    fireEvent.click(screen.getAllByRole('button', { name: 'Exclude Scores' })[0]!);
    expect(await screen.findByText('Excluded by Admin')).toBeInTheDocument();
  });

  it('allows Team Heads to toggle partial judges in Rankings while hiding admin-only shortlist actions, and blocks Judges completely', async () => {
    MOCK_AUTH.persona = 'team_head';
    setLocalTestPersona('team_head');
    const fetchSpy = vi.spyOn(rankingService, 'fetchEventRankings');

    const { rerender } = render(
      <MemoryRouter>
        <RankingDashboard />
      </MemoryRouter>,
    );

    expect(await screen.findByText('A7K2P')).toBeInTheDocument();
    const toggle = screen.getByRole('checkbox', {
      name: /Allow Partial Judges in Ranking/i,
    });
    expect(toggle).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Rank Range Shortlist/i })).not.toBeInTheDocument();

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenLastCalledWith('ev-kriti', 'prelims', {
        includePartialJudges: true,
      });
    });

    // Judge persona cannot view RankingsDashboard or partial judge toggle
    MOCK_AUTH.persona = 'judge';
    setLocalTestPersona('judge');
    rerender(
      <MemoryRouter>
        <RankingDashboard />
      </MemoryRouter>,
    );
    expect(
      await screen.findByText(/Team Head or Administrator permission is required to view rankings/i),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('checkbox', { name: /Allow Partial Judges in Ranking/i }),
    ).not.toBeInTheDocument();
  });

  it('updates get_event_rankings SQL migration (0029) and update-finalists edge function for Admin & Team Head gated partial judge consideration', () => {
    const sql = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase/migrations/0029_allow_partial_judges_in_ranking.sql'),
      'utf-8',
    );
    expect(sql).toContain('p_include_partial boolean DEFAULT false');
    expect(sql).toContain("public.is_platform_admin() OR public.has_event_role(p_event_id, 'team_head')");
    expect(sql).toContain('COALESCE(p_include_partial, false) = true');

    const edgeFn = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase/functions/update-finalists/index.ts'),
      'utf-8',
    );
    expect(edgeFn).toContain('include_partial_judges');
    expect(edgeFn).toContain('includePartialJudges || set.size >= totalSubmissions');
  });
});
