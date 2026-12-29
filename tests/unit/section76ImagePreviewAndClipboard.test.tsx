import fs from 'node:fs';
import path from 'node:path';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChroniclesMetadataBar } from '../../src/components/chronicles/ChroniclesMetadataBar';
import {
  clearChroniclesAssetCache,
  StructuredCopyReader,
} from '../../src/components/screening/StructuredCopyReader';
import * as evaluationService from '../../src/services/evaluationService';
import * as clipboardUtils from '../../src/utils/clipboard';
import { copyImageToClipboard, copyPngBlobToClipboard, dataUrlToBlob } from '../../src/utils/clipboard';

vi.mock('../../src/testing/localSandbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/testing/localSandbox')>();
  return {
    ...actual,
    isLocalSandboxActive: () => true,
  };
});

describe('Section 76 — Extracted Image Preview Proxy & Focus-Safe Image/QR Clipboard Copy', () => {
  beforeEach(() => {
    clearChroniclesAssetCache();
    vi.restoreAllMocks();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => 'blob:https://dashboard.local/mock-asset'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
  });

  it('decodes base64 data URLs synchronously into PNG blobs without fetch()', () => {
    // 1x1 transparent PNG base64
    const tinyPngDataUrl =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const blob = dataUrlToBlob(tinyPngDataUrl);
    expect(blob).not.toBeNull();
    expect(blob?.type).toBe('image/png');
    expect((blob?.size ?? 0) > 0).toBe(true);
  });

  it('loads extracted DOCX image previews via authenticated fetchChroniclesAssetBlob instead of broken direct Drive uc URLs, and copies via cached PNG blob', async () => {
    const pngBlob = new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], {
      type: 'image/png',
    });
    const fetchAssetSpy = vi
      .spyOn(evaluationService, 'fetchChroniclesAssetBlob')
      .mockResolvedValue(pngBlob);
    const copyBlobSpy = vi
      .spyOn(clipboardUtils, 'copyPngBlobToClipboard')
      .mockResolvedValue(undefined);
    const fetchGlobalSpy = vi.spyOn(globalThis, 'fetch');

    render(
      <StructuredCopyReader
        status="ready"
        submissionId="sub-img-240kb"
        driveFileId="drive-doc-main"
        previewUrl="https://drive.google.com/file/d/drive-doc-main/preview"
        hideMetaBar={true}
        blocks={[
          {
            type: 'image',
            index: 0,
            filename: 'image13.png',
            mimeType: 'image/png',
            width: 1076,
            height: 363,
            driveFileId: 'drive-img-13',
            viewUrl: 'https://drive.google.com/uc?export=view&id=drive-img-13',
          },
        ]}
      />,
    );

    await waitFor(() => {
      expect(fetchAssetSpy).toHaveBeenCalledWith('sub-img-240kb', 'drive-img-13');
    });

    const img = (await screen.findByAltText('image13.png')) as HTMLImageElement;
    expect(img.getAttribute('src')).toMatch(/^blob:/);

    const dlLink = screen.getByRole('link', { name: /Download/i });
    expect(dlLink.getAttribute('href')).toMatch(/^blob:/);

    fireEvent.click(screen.getByRole('button', { name: /Copy Image/i }));
    await waitFor(() => {
      expect(copyBlobSpy).toHaveBeenCalledWith(pngBlob);
    });
    // Must never hit external drive.google.com/uc with CORS fetch
    expect(fetchGlobalSpy).not.toHaveBeenCalled();
  });

  it('offers Retry Preview when proxy image streaming transiently fails and recovers on click', async () => {
    const pngBlob = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });
    const fetchAssetSpy = vi
      .spyOn(evaluationService, 'fetchChroniclesAssetBlob')
      .mockRejectedValueOnce(new Error('Transient network hiccup'))
      .mockResolvedValueOnce(pngBlob);

    render(
      <StructuredCopyReader
        status="ready"
        submissionId="sub-retry"
        driveFileId="drive-doc-retry"
        previewUrl="https://drive.google.com/file/d/drive-doc-retry/preview"
        hideMetaBar={true}
        blocks={[
          {
            type: 'image',
            index: 0,
            filename: 'image12.png',
            mimeType: 'image/png',
            width: 1076,
            height: 363,
            driveFileId: 'drive-img-12',
            viewUrl: 'https://drive.google.com/uc?export=view&id=drive-img-12',
          },
        ]}
      />,
    );

    const retryBtn = await screen.findByRole('button', { name: /Retry Preview/i });
    fireEvent.click(retryBtn);

    const img = (await screen.findByAltText('image12.png')) as HTMLImageElement;
    expect(img.getAttribute('src')).toMatch(/^blob:/);
    expect(fetchAssetSpy).toHaveBeenCalledTimes(2);
  });

  it('copies QR image synchronously via copyPngBlobToClipboard without fetching over network', async () => {
    const copyBlobSpy = vi
      .spyOn(clipboardUtils, 'copyPngBlobToClipboard')
      .mockResolvedValue(undefined);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    render(
      <ChroniclesMetadataBar
        driveFileId="drive-qr-1"
        previewUrl="https://drive.google.com/file/d/drive-qr-1/preview"
      />,
    );

    await screen.findByAltText('Drive Preview QR Code');
    fireEvent.click(screen.getByRole('button', { name: /Copy QR Image/i }));

    await waitFor(() => {
      expect(copyBlobSpy).toHaveBeenCalledTimes(1);
    });
    const [copiedBlob, passedDataUrl] = copyBlobSpy.mock.calls[0]!;
    expect(copiedBlob.type).toBe('image/png');
    expect(passedDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('attempts window.focus(), execCommand fallback on "Document is not focused", and surfaces clear guidance if blocked', async () => {
    const focusSpy = vi.spyOn(window, 'focus').mockImplementation(() => {});
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);

    const writeMock = vi
      .fn()
      .mockRejectedValue(
        new DOMException("Failed to execute 'write' on 'Clipboard': Document is not focused.", 'NotAllowedError'),
      );
    const clipboardItemMock = vi.fn().mockImplementation((items) => ({ items }));
    Object.defineProperty(globalThis, 'ClipboardItem', {
      configurable: true,
      writable: true,
      value: clipboardItemMock,
    });
    Object.assign(navigator, {
      clipboard: {
        write: writeMock,
        writeText: vi.fn(),
      },
    });

    // jsdom lacks document.execCommand by default — define it explicitly
    const execCommandSpy = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: execCommandSpy,
    });

    const tinyPngDataUrl =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const pngBlob = dataUrlToBlob(tinyPngDataUrl)!;

    // 1. Succeeds cleanly via synchronous execCommand fallback when Clipboard.write reports unfocused document
    await expect(copyPngBlobToClipboard(pngBlob, tinyPngDataUrl)).resolves.toBeUndefined();
    expect(focusSpy).toHaveBeenCalled();
    expect(execCommandSpy).toHaveBeenCalledWith('copy');

    // 2. When execCommand also fails, throws a clear user-friendly message instead of raw DOMException
    await expect(copyImageToClipboard(tinyPngDataUrl)).rejects.toThrow(
      /window lacked focus or permission.*Tap the page once/i,
    );
  });

  it('validates fetch_chronicles_media asset IDs against both extracted_media and structured_content in edge function', () => {
    const fnCode = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase/functions/extract-chronicles/index.ts'),
      'utf-8',
    );
    expect(fnCode).toContain('rec.structured_content');
    expect(fnCode).toContain("b?.type === 'image' && b?.driveFileId === assetFileId");
  });
});
