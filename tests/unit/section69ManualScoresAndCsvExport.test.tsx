import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminScoreEditor } from '../../src/components/admin/AdminScoreEditor';
import { RankingDashboard } from '../../src/components/admin/RankingDashboard';
import { RoleManager } from '../../src/components/admin/RoleManager';
import { ViewScoresTable } from '../../src/components/scores/ViewScoresTable';
import { RubricPanel } from '../../src/components/screening/RubricPanel';
import { signInWithUsernamePassword } from '../../src/services/authService';
import {
  localSandbox,
  resetLocalSandbox,
  setLocalTestPersona,
} from '../../src/testing/localSandbox';
import { downloadCsv } from '../../src/utils/exportCsv';
import { computeWeightedTotal, validateRubricDraft } from '../../src/utils/scoring';

let MOCK_IS_ADMIN = true;

vi.mock('../../src/testing/localSandbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/testing/localSandbox')>();
  return {
    ...actual,
    isLocalSandboxActive: () => true,
  };
});

vi.mock('../../src/utils/exportCsv', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/exportCsv')>();
  return {
    ...actual,
    downloadCsv: vi.fn(),
  };
});

vi.mock('../../src/hooks/useAuth', () => ({
  useAuth: () => ({
    profile: {
      id: MOCK_IS_ADMIN ? 'prof-admin' : 'prof-judge',
      full_name: MOCK_IS_ADMIN ? 'Dr. Admin Coordinator' : 'Dr. Reviewer Judge',
      email: MOCK_IS_ADMIN ? 'admin@kriti2027.local' : 'judge@kriti2027.local',
      is_platform_admin: MOCK_IS_ADMIN,
      is_chronicles_team: false,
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

describe('Section 69: Manual Score Override, Detailed CSV Exports & Re-evaluation History Audit Toggle', () => {
  beforeEach(() => {
    sessionStorage.clear();
    resetLocalSandbox();
    setLocalTestPersona('admin');
    MOCK_IS_ADMIN = true;
    vi.mocked(downloadCsv).mockClear();
  });

  it('allocates a username judge with Manual Score Entry toggle via RoleManager and allows toggling inside Manage modal', async () => {
    render(<RoleManager />);
    expect(await screen.findByText('Dr. Reviewer Judge')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Allocate Roles/i }));
    fireEvent.click(screen.getByRole('tab', { name: /Create Username Accounts/i }));

    fireEvent.change(screen.getByLabelText(/Full Name #1/i), {
      target: { value: 'Dr. Offline Sheet Judge' },
    });
    fireEvent.change(screen.getByLabelText(/Username #1/i), {
      target: { value: 'offlinejudge1' },
    });
    fireEvent.change(screen.getByLabelText(/^Password #1/i), {
      target: { value: 'sheet123' },
    });

    // Enable Manual Score Entry Override beside Judge row
    const manualCheckbox = screen.getByLabelText(/Manual Score Entry Row 1/i);
    expect(manualCheckbox).not.toBeChecked();
    fireEvent.click(manualCheckbox);
    expect(manualCheckbox).toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: /Create Accounts & Allocate Roles/i }));

    expect(
      await screen.findByText(/Created 1 username account and assigned roles/i),
    ).toBeInTheDocument();

    // Directory chip shows "Manual Score" badge indicator
    expect(screen.getByText(/KRITI 2027 · Judge · Manual Score/i)).toBeInTheDocument();

    // Verify sandbox persisted allow_manual_score_entry = true and modal allows toggling it
    const manageBtn = screen.getByRole('button', {
      name: /Manage roles for offlinejudge1/i,
    });
    fireEvent.click(manageBtn);

    const dialog = await screen.findByRole('dialog');
    const modalManualToggle = within(dialog).getByLabelText(/Modal KRITI 2027 Manual Score Entry/i);
    expect(modalManualToggle).toBeChecked();
  });

  it('switches RubricPanel to manual numeric inputs when manualOverrideEnabled is true and computes unweighted direct totals', async () => {
    const rubric = localSandbox.fetchActiveRubric('ev-kriti', 'prelims')!;
    const criteria = rubric.judging_criteria!;
    // Elevate weights so weighted vs unweighted differ drastically (1-10 scale * weight 4 = 40 weighted max vs 39 manual direct)
    const highWeightCriteria = criteria.map((c, idx) =>
      idx === 0 ? { ...c, min_score: 1, max_score: 10, weight: 4 } : { ...c, min_score: 1, max_score: 10, weight: 1 },
    );

    // Normal mode rejects out-of-range score 39
    expect(
      validateRubricDraft(highWeightCriteria, {
        [highWeightCriteria[0].id]: { score_numeric: 39 },
      }),
    ).toMatch(/between 1 and 10/i);

    // Manual override accepts 39 and sums unweighted directly (39, not 39 * 4 = 156)
    expect(
      validateRubricDraft(
        highWeightCriteria,
        { [highWeightCriteria[0].id]: { score_numeric: 39 } },
        { manualOverride: true },
      ),
    ).toBeNull();
    expect(
      computeWeightedTotal(
        highWeightCriteria,
        { [highWeightCriteria[0].id]: { score_numeric: 39 } },
        { manualOverride: true },
      ),
    ).toBe(39);

    const onSubmitSpy = vi.fn(async () => {});
    render(
      <RubricPanel
        submissionId="sub-test-1"
        rubricTitle="Weighted Rubric"
        criteria={highWeightCriteria}
        allowReevaluation
        manualOverrideEnabled
        existingEvaluationId={null}
        existingScores={[]}
        existingOverallComment={null}
        progressLabel="Document 1 of 1"
        onSubmitEvaluation={onSubmitSpy}
      />,
    );

    expect(screen.getByText(/Manual Score Entry Enabled/i)).toBeInTheDocument();
    // Discrete 1-10 score buttons are NOT rendered in manual mode
    expect(screen.queryByRole('button', { name: `${highWeightCriteria[0].name}: 1` })).toBeNull();

    const manualInput = screen.getByLabelText(`${highWeightCriteria[0].name} manual score`);
    fireEvent.change(manualInput, { target: { value: '39' } });

    expect(screen.getByText('Total: 39')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Submit Scores/i }));

    await waitFor(() => {
      expect(onSubmitSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          manualOverride: true,
          isReevaluation: false,
        }),
      );
    });
  });

  it('enforces manualOverride permission in sandbox RPC and preserves unweighted scores on submission & admin edit', async () => {
    const rubric = localSandbox.fetchActiveRubric('ev-kriti', 'prelims')!;
    const firstCrit = rubric.judging_criteria![0];
    const subs = localSandbox.fetchTeamHeadQueue('ev-kriti', 'prelims');
    const targetSubId = subs[0].submission_id;

    // Regular judge without override flag cannot submit manual override
    setLocalTestPersona('judge');
    expect(() =>
      localSandbox.submitJudgeEvaluation({
        submissionId: targetSubId,
        drafts: { [firstCrit.id]: { score_numeric: 39 } },
        isReevaluation: false,
        manualOverride: true,
      }),
    ).toThrow(/Forbidden/i);

    // Create manual-override username judge and sign in
    setLocalTestPersona('admin');
    localSandbox.createUsernameStaffBatch({
      accounts: [{ fullName: 'Manual Sheet Judge', username: 'manualj', password: 'password1' }],
      isPlatformAdmin: false,
      isChroniclesTeam: false,
      assignments: [{ eventId: 'ev-kriti', role: 'judge', allowManualScoreEntry: true }],
    });

    await signInWithUsernamePassword('manualj', 'password1');
    const submitted = localSandbox.submitJudgeEvaluation({
      submissionId: targetSubId,
      drafts: { [firstCrit.id]: { score_numeric: 39 } },
      isReevaluation: false,
      manualOverride: true,
    });
    expect(submitted.total_weighted_score).toBe(39);

    // Admin inspects & edits evaluation: preserves manualOverride (no weightage multiplication)
    setLocalTestPersona('admin');
    const updated = localSandbox.adminEditEvaluation({
      evaluationId: submitted.evaluation_id,
      drafts: { [firstCrit.id]: { score_numeric: 37 } },
      overallComment: 'Verified offline paper tally',
      reason: 'Correction from signed judge sheet',
    });
    expect(updated.version_number).toBe(2);
    expect(updated.total_weighted_score).toBe(37);
  });

  it('exports Rankings and Finalists CSVs with Average Score, per-criterion averages, and per-judge criterion/total breakdowns', async () => {
    const rubric = localSandbox.fetchActiveRubric('ev-kriti', 'prelims')!;
    const criteria = rubric.judging_criteria!;
    const firstCritName = criteria[0].name;

    // Make prof-judge complete (3/3 by scoring sub-k2) so complete-judge columns appear in RankingDashboard export
    setLocalTestPersona('judge');
    localSandbox.submitJudgeEvaluation({
      submissionId: 'sub-k2',
      drafts: Object.fromEntries(
        criteria.map((c) => [
          c.id,
          c.criterion_type === 'numeric_scale' ? { score_numeric: 8 } : { score_label: 'Accept' },
        ]),
      ),
      isReevaluation: false,
    });
    setLocalTestPersona('admin');

    render(
      <MemoryRouter>
        <RankingDashboard />
      </MemoryRouter>,
    );

    expect(await screen.findByText('A7K2P')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Export All Rankings/i }));
    expect(downloadCsv).toHaveBeenCalledTimes(1);

    const [filenameAll, headersAll, rowsAll] = vi.mocked(downloadCsv).mock.calls[0];
    expect(filenameAll).toContain('_rankings.csv');
    expect(headersAll).toContain('Average Score');
    expect(headersAll).toContain(`Avg — ${firstCritName}`);
    expect(headersAll).toContain(`Dr. Reviewer Judge — ${firstCritName}`);
    expect(headersAll).toContain('Dr. Reviewer Judge — Total');
    expect(rowsAll.length).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByRole('button', { name: /Export Finalists CSV/i }));
    expect(downloadCsv).toHaveBeenCalledTimes(2);
    const [filenameFin, headersFin] = vi.mocked(downloadCsv).mock.calls[1];
    expect(filenameFin).toContain('_finalists.csv');
    expect(headersFin).toContain('Average Score');
    expect(headersFin).toContain(`Avg — ${firstCritName}`);
    expect(headersFin).toContain(`Dr. Reviewer Judge — ${firstCritName}`);
    expect(headersFin).toContain('Dr. Reviewer Judge — Total');
  });

  it('cycles re-evaluated score versions in place via clickable FINAL chip while keeping final version as official score', async () => {
    const rubric = localSandbox.fetchActiveRubric('ev-kriti', 'prelims')!;
    const criteria = rubric.judging_criteria!;

    // Make prof-judge complete (3/3) so rankings include prof-judge
    setLocalTestPersona('judge');
    localSandbox.submitJudgeEvaluation({
      submissionId: 'sub-k2',
      drafts: Object.fromEntries(
        criteria.map((c) => [
          c.id,
          c.criterion_type === 'numeric_scale' ? { score_numeric: 8 } : { score_label: 'Accept' },
        ]),
      ),
      isReevaluation: false,
    });
    setLocalTestPersona('admin');

    const subs = localSandbox.fetchTeamHeadQueue('ev-kriti', 'prelims');
    const targetSub = subs.find((s) => s.submission_id === 'sub-k1')!;
    const origEval = targetSub.evaluations.find((e) => e.judge_profile_id === 'prof-judge')!;

    // Create v2 via adminEditEvaluation so v1 becomes is_active=false and v2 is active final
    const v2Drafts = Object.fromEntries(
      criteria.map((c, idx) => [
        c.id,
        c.criterion_type === 'numeric_scale'
          ? { score_numeric: idx === 0 ? c.min_score : c.max_score }
          : { score_label: 'Accept' },
      ]),
    );
    const expectedV2Total = computeWeightedTotal(criteria, v2Drafts);
    localSandbox.adminEditEvaluation({
      evaluationId: origEval.evaluation_id,
      drafts: v2Drafts,
      overallComment: 'Final calibrated score',
      reason: 'Calibration adjustment after moderation',
    });

    // ViewScoresTable: select prof-judge -> FINAL button on v2 cycles to v1 · Audit and back to FINAL
    const viewScores = render(
      <MemoryRouter>
        <ViewScoresTable />
      </MemoryRouter>,
    );

    expect((await screen.findAllByText(/Average \(1 Judge\)/i)).length).toBeGreaterThanOrEqual(1);
    const judgeSelect = screen.getByLabelText('Filter by Judge');
    fireEvent.change(judgeSelect, { target: { value: 'prof-judge' } });

    const finalBtn = await screen.findByRole('button', { name: 'FINAL' });
    fireEvent.click(finalBtn);
    expect(await screen.findByRole('button', { name: /v1 · Audit/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /v1 · Audit/i }));
    expect(await screen.findByRole('button', { name: 'FINAL' })).toBeInTheDocument();

    // Rankings still strictly use v2 final score
    const rankingsAfter = localSandbox.fetchEventRankings('ev-kriti', 'prelims');
    const rankedTarget = rankingsAfter.find((r) => r.submission_id === targetSub.submission_id)!;
    expect(rankedTarget.evaluations_count).toBe(1);
    expect(rankedTarget.avg_weighted_score).toBe(expectedV2Total);
    viewScores.unmount();

    // AdminScoreEditor: in-row v2 · FINAL button cycles to v1 · Audit (Audit Preview), then back
    render(<AdminScoreEditor />);
    const editorFinalBtn = (await screen.findAllByRole('button', { name: /v2 · FINAL/i }))[0];
    expect(editorFinalBtn).toBeInTheDocument();
    fireEvent.click(editorFinalBtn);
    expect(await screen.findByRole('button', { name: /v1 · Audit/i })).toBeInTheDocument();
    expect(screen.getByText('Audit Preview')).toBeInTheDocument();
  });
});
