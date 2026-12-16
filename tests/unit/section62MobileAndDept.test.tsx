import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminScoreEditor } from '../../src/components/admin/AdminScoreEditor';
import { SubmissionManagement } from '../../src/components/admin/SubmissionManagement';
import { ViewScoresTable } from '../../src/components/scores/ViewScoresTable';
import { RubricPanel } from '../../src/components/screening/RubricPanel';
import { ScreeningWorkspace } from '../../src/components/screening/ScreeningWorkspace';
import {
  localSandbox,
  resetLocalSandbox,
  setLocalTestPersona,
} from '../../src/testing/localSandbox';

const { MOCK_AUTH, MOCK_CTX } = vi.hoisted(() => ({
  MOCK_AUTH: {
    profile: {
      id: 'prof-head',
      full_name: 'Riya Team Head',
      email: 'teamhead@kriti2027.local',
      is_platform_admin: false,
      is_chronicles_team: false,
    },
    roles: new Set<string>(['team_head']),
  },
  MOCK_CTX: {
    eventId: 'ev-ug-poster',
  },
}));

vi.mock('../../src/testing/localSandbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/testing/localSandbox')>();
  return {
    ...actual,
    isLocalSandboxActive: () => true,
  };
});

vi.mock('../../src/hooks/useAuth', () => ({
  useAuth: () => ({
    profile: MOCK_AUTH.profile,
    eventRoles: [],
    registrations: [],
    hasRoleForEvent: (_eventId: string, role: string) => MOCK_AUTH.roles.has(role),
    signOut: vi.fn(),
    revalidate: vi.fn(async () => {}),
  }),
}));

vi.mock('../../src/hooks/useEventContext', async () => {
  const actualSandbox = await import('../../src/testing/localSandbox');
  return {
    useEventContext: () => {
      const events = actualSandbox.localSandbox.fetchAccessibleEvents();
      const selectedEvent =
        events.find((e) => e.id === MOCK_CTX.eventId) ?? events[0] ?? null;
      return {
        events,
        selectedEventId: selectedEvent?.id ?? '',
        selectedEvent,
        selectedRound: 'prelims',
        setSelectedEventId: vi.fn(),
        setSelectedRound: vi.fn(),
        refreshEvents: vi.fn(),
      };
    },
  };
});

describe('Section 62 — Optional Department Suppression, Mobile Collapsible Panels & Re-evaluate Modal', () => {
  beforeEach(() => {
    resetLocalSandbox();
    localSandbox.seedUgPosterDemo();
    MOCK_CTX.eventId = 'ev-ug-poster';
    MOCK_AUTH.profile = {
      id: 'prof-head',
      full_name: 'Riya Team Head',
      email: 'teamhead@kriti2027.local',
      is_platform_admin: false,
      is_chronicles_team: false,
    };
    MOCK_AUTH.roles = new Set(['team_head']);
    setLocalTestPersona('team_head');
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  });

  it('hides Department columns, badges, and search hints when event.requires_department is false', async () => {
    MOCK_AUTH.profile = {
      id: 'prof-judge',
      full_name: 'Dr. Reviewer Judge',
      email: 'judge@kriti2027.local',
      is_platform_admin: false,
      is_chronicles_team: false,
    };
    MOCK_AUTH.roles = new Set(['judge']);
    setLocalTestPersona('judge');

    const { unmount } = render(
      <MemoryRouter>
        <ViewScoresTable />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Q489O')).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Department' })).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText('Filter by blind code...')).toBeInTheDocument();
    unmount();

    const screenView = render(
      <MemoryRouter>
        <ScreeningWorkspace />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('heading', { name: /Submission /i })).toBeInTheDocument();
    expect(screen.queryByText(/Dept:/i)).not.toBeInTheDocument();
    screenView.unmount();

    MOCK_AUTH.profile = {
      id: 'prof-admin',
      full_name: 'Dr. Admin Coordinator',
      email: 'admin@kriti2027.local',
      is_platform_admin: true,
      is_chronicles_team: true,
    };
    MOCK_AUTH.roles = new Set(['admin']);
    setLocalTestPersona('admin');

    const subView = render(
      <MemoryRouter>
        <SubmissionManagement />
      </MemoryRouter>,
    );
    expect(await screen.findByText('Ibrahim Bin Mohammed Bajubare')).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: /Department/i })).not.toBeInTheDocument();
    subView.unmount();

    const scoreEditorView = render(
      <MemoryRouter>
        <AdminScoreEditor />
      </MemoryRouter>,
    );
    expect(await screen.findByText('Q489O')).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Department' })).not.toBeInTheDocument();
    scoreEditorView.unmount();
  });

  it('keeps Google Drive Folders and Participant Details expanded on desktop and collapsible only on mobile', async () => {
    // Desktop width (> 768): expanded with zero collapse buttons
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    const desktopRender = render(
      <MemoryRouter>
        <ScreeningWorkspace />
      </MemoryRouter>,
    );
    expect(await screen.findByText('Active Submissions')).toBeInTheDocument();
    expect(screen.getByText(/syedfaraz_uddin14@outlook\.com/i)).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /Google Drive Folders/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /Participant Details/i }),
    ).not.toBeInTheDocument();
    desktopRender.unmount();

    // Mobile width (<= 768): both sections start collapsed and expand on tap
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 420 });
    render(
      <MemoryRouter>
        <ScreeningWorkspace />
      </MemoryRouter>,
    );

    const foldersToggle = await screen.findByRole('button', { name: /Google Drive Folders/i });
    const detailsToggle = screen.getByRole('button', { name: /Participant Details/i });
    expect(foldersToggle).toHaveAttribute('aria-expanded', 'false');
    expect(detailsToggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Active Submissions')).not.toBeInTheDocument();
    expect(screen.queryByText(/syedfaraz_uddin14@outlook\.com/i)).not.toBeInTheDocument();

    fireEvent.click(foldersToggle);
    expect(foldersToggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Active Submissions')).toBeInTheDocument();
    expect(screen.getByText('Archive (Older Versions)')).toBeInTheDocument();

    fireEvent.click(detailsToggle);
    expect(detailsToggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/syedfaraz_uddin14@outlook\.com/i)).toBeInTheDocument();
  });

  it('uses toned-down Re-evaluation modal wording while keeping confirm button label as Re-evaluate', () => {
    render(
      <RubricPanel
        submissionId="sub-1"
        rubricTitle="Rubric"
        criteria={[]}
        allowReevaluation={true}
        existingEvaluationId="eval-1"
        existingScores={[]}
        existingOverallComment={null}
        progressLabel="Document 1 of 1"
        onSubmitEvaluation={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Re-evaluate' }));
    expect(screen.getByText('Confirm Re-evaluation')).toBeInTheDocument();
    expect(
      screen.getByText(
        /Your updated scores will replace your current rating, while earlier entries remain saved in history/i,
      ),
    ).toBeInTheDocument();
    const reevalButtons = screen.getAllByRole('button', { name: 'Re-evaluate' });
    expect(reevalButtons.length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText(/Unlock for Re-evaluation/i)).not.toBeInTheDocument();
  });
});
