import { ReactNode, useEffect, useMemo, useState } from 'react';
import { Check, Copy, Download, ExternalLink, QrCode } from 'lucide-react';
import { copyImageToClipboard, copyPlainText } from '../../utils/clipboard';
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

  const handleCopyQr = async () => {
    if (!qrDataUrl) return;
    try {
      await copyImageToClipboard(qrDataUrl);
      markCopied('qr');
    } catch (err) {
      setCopyError(
        err instanceof Error
          ? err.message
          : 'Browser blocked image clipboard write; please use Download QR.',
      );
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', minWidth: 0 }}>
      {(statusLabel || metaFields.length > 0 || extraActions || originalPreviewHref) && (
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
            {statusLabel ?? 'Submission Details & Quick Copy'}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
            {metaFields.length > 0 && (
              <button type="button" className="btn btn-sm" onClick={handleCopyAllMetadata}>
                {copiedId === 'meta-all' ? <Check size={13} /> : <Copy size={13} />}
                {copiedId === 'meta-all' ? 'Metadata Copied!' : 'Copy All Metadata'}
              </button>
            )}
            {extraActions}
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
      )}

      {originalPreviewHref && qrDataUrl && (
        <div className="qr-preview-card" role="region" aria-label="Drive Preview QR Code">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '12px',
              minWidth: 0,
              flex: '1 1 220px',
            }}
          >
            <img
              src={qrDataUrl}
              alt="Drive Preview QR Code"
              width={76}
              height={76}
              style={{
                width: '76px',
                height: '76px',
                border: '1px solid var(--border)',
                borderRadius: '6px',
                display: 'block',
                flexShrink: 0,
              }}
            />
            <div style={{ minWidth: 0 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  fontSize: '12.5px',
                  fontWeight: 700,
                }}
              >
                <QrCode size={14} color="var(--primary)" />
                Drive Preview Link QR Code
              </div>
              <div
                style={{
                  fontSize: '11px',
                  color: 'var(--text-muted)',
                  marginTop: '2px',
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
              onClick={handleCopyQr}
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
    </div>
  );
}
