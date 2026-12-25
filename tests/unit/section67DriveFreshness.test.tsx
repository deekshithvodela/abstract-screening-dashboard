import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DriveEmbedViewer } from '../../src/components/screening/DriveEmbedViewer';
import { ScreeningWorkspace } from '../../src/components/screening/ScreeningWorkspace';
import * as evalSvc from '../../src/services/evaluationService';
import * as eventSvc from '../../src/services/eventService';
import * as mediaCache from '../../src/utils/screeningMediaCache';
import { isDriveCacheStale } from '../../supabase/functions/_shared/previewCache';
import { resetLocalSandbox } from '../../src/testing/localSandbox';

let MOCK_PROFILE_ADMIN = true;
let MOCK_ROLES = new Set<string>(['team_head']);
const MOCK_SET_ROUND = vi.fn();

const MOCK_EVENT = {
  id: 'ev-67',
  name: 'KRITI Docs Sync 2027',
  slug: 'kriti-docs-sync-2027',
  round_mode: 'single_round' as const,
  submission_type: 'document' as const,
  preview_mode: 'drive_preview' as const,
  status: 'active' as const,
  requires_department: false,
};

const MOCK_EVENT_CONTEXT = {
  selectedEvent: MOCK_EVENT,
  selectedRound: 'prelims' as const,
  setSelectedRound: MOCK_SET_ROUND,
};

vi.mock('../../src/testing/localSandbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/testing/localSandbox')>();
  return {
    ...actual,
    isLocalSandboxActive: () => false,
  };
});

vi.mock('../../src/hooks/useAuth', () => ({
  useAuth: () => ({
    profile: {
      id: MOCK_PROFILE_ADMIN ? 'prof-admin-67' : 'prof-staff-67',
      full_name: MOCK_PROFILE_ADMIN ? 'Dr. Admin' : 'Dr. Reviewer',
      email: MOCK_PROFILE_ADMIN ? 'admin@kriti.local' : 'staff@kriti.local',
      is_platform_admin: MOCK_PROFILE_ADMIN,
      is_chronicles_team: false,
    },
    hasRoleForEvent: (_eventId: string, role: string) => MOCK_ROLES.has(role),
  }),
}));

vi.mock('../../src/hooks/useEventContext', () => ({
  useEventContext: () => MOCK_EVENT_CONTEXT,
}));

