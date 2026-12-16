import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ParticipantImport } from '../../src/components/admin/ParticipantImport';
import { FinalSubmissionWizard } from '../../src/components/participant/FinalSubmissionWizard';
import { ScreeningWorkspace } from '../../src/components/screening/ScreeningWorkspace';
import {
  localSandbox,
  resetLocalSandbox,
  setLocalTestPersona,
} from '../../src/testing/localSandbox';
import {
  buildSubmissionFilename,
  formatRoundMasterFolder,
  sanitizeStorageSegment,
} from '../../supabase/functions/_shared/filename';

const MOCK_STATE = {
  persona: 'admin' as 'admin' | 'judge' | 'team_head',
  roles: new Set<string>(['judge', 'team_head']),
};

const MOCK_REVALIDATE = vi.fn(async () => {});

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
        MOCK_STATE.persona === 'judge'
          ? 'prof-judge'
          : MOCK_STATE.persona === 'team_head'
            ? 'prof-head'
            : 'prof-admin',
      full_name:
        MOCK_STATE.persona === 'judge'
          ? 'Dr. Reviewer Judge'
          : MOCK_STATE.persona === 'team_head'
            ? 'Event Team Head'
            : 'Dr. Admin Coordinator',
      email: `${MOCK_STATE.persona}@kriti2027.local`,
      is_platform_admin: MOCK_STATE.persona === 'admin',
      is_chronicles_team: true,
    },
    hasRoleForEvent: (_eventId: string, role: string) => MOCK_STATE.roles.has(role),
    revalidate: MOCK_REVALIDATE,
  }),
}));

vi.mock('../../src/hooks/useEventContext', () => ({
  useEventContext: () => ({
    events: localSandbox.fetchAccessibleEvents(),
    selectedEventId: 'ev-kriti',
    selectedEvent: localSandbox.fetchAccessibleEvents()[0],
    selectedRound: 'prelims' as const,
    setSelectedEventId: vi.fn(),
    setSelectedRound: vi.fn(),
    refreshEvents: vi.fn(async () => {}),
  }),
}));

