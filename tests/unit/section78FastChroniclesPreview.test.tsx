import fs from 'node:fs';
import path from 'node:path';
import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { KakatiyaChroniclesPage } from '../../src/components/chronicles/KakatiyaChroniclesPage';
import * as evaluationService from '../../src/services/evaluationService';
import { localSandbox, resetLocalSandbox, setLocalTestPersona } from '../../src/testing/localSandbox';
import {
  clearScreeningMediaCache,
  getCachedScreeningMedia,
  prefetchScreeningMediaQueue,
} from '../../src/utils/screeningMediaCache';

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
      id: 'prof-chronicles',
      full_name: 'Chronicles Editor',
      email: 'chronicles@kriti2027.local',
      is_platform_admin: false,
      is_chronicles_team: true,
    },
    eventRoles: [],
    registrations: [],
    hasRoleForEvent: () => false,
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

describe('Section 78 — Fast Chronicles Preview Warming, Selectable Prefetch & Server Cache Fast-Path', () => {
  beforeEach(() => {
    resetLocalSandbox();
    clearScreeningMediaCache();
    setLocalTestPersona('admin');
    vi.restoreAllMocks();
  });

  it('prefetches selectable PDF media under the :selectable cache key when preferSelectableText is enabled', async () => {
    const fakePdf = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52]);
    const fetchMediaSpy = vi
      .spyOn(evaluationService, 'fetchScreeningFileMedia')
      .mockResolvedValue({ bytes: fakePdf, contentType: 'application/pdf' });

    prefetchScreeningMediaQueue([
      {
        submissionId: 'sub-fast-1',
        slotKey: 'primary',
        title: 'Fast Selectable Doc',
        preferSelectableText: true,
      },
    ]);

    await waitFor(() => {
      const cached = getCachedScreeningMedia('sub-fast-1', 'primary', true);
      expect(cached).toEqual({
        kind: 'selectable_pdf',
        pdfBytes: fakePdf,
        title: 'Fast Selectable Doc',
      });
    });

    expect(fetchMediaSpy).toHaveBeenCalledWith('sub-fast-1', 'primary', {
      forceRefresh: undefined,
      preferSelectableText: true,
    });
    expect(getCachedScreeningMedia('sub-fast-1', 'primary', false)).toBeNull();
  });

  it('triggers background preview warmup and neighbor selectable prefetch on KakatiyaChroniclesPage load', async () => {
    const warmSpy = vi
      .spyOn(evaluationService, 'warmScreeningPreviews')
      .mockResolvedValue({ processedCount: 1, warmedCount: 1, remainingCount: 0 });
    const fakePdf = new Uint8Array([37, 80, 68, 70]);
    const fetchMediaSpy = vi
      .spyOn(evaluationService, 'fetchScreeningFileMedia')
      .mockResolvedValue({ bytes: fakePdf, contentType: 'application/pdf' });

    vi.spyOn(evaluationService, 'fetchChroniclesSubmissions').mockResolvedValue([
      {
        submission_id: 'sub-c1',
        event_id: 'ev-kriti',
        event_name: 'Symposium',
        submission_round: 'prelims',
        chronicles_display_mode: 'structured_text',
        participant_name: 'Delegate One',
        participant_email: 'one@example.com',
        college: 'College A',
        department: null,
        team_name: 'Team Alpha',
        team_members: [],
        title: 'Delegate One SUB-1111',
        blind_code: 'CODE1',
        submitted_at: '2026-12-29T10:00:00Z',
        drive_file_id: 'drive-1',
        drive_preview_url: 'https://drive.google.com/file/d/drive-1/preview',
        structured_content: [{ type: 'paragraph', index: 0, text: 'Body one' }],
        extracted_media: null,
        structured_status: 'ready',
        structured_error: null,
        original_filename: 'one.docx',
      },
      {
        submission_id: 'sub-c2',
        event_id: 'ev-kriti',
        event_name: 'Symposium',
        submission_round: 'prelims',
        chronicles_display_mode: 'structured_text',
        participant_name: 'Delegate Two',
        participant_email: 'two@example.com',
        college: 'College B',
        department: null,
        team_name: 'Team Beta',
        team_members: [],
        title: 'Delegate Two SUB-2222',
        blind_code: 'CODE2',
        submitted_at: '2026-12-29T10:05:00Z',
        drive_file_id: 'drive-2',
        drive_preview_url: 'https://drive.google.com/file/d/drive-2/preview',
        structured_content: [{ type: 'paragraph', index: 0, text: 'Body two' }],
        extracted_media: null,
        structured_status: 'ready',
        structured_error: null,
        original_filename: 'two.docx',
      },
    ]);

    render(<KakatiyaChroniclesPage />);
    expect(await screen.findByText('Body one')).toBeInTheDocument();

    await waitFor(() => {
      expect(warmSpy).toHaveBeenCalledWith('ev-kriti');
    });

    await waitFor(() => {
      expect(fetchMediaSpy).toHaveBeenCalledWith('sub-c1', 'primary', {
        forceRefresh: undefined,
        preferSelectableText: true,
      });
      expect(fetchMediaSpy).toHaveBeenCalledWith('sub-c2', 'primary', {
        forceRefresh: undefined,
        preferSelectableText: true,
      });
    });
  });

  it('serves warm Supabase preview cache before touching Google Drive OAuth/metadata and reuses PDF.js textContent', () => {
    const fnCode = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase/functions/extract-chronicles/index.ts'),
      'utf-8',
    );
    const fetchSectionPos = fnCode.indexOf("if (action === 'fetch_screening_file')");
    const fastPathPos = fnCode.indexOf(
      "if (!forceRefresh && rec.preview_cache_status === 'ready' && rec.preview_cache_path)",
      fetchSectionPos,
    );
    const driveClientPos = fnCode.indexOf(
      'const driveClient = new GoogleDriveClient(refreshToken);',
      fetchSectionPos,
    );
    expect(fetchSectionPos).toBeGreaterThan(-1);
    expect(fastPathPos).toBeGreaterThan(fetchSectionPos);
    expect(driveClientPos).toBeGreaterThan(fastPathPos);
    expect(fnCode).toContain('!profile.is_platform_admin && !profile.is_chronicles_team');

    const pdfViewerCode = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/screening/SelectablePdfViewer.tsx'),
      'utf-8',
    );
    expect(pdfViewerCode).toContain('textContentByPage.get(pageNum)');
  });
});