describe('Section 67 — Auto Drive Freshness & Admin-Only In-Place Preview Refresh', () => {
  beforeEach(() => {
    resetLocalSandbox();
    mediaCache.clearScreeningMediaCache();
    vi.restoreAllMocks();
    MOCK_PROFILE_ADMIN = true;
    MOCK_ROLES = new Set(['team_head']);
  });

  it('accurately detects stale vs matching Google Drive modifiedTime values', () => {
    expect(isDriveCacheStale('2026-12-25T10:00:00.000Z', '2026-12-25T10:00:00.000Z')).toBe(false);
    expect(isDriveCacheStale('2026-12-25T10:00:00.000Z', '2026-12-25T12:30:00.000Z')).toBe(true);
    expect(isDriveCacheStale(null, '2026-12-25T12:30:00.000Z')).toBe(true);
    expect(isDriveCacheStale(undefined, '2026-12-25T12:30:00.000Z')).toBe(true);
    // Transient Drive metadata failure keeps serving cached copy cleanly
    expect(isDriveCacheStale('2026-12-25T10:00:00.000Z', null)).toBe(false);
  });

  it('hides Refresh button for non-admin viewers and updates content in-place cleanly for Admin', async () => {
    const fetchSpy = vi
      .spyOn(evalSvc, 'fetchScreeningFileMedia')
      .mockResolvedValueOnce({
        bytes: new TextEncoder().encode('Version 1 Doc Text'),
        contentType: 'text/plain; charset=utf-8',
      })
      .mockResolvedValueOnce({
        bytes: new TextEncoder().encode('Version 2 Edited in Google Docs'),
        contentType: 'text/plain; charset=utf-8',
      });

    // Non-admin viewer (default allowForceRefresh = false): no Refresh button shown
    const { rerender } = render(
      <DriveEmbedViewer
        previewUrl="https://drive.google.com/file/d/DOC67/preview"
        fileId="DOC67"
        title="Submission A"
        screeningMediaContext={{ submissionId: 'sub-67', slotKey: 'primary' }}
      />,
    );

    expect(await screen.findByText('Version 1 Doc Text')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Refresh from Drive/i })).toBeNull();

    // Admin viewer (allowForceRefresh = true): shows Refresh button and updates existing frame in-place
    rerender(
      <DriveEmbedViewer
        previewUrl="https://drive.google.com/file/d/DOC67/preview"
        fileId="DOC67"
        title="Submission A"
        allowForceRefresh={true}
        screeningMediaContext={{ submissionId: 'sub-67', slotKey: 'primary' }}
      />,
    );

    const refreshBtn = screen.getByRole('button', { name: /Refresh from Drive/i });
    fireEvent.click(refreshBtn);

    expect(await screen.findByText('Version 2 Edited in Google Docs')).toBeInTheDocument();
    expect(screen.queryByText('Version 1 Doc Text')).toBeNull();
    expect(screen.getAllByTestId('drive-embed-viewer')).toHaveLength(1);
    expect(fetchSpy).toHaveBeenLastCalledWith('sub-67', 'primary', { forceRefresh: true });
  });

  it('shows Refresh button only in Admin Screening view and hides it in Judge & non-admin Team Head views', async () => {
    vi.spyOn(evalSvc, 'warmScreeningPreviews').mockResolvedValue({
      processedCount: 0,
      warmedCount: 0,
      remainingCount: 0,
    });
    vi.spyOn(evalSvc, 'fetchScreeningFileMedia').mockResolvedValue({
      bytes: new TextEncoder().encode('Document Body'),
      contentType: 'text/plain; charset=utf-8',
    });
    vi.spyOn(eventSvc, 'fetchActiveRubric').mockResolvedValue({
      id: 'rub-67',
      event_id: 'ev-67',
      submission_round: 'prelims',
      version_number: 1,
      title: 'Default',
      is_active: true,
      created_at: '2026-12-20T00:00:00Z',
      judging_criteria: [],
    });
    vi.spyOn(evalSvc, 'fetchTeamHeadDriveFolders').mockResolvedValue([]);
    vi.spyOn(evalSvc, 'fetchTeamHeadQueue').mockResolvedValue([
      {
        submission_id: 'sub-th-67',
        event_id: 'ev-67',
        submission_round: 'prelims',
        blind_code: 'C701',
        title: 'Team Head Sample',
        department: null,
        status: 'final',
        submission_type: 'document',
        preview_mode: 'drive_preview',
        drive_file_id: 'DRIVE67',
        drive_preview_url: 'https://drive.google.com/file/d/DRIVE67/preview',
        drive_url: null,
        submitted_at: '2026-12-20T10:00:00Z',
        structured_content: null,
        extracted_media: null,
        structured_status: 'not_applicable',
        participant_id: 'part-1',
        participant_name: 'Delegate One',
        participant_email: 'del1@example.com',
        phone: null,
        college: 'KMC',
        is_locked: true,
        is_finalist: false,
        submission_version: 1,
        reopen_reason: null,
        evaluations: [],
      },
    ]);
    vi.spyOn(evalSvc, 'fetchJudgeQueue').mockResolvedValue([
      {
        submission_id: 'sub-j-67',
        event_id: 'ev-67',
        submission_round: 'prelims',
        blind_code: 'C701',
        title: 'Judge Sample',
        department: null,
        status: 'final',
        submission_type: 'document',
        preview_mode: 'drive_preview',
        drive_file_id: 'DRIVE67',
        drive_preview_url: 'https://drive.google.com/file/d/DRIVE67/preview',
        drive_url: null,
        submitted_at: '2026-12-20T10:00:00Z',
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

    // 1. Admin Oversight mode -> Refresh button visible
    MOCK_PROFILE_ADMIN = true;
    MOCK_ROLES = new Set(['team_head']);
    const view = render(
      <MemoryRouter>
        <ScreeningWorkspace />
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Refresh from Drive/i })).toBeInTheDocument(),
    );
    view.unmount();

    // 2. Non-admin Team Head -> Refresh button hidden
    mediaCache.clearScreeningMediaCache();
    MOCK_PROFILE_ADMIN = false;
    MOCK_ROLES = new Set(['team_head']);
    const thView = render(
      <MemoryRouter>
        <ScreeningWorkspace />
      </MemoryRouter>,
    );
    await screen.findByText('Document Body');
    expect(screen.queryByRole('button', { name: /Refresh from Drive/i })).toBeNull();
    thView.unmount();

    // 3. Judge mode -> Refresh button hidden
    mediaCache.clearScreeningMediaCache();
    MOCK_PROFILE_ADMIN = false;
    MOCK_ROLES = new Set(['judge']);
    render(
      <MemoryRouter>
        <ScreeningWorkspace />
      </MemoryRouter>,
    );
    await screen.findByText('Document Body');
    expect(screen.queryByRole('button', { name: /Refresh from Drive/i })).toBeNull();
  });
});
