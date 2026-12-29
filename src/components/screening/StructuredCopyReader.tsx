import { useMemo, useState } from 'react';
import { Check, Copy, Download, Image as ImageIcon } from 'lucide-react';
import { normalizeStructuredBlocks } from '../../../supabase/functions/_shared/listGrouping';
import { fetchChroniclesAssetBlob } from '../../services/evaluationService';
import {
  ChroniclesDisplayMode,
  StructuredContentBlock,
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
        <div className="structured-reader">
          {normalizedBlocks.map((block) => {
            if (block.type === 'paragraph') {
              const key = `p-${block.index}`;
              const isCopied = copiedId === key;
              return (
                <div key={key} className="structured-paragraph-card">
                  <div className="structured-paragraph-text">{block.text}</div>
                  <button
                    type="button"
                    className={`btn btn-sm ${isCopied ? 'btn-primary' : ''}`}
                    style={{ flexShrink: 0 }}
                    onClick={() => handleCopyParagraph(block.index, block.text)}
                  >
                    {isCopied ? <Check size={13} /> : <Copy size={13} />}
                    {isCopied ? 'Copied' : 'Copy'}
                  </button>
                </div>
              );
            }

            if (block.type === 'list') {
              const key = `l-${block.index}`;
              const isCopied = copiedId === key;
              const ListTag = block.listType === 'ordered' ? 'ol' : 'ul';
              return (
                <div key={key} className="structured-paragraph-card">
                  <div className="structured-paragraph-text">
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
                    className={`btn btn-sm ${isCopied ? 'btn-primary' : ''}`}
                    style={{ flexShrink: 0 }}
                    title="Copy formatted list for Canva"
                    onClick={() => handleCopyList(block)}
                  >
                    {isCopied ? <Check size={13} /> : <Copy size={13} />}
                    {isCopied ? 'Copied List' : 'Copy List'}
                  </button>
                </div>
              );
            }

            const imgKey = `img-${block.index}`;
            const isImgCopied = copiedId === imgKey;
            const aspectRatio =
              block.width && block.height ? `${block.width} / ${block.height}` : '16 / 9';

            return (
              <div key={imgKey} className="structured-image-card">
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
                  <div style={{ display: 'flex', gap: '6px' }}>
                    {block.viewUrl && (
                      <>
                        <button
                          type="button"
                          className={`btn btn-sm ${isImgCopied ? 'btn-primary' : ''}`}
                          onClick={() => handleCopyImage(imgKey, block.viewUrl, block.driveFileId)}
                        >
                          {isImgCopied ? <Check size={13} /> : <Copy size={13} />}
                          {isImgCopied ? 'Copied Image' : 'Copy Image'}
                        </button>
                        <a
                          href={block.viewUrl}
                          download={block.filename}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="btn btn-sm"
                        >
                          <Download size={13} />
                          Download
                        </a>
                      </>
                    )}
                  </div>
                </div>
                {block.viewUrl && (
                  <div className="structured-image-stage" style={{ aspectRatio }}>
                    <img
                      src={block.viewUrl}
                      alt={block.filename}
                      width={block.width ?? undefined}
                      height={block.height ?? undefined}
                      loading="lazy"
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
