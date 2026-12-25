import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SubmissionManagement } from '../../src/components/admin/SubmissionManagement';
import {
  localSandbox,
  resetLocalSandbox,
  setLocalTestPersona,
} from '../../src/testing/localSandbox';

let MOCK_IS_ADMIN = true;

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
      id: MOCK_IS_ADMIN ? 'prof-admin' : 'prof-team-head',
      full_name: MOCK_IS_ADMIN ? 'Dr. Admin Coordinator' : 'Dr. Team Head',
      email: MOCK_IS_ADMIN ? 'admin@kriti2027.local' : 'teamhead@kriti2027.local',
      is_platform_admin: MOCK_IS_ADMIN,
      is_chronicles_team: false,
    },
  }),
}));

vi.mock('../../src/hooks/useEventContext', () => ({
  useEventContext: () => ({
    events: localSandbox.fetchAccessibleEvents(),
    selectedEvent: localSandbox.fetchAccessibleEvents()[0],
    selectedRound: 'prelims' as const,
    setSelectedEventId: vi.fn(),
    setSelectedRound: vi.fn(),
  }),
}));

describe('Section 68 — Admin-Only Remove from Screening (Archive) & Reinstate', () => {
  beforeEach(() => {
    resetLocalSandbox();
    setLocalTestPersona('admin');
    MOCK_IS_ADMIN = true;
  });

  it('removes active & already-reopened submissions across all roles, moves files to archive, and reinstates faithfully', () => {
    const initialQueue = localSandbox.fetchTeamHeadQueue('ev-kriti', 'prelims');
    expect(initialQueue.length).toBeGreaterThanOrEqual(2);

    const subFinal = initialQueue.find((s) => s.status === 'evaluation_completed') ?? initialQueue[0];
    const subForReopen = initialQueue.find((s) => s.submission_id !== subFinal.submission_id)!;

    // Reopen second submission (its previous file remains visible in Team Head Screening)
    localSandbox.reopenFinalSubmission(subForReopen.submission_id, 'Fix blurred figure');
    const beforeArchiveTh = localSandbox.fetchTeamHeadQueue('ev-kriti', 'prelims');
    const reopenedRow = beforeArchiveTh.find((s) => s.submission_id === subForReopen.submission_id)!;
    expect(reopenedRow.status).toBe('administratively_reopened');
    expect(reopenedRow.is_locked).toBe(false);

    // Judge / Team Head cannot archive
    setLocalTestPersona('team_head');
    expect(() => localSandbox.archiveSubmission(subFinal.submission_id)).toThrow(/Forbidden/i);
    setLocalTestPersona('admin');

    const origFinalFolder = subFinal.drive_folder_id;

    // Admin archives BOTH the evaluated submission AND the unlocked reopened submission
    localSandbox.archiveSubmission(subFinal.submission_id, 'Duplicate test file');
    localSandbox.archiveSubmission(subForReopen.submission_id, 'Withdrawn while reopened');

    // Hidden from Team Head / Admin Screening, Judge Screening, Judge Scores, Rankings, and Chronicles
    const afterTh = localSandbox.fetchTeamHeadQueue('ev-kriti', 'prelims');
    expect(afterTh.some((s) => s.submission_id === subFinal.submission_id)).toBe(false);
    expect(afterTh.some((s) => s.submission_id === subForReopen.submission_id)).toBe(false);

    setLocalTestPersona('judge');
    const afterJudge = localSandbox.fetchJudgeQueue('ev-kriti', 'prelims');
    expect(afterJudge.some((s) => s.submission_id === subFinal.submission_id)).toBe(false);
    expect(afterJudge.some((s) => s.submission_id === subForReopen.submission_id)).toBe(false);

    const afterScores = localSandbox.fetchJudgeScores('ev-kriti', 'prelims');
    expect(afterScores.some((s) => s.submission_id === subFinal.submission_id)).toBe(false);

    setLocalTestPersona('admin');
    const afterRankings = localSandbox.fetchEventRankings('ev-kriti', 'prelims');
    expect(afterRankings.some((r) => r.submission_id === subFinal.submission_id)).toBe(false);

    // Admin Submissions view (includeArchived: true) sees both entries cleanly in archive folder
    const withArchived = localSandbox.fetchTeamHeadQueue('ev-kriti', 'prelims', {
      includeArchived: true,
    });
    const archivedFinal = withArchived.find((s) => s.submission_id === subFinal.submission_id)!;
    const archivedReopened = withArchived.find(
      (s) => s.submission_id === subForReopen.submission_id,
    )!;
    expect(archivedFinal.status).toBe('archived');
    expect(archivedFinal.drive_folder_id).toContain('1DemoArchiveFolder');
    expect(archivedReopened.status).toBe('archived');
    expect(archivedReopened.is_locked).toBe(true);
    expect(archivedReopened.drive_folder_id).toContain('1DemoArchiveFolder');

    // Non-admin cannot reinstate
    setLocalTestPersona('team_head');
    expect(() => localSandbox.reinstateSubmission(subFinal.submission_id)).toThrow(/Forbidden/i);
    setLocalTestPersona('admin');

    // Reinstate both -> restores original statuses, lock states, active Drive folders, and Screening visibility
    const res1 = localSandbox.reinstateSubmission(subFinal.submission_id);
    expect(res1.restored_status).toBe(subFinal.status);

    const res2 = localSandbox.reinstateSubmission(subForReopen.submission_id);
    expect(res2.restored_status).toBe('administratively_reopened');

    const afterReinstateTh = localSandbox.fetchTeamHeadQueue('ev-kriti', 'prelims');
    const restoredFinal = afterReinstateTh.find(
      (s) => s.submission_id === subFinal.submission_id,
    )!;
    const restoredReopened = afterReinstateTh.find(
      (s) => s.submission_id === subForReopen.submission_id,
    )!;
    expect(restoredFinal.status).toBe(subFinal.status);
    expect(restoredFinal.is_locked).toBe(true);
    expect(restoredFinal.drive_folder_id).toBe(origFinalFolder);

    expect(restoredReopened.status).toBe('administratively_reopened');
    expect(restoredReopened.is_locked).toBe(false);
    expect(restoredReopened.drive_folder_id).not.toContain('1DemoArchiveFolder');
  });

  it('renders Remove & Reinstate actions cleanly inside SubmissionManagement for Admin only (including on reopened rows)', async () => {
    const queue = localSandbox.fetchTeamHeadQueue('ev-kriti', 'prelims');
    const targetSub = queue[0];
    localSandbox.reopenFinalSubmission(targetSub.submission_id, 'Fix formatting');

    const adminView = render(<SubmissionManagement />);
    await screen.findByText(targetSub.participant_name);

    // Even on unlocked reopened submissions, Admin sees Remove next to "Unlocked for delegate"
    expect(screen.getByText('Unlocked for delegate')).toBeInTheDocument();
    const removeBtn = screen.getByRole('button', {
      name: new RegExp(`Remove ${targetSub.blind_code} from screening`, 'i'),
    });
    fireEvent.click(removeBtn);

    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /Remove from Screening/i }));

    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Removed \(1\)/i })).toBeInTheDocument(),
    );
    expect(screen.queryByText(targetSub.participant_name)).toBeNull();

    // Switch to Removed tab and Reinstate
    fireEvent.click(screen.getByRole('button', { name: /Removed \(1\)/i }));
    expect(screen.getByText(targetSub.participant_name)).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: new RegExp(`Reinstate ${targetSub.blind_code}`, 'i') }),
    );

    const reinstateDialog = await screen.findByRole('dialog');
    fireEvent.click(
      within(reinstateDialog).getByRole('button', { name: /Reinstate Submission/i }),
    );

    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Removed \(0\)/i })).toBeInTheDocument(),
    );
    adminView.unmount();

    // Non-admin user sees neither Remove button nor Removed filter tab
    MOCK_IS_ADMIN = false;
    setLocalTestPersona('team_head');
    render(<SubmissionManagement />);
    await screen.findByText(targetSub.participant_name);
    expect(screen.queryByRole('button', { name: /Removed \(/i })).toBeNull();
    expect(
      screen.queryByRole('button', {
        name: new RegExp(`Remove ${targetSub.blind_code} from screening`, 'i'),
      }),
    ).toBeNull();
  });
});
