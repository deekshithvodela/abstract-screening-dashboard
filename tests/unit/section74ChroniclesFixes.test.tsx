import fs from 'node:fs';
import path from 'node:path';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { KakatiyaChroniclesPage } from '../../src/components/chronicles/KakatiyaChroniclesPage';
import * as evaluationService from '../../src/services/evaluationService';
import {
  localSandbox,
  resetLocalSandbox,
  setLocalTestPersona,
} from '../../src/testing/localSandbox';
import { extractPageParagraphs } from '../../src/utils/pdfToSelectableDocument';
import * as pdfSelectable from '../../src/utils/pdfToSelectableDocument';
import { clearScreeningMediaCache } from '../../src/utils/screeningMediaCache';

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
      id: MOCK_IS_ADMIN ? 'prof-admin' : 'prof-chronicles',
      full_name: MOCK_IS_ADMIN ? 'Admin User' : 'Chronicles Editor',
      email: MOCK_IS_ADMIN ? 'admin@kriti2027.local' : 'chronicles@kriti2027.local',
      is_platform_admin: MOCK_IS_ADMIN,
      is_chronicles_team: true,
    },
    eventRoles: [],
    registrations: [],
    hasRoleForEvent: () => MOCK_IS_ADMIN,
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

describe('Section 74 — PDF Extraction Race Fix, Paragraph Plain Text, Always-Visible QR/Meta & Admin-Only Controls', () => {
  beforeEach(() => {
    MOCK_IS_ADMIN = true;
    resetLocalSandbox();
    clearScreeningMediaCache();
    setLocalTestPersona('admin');
    vi.restoreAllMocks();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1366 });
  });

  it('keeps teammate/delegate copy-paste metadata and QR code visible in BOTH Copy-Paste View and Document Preview', async () => {
    vi.spyOn(evaluationService, 'fetchChroniclesSubmissions').mockResolvedValue([
      {
        submission_id: 'sub-both-views',
        event_id: 'ev-kriti',
        event_name: 'KRITI 2027',
        submission_round: 'prelims',
        chronicles_display_mode: 'structured_text',
        participant_name: 'Mohammed Fasiuddin',
        participant_email: 'fasi@example.com',
        college: 'Osmania Medical College',
        department: null,
        team_name: 'Team Perimenopause',
        team_members: [
          { full_name: 'Mohammed Fasiuddin', email: 'fasi@example.com', role: 'Captain' },
          { full_name: 'Syed Farhan Ahmed', email: 'farhan@example.com', role: 'Member' },
        ],
        title: 'Perimenopause Clinical Study',
        blind_code: 'HYSYD',
        submitted_at: '2026-12-29T10:00:00Z',
        drive_file_id: 'drive-hysyd',
        drive_preview_url: 'https://drive.google.com/file/d/drive-hysyd/preview',
        structured_content: [{ type: 'paragraph', index: 0, text: 'Clinical narrative paragraph.' }],
        extracted_media: null,
        structured_status: 'ready',
        structured_error: null,
        original_filename: 'paper.docx',
      },
    ]);

    render(<KakatiyaChroniclesPage />);

    // Visible in Copy-Paste View
    expect(await screen.findByRole('button', { name: 'Copy Author Name(s)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy Team' })).toBeInTheDocument();
    expect(await screen.findByRole('region', { name: /Drive Preview QR Code/i })).toBeInTheDocument();

    // Switch to Document Preview -> metadata copy + QR code stay visible!
    fireEvent.click(screen.getByRole('button', { name: /Document Preview/i }));
    expect(await screen.findByTestId('drive-embed-viewer')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy Author Name(s)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy Team' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy All Metadata' })).toBeInTheDocument();
    expect(await screen.findByRole('region', { name: /Drive Preview QR Code/i })).toBeInTheDocument();
  });

  it('hides Re-extract, Extract Text, Re-render Images, and Refresh buttons for non-admin Chronicles editors', async () => {
    MOCK_IS_ADMIN = false;

    render(<KakatiyaChroniclesPage />);

    expect(await screen.findByText(/Copy All Content/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Re-extract/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Extract Text/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Re-render Images/i })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Document Preview/i }));
    expect(await screen.findByTestId('drive-embed-viewer')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Refresh/i })).toBeNull();
  });

  it('extracts PDF paragraphs cleanly without StrictMode cancellation blacklisting', async () => {
    vi.spyOn(evaluationService, 'fetchChroniclesSubmissions').mockResolvedValue([
      {
        submission_id: 'sub-pdf-race-test',
        event_id: 'ev-kriti',
        event_name: 'KRITI 2027',
        submission_round: 'prelims',
        chronicles_display_mode: 'structured_text',
        participant_name: 'Dheekshitha Sai Korlakunta',
        participant_email: 'dhee@example.com',
        college: 'Kakatiya Medical College, Warangal',
        department: null,
        team_name: 'The Delay Detectives',
        team_members: null,
        title: 'Delayed Presentation Analysis',
        blind_code: 'MXU9L',
        submitted_at: '2026-12-29T10:05:00Z',
        drive_file_id: 'drive-mxu9l',
        drive_preview_url: 'https://drive.google.com/file/d/drive-mxu9l/preview',
        structured_content: null,
        extracted_media: null,
        structured_status: 'not_applicable',
        structured_error: null,
        original_filename: 'manuscript.pdf',
      },
    ]);
    const triggerSpy = vi.spyOn(evaluationService, 'triggerChroniclesExtraction');
    vi.spyOn(evaluationService, 'fetchScreeningFileMedia').mockResolvedValue({
      bytes: new Uint8Array([37, 80, 68, 70]),
      contentType: 'application/pdf',
    });
    vi.spyOn(pdfSelectable, 'extractPdfTextBlocks').mockResolvedValue({
      blocks: [
        { type: 'paragraph', index: 0, text: 'First PDF paragraph extracted cleanly.' },
        { type: 'paragraph', index: 1, text: 'Second PDF paragraph separated cleanly.' },
      ],
      pageTexts: ['First PDF paragraph extracted cleanly.\n\nSecond PDF paragraph separated cleanly.'],
      pageParagraphs: [
        ['First PDF paragraph extracted cleanly.', 'Second PDF paragraph separated cleanly.'],
      ],
      hasTextLayer: true,
      totalPages: 1,
    });

    render(<KakatiyaChroniclesPage />);

    expect(await screen.findByText('First PDF paragraph extracted cleanly.')).toBeInTheDocument();
    expect(screen.getByText('Second PDF paragraph separated cleanly.')).toBeInTheDocument();
    expect(screen.getByText('Rendered')).toBeInTheDocument();
    // Client-handled .pdf must not fire unnecessary server DOCX extraction
    expect(triggerSpy).not.toHaveBeenCalled();
  });

  it('extractPageParagraphs preserves paragraph and heading boundaries, and global.css includes PDF.js v5 TextLayer rules', () => {
    const items = [
      { str: 'Introduction:', transform: [1, 0, 0, 12, 72, 700], width: 80, height: 12 },
      { str: 'Patients presenting with symptoms', transform: [1, 0, 0, 12, 72, 684], width: 280, height: 12 },
      { str: 'require rapid assessment.', transform: [1, 0, 0, 12, 72, 670], width: 220, height: 12 },
      { str: 'Methods:', transform: [1, 0, 0, 12, 72, 640], width: 65, height: 12 },
      { str: 'A prospective cohort was enrolled.', transform: [1, 0, 0, 12, 72, 624], width: 260, height: 12 },
    ];
    const paragraphs = extractPageParagraphs(items);
    expect(paragraphs).toEqual([
      'Introduction:',
      'Patients presenting with symptoms require rapid assessment.',
      'Methods:',
      'A prospective cohort was enrolled.',
    ]);

    const css = fs.readFileSync(path.resolve(process.cwd(), 'src/styles/global.css'), 'utf8');
    expect(css).toContain('--text-scale-factor: calc(var(--total-scale-factor, 1) * var(--min-font-size));');
    expect(css).toContain('--font-height: 0;');
    expect(css).toContain('transform: rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv));');

    const edgeFn = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase/functions/extract-chronicles/index.ts'),
      'utf8',
    );
    expect(edgeFn).toContain("resolvedDriveMime === 'application/pdf'");
  });
});
