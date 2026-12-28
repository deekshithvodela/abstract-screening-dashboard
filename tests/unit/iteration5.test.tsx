import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ViewScoresTable } from '../../src/components/scores/ViewScoresTable';
import { ScreeningWorkspace } from '../../src/components/screening/ScreeningWorkspace';
import {
  localSandbox,
  resetLocalSandbox,
  setLocalTestPersona,
} from '../../src/testing/localSandbox';

const { MOCK_EVENT, MOCK_ADMIN_AUTH, MOCK_JUDGE_AUTH, MOCK_TEAM_HEAD_OVERSIGHT } = vi.hoisted(() => {
  const event = {
    id: 'ev-kriti',
    slug: 'kriti-2027',
    name: 'KRITI 2027',
    description: null,
    round_mode: 'prelims_and_finals' as const,
    submission_type: 'document' as const,
    preview_mode: 'drive_preview' as const,
    expose_in_chronicles: true,
    requires_abstract_title: true,
    requires_department: true,
    accepted_extensions: ['.doc', '.docx'],
    max_file_size_bytes: 5 * 1024 * 1024,
    submission_deadline: new Date(Date.now() + 86_400_000).toISOString(),
    finals_submission_open: true,
    finals_submission_type: 'document' as const,
    finals_accepted_extensions: ['.doc', '.docx'],
    finals_max_file_size_bytes: 5 * 1024 * 1024,
    finals_deadline: null,
    status: 'active' as const,
    allow_reevaluation: true,
    allow_cross_judge_scores: false,
    created_at: new Date().toISOString(),
  };

  return {
    MOCK_EVENT: event,
    MOCK_ADMIN_AUTH: {
      profile: {
        id: 'prof-admin',
        full_name: 'Dr. Admin Coordinator',
        email: 'admin@kriti2027.local',
        is_platform_admin: true,
        is_chronicles_team: true,
      },
      hasRoleForEvent: (_eventId: string, _role: string) => false as boolean,
    },
    MOCK_JUDGE_AUTH: {
      profile: {
        id: 'prof-judge',
        full_name: 'Dr. Reviewer Judge',
        email: 'judge@kriti2027.local',
        is_platform_admin: false,
        is_chronicles_team: false,
      },
      hasRoleForEvent: (_eventId: string, role: string) => role === 'judge',
    },
    MOCK_TEAM_HEAD_OVERSIGHT: [
      {
        submission_id: 'sub-k1',
        event_id: 'ev-kriti',
        submission_round: 'prelims' as const,
        participant_id: 'prof-delegate',
        participant_name: 'Adithya Delegate',
        participant_email: 'delegate@kriti2027.local',
        phone: null,
        college: 'OMC',
        department: 'Psychiatry',
        blind_code: 'A7K2P',
        title: 'Emotional Attachment Study',
        status: 'evaluation_completed' as const,
        is_locked: true,
        is_finalist: false,
        submission_version: 1,
        submission_type: 'document' as const,
        preview_mode: 'drive_preview' as const,
        drive_file_id: '1Sample',
        drive_preview_url: 'about:blank',
        drive_url: 'about:blank',
        submitted_at: new Date().toISOString(),
        reopen_reason: null,
        structured_content: null,
        extracted_media: null,
        structured_status: 'ready' as const,
        evaluations: [
          {
            evaluation_id: 'eval-1',
            judge_profile_id: 'prof-judge',
            judge_name: 'Dr. Reviewer Judge',
            judge_email: 'judge@kriti2027.local',
            version_number: 1,
            total_weighted_score: 36,
            overall_comment: null,
            submitted_at: new Date().toISOString(),
            scores: [],
          },
          {
            evaluation_id: 'eval-3',
            judge_profile_id: 'prof-judge2',
            judge_name: 'Dr. Meera Nair',
            judge_email: 'meera.judge@kriti2027.local',
            version_number: 1,
            total_weighted_score: 24,
            overall_comment: null,
            submitted_at: new Date().toISOString(),
            scores: [],
          },
        ],
      },
    ],
  };
});

let activeAuthMock: typeof MOCK_ADMIN_AUTH | typeof MOCK_JUDGE_AUTH = MOCK_ADMIN_AUTH;
const mockSetSelectedRound = vi.fn();

vi.mock('../../src/hooks/useAuth', () => ({
  useAuth: () => activeAuthMock,
}));

vi.mock('../../src/hooks/useEventContext', () => ({
  useEventContext: () => ({
    selectedEvent: MOCK_EVENT,
    selectedRound: 'prelims',
    setSelectedRound: mockSetSelectedRound,
  }),
}));

vi.mock('../../src/services/eventService', () => ({
  fetchActiveRubric: vi.fn().mockResolvedValue({
    id: 'rub-1',
    event_id: 'ev-kriti',
    submission_round: 'prelims',
    version_number: 1,
    title: 'KRITI Rubric',
    is_active: true,
    created_at: new Date().toISOString(),
    judging_criteria: [],
  }),
}));

vi.mock('../../src/services/evaluationService', () => ({
  fetchTeamHeadQueue: vi.fn().mockResolvedValue(MOCK_TEAM_HEAD_OVERSIGHT),
  fetchJudgeScores: vi.fn().mockResolvedValue([]),
  fetchJudgeQueue: vi.fn().mockImplementation(() => localSandbox.fetchJudgeQueue('ev-kriti', 'prelims')),
  submitJudgeEvaluation: vi.fn(),
}));

