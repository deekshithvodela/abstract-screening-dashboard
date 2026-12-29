import fs from 'node:fs';
import path from 'node:path';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import QRCode from 'qrcode';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { KakatiyaChroniclesPage } from '../../src/components/chronicles/KakatiyaChroniclesPage';
import { StructuredCopyReader } from '../../src/components/screening/StructuredCopyReader';
import * as evaluationService from '../../src/services/evaluationService';
import * as clipboardCopy from '../../src/utils/clipboard';
import { localSandbox, resetLocalSandbox, setLocalTestPersona } from '../../src/testing/localSandbox';
import { clearScreeningMediaCache } from '../../src/utils/screeningMediaCache';
import { isPlaceholderSubmissionTitle } from '../../src/utils/submissionTitle';

let MOCK_REQUIRES_TITLE = true;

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
      full_name: 'Admin User',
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
  useEventContext: () => {
    const ev = localSandbox.fetchAccessibleEvents()[0];
    const patchedEvent = ev ? { ...ev, requires_abstract_title: MOCK_REQUIRES_TITLE } : null;
    return {
      events: patchedEvent ? [patchedEvent] : [],
      selectedEventId: patchedEvent?.id ?? 'ev-kriti',
      selectedEvent: patchedEvent,
      selectedRound: 'prelims' as const,
      setSelectedEventId: vi.fn(),
      setSelectedRound: vi.fn(),
      refreshEvents: vi.fn(async () => {}),
    };
  },
}));

