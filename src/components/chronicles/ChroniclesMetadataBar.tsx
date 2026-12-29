import { ReactNode, useEffect, useMemo, useState } from 'react';
import { Check, Copy, Download, ExternalLink, QrCode } from 'lucide-react';
import {
  copyImageToClipboard,
  copyPlainText,
  copyPngBlobToClipboard,
  dataUrlToBlob,
} from '../../utils/clipboard';
import { buildDrivePreviewUrl } from '../../utils/driveUrl';
import type { StructuredSubmissionMeta } from '../screening/StructuredCopyReader';

interface ChroniclesMetadataBarProps {
  submissionMeta?: StructuredSubmissionMeta | null;
  driveFileId: string | null;
  previewUrl: string | null;
  hideExternalLinks?: boolean;
  statusLabel?: string;
  extraActions?: ReactNode;
}

export function ChroniclesMetadataBar({
  submissionMeta,
  driveFileId,
  previewUrl,
  hideExternalLinks = false,
  statusLabel,
  extraActions,
}: ChroniclesMetadataBarProps) {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [qrPngBlob, setQrPngBlob] = useState<Blob | null>(null);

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
      setQrPngBlob(null);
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
        if (!active) return;
        setQrDataUrl(url);
        setQrPngBlob(dataUrlToBlob(url));
      })
      .catch(() => {
        if (!active) return;
        setQrDataUrl(null);
        setQrPngBlob(null);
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

  const metaFields = useMemo(() => {
    if (!submissionMeta) return [];
    const fields: Array<{ key: string; label: string; value: string }> = [];
    if (submissionMeta.title?.trim()) {
      fields.push({ key: 'title', label: 'Abstract Title', value: submissionMeta.title.trim() });
    }
    if (submissionMeta.authorsText?.trim()) {
      fields.push({ key: 'authors', label: 'Author Name(s)', value: submissionMeta.authorsText.trim() });
    }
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

  const handleCopyQr = async () => {
    if (!qrDataUrl) return;
    try {
      if (qrPngBlob) {
        await copyPngBlobToClipboard(qrPngBlob, qrDataUrl);
      } else {
        await copyImageToClipboard(qrDataUrl);
      }
      markCopied('qr');
    } catch (err) {
      setCopyError(
        err instanceof Error
          ? err.message
          : 'Browser blocked image clipboard write; please use Download QR.',
      );
    }
  };

  const hasDetails = metaFields.length > 0 || Boolean(extraActions) || Boolean(originalPreviewHref);
  if (!hasDetails && !(originalPreviewHref && qrDataUrl)) {
    return null;
  }

  return (
    <div className="chronicles-meta-sheet">
      {originalPreviewHref && qrDataUrl && (
        <div className="chronicles-qr-strip" role="region" aria-label="Drive Preview QR Code">
          <div className="chronicles-qr-left">
            <img
              src={qrDataUrl}
              alt="Drive Preview QR Code"
              width={64}
              height={64}
              className="chronicles-qr-img"
            />
            <div style={{ minWidth: 0 }}>
              <div className="chronicles-qr-title">
                <QrCode size={13} color="var(--primary)" aria-hidden="true" />
                <span>Drive Preview Link QR Code</span>
              </div>
              <div className="chronicles-qr-url">{originalPreviewHref}</div>
            </div>
          </div>

          <div className="chronicles-qr-actions">
            <button
              type="button"
              className={`btn btn-sm btn-ghost-compact ${copiedId === 'qr' ? 'btn-primary' : ''}`}
              onClick={handleCopyQr}
            >
              {copiedId === 'qr' ? <Check size={13} /> : <Copy size={13} />}
              <span>{copiedId === 'qr' ? 'Copied' : 'Copy QR Image'}</span>
            </button>
            <a href={qrDataUrl} download="drive-preview-qr.png" className="btn btn-sm btn-ghost-compact">
              <Download size={13} />
              <span>Download QR</span>
            </a>
          </div>
        </div>
      )}

      {copyError && (
        <div className="alert warning" role="alert" style={{ margin: '8px 12px 0' }}>
          {copyError}
        </div>
      )}

      <div className="chronicles-details-rows">
        {(statusLabel || metaFields.length > 0 || extraActions || originalPreviewHref) && (
          <div className="chronicles-meta-head">
            <span className="chronicles-meta-head-label">
              {statusLabel ?? 'Candidate Details & Quick Copy'}
            </span>
            <div className="chronicles-meta-head-actions">
              {metaFields.length > 0 && (
                <button
                  type="button"
                  className="btn btn-sm btn-ghost-compact"
                  onClick={handleCopyAllMetadata}
                >
                  {copiedId === 'meta-all' ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copiedId === 'meta-all' ? 'Copied!' : 'Copy All Metadata'}</span>
                </button>
              )}
              {extraActions}
              {originalPreviewHref && (
                <a
                  href={originalPreviewHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn btn-sm btn-ghost-compact"
                >
                  <ExternalLink size={12} />
                  <span>Open Original Preview</span>
                </a>
              )}
            </div>
          </div>
        )}

        {metaFields.length > 0 && (
          <div className="structured-meta-grid" aria-label="Submission metadata copy blocks">
            {metaFields.map((field) => {
              const isCopied = copiedId === `meta-${field.key}`;
              return (
                <div key={field.key} className="chronicles-kv-row">
                  <div className="chronicles-kv-body">
                    <div className="chronicles-kv-label">{field.label}</div>
                    <div className="chronicles-kv-value">{field.value}</div>
                  </div>
                  <button
                    type="button"
                    className={`btn btn-sm btn-ghost-compact btn-icon-copy ${isCopied ? 'btn-primary' : ''}`}
                    aria-label={`Copy ${field.label}`}
                    title={`Copy ${field.label}`}
                    onClick={() => handleCopyMetaField(field.key, field.value)}
                  >
                    {isCopied ? <Check size={13} /> : <Copy size={13} />}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
