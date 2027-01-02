import fs from 'node:fs';
import path from 'node:path';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RankingDashboard } from '../../src/components/admin/RankingDashboard';
import { ScreeningWorkspace } from '../../src/components/screening/ScreeningWorkspace';
import * as rankingService from '../../src/services/rankingService';
import { localSandbox, resetLocalSandbox, setLocalTestPersona } from '../../src/testing/localSandbox';
import {
  FinalistDriveClientLike,
  syncFinalistDriveFolder,
} from '../../supabase/functions/_shared/drive/FinalistFolderSync';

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

function buildMockAdminClient(initial: {
  registrations: Array<{ profile_id: string; is_finalist: boolean; finalist_published: boolean }>;
  existingFolders?: Array<Record<string, unknown>>;
  existingCopies?: Array<Record<string, unknown>>;
}) {
  const tables: Record<string, Array<Record<string, unknown>>> = {
    events: [{ id: 'ev-1', name: 'Symposium', slug: 'symposium' }],
    event_registrations: initial.registrations.map((r) => ({
      event_id: 'ev-1',
      status: 'active',
      ...r,
    })),
    submissions: [
      {
        id: 'sub-1',
        event_id: 'ev-1',
        participant_id: 'p-1',
        title: 'Mohammed Fasiuddin SUB-K0WGH8',
        blind_code: 'HYSYD',
        status: 'evaluation_completed',
        submission_round: 'prelims',
        submitted_at: '2026-12-28T10:00:00Z',
      },
      {
        id: 'sub-2',
        event_id: 'ev-1',
        participant_id: 'p-2',
        title: 'Non Finalist Entry',
        blind_code: 'NOFIN',
        status: 'final',
        submission_round: 'prelims',
        submitted_at: '2026-12-28T11:00:00Z',
      },
    ],
    submission_files: [
      {
        submission_id: 'sub-1',
        storage_node_id: 'node-c',
        object_path_or_file_id: 'drive-src-1',
        original_filename: 'fasi.docx',
        mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        file_slot: 'primary',
        is_current: true,
      },
      {
        submission_id: 'sub-2',
        storage_node_id: 'node-c',
        object_path_or_file_id: 'drive-src-2',
        original_filename: 'other.pdf',
        mime_type: 'application/pdf',
        file_slot: 'primary',
        is_current: true,
      },
    ],
    storage_nodes: [
      {
        id: 'node-c',
        node_key: 'node_c',
        provider_type: 'google_drive',
        node_name: 'Google Drive Node C',
        project_identifier: 'proj-c',
        bucket_or_folder_id: 'root-node-c',
        status: 'active',
        priority: 1,
        capacity_limit_bytes: 1000000,
        used_storage_bytes: 0,
        is_active: true,
      },
    ],
    profiles: [
      { id: 'p-1', full_name: 'Mohammed Fasiuddin', college: 'Osmania Medical College' },
      { id: 'p-2', full_name: 'Other Participant', college: 'Other College' },
    ],
    finalist_drive_folders: [...(initial.existingFolders ?? [])],
    finalist_drive_copies: [...(initial.existingCopies ?? [])],
    audit_logs: [],
  };

  const buildQuery = (tableName: string) => {
    let rows = [...(tables[tableName] ?? [])];
    const applyEq = (col: string, val: unknown) => {
      rows = rows.filter((r) => r[col] === val);
    };
    const applyIn = (col: string, vals: unknown[]) => {
      rows = rows.filter((r) => vals.includes(r[col]));
    };

    const q = {
      select: () => q,
      eq: (col: string, val: unknown) => {
        applyEq(col, val);
        return q;
      },
      in: (col: string, vals: unknown[]) => {
        applyIn(col, vals);
        return q;
      },
      order: () => q,
      maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
      then: (resolve: (res: { data: Array<Record<string, unknown>>; error: null }) => void) =>
        resolve({ data: rows, error: null }),
      delete: () => ({
        eq: async (col: string, val: unknown) => {
          tables[tableName] = (tables[tableName] ?? []).filter((r) => r[col] !== val);
          return { error: null };
        },
      }),
      upsert: async (payload: Record<string, unknown>, opts?: { onConflict?: string }) => {
        const list = tables[tableName] ?? [];
        const keys = (opts?.onConflict ?? '').split(',').map((k) => k.trim()).filter(Boolean);
        const matchIdx =
          keys.length > 0
            ? list.findIndex((r) => keys.every((k) => r[k] === payload[k]))
            : -1;
        const nextRow = { id: `${tableName}-${list.length + 1}`, ...payload };
        if (matchIdx >= 0) {
          list[matchIdx] = { ...list[matchIdx], ...nextRow };
        } else {
          list.push(nextRow);
        }
        tables[tableName] = list;
        return { error: null };
      },
      insert: async (payload: Record<string, unknown>) => {
        tables[tableName]?.push(payload);
        return { error: null };
      },
    };
    return q;
  };

  return {
    adminClient: { from: (table: string) => buildQuery(table) },
    tables,
  };
}

