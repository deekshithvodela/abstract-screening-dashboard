import { useEffect, useMemo, useState } from 'react';
import { Check, Copy, Download, Image as ImageIcon, RefreshCw } from 'lucide-react';
import { normalizeStructuredBlocks } from '../../../supabase/functions/_shared/listGrouping';
import { fetchChroniclesAssetBlob } from '../../services/evaluationService';
import {
  ChroniclesDisplayMode,
  StructuredContentBlock,
  StructuredImageBlock,
  StructuredListBlock,
} from '../../types/domain';
import {
  buildAllContentClipboardPayload,
  buildListHtml,
  buildListPlainText,
  copyImageToClipboard,
  copyPlainText,
  copyPngBlobToClipboard,
  copyRichContent,
} from '../../utils/clipboard';
import { buildDrivePreviewUrl } from '../../utils/driveUrl';
import { RenderedPosterImage } from '../../utils/pdfToImages';
import { ChroniclesMetadataBar } from '../chronicles/ChroniclesMetadataBar';

interface CachedChroniclesAsset {
  blob: Blob;
  objectUrl: string;
}

const MAX_CACHED_CHRONICLES_ASSETS = 60;
const chroniclesAssetCache = new Map<string, CachedChroniclesAsset>();
const chroniclesAssetInflight = new Map<string, Promise<CachedChroniclesAsset>>();

export function clearChroniclesAssetCache(): void {
  for (const entry of chroniclesAssetCache.values()) {
    if (entry.objectUrl.startsWith('blob:') && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(entry.objectUrl);
      } catch {
        // ignore object URL revocation failures
      }
    }
  }
  chroniclesAssetCache.clear();
  chroniclesAssetInflight.clear();
}

function blobToPreviewUrl(blob: Blob): Promise<string> {
  if (typeof URL.createObjectURL === 'function') {
    return Promise.resolve(URL.createObjectURL(blob));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      typeof reader.result === 'string'
        ? resolve(reader.result)
        : reject(new Error('Unable to convert image blob to preview URL'));
    reader.onerror = () => reject(new Error('Unable to read image blob'));
    reader.readAsDataURL(blob);
  });
}

function setCachedChroniclesAsset(key: string, entry: CachedChroniclesAsset): void {
  if (chroniclesAssetCache.size >= MAX_CACHED_CHRONICLES_ASSETS) {
    const oldestKey = chroniclesAssetCache.keys().next().value;
    if (oldestKey) {
      const oldest = chroniclesAssetCache.get(oldestKey);
      chroniclesAssetCache.delete(oldestKey);
      if (oldest && oldest.objectUrl.startsWith('blob:') && typeof URL.revokeObjectURL === 'function') {
        try {
          URL.revokeObjectURL(oldest.objectUrl);
        } catch {
          // ignore
        }
      }
    }
  }
  chroniclesAssetCache.set(key, entry);
}

async function loadChroniclesAsset(
  submissionId: string,
  driveFileId: string,
  forceRefresh = false,
): Promise<CachedChroniclesAsset> {
  const key = `${submissionId}:${driveFileId}`;
  if (!forceRefresh) {
    const existing = chroniclesAssetCache.get(key);
    if (existing) return existing;
    const inflight = chroniclesAssetInflight.get(key);
    if (inflight) return inflight;
  }

  const req = fetchChroniclesAssetBlob(submissionId, driveFileId)
    .then(async (blob) => {
      const objectUrl = await blobToPreviewUrl(blob);
      const entry = { blob, objectUrl };
      setCachedChroniclesAsset(key, entry);
      chroniclesAssetInflight.delete(key);
      return entry;
    })
    .catch((err) => {
      chroniclesAssetInflight.delete(key);
      throw err;
    });

  chroniclesAssetInflight.set(key, req);
  return req;
}

interface ExtractedDocImageCardProps {
  block: StructuredImageBlock;
  submissionId?: string | null;
  isCopied: boolean;
  onCopyBlob: (key: string, blob: Blob) => void;
  onCopyUrl: (key: string, url: string | null, driveAssetId?: string | null) => void;
}

