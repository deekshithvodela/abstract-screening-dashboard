import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DriveEmbedViewer } from '../../src/components/screening/DriveEmbedViewer';
import { remapInvisibleLightInk } from '../../src/utils/pdfToImages';
import {
  clearScreeningMediaCache,
  getCachedScreeningMedia,
  loadScreeningMedia,
} from '../../src/utils/screeningMediaCache';
import {
  buildPreviewCacheObjectPath,
  resolvePreviewCachePlan,
} from '../../supabase/functions/_shared/previewCache';
import { resetLocalSandbox } from '../../src/testing/localSandbox';

describe('Section 64 — Pre-processed Preview Cache, Prefetch LRU & Dark-Mode White-Ink Contrast Fix', () => {
  beforeEach(() => {
    resetLocalSandbox();
    clearScreeningMediaCache();
  });

  it('plans direct caching for PDF/images/txt and once-only PDF conversion for Office formats with blinded paths', () => {
    expect(resolvePreviewCachePlan('Delegate - College.pdf')).toEqual({
      kind: 'direct',
      targetMime: 'application/pdf',
      targetExt: '.pdf',
    });
    expect(resolvePreviewCachePlan('poster.png')).toEqual({
      kind: 'direct',
      targetMime: 'image/png',
      targetExt: '.png',
    });
    expect(resolvePreviewCachePlan('notes.txt')).toEqual({
      kind: 'direct',
      targetMime: 'text/plain; charset=utf-8',
      targetExt: '.txt',
    });
    expect(resolvePreviewCachePlan('CaseReport.docx')).toMatchObject({
      kind: 'office',
      targetMime: 'application/pdf',
      targetExt: '.pdf',
    });
    expect(resolvePreviewCachePlan('Talk.pptx')).toMatchObject({
      kind: 'office',
      targetMime: 'application/pdf',
      targetExt: '.pdf',
    });
    expect(resolvePreviewCachePlan('pitch.mp4')).toEqual({ kind: 'unsupported' });

    const blindPath = buildPreviewCacheObjectPath({
      submissionId: 'sub-123',
      fileSlot: 'extra',
      fileSlotKey: 'Attestation Form',
      submissionVersion: 2,
      targetExt: '.pdf',
    });
    expect(blindPath).toBe('sub-123/attestation_form_v2.pdf');
    expect(blindPath).not.toMatch(/delegate/i);
  });

  it('remaps sparse Dark-Mode white ink on transparent PDF canvas into dark slate while sparing full-bleed dark posters', () => {
    // 100 pixels: 90 transparent background + 10 pure white (#ffffff) text pixels
    const whiteTextData = new Uint8ClampedArray(100 * 4);
    for (let i = 0; i < 10; i++) {
      whiteTextData[i * 4] = 255;
      whiteTextData[i * 4 + 1] = 255;
      whiteTextData[i * 4 + 2] = 255;
      whiteTextData[i * 4 + 3] = 255;
    }
    // Repeat block slightly to exceed 20 white pixels threshold cleanly
    const biggerWhiteText = new Uint8ClampedArray(200 * 4);
    for (let i = 0; i < 30; i++) {
      biggerWhiteText[i * 4] = 250;
      biggerWhiteText[i * 4 + 1] = 252;
      biggerWhiteText[i * 4 + 2] = 255;
      biggerWhiteText[i * 4 + 3] = 255;
    }

    const textAudit = remapInvisibleLightInk(biggerWhiteText);
    expect(textAudit.remapped).toBe(true);
    expect(textAudit.nonTransparentCount).toBe(30);
    // Remapped to dark slate #1c2e38 (28, 46, 56)
    expect(biggerWhiteText[0]).toBe(28);
    expect(biggerWhiteText[1]).toBe(46);
    expect(biggerWhiteText[2]).toBe(56);

    // Full-bleed dark poster (80% dark navy backdrop + white title pixels) must NOT be altered
    const darkPosterData = new Uint8ClampedArray(100 * 4);
    for (let i = 0; i < 80; i++) {
      darkPosterData[i * 4] = 15;
      darkPosterData[i * 4 + 1] = 23;
      darkPosterData[i * 4 + 2] = 42;
      darkPosterData[i * 4 + 3] = 255;
    }
    for (let i = 80; i < 100; i++) {
      darkPosterData[i * 4] = 255;
      darkPosterData[i * 4 + 1] = 255;
      darkPosterData[i * 4 + 2] = 255;
      darkPosterData[i * 4 + 3] = 255;
    }

    const posterAudit = remapInvisibleLightInk(darkPosterData);
    expect(posterAudit.remapped).toBe(false);
    expect(darkPosterData[80 * 4]).toBe(255);
  });

  it('serves cached/prefetched media synchronously with zero loading spinner in DriveEmbedViewer', async () => {
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn((_blob: Blob) => `blob:mock-${Math.random()}`),
      revokeObjectURL: vi.fn(),
    });

    // Populate cache via loadScreeningMedia (uses localSandbox when mocked/bypassed — mock fetchScreeningFileMedia cleanly)
    const evalSvc = await import('../../src/services/evaluationService');
    const spy = vi.spyOn(evalSvc, 'fetchScreeningFileMedia').mockResolvedValue({
      bytes: new TextEncoder().encode('Cached Clinical Submission Text'),
      contentType: 'text/plain; charset=utf-8',
    });

    const preloaded = await loadScreeningMedia('sub-cached-1', 'primary', 'Submission A1');
    expect(preloaded).toEqual({ kind: 'text', text: 'Cached Clinical Submission Text' });
    expect(getCachedScreeningMedia('sub-cached-1', 'primary')).not.toBeNull();

    // Mounting DriveEmbedViewer with preloaded entry must render immediately with ZERO loading spinner
    render(
      <DriveEmbedViewer
        previewUrl="https://drive.google.com/file/d/SAMPLE/preview"
        fileId="SAMPLE"
        title="Submission A1"
        hideExternalLink={true}
        screeningMediaContext={{ submissionId: 'sub-cached-1', slotKey: 'primary' }}
      />,
    );

    expect(screen.getByText('Cached Clinical Submission Text')).toBeInTheDocument();
    expect(screen.queryByText(/Preparing crisp document view/i)).not.toBeInTheDocument();
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));

    spy.mockRestore();
    vi.unstubAllGlobals();
  });
});

