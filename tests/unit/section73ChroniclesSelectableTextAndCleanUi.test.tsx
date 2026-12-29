import fs from 'node:fs';
import path from 'node:path';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import qrcode from 'qrcode';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { KakatiyaChroniclesPage } from '../../src/components/chronicles/KakatiyaChroniclesPage';
import * as evaluationService from '../../src/services/evaluationService';
import {
  localSandbox,
  resetLocalSandbox,
  setLocalTestPersona,
} from '../../src/testing/localSandbox';
import * as pdfSelectable from '../../src/utils/pdfToSelectableDocument';
import { clearScreeningMediaCache } from '../../src/utils/screeningMediaCache';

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
      id: 'prof-admin',
      full_name: 'Dr. Admin Coordinator',
      email: 'admin@kriti2027.local',
      is_platform_admin: true,
      is_chronicles_team: true,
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

describe('Section 73 — Selectable Document View, Rendered/Unrendered Chips & Clean Chronicles UI', () => {
  beforeEach(() => {
    resetLocalSandbox();
    clearScreeningMediaCache();
    setLocalTestPersona('admin');
    vi.restoreAllMocks();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1366 });
  });

  it('displays Rendered / Unrendered chips instead of COMPLETED / PENDING and toggles QR with #181818 color', async () => {
    const qrSpy = vi.spyOn(qrcode, 'toDataURL');
    vi.spyOn(evaluationService, 'fetchChroniclesSubmissions').mockResolvedValue([
      {
        submission_id: 'sub-rendered-1',
        event_id: 'ev-kriti',
        event_name: 'KRITI 2027',
        submission_round: 'prelims',
        chronicles_display_mode: 'structured_text',
        participant_name: 'Syeda Maariya Quadri',
        participant_email: 'maarqua@gmail.com',
        college: 'Malla Reddy Medical College for Women',
        department: null,
        team_name: null,
        team_members: null,
        title: 'Syeda Abstract Title',
        blind_code: 'B2EXM',
        submitted_at: '2026-12-29T10:00:00Z',
        drive_file_id: 'drive-id-1',
        drive_preview_url: 'https://drive.google.com/file/d/drive-id-1/preview',
        structured_content: [{ type: 'paragraph', index: 0, text: 'Clinical study findings paragraph.' }],
        extracted_media: null,
        structured_status: 'ready',
        structured_error: null,
        original_filename: 'syeda.docx',
      },
      {
        submission_id: 'sub-unrendered-2',
        event_id: 'ev-kriti',
        event_name: 'KRITI 2027',
        submission_round: 'prelims',
        chronicles_display_mode: 'structured_text',
        participant_name: 'Mohammed Fasiuddin',
        participant_email: 'fasi@example.com',
        college: 'Osmania Medical College',
        department: null,
        team_name: null,
        team_members: null,
        title: 'Fasiuddin PDF Case',
        blind_code: 'HYSYD',
        submitted_at: '2026-12-29T10:05:00Z',
        drive_file_id: 'drive-id-2',
        drive_preview_url: 'https://drive.google.com/file/d/drive-id-2/preview',
        structured_content: null,
        extracted_media: null,
        structured_status: 'failed',
        structured_error: null,
        original_filename: 'fasi.pdf',
      },
    ]);

    render(<KakatiyaChroniclesPage />);

    expect(await screen.findByText('Rendered')).toBeInTheDocument();
    expect(screen.getByText('Unrendered')).toBeInTheDocument();
    expect(screen.queryByText(/^Pending$/i)).toBeNull();
    expect(screen.queryByText(/Copy Ready/i)).toBeNull();

    // QR Code drawer starts hidden to keep workspace clean; clicking QR Code reveals it
    expect(screen.queryByRole('region', { name: /Drive Preview QR Code/i })).toBeNull();
    const qrToggle = await screen.findByRole('button', { name: /QR Code/i });
    fireEvent.click(qrToggle);
    expect(await screen.findByRole('region', { name: /Drive Preview QR Code/i })).toBeInTheDocument();
    expect(qrSpy).toHaveBeenCalledWith(
      expect.stringContaining('drive-id-1'),
      expect.objectContaining({
        color: { dark: '#181818', light: '#ffffff' },
      }),
    );

    // Top pager steps cleanly to the second submission without scrolling down
    fireEvent.click(screen.getByRole('button', { name: /Next shortlisted entry/i }));
    expect(await screen.findByRole('heading', { name: 'Fasiuddin PDF Case' })).toBeInTheDocument();
    expect(screen.getByText('2 / 2')).toBeInTheDocument();
  });

  it('renders selectable text in Document Preview without converting documents to photo imgs', async () => {
    render(<KakatiyaChroniclesPage />);

    expect(await screen.findByText(/Copy All Content/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Document Preview/i }));
    const viewer = await screen.findByTestId('drive-embed-viewer');

    await waitFor(() => {
      expect(viewer.querySelector('.preview-native-text')).not.toBeNull();
    });
    expect(viewer.querySelectorAll('img').length).toBe(0);
  });

  it('extracts PDF paragraphs client-side in Copy-Paste View for non-DOCX PDF/PPT/Docs streams', async () => {
    vi.spyOn(evaluationService, 'fetchChroniclesSubmissions').mockResolvedValue([
      {
        submission_id: 'sub-pdf-extract',
        event_id: 'ev-kriti',
        event_name: 'KRITI 2027',
        submission_round: 'prelims',
        chronicles_display_mode: 'structured_text',
        participant_name: 'Mohammed Fasiuddin',
        participant_email: 'fasi@example.com',
        college: 'Osmania Medical College',
        department: null,
        team_name: null,
        team_members: null,
        title: 'PDF Auto Extracted Case',
        blind_code: 'HYSYD',
        submitted_at: '2026-12-29T10:05:00Z',
        drive_file_id: 'drive-id-pdf',
        drive_preview_url: 'https://drive.google.com/file/d/drive-id-pdf/preview',
        structured_content: null,
        extracted_media: null,
        structured_status: 'not_applicable',
        structured_error: null,
        original_filename: 'presentation.pptx',
      },
    ]);
    vi.spyOn(evaluationService, 'triggerChroniclesExtraction').mockResolvedValue(undefined);
    vi.spyOn(evaluationService, 'fetchChroniclesRenderMedia').mockResolvedValue({
      bytes: new Uint8Array([37, 80, 68, 70]),
      contentType: 'application/pdf',
    });
    vi.spyOn(pdfSelectable, 'extractPdfTextBlocks').mockResolvedValue({
      blocks: [
        { type: 'paragraph', index: 0, text: 'Extracted slide paragraph from converted PDF stream.' },
      ],
      pageTexts: ['Extracted slide paragraph from converted PDF stream.'],
      hasTextLayer: true,
      totalPages: 1,
    });

    render(<KakatiyaChroniclesPage />);

    expect(
      await screen.findByText('Extracted slide paragraph from converted PDF stream.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Rendered')).toBeInTheDocument();
  });

  it('supports Doc, Docx, PPT, PPTX, ODT, ODP, and RTF conversion plus Chronicles role access in edge functions', () => {
    const previewCacheSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase/functions/_shared/previewCache.ts'),
      'utf8',
    );
    const extractFnSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase/functions/extract-chronicles/index.ts'),
      'utf8',
    );

    for (const ext of ["'.doc'", "'.docx'", "'.ppt'", "'.pptx'", "'.odt'", "'.odp'", "'.rtf'"]) {
      expect(previewCacheSrc).toContain(ext);
    }
    expect(extractFnSrc).toContain('profile.is_chronicles_team');
    expect(extractFnSrc).toContain('OFFICE_MIME_BY_EXT');
  });
});