describe('Section 81 — Finalist Drive Folder Sync, Anyone-With-Link Permissions & Screening Links', () => {
  beforeEach(() => {
    MOCK_AUTH.persona = 'admin';
    resetLocalSandbox();
    setLocalTestPersona('admin');
    vi.restoreAllMocks();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  });

  it('creates finalist-<EventName> Drive folder, copies only shortlisted submissions, grants anyone reader access, skips duplicates, and prunes revoked finalists', async () => {
    const ensureSubfolder = vi
      .fn()
      .mockResolvedValueOnce('round-prelims-id')
      .mockResolvedValueOnce('finalist-folder-id');
    const copyFile = vi.fn().mockResolvedValue({
      id: 'copied-drive-file-1',
      name: 'Mohammed Fasiuddin - Osmania Medical College.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size: 12345,
      sha256: 'abc',
    });
    const deleteFile = vi.fn().mockResolvedValue(undefined);
    const setAnyoneReaderPermission = vi.fn().mockResolvedValue(undefined);

    const mockClient: FinalistDriveClientLike = {
      ensureSubfolder,
      findFileMetadata: vi.fn().mockResolvedValue({
        id: 'finalist-folder-id',
        name: 'finalist-Symposium',
        mimeType: 'application/vnd.google-apps.folder',
        size: 0,
        parents: ['round-prelims-id'],
        trashed: false,
      }),
      copyFile,
      downloadFileBytes: vi.fn(),
      uploadFile: vi.fn(),
      deleteFile,
      setAnyoneReaderPermission,
    };

    const { adminClient, tables } = buildMockAdminClient({
      registrations: [
        { profile_id: 'p-1', is_finalist: true, finalist_published: true },
        { profile_id: 'p-2', is_finalist: false, finalist_published: false },
      ],
    });

    const firstRun = await syncFinalistDriveFolder(adminClient, {
      eventId: 'ev-1',
      round: 'prelims',
      actorProfileId: 'admin-1',
      envGet: (k) => (k === 'STORAGE_NODE_C_DRIVE_REFRESH_TOKEN' ? 'tok-c' : undefined),
      createDriveClient: () => mockClient,
    });

    expect(ensureSubfolder).toHaveBeenNthCalledWith(1, 'root-node-c', 'Prelims');
    expect(ensureSubfolder).toHaveBeenNthCalledWith(2, 'round-prelims-id', 'finalist-Symposium');
    expect(copyFile).toHaveBeenCalledTimes(1);
    expect(copyFile).toHaveBeenCalledWith(
      'drive-src-1',
      'finalist-folder-id',
      'Mohammed Fasiuddin - Osmania Medical College.docx',
    );
    expect(setAnyoneReaderPermission).toHaveBeenCalledWith('finalist-folder-id');
    expect(setAnyoneReaderPermission).toHaveBeenCalledWith('copied-drive-file-1');
    expect(firstRun).toMatchObject({
      folderId: 'finalist-folder-id',
      folderName: 'finalist-Symposium',
      copiedCount: 1,
      skippedExistingCount: 0,
      removedCount: 0,
      anyoneShared: true,
    });

    // Re-running without shortlist changes skips duplicate copy
    const secondRun = await syncFinalistDriveFolder(adminClient, {
      eventId: 'ev-1',
      round: 'prelims',
      envGet: (k) => (k === 'STORAGE_NODE_C_DRIVE_REFRESH_TOKEN' ? 'tok-c' : undefined),
      createDriveClient: () => mockClient,
    });
    expect(copyFile).toHaveBeenCalledTimes(1);
    expect(secondRun.copiedCount).toBe(0);
    expect(secondRun.skippedExistingCount).toBe(1);

    // Revoking p-1 from finalists removes copied file from finalist folder on next sync
    tables.event_registrations[0].is_finalist = false;
    const thirdRun = await syncFinalistDriveFolder(adminClient, {
      eventId: 'ev-1',
      round: 'prelims',
      envGet: (k) => (k === 'STORAGE_NODE_C_DRIVE_REFRESH_TOKEN' ? 'tok-c' : undefined),
      createDriveClient: () => mockClient,
    });
    expect(deleteFile).toHaveBeenCalledWith('copied-drive-file-1');
    expect(thirdRun.removedCount).toBe(1);
    expect(thirdRun.totalShortlistedFiles).toBe(0);
  });

  it('allows Admin to sync Finalists Drive folder from RankingDashboard and surfaces clickable Finalists folder pill to Admin & Team Head in Screening (hidden from Judges)', async () => {
    const syncSpy = vi.spyOn(rankingService, 'syncFinalistDriveFolder');

    const { unmount } = render(
      <MemoryRouter>
        <RankingDashboard />
      </MemoryRouter>,
    );

    const syncRankingBtn = await screen.findByRole('button', { name: /Sync Finalists Folder/i });
    fireEvent.click(syncRankingBtn);

    await waitFor(() => {
      expect(syncSpy).toHaveBeenCalledWith('ev-kriti', 'prelims');
    });
    expect(await screen.findByText(/Finalists Drive folder "finalist-/i)).toBeInTheDocument();
    unmount();

    // ScreeningWorkspace as Team Head displays the Finalists Drive folder link without Admin sync button
    MOCK_AUTH.persona = 'team_head';
    setLocalTestPersona('team_head');
    const { rerender } = render(
      <MemoryRouter>
        <ScreeningWorkspace />
      </MemoryRouter>,
    );

    const finalistLink = await screen.findByRole('link', { name: /Finalists finalist-/i });
    expect(finalistLink).toHaveAttribute('href', expect.stringContaining('drive.google.com/drive/folders/'));
    expect(screen.queryByRole('button', { name: /Sync Finalists Folder/i })).not.toBeInTheDocument();

    // Blinded Judge never sees Google Drive Folders or Finalists folder link
    MOCK_AUTH.persona = 'judge';
    setLocalTestPersona('judge');
    rerender(
      <MemoryRouter>
        <ScreeningWorkspace />
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(screen.queryByText(/Google Drive Folders/i)).not.toBeInTheDocument();
    });
    expect(screen.queryByRole('link', { name: /Finalists finalist-/i })).not.toBeInTheDocument();
  });

  it('creates finalist_drive_folders/copies tables and adds finalists scope in migration 0030', () => {
    const sql = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase/migrations/0030_finalist_drive_folder.sql'),
      'utf-8',
    );
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS public.finalist_drive_folders');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS public.finalist_drive_copies');
    expect(sql).toContain("'finalists'::text AS scope");
    expect(sql).toContain('get_team_head_drive_folders');
  });
});
