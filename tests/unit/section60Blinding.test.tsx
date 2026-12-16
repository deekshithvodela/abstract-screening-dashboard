import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ViewScoresTable } from '../../src/components/scores/ViewScoresTable';
import { DriveEmbedViewer } from '../../src/components/screening/DriveEmbedViewer';
import { ScreeningWorkspace } from '../../src/components/screening/ScreeningWorkspace';
import { TeamHeadSidebar } from '../../src/components/screening/TeamHeadSidebar';
import {
  localSandbox,
  resetLocalSandbox,
  setLocalTestPersona,
} from '../../src/testing/localSandbox';
import type { TeamHeadSubmissionItem } from '../../src/types/domain';

const { MOCK_AUTH, MOCK_EVENT } = vi.hoisted(() => ({
  MOCK_AUTH: {
    profile: {
      id: 'prof-judge',
      full_name: 'Dr. Reviewer Judge',
      email: 'judge@kriti2027.local',
      is_platform_admin: false,
      is_chronicles_team: false,
    },
    roles: new Set<string>(['judge']),
  },
  MOCK_EVENT: {
    requires_abstract_title: true,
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
      const ev = actualSandbox.localSandbox.fetchAccessibleEvents()[0];
      return {
        events: actualSandbox.localSandbox.fetchAccessibleEvents(),
        selectedEvent: ev
          ? { ...ev, requires_abstract_title: MOCK_EVENT.requires_abstract_title }
          : null,
        selectedRound: 'prelims',
        setSelectedEventId: vi.fn(),
        setSelectedRound: vi.fn(),
        refreshEvents: vi.fn(),
      };
    },
  };
});

function LocationEcho() {
  const loc = useLocation();
  return <div data-testid="location-echo">{`${loc.pathname}${loc.search}`}</div>;
}