describe('Section 75 — Stacked Clean Layout, Placeholder Title Hiding & Mobile Polish', () => {
  beforeEach(() => {
    MOCK_REQUIRES_TITLE = true;
    resetLocalSandbox();
    clearScreeningMediaCache();
    setLocalTestPersona('admin');
    vi.restoreAllMocks();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  });

  it('detects Kriti placeholder submission titles accurately without false positives on real titles', () => {
    expect(
      isPlaceholderSubmissionTitle(
        'Mohammed Fasiuddin SUB-K0WGH8',
        'Mohammed Fasiuddin',
        'HYSYD',
      ),
    ).toBe(true);
    expect(
      isPlaceholderSubmissionTitle(
        'Mohammed Fasiuddin - Osmania Medical College',
        'Mohammed Fasiuddin',
        'HYSYD',
      ),
    ).toBe(true);
    expect(isPlaceholderSubmissionTitle('HYSYD', 'Mohammed Fasiuddin', 'HYSYD')).toBe(true);
    expect(isPlaceholderSubmissionTitle('', 'Mohammed Fasiuddin', 'HYSYD')).toBe(true);
    expect(
      isPlaceholderSubmissionTitle(
        'Community Mental Health Synthesis',
        'Mohammed Fasiuddin',
        'HYSYD',
      ),
    ).toBe(false);
  });

  it('hides placeholder Name SUB-CODE title from heading, metadata sheet, and Copy All Metadata while keeping QR #181818 and copy rows intact', async () => {
    const copyPlainSpy = vi.spyOn(clipboardCopy, 'copyPlainText').mockResolvedValue(undefined);
    const qrSpy = vi.spyOn(QRCode, 'toDataURL');

    vi.spyOn(evaluationService, 'fetchChroniclesSubmissions').mockResolvedValue([
      {
        submission_id: 'sub-placeholder-title',
        event_id: 'ev-kriti',
        event_name: 'Symposium',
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
        title: 'Mohammed Fasiuddin SUB-K0WGH8',
        blind_code: 'HYSYD',
        submitted_at: '2026-12-29T10:00:00Z',
        drive_file_id: 'drive-hysyd',
        drive_preview_url: 'https://drive.google.com/file/d/drive-hysyd/preview',
        structured_content: [
          { type: 'paragraph', index: 0, text: 'Clinical narrative paragraph.' },
        ],
        extracted_media: null,
        structured_status: 'ready',
        structured_error: null,
        original_filename: 'paper.docx',
      },
    ]);

    const { container } = render(<KakatiyaChroniclesPage />);

    // Heading shows clean participant name + blind code, NOT placeholder Name SUB-CODE string
    const heading = await screen.findByRole('heading', { level: 2 });
    expect(heading).toHaveTextContent('Mohammed Fasiuddin');
    expect(heading).toHaveTextContent('HYSYD');
    expect(heading).not.toHaveTextContent('SUB-K0WGH8');

    // Unified metadata sheet & QR #181818
    expect(container.querySelector('.chronicles-meta-sheet')).toBeInTheDocument();
    expect(await screen.findByRole('region', { name: /Drive Preview QR Code/i })).toBeInTheDocument();
    expect(qrSpy).toHaveBeenCalledWith(
      expect.stringContaining('drive-hysyd'),
      expect.objectContaining({
        color: expect.objectContaining({ dark: '#181818' }),
      }),
    );

    // Abstract Title row is hidden; Authors, Team, College remain cleanly copyable
    expect(screen.queryByRole('button', { name: 'Copy Abstract Title' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy Author Name(s)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy Team' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy College / Institution' })).toBeInTheDocument();

    // Copy All Metadata excludes Abstract Title
    fireEvent.click(screen.getByRole('button', { name: 'Copy All Metadata' }));
    await waitFor(() => expect(copyPlainSpy).toHaveBeenCalledTimes(1));
    const copiedAll = copyPlainSpy.mock.calls[0]?.[0] as string;
    expect(copiedAll).not.toContain('Abstract Title:');
    expect(copiedAll).toContain('Author Name(s): Mohammed Fasiuddin, Syed Farhan Ahmed');
    expect(copiedAll).toContain('Team: Team Perimenopause');

    // Workspace view tabs carry discoverable bluish outline class
    const viewGroup = screen.getByRole('group', { name: 'Chronicles Workspace View' });
    expect(viewGroup).toHaveClass('plasma-subtabs-discoverable');

    // Switching to Document Preview does NOT duplicate Open in Drive toolbar link
    fireEvent.click(screen.getByRole('button', { name: /Document Preview/i }));
    await screen.findByTestId('drive-embed-viewer');
    expect(screen.queryByRole('link', { name: /Open in Drive|Pop Out/i })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open GDrive Preview/i })).toBeInTheDocument();
  });

  it('shows real custom abstract title when requires_abstract_title is true and hides it when false', async () => {
    vi.spyOn(evaluationService, 'fetchChroniclesSubmissions').mockResolvedValue([
      {
        submission_id: 'sub-real-title',
        event_id: 'ev-kriti',
        event_name: 'Symposium',
        submission_round: 'prelims',
        chronicles_display_mode: 'structured_text',
        participant_name: 'Dr. Kavitha Rao',
        participant_email: 'kavitha@example.com',
        college: 'Kakatiya Medical College',
        department: null,
        team_name: null,
        team_members: [],
        title: 'Community Mental Health Synthesis',
        blind_code: 'SYM-402',
        submitted_at: '2026-12-29T10:00:00Z',
        drive_file_id: 'drive-402',
        drive_preview_url: 'https://drive.google.com/file/d/drive-402/preview',
        structured_content: [{ type: 'paragraph', index: 0, text: 'Narrative body.' }],
        extracted_media: null,
        structured_status: 'ready',
        structured_error: null,
        original_filename: 'paper.pdf',
      },
    ]);

    const { rerender } = render(<KakatiyaChroniclesPage />);
    const heading = await screen.findByRole('heading', { level: 2 });
    expect(heading).toHaveTextContent('Community Mental Health Synthesis');
    expect(screen.getByRole('button', { name: 'Copy Abstract Title' })).toBeInTheDocument();

    MOCK_REQUIRES_TITLE = false;
    rerender(<KakatiyaChroniclesPage />);
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('Dr. Kavitha Rao');
    expect(screen.queryByRole('button', { name: 'Copy Abstract Title' })).not.toBeInTheDocument();
  });

  it('renders document-first reading sheet rows with right-pinned icon copy buttons', () => {
    const { container } = render(
      <StructuredCopyReader
        status="ready"
        driveFileId={null}
        previewUrl={null}
        hideMetaBar={true}
        blocks={[
          { type: 'paragraph', index: 0, text: 'First concise editorial paragraph.' },
          {
            type: 'list',
            index: 1,
            listType: 'bullet',
            items: [{ text: 'First key point', level: 0 }],
          },
        ]}
      />,
    );

    expect(container.querySelector('.structured-doc-sheet')).toBeInTheDocument();
    expect(container.querySelectorAll('.structured-doc-row')).toHaveLength(2);
    expect(container.querySelector('.structured-paragraph-card')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy List' })).toBeInTheDocument();
  });

  it('includes stacked CSS architecture, darker 1px divider tokens, discoverable outline, admin subnav scroll fix, and mobile selectable doc sizing', () => {
    const tokens = fs.readFileSync(
      path.resolve(process.cwd(), 'src/styles/tokens.css'),
      'utf-8',
    );
    const css = fs.readFileSync(
      path.resolve(process.cwd(), 'src/styles/global.css'),
      'utf-8',
    );

    expect(tokens).toContain('--border-divider: #c2cfd9;');
    expect(tokens).toContain('--border-divider: #3d4b58;');
    expect(css).toContain('border-bottom: 1px solid var(--border-divider);');
    expect(css).toContain('.chronicles-meta-sheet');
    expect(css).toContain('.chronicles-qr-strip');
    expect(css).toContain('.structured-doc-sheet');
    expect(css).toContain('.plasma-subtabs-discoverable .plasma-subtab:not(.active)');
    expect(css).toContain('.admin-tabs-bar > .admin-subnav-tab');
    expect(css).toContain('.preview-frame-box.is-selectable-doc:not(.fullscreen)');
    expect(css).not.toMatch(/\.structured-paragraph-card\s*\{\s*flex-direction:\s*column;/);
  });
});
