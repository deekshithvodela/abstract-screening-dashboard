import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ScreeningWorkspace } from '../../src/components/screening/ScreeningWorkspace';
import * as evalSvc from '../../src/services/evaluationService';
import * as eventSvc from '../../src/services/eventService';
import { remapInvisibleLightInk } from '../../src/utils/pdfToImages';
import * as mediaCache from '../../src/utils/screeningMediaCache';
import { resetLocalSandbox } from '../../src/testing/localSandbox';

vi.mock('../../src/testing/localSandbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/testing/localSandbox')>();
  return {
    ...actual,
    isLocalSandboxActive: () => false,
  };
});

const MOCK_HAS_ROLE = (_eventId: string, role: string) => role === 'judge';
const MOCK_AUTH_STATE = {
  profile: {
    id: 'prof-judge-66',
    full_name: 'Dr. Blinded Reviewer',
    email: 'judge66@judge.kriti.internal',
    username: 'judge66',
    auth_type: 'username' as const,
    is_platform_admin: false,
    is_chronicles_team: false,
  },
  hasRoleForEvent: MOCK_HAS_ROLE,
};

const MOCK_SET_ROUND = vi.fn();
const MOCK_EVENT_CONTEXT = {
  selectedEvent: {
    id: 'ev-66',
    name: 'KRITI Poster 2027',
    slug: 'kriti-poster-2027',
    round_mode: 'single_round' as const,
    submission_type: 'document' as const,
    preview_mode: 'drive_preview' as const,
    status: 'active' as const,
    requires_department: false,
  },
  selectedRound: 'prelims' as const,
  setSelectedRound: MOCK_SET_ROUND,
};

vi.mock('../../src/hooks/useAuth', () => ({
  useAuth: () => MOCK_AUTH_STATE,
}));

vi.mock('../../src/hooks/useEventContext', () => ({
  useEventContext: () => MOCK_EVENT_CONTEXT,
}));