describe('Iteration 5: Partial Judge Exclusion, Admin Judge Filter, Title Deep Link & Smart Resume', () => {
  beforeEach(() => {
    resetLocalSandbox();
    localStorage.clear();
  });

  it('excludes partial judges from ranking calculations without deleting their raw scores', () => {
    setLocalTestPersona('admin');
    const statsBefore = localSandbox.fetchRankingJudgeStats('ev-kriti', 'prelims');
    const meeraBefore = statsBefore.find((s) => s.judge_profile_id === 'prof-judge2')!;
    expect(meeraBefore.evaluated_count).toBe(1);
    expect(meeraBefore.total_submissions).toBe(3);
    expect(meeraBefore.is_complete).toBe(false);
    expect(meeraBefore.is_excluded).toBe(false);

    // Complete prof-judge (score sub-k2 -> 3/3) so prof-judge is complete while prof-judge2 stays partial (1/3)
    const rubric = localSandbox.fetchActiveRubric('ev-kriti', 'prelims')!;
    setLocalTestPersona('judge');
    localSandbox.submitJudgeEvaluation({
      submissionId: 'sub-k2',
      drafts: Object.fromEntries(
        rubric.judging_criteria!.map((c) => [
          c.id,
          c.criterion_type === 'numeric_scale' ? { score_numeric: 8 } : { score_label: 'Accept' },
        ]),
      ),
      isReevaluation: false,
    });
    setLocalTestPersona('admin');

    // Only complete judge (prof-judge) enters rankings; partial judge prof-judge2 (24) is excluded
    const rankingsBefore = localSandbox.fetchEventRankings('ev-kriti', 'prelims');
    const k1Before = rankingsBefore.find((r) => r.submission_id === 'sub-k1')!;
    expect(k1Before.evaluations_count).toBe(1);
    expect(k1Before.avg_weighted_score).toBe(36);

    // Admin excluding complete judge prof-judge drops rankings evaluations_count to 0
    localSandbox.setRankingJudgeExclusion({
      eventId: 'ev-kriti',
      round: 'prelims',
      judgeProfileId: 'prof-judge',
      excluded: true,
    });

    const rankingsAfter = localSandbox.fetchEventRankings('ev-kriti', 'prelims');
    const k1After = rankingsAfter.find((r) => r.submission_id === 'sub-k1')!;
    expect(k1After.evaluations_count).toBe(0);

    // Reset includes complete judge again
    const cleared = localSandbox.bulkExcludeIncompleteJudges({
      eventId: 'ev-kriti',
      round: 'prelims',
      excludeIncomplete: false,
    });
    expect(cleared).toBe(1);
    expect(
      localSandbox.fetchEventRankings('ev-kriti', 'prelims').find((r) => r.submission_id === 'sub-k1')!
        .evaluations_count,
    ).toBe(1);
  });

  it('shows All Judges consolidated average view by default and filters Admin View Scores by judge dropdown', async () => {
    activeAuthMock = MOCK_ADMIN_AUTH;

    render(
      <MemoryRouter initialEntries={['/scores']}>
        <Routes>
          <Route path="/scores" element={<ViewScoresTable />} />
          <Route path="/screening" element={<div>Screening Target Loaded</div>} />
        </Routes>
      </MemoryRouter>,
    );

    // Default "All Judges" displays consolidated 1-row average across complete judges (sorted contributor names)
    expect(await screen.findByText(/Average \(2 Judges\)/i)).toBeInTheDocument();
    expect(screen.getByText(/Dr\. Meera Nair, Dr\. Reviewer Judge/i)).toBeInTheDocument();

    const judgeSelect = screen.getByLabelText('Filter by Judge');
    fireEvent.change(judgeSelect, { target: { value: 'prof-judge2' } });
    expect(screen.getByText(/Dr\. Meera Nair \(v1\)/i)).toBeInTheDocument();
    expect(screen.queryByText(/Dr\. Reviewer Judge \(v1\)/i)).not.toBeInTheDocument();

    const titleBtn = screen.getByRole('button', { name: 'Emotional Attachment Study' });
    fireEvent.click(titleBtn);
    expect(await screen.findByText('Screening Target Loaded')).toBeInTheDocument();
  });

  it('auto-resumes Judge Screening at the first unevaluated abstract and respects ?submissionId deep links', async () => {
    setLocalTestPersona('judge');
    activeAuthMock = MOCK_JUDGE_AUTH;

    const { unmount } = render(
      <MemoryRouter initialEntries={['/screening']}>
        <ScreeningWorkspace />
      </MemoryRouter>,
    );

    // In localSandbox, sub-k1 & sub-k3 are already scored by prof-judge; sub-k2 (M4X9B) is first pending!
    expect(await screen.findByText('Submission M4X9B')).toBeInTheDocument();
    expect(
      screen.queryByText('Community Screening Model for Early Hypertension Detection'),
    ).not.toBeInTheDocument();
    expect(screen.getByText('Blind ID: M4X9B')).toBeInTheDocument();
    expect(screen.getByText(/Progress: 2 \/ 3 Scored • 1 Pending/i)).toBeInTheDocument();
    expect(screen.getByLabelText('Jump to Abstract')).toBeInTheDocument();
    unmount();

    // Navigating with ?submissionId=sub-k1 jumps directly to A7K2P without opening re-evaluate modal
    render(
      <MemoryRouter initialEntries={['/screening?submissionId=sub-k1&round=prelims']}>
        <ScreeningWorkspace />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Submission A7K2P')).toBeInTheDocument();
    expect(
      screen.queryByText('Emotional Attachment and Body–Mind Responses in Undergraduate Students'),
    ).not.toBeInTheDocument();
    expect(screen.getByText('Blind ID: A7K2P')).toBeInTheDocument();
    expect(screen.queryByText('Confirm Re-evaluation')).not.toBeInTheDocument();
  });
});