function ExtractedDocImageCard({
  block,
  submissionId,
  isCopied,
  onCopyBlob,
  onCopyUrl,
}: ExtractedDocImageCardProps) {
  const imgKey = `img-${block.index}`;
  const aspectRatio =
    block.width && block.height ? `${block.width} / ${block.height}` : '16 / 9';

  const canProxyLoad = Boolean(
    submissionId &&
      block.driveFileId &&
      (!block.viewUrl || !block.viewUrl.startsWith('data:')),
  );

  const cacheKey =
    canProxyLoad && submissionId && block.driveFileId
      ? `${submissionId}:${block.driveFileId}`
      : null;

  const [asset, setAsset] = useState<CachedChroniclesAsset | null>(() =>
    cacheKey ? chroniclesAssetCache.get(cacheKey) ?? null : null,
  );
  const [loading, setLoading] = useState<boolean>(
    () => Boolean(canProxyLoad && (!cacheKey || !chroniclesAssetCache.has(cacheKey))),
  );
  const [loadFailed, setLoadFailed] = useState(false);
  const [retryTick, setRetryTick] = useState(0);

  useEffect(() => {
    if (!canProxyLoad || !submissionId || !block.driveFileId) {
      setAsset(null);
      setLoading(false);
      setLoadFailed(false);
      return;
    }
    const existing =
      retryTick === 0 ? chroniclesAssetCache.get(`${submissionId}:${block.driveFileId}`) : undefined;
    if (existing) {
      setAsset(existing);
      setLoading(false);
      setLoadFailed(false);
      return;
    }
    let active = true;
    setLoading(true);
    setLoadFailed(false);
    loadChroniclesAsset(submissionId, block.driveFileId, retryTick > 0)
      .then((loaded) => {
        if (!active) return;
        setAsset(loaded);
        setLoading(false);
      })
      .catch(() => {
        if (!active) return;
        setLoading(false);
        setLoadFailed(true);
      });
    return () => {
      active = false;
    };
  }, [canProxyLoad, submissionId, block.driveFileId, retryTick]);

  const resolvedSrc = asset?.objectUrl ?? (canProxyLoad ? null : block.viewUrl);
  const resolvedDownloadHref = asset?.objectUrl ?? block.viewUrl;
  const canCopy = Boolean(asset?.blob || block.viewUrl || (submissionId && block.driveFileId));

  return (
    <div className="structured-image-card">
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          flexWrap: 'wrap',
        }}
      >
        <span
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            fontSize: '12px',
            fontWeight: 600,
            color: 'var(--text-muted)',
          }}
        >
          <ImageIcon size={14} />
          {block.filename}
          {block.width && block.height ? ` (${block.width} × ${block.height})` : ''}
        </span>
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
          {canCopy && (
            <button
              type="button"
              className={`btn btn-sm ${isCopied ? 'btn-primary' : ''}`}
              disabled={canProxyLoad && loading}
              onClick={() => {
                if (asset?.blob) {
                  onCopyBlob(imgKey, asset.blob);
                } else {
                  onCopyUrl(imgKey, block.viewUrl, block.driveFileId);
                }
              }}
            >
              {isCopied ? <Check size={13} /> : <Copy size={13} />}
              {isCopied ? 'Copied Image' : 'Copy Image'}
            </button>
          )}
          {resolvedDownloadHref && (
            <a
              href={resolvedDownloadHref}
              download={block.filename}
              target={asset?.objectUrl ? undefined : '_blank'}
              rel={asset?.objectUrl ? undefined : 'noopener noreferrer'}
              className="btn btn-sm"
            >
              <Download size={13} />
              Download
            </a>
          )}
        </div>
      </div>

      <div className="structured-image-stage" style={{ aspectRatio }}>
        {loading ? (
          <div className="preview-frame-loading" role="status" aria-live="polite">
            <div className="spinner" aria-hidden="true" style={{ width: '20px', height: '20px' }} />
            <span>Loading image preview…</span>
          </div>
        ) : resolvedSrc ? (
          <img
            src={resolvedSrc}
            alt={block.filename}
            width={block.width ?? undefined}
            height={block.height ?? undefined}
            loading="lazy"
          />
        ) : loadFailed ? (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '8px',
              padding: '16px',
              textAlign: 'center',
              fontSize: '12px',
              color: 'var(--text-muted)',
            }}
          >
            <span>Unable to load image preview directly.</span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setRetryTick((t) => t + 1)}
            >
              <RefreshCw size={12} aria-hidden="true" />
              Retry Preview
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export interface StructuredSubmissionMeta {
  title: string;
  authorsText: string;
  teamName?: string | null;
  college?: string | null;
  department?: string | null;
}

interface StructuredCopyReaderProps {
  blocks: StructuredContentBlock[] | null;
  status: 'not_applicable' | 'pending' | 'processing' | 'ready' | 'failed';
  driveFileId: string | null;
  previewUrl: string | null;
  submissionId?: string | null;
  submissionMeta?: StructuredSubmissionMeta | null;
  displayMode?: ChroniclesDisplayMode;
  renderedImages?: RenderedPosterImage[];
  imageLoading?: boolean;
  imageError?: string | null;
  hideExternalLinks?: boolean;
  hideMetaBar?: boolean;
  clientStatusMessage?: string | null;
}