describe('Section 60 — Strict Judge Blinding, Drawer Layout, Drive Folder Diff & Zoomable Preview', () => {
  beforeEach(() => {
    resetLocalSandbox();
    MOCK_EVENT.requires_abstract_title = true;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    MOCK_AUTH.profile = {
      id: 'prof-judge',
      full_name: 'Dr. Reviewer Judge',
      email: 'judge@kriti2027.local',
      is_platform_admin: false,
      is_chronicles_team: false,
    };
    MOCK_AUTH.roles = new Set(['judge']);
    setLocalTestPersona('judge');
  });

  it('hides Abstract Title column/placeholder in Judge ViewScoresTable and navigates via clickable Blind Code', async () => {
    const { container } = render(
      <MemoryRouter initialEntries={['/scores']}>
        <LocationEcho />
        <Routes>
          <Route path="/scores" element={<ViewScoresTable />} />
          <Route path="/screening" element={<div>Screening Landing</div>} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText('A7K2P')).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Abstract Title' })).not.toBeInTheDocument();
    expect(container.querySelector('.col-title')).toBeNull();
    expect(screen.getByPlaceholderText(/Filter by blind code or department/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'A7K2P' }));
    expect(screen.getByTestId('location-echo')).toHaveTextContent(
      '/screening?submissionId=sub-k1&round=prelims',
    );
  });

  it('hides Abstract Title in Oversight ViewScoresTable when event.requires_abstract_title is false', async () => {
    MOCK_AUTH.profile = {
      id: 'prof-teamhead',
      full_name: 'Riya Team Head',
      email: 'teamhead@kriti2027.local',
      is_platform_admin: false,
      is_chronicles_team: false,
    };
    MOCK_AUTH.roles = new Set(['team_head']);
    MOCK_EVENT.requires_abstract_title = false;
    setLocalTestPersona('team_head');

    const { container } = render(
      <MemoryRouter>
        <ViewScoresTable />
      </MemoryRouter>,
    );

    const codeBadges = await screen.findAllByText('A7K2P');
    expect(codeBadges.length).toBeGreaterThan(0);
    expect(screen.queryByRole('columnheader', { name: 'Abstract Title' })).not.toBeInTheDocument();
    expect(container.querySelector('.col-title')).toBeNull();
  });

  it('prevents flex-shrink row clipping across 27 participants in TeamHeadSidebar and suppresses placeholder subtitles', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 420 });
    const manySubs: TeamHeadSubmissionItem[] = Array.from({ length: 27 }, (_, idx) => ({
      submission_id: `sub-${idx + 1}`,
      event_id: 'evt-1',
      submission_round: 'prelims',
      participant_id: `p-${idx + 1}`,
      participant_name: `Delegate Participant ${idx + 1}`,
      participant_email: `delegate${idx + 1}@example.com`,
      phone: null,
      college: idx === 0 ? 'Osmania Medical College' : null,
      department: 'Psychiatry',
      blind_code: `C${String(idx + 100).slice(0, 4)}`,
      title: `SUB-${String(idx + 1).padStart(6, '0')}`,
      status: 'final',
      submission_type: 'document',
      preview_mode: 'drive_preview',
      drive_file_id: `drive-${idx + 1}`,
      drive_folder_id: 'fld-1',
      drive_preview_url: 'https://drive.google.com/file/d/SAMPLE/preview',
      drive_url: null,
      submitted_at: '2026-06-01T10:00:00.000Z',
      structured_content: null,
      extracted_media: null,
      structured_status: 'not_applicable',
      is_locked: true,
      is_finalist: false,
      submission_version: 1,
      reopen_reason: null,
      evaluations: [],
    }));

    const { container } = render(
      <TeamHeadSidebar
        submissions={manySubs}
        selectedSubmissionId="sub-1"
        onSelectSubmission={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Explore Participants \(27\)/i }));
    const listContainer = document.body.querySelector('.team-head-participant-list');
    expect(listContainer).not.toBeNull();

    const rowButtons = listContainer?.querySelectorAll('button') ?? [];
    expect(rowButtons.length).toBe(27);
    for (const btn of Array.from(rowButtons)) {
      expect((btn as HTMLButtonElement).style.flexShrink).toBe('0');
    }

    expect(document.body.textContent).toContain('Osmania Medical College');
    expect(document.body.textContent).not.toContain('SUB-000001');
    expect(container).toBeTruthy();
  });

  it('masks raw submission titles and hides Drive links/filenames in Judge ScreeningWorkspace', async () => {
    const origSpy = vi.spyOn(localSandbox, 'fetchJudgeQueue').mockReturnValue([
      {
        submission_id: 'sub-leak',
        event_id: 'evt-kriti-poster',
        submission_round: 'prelims',
        blind_code: 'Z9Q1L',
        title: 'Leaky Participant Name - College Name',
        department: 'Oncology',
        status: 'final',
        submission_type: 'document',
        preview_mode: 'drive_preview',
        drive_file_id: '1SampleDriveId999',
        drive_preview_url: 'https://drive.google.com/file/d/1SampleDriveId999/preview',
        drive_url: null,
        submitted_at: '2026-06-01T10:00:00.000Z',
        structured_content: null,
        extracted_media: null,
        structured_status: 'not_applicable',
        my_evaluation_id: null,
        my_total_weighted_score: null,
        my_overall_comment: null,
        my_evaluated_at: null,
        my_scores: [],
      },
    ]);

    render(
      <MemoryRouter>
        <ScreeningWorkspace />
      </MemoryRouter>,
    );

    expect(await screen.findByRole('heading', { name: 'Submission Z9Q1L' })).toBeInTheDocument();
    expect(screen.queryByText(/Leaky Participant Name/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Open in Drive|Pop Out/i })).not.toBeInTheDocument();

    origSpy.mockRestore();
  });

  it('renders node-free Active, Slot, and Archive Drive folder badges cleanly for Team Head oversight', async () => {
    MOCK_AUTH.profile = {
      id: 'prof-teamhead',
      full_name: 'Riya Team Head',
      email: 'teamhead@kriti2027.local',
      is_platform_admin: false,
      is_chronicles_team: false,
    };
    MOCK_AUTH.roles = new Set(['team_head']);
    setLocalTestPersona('team_head');

    const folderSpy = vi.spyOn(localSandbox, 'getTeamHeadDriveFolders').mockReturnValue([
      {
        folder_id: 'fld-active-1',
        label: 'Active Submissions',
        scope: 'event_round',
        node_name: 'Google Drive Node C',
      },
      {
        folder_id: 'fld-extra-1',
        label: 'Attestation',
        scope: 'extra',
        node_name: 'Google Drive Node C',
      },
      {
        folder_id: 'fld-arch-1',
        label: 'Archive (Older Versions)',
        scope: 'archive',
        node_name: 'Google Drive Node C',
      },
    ]);

    render(
      <MemoryRouter>
        <ScreeningWorkspace />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Active Submissions')).toBeInTheDocument();
    expect(screen.getByText('Attestation')).toBeInTheDocument();
    expect(screen.getByText('Archive (Older Versions)')).toBeInTheDocument();
    expect(screen.queryByText(/Google Drive Node C/i)).not.toBeInTheDocument();
    expect(screen.getByText('Archive')).toBeInTheDocument();

    folderSpy.mockRestore();
  });

  it('renders crisp native preview without extra zoom buttons and supports gesture zoom in both normal & fullscreen', async () => {
    const fetchSpy = vi
      .spyOn(localSandbox, 'renderScreeningFilePreview')
      .mockResolvedValue([
        {
          pageNumber: 1,
          totalPages: 1,
          width: 1600,
          height: 2260,
          filename: 'Submission_A7K2P_page_1.png',
          pngBlob: new Blob(['PNG'], { type: 'image/png' }),
          objectUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        },
      ]);

    const { container } = render(
      <DriveEmbedViewer
        previewUrl="https://drive.google.com/file/d/SAMPLE/preview"
        fileId="SAMPLE"
        title="Submission A7K2P"
        hideExternalLink={true}
        screeningMediaContext={{ submissionId: 'sub-1', slotKey: 'primary' }}
      />,
    );

    await waitFor(() =>
      expect(screen.getByAltText('Submission A7K2P — Page 1')).toBeInTheDocument(),
    );

    // Zero extra toolbar buttons (only Fullscreen in blinded mode)
    const toolbarButtons = container.querySelectorAll('.preview-frame-toolbar button');
    expect(toolbarButtons.length).toBe(1);
    expect(toolbarButtons[0]).toHaveTextContent('Fullscreen');
    expect(screen.queryByRole('link', { name: /Open in Drive|Pop Out/i })).not.toBeInTheDocument();

    const stage = container.querySelector('.preview-zoom-stage') as HTMLElement;
    expect(stage.dataset.zoom).toBe('1.00');

    // Double click zooms in sharply via layout width (no transform: scale blur)
    fireEvent.doubleClick(stage, { clientX: 100, clientY: 100 });
    expect(Number(stage.dataset.zoom)).toBeGreaterThan(2);
    const canvas = stage.querySelector('.preview-zoom-canvas') as HTMLElement;
    expect(canvas.style.width).not.toBe('100%');

    // Ctrl+wheel adjusts zoom further
    fireEvent.wheel(stage, { ctrlKey: true, deltaY: -40, clientX: 100, clientY: 100 });
    expect(Number(stage.dataset.zoom)).toBeGreaterThan(2.25);

    // Fullscreen preserves native zoom stage with zero extra buttons
    fireEvent.click(screen.getByRole('button', { name: /Enter Fullscreen/i }));
    const fsBox = document.body.querySelector('.preview-frame-box.fullscreen') as HTMLElement;
    expect(fsBox).not.toBeNull();
    expect(fsBox.querySelectorAll('.preview-frame-toolbar button').length).toBe(1);

    fireEvent.doubleClick(fsBox.querySelector('.preview-zoom-stage') as HTMLElement);
    expect((fsBox.querySelector('.preview-zoom-stage') as HTMLElement).dataset.zoom).toBe('1.00');

    fetchSpy.mockRestore();
  });

  it('seeds UG Poster event with 15 delegates, Attestation slot, and Archive folder in localSandbox', () => {
    localSandbox.seedUgPosterDemo();
    setLocalTestPersona('team_head');
    const events = localSandbox.fetchAccessibleEvents();
    const ugPoster = events.find((e) => e.id === 'ev-ug-poster');
    expect(ugPoster).toBeDefined();
    expect(ugPoster?.requires_abstract_title).toBe(false);

    const queue = localSandbox.fetchTeamHeadQueue('ev-ug-poster', 'prelims');
    expect(queue.length).toBe(15);

    const folders = localSandbox.getTeamHeadDriveFolders('ev-ug-poster', 'prelims');
    expect(folders.map((f) => f.scope)).toEqual(['event_round', 'extra', 'archive']);
    expect(folders.map((f) => f.label)).toEqual([
      'Active Submissions',
      'Attestation',
      'Archive (Older Versions)',
    ]);
  });
});
