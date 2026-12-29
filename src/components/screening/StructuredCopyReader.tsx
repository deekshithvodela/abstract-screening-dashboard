import { useEffect, useMemo, useState } from 'react';
import { Check, Copy, Download, ExternalLink, Image as ImageIcon, QrCode } from 'lucide-react';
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
  collapsibleQr?: boolean;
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
  collapsibleQr = false,
}: StructuredCopyReaderProps) {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [qrOpen, setQrOpen] = useState(false);

  const originalPreviewHref = hideExternalLinks
    ? null
    : previewUrl && previewUrl !== 'about:blank'
      ? previewUrl
      : driveFileId
        ? buildDrivePreviewUrl(driveFileId)
        : null;

  useEffect(() => {
    let active = true;
    if (!originalPreviewHref) {
      setQrDataUrl(null);
      return;
    }
    import('qrcode')
      .then((mod) =>
        mod.default.toDataURL(originalPreviewHref, {
          width: 320,
          margin: 2,
          color: { dark: '#181818', light: '#ffffff' },
        }),
      )
      .then((url) => {
        if (active) setQrDataUrl(url);
      })
      .catch(() => {
        if (active) setQrDataUrl(null);
      });
    return () => {
      active = false;
    };
  }, [originalPreviewHref]);

  const markCopied = (key: string) => {
    setCopiedId(key);
    setCopyError(null);
    window.setTimeout(() => {
      setCopiedId((prev) => (prev === key ? null : prev));
    }, 1800);
  };

  const normalizedBlocks = useMemo(() => normalizeStructuredBlocks(blocks), [blocks]);

  const metaFields = useMemo(() => {
    if (!submissionMeta) return [];
    const fields: Array<{ key: string; label: string; value: string }> = [
      { key: 'title', label: 'Abstract Title', value: submissionMeta.title.trim() },
      { key: 'authors', label: 'Author Name(s)', value: submissionMeta.authorsText.trim() },
    ];
    if (submissionMeta.teamName?.trim()) {
      fields.push({ key: 'team', label: 'Team', value: submissionMeta.teamName.trim() });
    }
    if (submissionMeta.college?.trim()) {
      fields.push({
        key: 'college',
        label: 'College / Institution',
        value: submissionMeta.college.trim(),
      });
    }
    if (submissionMeta.department?.trim()) {
      fields.push({
        key: 'department',
        label: 'Department',
        value: submissionMeta.department.trim(),
      });
    }
    return fields.filter((f) => f.value.length > 0);
  }, [submissionMeta]);

  const handleCopyMetaField = async (key: string, value: string) => {
    try {
      await copyPlainText(value);
      markCopied(`meta-${key}`);
    } catch (err) {
      setCopyError(err instanceof Error ? err.message : 'Unable to copy metadata field');
    }
  };

  const handleCopyAllMetadata = async () => {
    if (metaFields.length === 0) return;
    const text = metaFields.map((f) => `${f.label}: ${f.value}`).join('\n');
    try {
      await copyPlainText(text);
      markCopied('meta-all');
    } catch (err) {
      setCopyError(err instanceof Error ? err.message : 'Unable to copy metadata');
    }
  };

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

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', minWidth: 0 }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          flexWrap: 'wrap',
          padding: '7px 10px',
          background: 'var(--surface-subtle)',
          borderRadius: '6px',
          border: '1px solid var(--border)',
        }}
      >
        <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-muted)' }}>
          {isImageMode
            ? `Poster Images (${renderedImages.length})`
            : `Selectable Text (${normalizedBlocks.length} block${normalizedBlocks.length === 1 ? '' : 's'})`}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
          {metaFields.length > 0 && (
            <button type="button" className="btn btn-sm" onClick={handleCopyAllMetadata}>
              {copiedId === 'meta-all' ? <Check size={13} /> : <Copy size={13} />}
              {copiedId === 'meta-all' ? 'Metadata Copied!' : 'Copy All Metadata'}
            </button>
          )}
          {!isImageMode &&
            normalizedBlocks.some((b) => b.type === 'paragraph' || b.type === 'list') && (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={handleCopyAllContent}
              >
                {copiedId === 'all' ? <Check size={13} /> : <Copy size={13} />}
                {copiedId === 'all' ? 'All Copied!' : 'Copy All Content'}
              </button>
            )}
          {collapsibleQr && originalPreviewHref && qrDataUrl && (
            <button
              type="button"
              className={`btn btn-sm ${qrOpen ? 'btn-primary' : ''}`}
              aria-expanded={qrOpen}
              onClick={() => setQrOpen((v) => !v)}
            >
              <QrCode size={13} aria-hidden="true" />
              QR Code
            </button>
          )}
          {originalPreviewHref && (
            <a
              href={originalPreviewHref}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-sm"
            >
              <ExternalLink size={13} />
              Open Original Preview
            </a>
          )}
        </div>
      </div>

      {/* Collapsible Drive Preview QR Code Drawer (always visible if collapsibleQr is false) */}
      {originalPreviewHref && qrDataUrl && (!collapsibleQr || qrOpen) && (
        <div className="qr-preview-card" role="region" aria-label="Drive Preview QR Code">
          <div style={{ display: 'flex', alignItems: 'center', gap: '14px', minWidth: 0, flex: '1 1 220px' }}>
            <img
              src={qrDataUrl}
              alt="Drive Preview QR Code"
              width={96}
              height={96}
              style={{
                width: '96px',
                height: '96px',
                border: '1px solid var(--border)',
                borderRadius: '6px',
                display: 'block',
                flexShrink: 0,
              }}
            />
            <div>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  fontSize: '13px',
                  fontWeight: 700,
                }}
              >
                <QrCode size={15} color="var(--primary)" />
                Drive Preview Link QR Code
              </div>
              <div
                style={{
                  fontSize: '11px',
                  color: 'var(--text-muted)',
                  marginTop: '4px',
                  wordBreak: 'break-all',
                }}
              >
                {originalPreviewHref}
              </div>
            </div>
          </div>

          <div className="qr-preview-actions">
            <button
              type="button"
              className={`btn btn-sm ${copiedId === 'qr' ? 'btn-primary' : ''}`}
              onClick={() => handleCopyImage('qr', qrDataUrl)}
            >
              {copiedId === 'qr' ? <Check size={13} /> : <Copy size={13} />}
              {copiedId === 'qr' ? 'Copied QR!' : 'Copy QR Image'}
            </button>
            <a href={qrDataUrl} download="drive-preview-qr.png" className="btn btn-sm">
              <Download size={13} />
              Download QR
            </a>
          </div>
        </div>
      )}

      {copyError && (
        <div className="alert warning" role="alert">
          {copyError}
        </div>
      )}

      {metaFields.length > 0 && (
        <div
          className="structured-meta-grid"
          aria-label="Submission metadata copy blocks"
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 210px), 1fr))',
            gap: '6px',
          }}
        >
          {metaFields.map((field) => {
            const isCopied = copiedId === `meta-${field.key}`;
            return (
              <div
                key={field.key}
                className="structured-paragraph-card"
                style={{ padding: '7px 10px', alignItems: 'center' }}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div
                    style={{
                      fontSize: '10px',
                      fontWeight: 700,
                      textTransform: 'uppercase',
                      letterSpacing: '0.03em',
                      color: 'var(--text-muted)',
                    }}
                  >
                    {field.label}
                  </div>
                  <div
                    style={{
                      fontSize: '12.5px',
                      fontWeight: 600,
                      color: 'var(--text)',
                      overflowWrap: 'anywhere',
                    }}
                  >
                    {field.value}
                  </div>
                </div>
                <button
                  type="button"
                  className={`btn btn-sm ${isCopied ? 'btn-primary' : ''}`}
                  style={{ flexShrink: 0, minHeight: '28px', padding: '2px 8px', fontSize: '11.5px' }}
                  aria-label={`Copy ${field.label}`}
                  onClick={() => handleCopyMetaField(field.key, field.value)}
                >
                  {isCopied ? <Check size={12} /> : <Copy size={12} />}
                  {isCopied ? 'Copied' : 'Copy'}
                </button>
              </div>
            );
          })}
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