describe('Drive Naming Helpers, Blinded No-PII Declaration, Drive Folder Links & External DB Connector', () => {
  beforeEach(() => {
    resetLocalSandbox();
    setLocalTestPersona('admin');
    MOCK_STATE.persona = 'admin';
    MOCK_STATE.roles = new Set(['judge', 'team_head']);
    MOCK_REVALIDATE.mockClear();
  });

  it('builds Prelims/Finals master folders and renames submissions cleanly to sanitized abstract titles', () => {
    expect(formatRoundMasterFolder('prelims')).toBe('Prelims');
    expect(formatRoundMasterFolder('finals')).toBe('Finals');

    expect(sanitizeStorageSegment('  Cardiac: Risk / Outcome?  ')).toBe('Cardiac Risk Outcome');
    expect(sanitizeStorageSegment('...Only Dots...')).toBe('Only Dots');

    expect(
      buildSubmissionFilename({
        title: 'AI Screening in Rural Clinics',
        version: 1,
        extension: '.docx',
        blindCode: 'A7K2P',
        existingTitles: ['Another Abstract'],
      }),
    ).toBe('AI Screening in Rural Clinics.docx');

    expect(
      buildSubmissionFilename({
        title: 'AI Screening in Rural Clinics',
        version: 2,
        extension: 'pdf',
        blindCode: 'A7K2P',
        existingTitles: ['Another Abstract'],
      }),
    ).toBe('AI Screening in Rural Clinics_v2.pdf');

    // Duplicate title in same round disambiguates with (blindCode)
    expect(
      buildSubmissionFilename({
        title: 'AI Screening in Rural Clinics',
        version: 1,
        extension: '.docx',
        blindCode: 'M4X9B',
        existingTitles: ['ai screening in rural clinics'],
      }),
    ).toBe('AI Screening in Rural Clinics (M4X9B).docx');
  });

  it('requires both permanent lock and zero-PII acknowledgment in Participant FinalSubmissionWizard', async () => {
    setLocalTestPersona('participant');
    const ev = localSandbox.fetchAccessibleEvents()[0];
    render(
      <FinalSubmissionWizard
        event={ev}
        submissionRound="prelims"
        defaultDepartment="Psychiatry"
        onSuccess={vi.fn()}
      />,
    );

    expect(screen.getByText(/must not contain any personally identifying information/i)).toBeTruthy();
    const ackText = screen.getByText(
      /contains no personally identifying information about any delegate/i,
    );
    expect(ackText).toBeTruthy();

    const submitBtn = screen.getByRole('button', { name: /Submit Final Abstract/i });
    expect((submitBtn as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByPlaceholderText(/Enter the exact title of your abstract/i), {
      target: { value: 'Blinded Study Title' },
    });

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const validFile = new File(['dummy docx'], 'blinded.docx', {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
    fireEvent.change(fileInput, { target: { files: [validFile] } });

    // Still disabled before checking combined declaration
    expect((submitBtn as HTMLButtonElement).disabled).toBe(true);

    const checkbox = screen.getByRole('checkbox');
    fireEvent.click(checkbox);

    await waitFor(() => {
      expect((submitBtn as HTMLButtonElement).disabled).toBe(false);
    });
  });

  it('shows Google Drive folder links in Team Head Oversight and strictly hides them in Blinded Judge Scoring', async () => {
    setLocalTestPersona('team_head');
    MOCK_STATE.persona = 'team_head';
    MOCK_STATE.roles = new Set(['team_head']);

    const { unmount } = render(
      <MemoryRouter>
        <ScreeningWorkspace />
      </MemoryRouter>,
    );

    const folderLink = await screen.findByRole('link', { name: /Active Submissions/i });
    expect(folderLink.getAttribute('href')).toBe(
      'https://drive.google.com/drive/folders/1DemoKritiPrelimsFolder',
    );
    expect(folderLink.getAttribute('target')).toBe('_blank');
    expect(folderLink.getAttribute('rel')).toBe('noopener noreferrer');

    // Team Heads must only see their event-round abstracts folder, never the root Storage Node folder
    expect(screen.queryByRole('link', { name: /Root Folder/i })).toBeNull();
    expect(document.querySelector('a[href*="1DemoDriveFolderNodeA"]')).toBeNull();

    const openEventFolder = screen.getByRole('link', { name: /Open Event Folder/i });
    expect(openEventFolder.getAttribute('href')).toBe(
      'https://drive.google.com/drive/folders/1DemoKritiPrelimsFolder',
    );

    unmount();

    // Now switch to Judge-only perspective and verify zero Drive folder links exist
    setLocalTestPersona('judge');
    MOCK_STATE.persona = 'judge';
    MOCK_STATE.roles = new Set(['judge']);

    render(
      <MemoryRouter>
        <ScreeningWorkspace />
      </MemoryRouter>,
    );

    await screen.findByText(/Progress:/i);
    const allFolderLinks = document.querySelectorAll('a[href*="drive.google.com/drive/folders"]');
    expect(allFolderLinks.length).toBe(0);
    expect(screen.queryByRole('link', { name: /Open Event Folder/i })).toBeNull();
  });

  it('allows Admins to preview and sync delegates from an External Supabase Delegate Connector', async () => {
    render(<ParticipantImport />);

    fireEvent.click(screen.getByRole('button', { name: /External DB Connectors/i }));
    expect(screen.getByText(/Connect Existing Supabase Delegate Table/i)).toBeTruthy();
    await screen.findByText('Kriti Registration Portal (Demo)');

    fireEvent.click(screen.getByRole('button', { name: /Preview Rows/i }));
    await screen.findByText('Dr. Kavya Nair');
    expect(screen.getByText('rohan.deshmukh@medicalcollege.edu')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Sync Now/i }));
    await waitFor(() => {
      expect(screen.getByText(/Synced "Kriti Registration Portal \(Demo\)"/i)).toBeTruthy();
    });
    expect(screen.getAllByText('Dr. Kavya Nair').length).toBeGreaterThanOrEqual(1);
  });
});

