import { useEffect, useRef, useState } from 'react';
import { Check, Copy, FileText, Layers } from 'lucide-react';
import { copyPlainText } from '../../utils/clipboard';
import { loadPdfJsDocument } from '../../utils/pdfToSelectableDocument';

interface SelectablePdfViewerProps {
  pdfBytes: Uint8Array;
  title: string;
  preExtractedPageTexts?: string[];
}

interface RenderedPageMeta {
  pageNumber: number;
  width: number;
  height: number;
  plainText: string;
}

export function SelectablePdfViewer({
  pdfBytes,
  title,
  preExtractedPageTexts,
}: SelectablePdfViewerProps) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pages, setPages] = useState<RenderedPageMeta[]>([]);
  const [hasTextLayer, setHasTextLayer] = useState(true);
  const [plainTextMode, setPlainTextMode] = useState(false);
  const [copiedPage, setCopiedPage] = useState<number | null>(null);

  const pageCanvasRefs = useRef<Map<number, HTMLCanvasElement>>(new Map());
  const pageTextLayerRefs = useRef<Map<number, HTMLDivElement>>(new Map());

  useEffect(() => {
    let cancelled = false;
    let loadingTask: { destroy: () => Promise<void> } | null = null;

    setLoading(true);
    setError(null);
    setPages([]);

    (async () => {
      try {
        const loaded = await loadPdfJsDocument(pdfBytes);
        loadingTask = loaded.loadingTask;
        if (cancelled) return;

        const { pdfjs, pdfDoc } = loaded;
        const metaList: RenderedPageMeta[] = [];
        let foundAnyText = false;

        for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
          const page = await pdfDoc.getPage(pageNum);
          try {
            const baseViewport = page.getViewport({ scale: 1 });
            const scale = Math.min(2.0, Math.max(1.25, 1000 / Math.max(baseViewport.width, 1)));
            const viewport = page.getViewport({ scale });
            const textContent = await page.getTextContent();
            const strings = textContent.items
              .map((item) =>
                item && typeof item === 'object' && 'str' in item ? String(item.str ?? '') : '',
              )
              .filter((s) => s.trim().length > 0);
            if (strings.length > 0) foundAnyText = true;
            const plainText =
              preExtractedPageTexts?.[pageNum - 1] ?? strings.join(' ').replace(/\s+/g, ' ').trim();

            metaList.push({
              pageNumber: pageNum,
              width: Math.round(viewport.width),
              height: Math.round(viewport.height),
              plainText,
            });
          } finally {
            page.cleanup();
          }
        }

        if (cancelled) return;
        setHasTextLayer(foundAnyText);
        setPages(metaList);
        setLoading(false);

        // Paint canvases & PDF.js native DOM TextLayers after page containers mount
        requestAnimationFrame(async () => {
          if (cancelled) return;
          for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
            if (cancelled) break;
            const canvas = pageCanvasRefs.current.get(pageNum);
            const textDiv = pageTextLayerRefs.current.get(pageNum);
            if (!canvas || !textDiv) continue;

            const ctx = canvas.getContext('2d');
            if (!ctx) continue;

            const page = await pdfDoc.getPage(pageNum);
            try {
              const baseViewport = page.getViewport({ scale: 1 });
              const scale = Math.min(2.0, Math.max(1.25, 1000 / Math.max(baseViewport.width, 1)));
              const viewport = page.getViewport({ scale });

              canvas.width = Math.round(viewport.width);
              canvas.height = Math.round(viewport.height);
              ctx.fillStyle = '#ffffff';
              ctx.fillRect(0, 0, canvas.width, canvas.height);

              await page.render({ canvasContext: ctx, viewport, canvas }).promise;

              if (cancelled) break;
              textDiv.innerHTML = '';
              textDiv.style.setProperty('--scale-factor', String(viewport.scale));
              if (typeof pdfjs.setLayerDimensions === 'function') {
                pdfjs.setLayerDimensions(textDiv, viewport);
              }
              const textContent = await page.getTextContent();
              const textLayer = new pdfjs.TextLayer({
                textContentSource: textContent,
                container: textDiv,
                viewport,
              });
              await textLayer.render();
            } catch {
              // Keep canvas backdrop even if partial text layer fails on an unusual glyph
            } finally {
              page.cleanup();
            }
          }
        });
      } catch (err) {
        if (!cancelled) {
          if (preExtractedPageTexts && preExtractedPageTexts.length > 0) {
            setHasTextLayer(true);
            setPages(
              preExtractedPageTexts.map((txt, idx) => ({
                pageNumber: idx + 1,
                width: 850,
                height: 1100,
                plainText: txt,
              })),
            );
            setPlainTextMode(true);
            setLoading(false);
          } else {
            setError(err instanceof Error ? err.message : 'Unable to render selectable document');
            setLoading(false);
          }
        }
      }
    })();

    return () => {
      cancelled = true;
      if (loadingTask) {
        void loadingTask.destroy().catch(() => undefined);
      }
    };
  }, [pdfBytes, preExtractedPageTexts]);

  const handleCopyPageText = async (pageNum: number, text: string) => {
    if (!text) return;
    await copyPlainText(text);
    setCopiedPage(pageNum);
    window.setTimeout(() => {
      setCopiedPage((prev) => (prev === pageNum ? null : prev));
    }, 1800);
  };

  if (loading) {
    return (
      <div className="preview-frame-loading" role="status" aria-live="polite">
        <div className="spinner" aria-hidden="true" />
        <span>Loading selectable document text…</span>
      </div>
    );
  }

  if (error) {
    return (
      <div className="alert warning" role="alert">
        {error}
      </div>
    );
  }

  return (
    <div
      className="selectable-pdf-viewer"
      data-testid="selectable-pdf-viewer"
      aria-label={`${title} selectable document pages`}
    >
      <div className="selectable-pdf-topbar">
        <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
          {hasTextLayer
            ? `Selectable Text Active • ${pages.length} page${pages.length === 1 ? '' : 's'} (highlight text to copy)`
            : 'Scanned PDF (no embedded text layer detected)'}
        </span>
        {hasTextLayer && (
          <div className="plasma-subtabs" role="group" aria-label="Document Text Display Mode">
            <button
              type="button"
              className={`plasma-subtab ${!plainTextMode ? 'active' : ''}`}
              aria-pressed={!plainTextMode}
              onClick={() => setPlainTextMode(false)}
            >
              <Layers size={12} aria-hidden="true" style={{ marginRight: '4px', verticalAlign: '-1px' }} />
              Document Layout
            </button>
            <button
              type="button"
              className={`plasma-subtab ${plainTextMode ? 'active' : ''}`}
              aria-pressed={plainTextMode}
              onClick={() => setPlainTextMode(true)}
            >
              <FileText size={12} aria-hidden="true" style={{ marginRight: '4px', verticalAlign: '-1px' }} />
              Plain Text
            </button>
          </div>
        )}
      </div>

      {pages.map((p) => (
        <div key={p.pageNumber} className="selectable-pdf-page-card">
          <div className="selectable-pdf-page-header">
            <span>
              Page {p.pageNumber} of {pages.length}
            </span>
            {p.plainText && (
              <button
                type="button"
                className={`btn btn-sm ${copiedPage === p.pageNumber ? 'btn-primary' : ''}`}
                style={{ minHeight: '28px', padding: '2px 8px', fontSize: '11.5px' }}
                onClick={() => handleCopyPageText(p.pageNumber, p.plainText)}
              >
                {copiedPage === p.pageNumber ? <Check size={12} /> : <Copy size={12} />}
                {copiedPage === p.pageNumber ? 'Copied!' : 'Copy Page Text'}
              </button>
            )}
          </div>

          {plainTextMode ? (
            <div className="selectable-pdf-plain-body">
              {p.plainText || 'No text content on this page.'}
            </div>
          ) : (
            <div
              className="selectable-pdf-canvas-wrap"
              style={{ aspectRatio: `${p.width} / ${p.height}` }}
            >
              <canvas
                ref={(el) => {
                  if (el) pageCanvasRefs.current.set(p.pageNumber, el);
                  else pageCanvasRefs.current.delete(p.pageNumber);
                }}
              />
              <div
                className="textLayer pdf-text-layer"
                ref={(el) => {
                  if (el) pageTextLayerRefs.current.set(p.pageNumber, el);
                  else pageTextLayerRefs.current.delete(p.pageNumber);
                }}
              />
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