describe('Section 66 — Additional Documents Preloading, Multi-Slot LRU, Server Warmup & Black-Ink Contrast', () => {
  beforeEach(() => {
    resetLocalSandbox();
    mediaCache.clearScreeningMediaCache();
    vi.restoreAllMocks();
  });

  it('remaps faint gray dark-mode ink on opaque white PDF paper while sparing colorful charts and flagging blank white-on-white pages', () => {
    // 300 pixels: 260 pure white (#ffffff) + 40 pale neutral gray (#dce1e6) text pixels
    const faintGrayPdf = new Uint8ClampedArray(300 * 4);
    for (let i = 0; i < 260; i++) {
      faintGrayPdf[i * 4] = 255;
      faintGrayPdf[i * 4 + 1] = 255;
      faintGrayPdf[i * 4 + 2] = 255;
      faintGrayPdf[i * 4 + 3] = 255;
    }
    for (let i = 260; i < 300; i++) {
      faintGrayPdf[i * 4] = 220;
      faintGrayPdf[i * 4 + 1] = 225;
      faintGrayPdf[i * 4 + 2] = 230;
      faintGrayPdf[i * 4 + 3] = 255;
    }

    const faintAudit = remapInvisibleLightInk(faintGrayPdf);
    expect(faintAudit.remapped).toBe(true);
    expect(faintAudit.visibleInkCount).toBe(40);
    // Faint gray text pixels converted to dark #1c2e38
    expect(faintGrayPdf[260 * 4]).toBe(28);
    expect(faintGrayPdf[260 * 4 + 1]).toBe(46);
    expect(faintGrayPdf[260 * 4 + 2]).toBe(56);
    // White backdrop preserved
    expect(faintGrayPdf[0]).toBe(255);

    // Pure white-on-white page with zero non-white pixels reports visibleInkCount = 0 so text fallback runs
    const blankWhitePdf = new Uint8ClampedArray(200 * 4);
    for (let i = 0; i < 200; i++) {
      blankWhitePdf[i * 4] = 255;
      blankWhitePdf[i * 4 + 1] = 255;
      blankWhitePdf[i * 4 + 2] = 255;
      blankWhitePdf[i * 4 + 3] = 255;
    }
    const blankAudit = remapInvisibleLightInk(blankWhitePdf);
    expect(blankAudit.remapped).toBe(false);
    expect(blankAudit.visibleInkCount).toBe(0);

    // Colored chart pixels (pastel blue chroma > 36) on white page are untouched
    const colorChartPdf = new Uint8ClampedArray(300 * 4);
    for (let i = 0; i < 260; i++) {
      colorChartPdf[i * 4] = 255;
      colorChartPdf[i * 4 + 1] = 255;
      colorChartPdf[i * 4 + 2] = 255;
      colorChartPdf[i * 4 + 3] = 255;
    }
    for (let i = 260; i < 300; i++) {
      colorChartPdf[i * 4] = 150;
      colorChartPdf[i * 4 + 1] = 215;
      colorChartPdf[i * 4 + 2] = 250;
      colorChartPdf[i * 4 + 3] = 255;
    }
    const chartAudit = remapInvisibleLightInk(colorChartPdf);
    expect(chartAudit.remapped).toBe(false);
    expect(colorChartPdf[260 * 4]).toBe(150);
  });

  it('retains >= 12 mixed primary and extra entries in LRU cache without premature eviction', async () => {
    const spy = vi.spyOn(evalSvc, 'fetchScreeningFileMedia').mockImplementation(
      async (subId, slotKey) => ({
        bytes: new TextEncoder().encode(`Content for ${subId}:${slotKey}`),
        contentType: 'text/plain; charset=utf-8',
      }),
    );

    for (let idx = 1; idx <= 6; idx++) {
      await mediaCache.loadScreeningMedia(`sub-${idx}`, 'primary', `Abstract ${idx}`);
      await mediaCache.loadScreeningMedia(`sub-${idx}`, 'attestation', `Attestation ${idx}`);
    }

    for (let idx = 1; idx <= 6; idx++) {
      expect(mediaCache.getCachedScreeningMedia(`sub-${idx}`, 'primary')).not.toBeNull();
      expect(mediaCache.getCachedScreeningMedia(`sub-${idx}`, 'attestation')).not.toBeNull();
    }
    expect(spy).toHaveBeenCalledTimes(12);
  });

  it('preloads active and neighbor Additional Documents cleanly, drains Judge warmup, and opens cached extra tabs with zero spinner', async () => {
    const prefetchSpy = vi.spyOn(mediaCache, 'prefetchScreeningMediaQueue');
    const warmSpy = vi
      .spyOn(evalSvc, 'warmScreeningPreviews')
      .mockResolvedValueOnce({ processedCount: 25, warmedCount: 20, remainingCount: 1 })
      .mockResolvedValueOnce({ processedCount: 4, warmedCount: 4, remainingCount: 0 });

    vi.spyOn(evalSvc, 'fetchScreeningFileMedia').mockImplementation(async (subId, slotKey) => ({
      bytes: new TextEncoder().encode(`Cached body -> ${subId}:${slotKey}`),
      contentType: 'text/plain; charset=utf-8',
    }));

    vi.spyOn(eventSvc, 'fetchActiveRubric').mockResolvedValue({
      id: 'rub-66',
      event_id: 'ev-66',
      submission_round: 'prelims',
      version_number: 1,
      title: 'Default Rubric',
      is_active: true,
      created_at: '2026-12-20T00:00:00Z',
      judging_criteria: [
        {
          id: 'crit-1',
          rubric_version_id: 'rub-66',
          name: 'Quality',
          description: 'Overall quality',
          criterion_type: 'numeric_scale',
          min_score: 0,
          max_score: 10,
          weight: 1,
          is_mandatory: true,
          comment_required: false,
          sort_order: 1,
        },
      ],
    });

    vi.spyOn(evalSvc, 'fetchJudgeQueue').mockResolvedValue([
      {
        submission_id: 'sub-1',
        event_id: 'ev-66',
        submission_round: 'prelims',
        title: 'Blind Submission 1',
        department: null,
        blind_code: 'B101',
        status: 'final',
        submission_type: 'document',
        preview_mode: 'drive_preview',
        drive_file_id: 'drive-primary-1',
        drive_preview_url: 'https://drive.google.com/file/d/drive-primary-1/preview',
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
        extra_files: [
          {
            slot_key: 'attestation',
            heading: 'Attestation Form',
            drive_file_id: 'drive-extra-1',
            drive_preview_url: 'https://drive.google.com/file/d/drive-extra-1/preview',
            original_filename: 'attestation.pdf',
          },
          {
            slot_key: 'clip_video',
            heading: 'Demo Clip',
            drive_file_id: 'drive-extra-vid-1',
            drive_preview_url: 'https://drive.google.com/file/d/drive-extra-vid-1/preview',
            original_filename: 'demo_clip.mp4',
          },
        ],
      },
      {
        submission_id: 'sub-2',
        event_id: 'ev-66',
        submission_round: 'prelims',
        title: 'Blind Submission 2',
        department: null,
        blind_code: 'B102',
        status: 'final',
        submission_type: 'video_file',
        preview_mode: 'drive_preview',
        drive_file_id: 'drive-primary-vid-2',
        drive_preview_url: 'https://drive.google.com/file/d/drive-primary-vid-2/preview',
        drive_url: null,
        submitted_at: '2026-12-20T10:05:00Z',
        structured_content: null,
        extracted_media: null,
        structured_status: 'not_applicable',
        my_evaluation_id: null,
        my_total_weighted_score: null,
        my_overall_comment: null,
        my_evaluated_at: null,
        my_scores: [],
        extra_files: [
          {
            slot_key: 'ethics_pdf',
            heading: 'Ethics Letter',
            drive_file_id: 'drive-extra-2',
            drive_preview_url: 'https://drive.google.com/file/d/drive-extra-2/preview',
            original_filename: 'ethics.pdf',
          },
        ],
      },
    ]);

    render(
      <MemoryRouter>
        <ScreeningWorkspace />
      </MemoryRouter>,
    );

    await screen.findByRole('tab', { name: 'Attestation Form' });
    expect(screen.getByRole('heading', { name: 'Submission B101' })).toBeInTheDocument();

    // Server warmup runs in Judge mode and loops cleanly until remainingCount === 0
    await waitFor(() => expect(warmSpy).toHaveBeenCalledTimes(2));

    // Prefetch includes active submission's PDF extra slot + neighbor video's PDF extra slot, skipping .mp4
    await waitFor(() => expect(prefetchSpy).toHaveBeenCalled());
    const lastTargets = prefetchSpy.mock.calls[prefetchSpy.mock.calls.length - 1]?.[0] ?? [];
    expect(lastTargets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ submissionId: 'sub-1', slotKey: 'attestation' }),
        expect.objectContaining({ submissionId: 'sub-2', slotKey: 'ethics_pdf' }),
      ]),
    );
    expect(lastTargets.some((t) => t.slotKey === 'clip_video')).toBe(false);
    expect(lastTargets.some((t) => t.submissionId === 'sub-2' && t.slotKey === 'primary')).toBe(false);

    // Wait for background queue to populate attestation slot, then switch tab: zero loading spinner!
    await waitFor(() => {
      expect(mediaCache.getCachedScreeningMedia('sub-1', 'attestation')).not.toBeNull();
    });

    fireEvent.click(screen.getByRole('tab', { name: 'Attestation Form' }));
    expect(screen.getByText('Cached body -> sub-1:attestation')).toBeInTheDocument();
    expect(screen.queryByText(/Preparing crisp document view/i)).toBeNull();
  });
});
