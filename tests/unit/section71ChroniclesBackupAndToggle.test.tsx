import fs from 'node:fs';
import path from 'node:path';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { KakatiyaChroniclesPage } from '../../src/components/chronicles/KakatiyaChroniclesPage';
import * as evaluationService from '../../src/services/evaluationService';
import {
  localSandbox,
  resetLocalSandbox,
  setLocalTestPersona,
} from '../../src/testing/localSandbox';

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

describe('Section 71 — Chronicles RPC Type Fix, Team Head Shortlisted Sidebar & Copy-Paste / Preview Toggle', () => {
  beforeEach(() => {
    resetLocalSandbox();
    setLocalTestPersona('admin');
    vi.restoreAllMocks();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1366 });
  });

  it('casts blind_code::text and defines get_chronicles_shortlisted_candidates in migration 0027', () => {
    const sqlPath = path.resolve(
      process.cwd(),
      'supabase/migrations/0027_fix_chronicles_rpc_and_backup.sql',
    );
    const sql = fs.readFileSync(sqlPath, 'utf8');
    expect(sql).toContain('s.blind_code::text AS blind_code');
    expect(sql).toContain('CREATE FUNCTION public.get_chronicles_shortlisted_candidates');
  });

  it('renders Team-Head style searchable shortlisted sidebar and toggles cleanly between Copy-Paste View and Document Preview', async () => {
    render(<KakatiyaChroniclesPage />);

    expect(await screen.findByText(/Shortlisted \(1\/1\)/i)).toBeInTheDocument();
    expect(
      screen.getByLabelText(/Search shortlisted candidates by name, email, or blind code/i),
    ).toBeInTheDocument();

    // Starts in Copy-Paste View (StructuredCopyReader rendered)
    const copyPasteBtn = screen.getByRole('button', { name: /Copy-Paste View/i });
    const previewBtn = screen.getByRole('button', { name: /Document Preview/i });
    expect(copyPasteBtn).toHaveAttribute('aria-pressed', 'true');
    expect(previewBtn).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText(/Copy All Content/i)).toBeInTheDocument();

    // Switch to Document Preview (Backup) -> renders DriveEmbedViewer
    fireEvent.click(previewBtn);
    expect(previewBtn).toHaveAttribute('aria-pressed', 'true');
    expect(copyPasteBtn).toHaveAttribute('aria-pressed', 'false');
    expect(await screen.findByTestId('drive-embed-viewer')).toBeInTheDocument();

    // Switch back to Copy-Paste View
    fireEvent.click(copyPasteBtn);
    expect(copyPasteBtn).toHaveAttribute('aria-pressed', 'true');
    expect(await screen.findByText(/Copy All Content/i)).toBeInTheDocument();

    // Search filters the shortlisted sidebar cleanly
    const searchInput = screen.getByLabelText(
      /Search shortlisted candidates by name, email, or blind code/i,
    );
    fireEvent.change(searchInput, { target: { value: 'zzzz-no-match' } });
    expect(screen.getByText(/Shortlisted \(0\/1\)/i)).toBeInTheDocument();
    expect(screen.getByText(/No matching shortlisted candidates\./i)).toBeInTheDocument();
  });

  it('loads backup shortlisted roster and opens Document Preview automatically when primary fetchChroniclesSubmissions fails', async () => {
    const fallbackItems = localSandbox.fetchChroniclesSubmissions('ev-kriti', 'prelims');
    vi.spyOn(evaluationService, 'fetchChroniclesSubmissions').mockRejectedValue(
      new Error('structure of query does not match function result type'),
    );
    const fallbackSpy = vi
      .spyOn(evaluationService, 'fetchChroniclesShortlistedFallback')
      .mockResolvedValue(fallbackItems);

    render(<KakatiyaChroniclesPage />);

    await waitFor(() => {
      expect(fallbackSpy).toHaveBeenCalled();
    });

    expect(
      await screen.findByText(/Loaded backup shortlisted list cleanly in Document Preview mode/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/Shortlisted \(1\/1\)/i)).toBeInTheDocument();
    expect(await screen.findByTestId('drive-embed-viewer')).toBeInTheDocument();

    // User can still manually toggle to Copy-Paste View from the backup notice state
    fireEvent.click(screen.getByRole('button', { name: /Copy-Paste View/i }));
    expect(await screen.findByText(/Copy All Content/i)).toBeInTheDocument();
  });
});