export function StructuredCopyReader({
  blocks,
  status,
  driveFileId,
  previewUrl,
  submissionId,
  submissionMeta,
  displayMode = 'structured_text',
  renderedImages = [],
  imageLoading = false,
  imageError = null,
  hideExternalLinks = false,
  hideMetaBar = false,
  clientStatusMessage = null,
}: StructuredCopyReaderProps) {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);

  const originalPreviewHref = hideExternalLinks
    ? null
    : previewUrl && previewUrl !== 'about:blank'
      ? previewUrl
      : driveFileId
        ? buildDrivePreviewUrl(driveFileId)
        : null;

  const markCopied = (key: string) => {
    setCopiedId(key);
    setCopyError(null);
    window.setTimeout(() => {
      setCopiedId((prev) => (prev === key ? null : prev));
    }, 1800);
  };

  const normalizedBlocks = useMemo(() => normalizeStructuredBlocks(blocks), [blocks]);

  const handleCopyParagraph = async (idx: number, text: string) => {
    try {
      await copyPlainText(text);
      markCopied(`p-${idx}`);
    } catch (err) {
      setCopyError(err instanceof Error ? err.message : 'Unable to copy text');
    }
  };

  const handleCopyList = async (block: StructuredListBlock) => {
    try {
      await copyRichContent({
        html: buildListHtml(block),
        text: buildListPlainText(block),
      });
      markCopied(`l-${block.index}`);
    } catch (err) {
      setCopyError(err instanceof Error ? err.message : 'Unable to copy list');
    }
  };

  const handleCopyAllContent = async () => {
    if (normalizedBlocks.length === 0) return;
    try {
      await copyRichContent(buildAllContentClipboardPayload(normalizedBlocks));
      markCopied('all');
    } catch (err) {
      setCopyError(err instanceof Error ? err.message : 'Unable to copy content');
    }
  };

  const handleCopyImage = async (
    key: string,
    url: string | null,
    driveAssetId?: string | null,
  ) => {
    if (!url) return;
    try {
      await copyImageToClipboard(
        url,
        submissionId && driveAssetId
          ? () => fetchChroniclesAssetBlob(submissionId, driveAssetId)
          : undefined,
      );
      markCopied(key);
    } catch (err) {
      setCopyError(
        err instanceof Error
          ? err.message
          : 'Browser blocked image clipboard write; please use Download Image.',
      );
    }
  };

  const handleCopyRenderedPng = async (key: string, blob: Blob) => {
    try {
      await copyPngBlobToClipboard(blob);
      markCopied(key);
    } catch (err) {
      setCopyError(
        err instanceof Error
          ? err.message
          : 'Browser blocked image clipboard write; please use Download PNG.',
      );
    }
  };

  const isImageMode = displayMode === 'image';
  const hasCopyableText =
    !isImageMode && normalizedBlocks.some((b) => b.type === 'paragraph' || b.type === 'list');

  const copyAllContentBtn = hasCopyableText ? (
    <button
      type="button"
      className="btn btn-sm btn-primary"
      onClick={handleCopyAllContent}
    >
      {copiedId === 'all' ? <Check size={13} /> : <Copy size={13} />}
      {copiedId === 'all' ? 'All Copied!' : 'Copy All Content'}
    </button>
  ) : null;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', minWidth: 0 }}>
      {!hideMetaBar ? (
        <ChroniclesMetadataBar
          submissionMeta={submissionMeta}
          driveFileId={driveFileId}
          previewUrl={previewUrl}
          hideExternalLinks={hideExternalLinks}
          statusLabel={
            isImageMode
              ? `Poster Images (${renderedImages.length})`
              : `Selectable Text (${normalizedBlocks.length} block${normalizedBlocks.length === 1 ? '' : 's'})`
          }
          extraActions={copyAllContentBtn}
        />
      ) : (
        hasCopyableText && (
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
            <span style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-muted)' }}>
              Selectable Text ({normalizedBlocks.length} block{normalizedBlocks.length === 1 ? '' : 's'})
            </span>
            {copyAllContentBtn}
          </div>
        )
      )}

      {copyError && (
        <div className="alert warning" role="alert">
          {copyError}
        </div>
      )}

      {isImageMode ? (
        imageLoading ? (
          <div className="table-skeleton" role="status" aria-live="polite" style={{ padding: '18px' }}>
            <div style={{ fontSize: '13px', color: 'var(--text-muted)', marginBottom: '6px' }}>
              Rendering submission pages as high-resolution PNG images...
            </div>
            <div className="table-skeleton-row" style={{ height: '220px' }} />
          </div>
        ) : imageError ? (
          <div className="alert error" role="alert">
            {imageError}
          </div>
        ) : renderedImages.length === 0 ? (
          <div className="alert info">
            No renderable PDF or image pages found for this submission. Use{' '}
            {originalPreviewHref ? (
              <a href={originalPreviewHref} target="_blank" rel="noopener noreferrer">
                Open Original Preview ↗
              </a>
            ) : (
              'the original submission file'
            )}
            .
          </div>
        ) : (
          <div className="structured-reader" aria-label="High-resolution copy-paste submission images">
            {renderedImages.map((pageImg) => {
              const key = `poster-page-${pageImg.pageNumber}`;
              const isCopied = copiedId === key;
              return (
                <div key={key} className="structured-image-card">
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '8px',
                      flexWrap: 'wrap',
                    }}
                  >
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                        fontSize: '12px',
                        fontWeight: 600,
                        color: 'var(--text-muted)',
                      }}
                    >
                      <ImageIcon size={14} aria-hidden="true" />
                      {pageImg.totalPages > 1
                        ? `Page ${pageImg.pageNumber} of ${pageImg.totalPages}`
                        : pageImg.filename}{' '}
                      ({pageImg.width} × {pageImg.height} px)
                    </span>
                    <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className={`btn btn-sm ${isCopied ? 'btn-primary' : 'btn-primary'}`}
                        onClick={() => handleCopyRenderedPng(key, pageImg.pngBlob)}
                      >
                        {isCopied ? <Check size={13} /> : <Copy size={13} />}
                        {isCopied ? 'Copied High-Res Image' : 'Copy High-Res Image'}
                      </button>
                      <a
                        href={pageImg.objectUrl}
                        download={pageImg.filename}
                        className="btn btn-sm"
                      >
                        <Download size={13} />
                        Download PNG
                      </a>
                    </div>
                  </div>
                  <div
                    className="structured-image-stage"
                    style={{ aspectRatio: `${pageImg.width} / ${pageImg.height}` }}
                  >
                    <img
                      src={pageImg.objectUrl}
                      alt={`${submissionMeta?.title ?? 'Submission'} — Page ${pageImg.pageNumber}`}
                      width={pageImg.width}
                      height={pageImg.height}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )
      ) : clientStatusMessage ? (
        <div className="alert info" role="status">
          {clientStatusMessage}
        </div>
      ) : status === 'failed' || normalizedBlocks.length === 0 ? (
        <div className="alert info">
          Structured paragraph extraction is unavailable for this file. Use{' '}
          {originalPreviewHref ? (
            <a href={originalPreviewHref} target="_blank" rel="noopener noreferrer">
              Open Original Preview ↗
            </a>
          ) : (
            'the original file'
          )}{' '}
          to view the submission.
        </div>
      ) : (
        <div className="structured-doc-sheet">
          {normalizedBlocks.map((block) => {
            if (block.type === 'paragraph') {
              const key = `p-${block.index}`;
              const isCopied = copiedId === key;
              return (
                <div key={key} className="structured-doc-row">
                  <div className="structured-doc-content">{block.text}</div>
                  <button
                    type="button"
                    className={`btn btn-sm btn-ghost-compact btn-icon-copy ${isCopied ? 'btn-primary is-copied' : ''}`}
                    aria-label={isCopied ? 'Copied' : 'Copy'}
                    title={isCopied ? 'Copied paragraph' : 'Copy paragraph'}
                    onClick={() => handleCopyParagraph(block.index, block.text)}
                  >
                    {isCopied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                  </button>
                </div>
              );
            }

            if (block.type === 'list') {
              const key = `l-${block.index}`;
              const isCopied = copiedId === key;
              const ListTag = block.listType === 'ordered' ? 'ol' : 'ul';
              return (
                <div key={key} className="structured-doc-row">
                  <div className="structured-doc-content">
                    <ListTag className="structured-list">
                      {block.items.map((item, itemIdx) => (
                        <li
                          key={`${key}-i-${itemIdx}`}
                          style={
                            item.level
                              ? { marginLeft: `${Math.min(item.level, 3) * 18}px` }
                              : undefined
                          }
                        >
                          {item.text}
                        </li>
                      ))}
                    </ListTag>
                  </div>
                  <button
                    type="button"
                    className={`btn btn-sm btn-ghost-compact btn-icon-copy ${isCopied ? 'btn-primary is-copied' : ''}`}
                    aria-label={isCopied ? 'Copied List' : 'Copy List'}
                    title="Copy formatted list for Canva"
                    onClick={() => handleCopyList(block)}
                  >
                    {isCopied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                  </button>
                </div>
              );
            }

            const imgKey = `img-${block.index}`;
            return (
              <ExtractedDocImageCard
                key={imgKey}
                block={block}
                submissionId={submissionId}
                isCopied={copiedId === imgKey}
                onCopyBlob={handleCopyRenderedPng}
                onCopyUrl={handleCopyImage}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}
