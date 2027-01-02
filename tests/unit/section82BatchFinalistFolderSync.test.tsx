import fs from 'node:fs';
import path from 'node:path';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RankingDashboard } from '../../src/components/admin/RankingDashboard';
import { StorageManagement } from '../../src/components/admin/StorageManagement';
import { ScreeningWorkspace } from '../../src/components/screening/ScreeningWorkspace';
import * as storageAdminService from '../../src/services/storageAdminService';
import { localSandbox, resetLocalSandbox, setLocalTestPersona } from '../../src/testing/localSandbox';

const MOCK_AUTH = {
  persona: 'admin' as 'admin' | 'team_head' | 'judge',
};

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
          ? 'Dr. Admin Coordinator'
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
      (MOCK_AUTH.persona === 'team_head' && role === 'team_head') ||
      (MOCK_AUTH.persona === 'judge' && role === 'judge'),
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

describe('Section 82 — Batch Sync All Finalists Folders in Admin Storage & Strict Admin Guards', () => {
  beforeEach(() => {
    MOCK_AUTH.persona = 'admin';
    resetLocalSandbox();
    setLocalTestPersona('admin');
    vi.restoreAllMocks();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  });

  it('syncs Finalists Drive folders across all events at once from Admin StorageManagement and populates Screening links', async () => {
    const batchSpy = vi.spyOn(storageAdminService, 'syncAllFinalistDriveFolders');

    const { unmount } = render(<StorageManagement />);

    const batchBtn = await screen.findByRole('button', { name: /Sync All Finalists Folders/i });
    fireEvent.click(batchBtn);

    await waitFor(() => {
      expect(batchSpy).toHaveBeenCalledTimes(1);
    });

    expect(
      await screen.findByText(/Synced \d+ Finalists Drive folder\(s\).*Anyone with link can view/i),
    ).toBeInTheDocument();
    unmount();

    // Team Head sees the batch-synced Finalists link in Screening without Admin sync buttons
    MOCK_AUTH.persona = 'team_head';
    setLocalTestPersona('team_head');
    render(
      <MemoryRouter>
        <ScreeningWorkspace />
      </MemoryRouter>,
    );

    const finalistLink = await screen.findByRole('link', { name: /Finalists finalist-/i });
    expect(finalistLink).toHaveAttribute('href', expect.stringContaining('drive.google.com/drive/folders/'));
    expect(screen.queryByRole('button', { name: /Sync Finalists Folder/i })).not.toBeInTheDocument();
  });

  it('shows Sync Finalists Folder strictly to Admins and never to Team Heads in Screening or Rankings', async () => {
    MOCK_AUTH.persona = 'team_head';
    setLocalTestPersona('team_head');

    const { unmount } = render(
      <MemoryRouter>
        <RankingDashboard />
      </MemoryRouter>,
    );
    expect(await screen.findByText('A7K2P')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Sync Finalists Folder/i })).not.toBeInTheDocument();
    unmount();

    MOCK_AUTH.persona = 'admin';
    setLocalTestPersona('admin');
    render(
      <MemoryRouter>
        <ScreeningWorkspace />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('button', { name: /Sync Finalists Folder/i })).toBeInTheDocument();
  });

  it('defines sync_all_finalist_folders batch handler in Admin-only storage-admin edge function', () => {
    const edgeCode = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase/functions/storage-admin/index.ts'),
      'utf-8',
    );
    expect(edgeCode).toContain("case 'sync_all_finalist_folders':");
    expect(edgeCode).toContain('syncFinalistDriveFolder(adminClient');
    expect(edgeCode).toContain('foldersSynced: folders.length');
  });
});
