import { useEffect, useRef, useState } from 'react';
import { Check, Copy, FileText, Layers } from 'lucide-react';
import type { StructuredContentBlock } from '../../types/domain';
import { copyPlainText } from '../../utils/clipboard';
import { extractPageParagraphs, loadPdfJsDocument } from '../../utils/pdfToSelectableDocument';

interface SelectablePdfViewerProps {
  pdfBytes: Uint8Array;
  title: string;
  preExtractedPageTexts?: string[];
  structuredBlocks?: StructuredContentBlock[] | null;
}

interface RenderedPageMeta {
  pageNumber: number;
  baseWidth: number;
  baseHeight: number;
  paragraphs: string[];
  plainText: string;
}

export function SelectablePdfViewer({
  pdfBytes,
  title,
  preExtractedPageTexts,
  structuredBlocks,
}: SelectablePdfViewerProps) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pages, setPages] = useState<RenderedPageMeta[]>([]);
  const [hasTextLayer, setHasTextLayer] = useState(true);
  const [plainTextMode, setPlainTextMode] = useState(false);
  const [copiedPage, setCopiedPage] = useState<number | null>(null);

  const pageWrapRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const pageCanvasRefs = useRef<Map<number, HTMLCanvasElement>>(new Map());
  const pageTextLayerRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const baseDimsRef = useRef<Map<number, { width: number; height: number }>>(new Map());

  useEffect(() => {
    let cancelled = false;
    let loadingTask: { destroy: () => Promise<void> } | null = null;
    let resizeObserver: ResizeObserver | null = null;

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
        const textContentByPage = new Map<number, Awaited<ReturnType<Awaited<ReturnType<typeof pdfDoc.getPage>>['getTextContent']>>>();
        let foundAnyText = false;

        for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
          const page = await pdfDoc.getPage(pageNum);
          try {
            const baseViewport = page.getViewport({ scale: 1 });
            const textContent = await page.getTextContent();
            textContentByPage.set(pageNum, textContent);
            const preText = preExtractedPageTexts?.[pageNum - 1];
            const paragraphs = preText
              ? preText.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean)
              : extractPageParagraphs(textContent.items);
            if (paragraphs.length > 0) foundAnyText = true;
            const plainText = paragraphs.join('\n\n');

            baseDimsRef.current.set(pageNum, {
              width: baseViewport.width,
              height: baseViewport.height,
            });
            metaList.push({
              pageNumber: pageNum,
              baseWidth: Math.round(baseViewport.width),
              baseHeight: Math.round(baseViewport.height),
              paragraphs,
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

        const syncScaleFactorForPage = (pageNum: number) => {
          const wrap = pageWrapRefs.current.get(pageNum);
          const textDiv = pageTextLayerRefs.current.get(pageNum);
          const dims = baseDimsRef.current.get(pageNum);
          if (!wrap || !textDiv || !dims || dims.width <= 0) return;
          const wrapWidth = wrap.clientWidth;
          if (wrapWidth > 0) {
            const scaleFactor = wrapWidth / dims.width;
            textDiv.style.setProperty('--total-scale-factor', String(scaleFactor));
          }
        };

        if (typeof ResizeObserver !== 'undefined') {
          resizeObserver = new ResizeObserver(() => {
            for (const p of metaList) {
              syncScaleFactorForPage(p.pageNumber);
            }
          });
        }

        // Paint high-DPI canvases & PDF.js v5 DOM TextLayers aligned pixel-for-pixel
        requestAnimationFrame(async () => {
          if (cancelled) return;
          for (const pMeta of metaList) {
            if (cancelled) break;
            const pageNum = pMeta.pageNumber;
            const wrap = pageWrapRefs.current.get(pageNum);
            const canvas = pageCanvasRefs.current.get(pageNum);
            const textDiv = pageTextLayerRefs.current.get(pageNum);
            if (!wrap || !canvas || !textDiv) continue;
            if (resizeObserver) resizeObserver.observe(wrap);

            const ctx = canvas.getContext('2d');
            if (!ctx) continue;

            const page = await pdfDoc.getPage(pageNum);
            try {
              const baseViewport = page.getViewport({ scale: 1 });
              const wrapWidth = wrap.clientWidth > 0 ? wrap.clientWidth : 880;
              const cssScale = wrapWidth / Math.max(baseViewport.width, 1);
              const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1;
              const renderViewport = page.getViewport({ scale: Math.max(1.25, cssScale) * dpr });

              canvas.width = Math.round(renderViewport.width);
              canvas.height = Math.round(renderViewport.height);
              ctx.fillStyle = '#ffffff';
              ctx.fillRect(0, 0, canvas.width, canvas.height);

              await page.render({ canvasContext: ctx, viewport: renderViewport, canvas }).promise;

              if (cancelled) break;
              textDiv.innerHTML = '';
              textDiv.style.setProperty('--scale-round-x', '1px');
              textDiv.style.setProperty('--scale-round-y', '1px');
              textDiv.style.setProperty('--total-scale-factor', String(cssScale));
              const layoutViewport = page.getViewport({ scale: cssScale });
              const textContent =
                textContentByPage.get(pageNum) ?? (await page.getTextContent());
              const textLayer = new pdfjs.TextLayer({
                textContentSource: textContent,
                container: textDiv,
                viewport: layoutViewport,
              });
              await textLayer.render();
              syncScaleFactorForPage(pageNum);
            } catch {
              // Keep rendered canvas backdrop if an exotic glyph fails TextLayer placement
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
              preExtractedPageTexts.map((txt, idx) => {
                const paras = txt.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
                return {
                  pageNumber: idx + 1,
                  baseWidth: 850,
                  baseHeight: 1100,
                  paragraphs: paras,
                  plainText: paras.join('\n\n'),
                };
              }),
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
      resizeObserver?.disconnect();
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

  const structuredParagraphBlocks = (structuredBlocks ?? []).filter(
    (b) => b.type === 'paragraph' || b.type === 'list',
  );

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
          <div
            className="plasma-subtabs plasma-subtabs-discoverable"
            role="group"
            aria-label="Document Text Display Mode"
          >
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

      {plainTextMode && structuredParagraphBlocks.length > 0 ? (
        <div className="selectable-pdf-page-card">
          <div className="selectable-pdf-page-header">
            <span>Full Structured Plain Text ({structuredParagraphBlocks.length} blocks)</span>
            <button
              type="button"
              className={`btn btn-sm ${copiedPage === 0 ? 'btn-primary' : ''}`}
              style={{ minHeight: '28px', padding: '2px 8px', fontSize: '11.5px' }}
              onClick={() =>
                handleCopyPageText(
                  0,
                  structuredParagraphBlocks
                    .map((b) =>
                      b.type === 'paragraph'
                        ? b.text
                        : b.items
                            .map((item, idx) =>
                              b.listType === 'ordered' ? `${idx + 1}. ${item.text}` : `• ${item.text}`,
                            )
                            .join('\n'),
                    )
                    .join('\n\n'),
                )
              }
            >
              {copiedPage === 0 ? <Check size={12} /> : <Copy size={12} />}
              {copiedPage === 0 ? 'Copied!' : 'Copy All Plain Text'}
            </button>
          </div>
          <div className="selectable-pdf-plain-body">
            {structuredParagraphBlocks.map((b) => {
              if (b.type === 'paragraph') {
                return (
                  <p key={`sb-p-${b.index}`} className="selectable-pdf-plain-para">
                    {b.text}
                  </p>
                );
              }
              const ListTag = b.listType === 'ordered' ? 'ol' : 'ul';
              return (
                <ListTag key={`sb-l-${b.index}`} className="selectable-pdf-plain-list">
                  {b.items.map((item, idx) => (
                    <li key={idx}>{item.text}</li>
                  ))}
                </ListTag>
              );
            })}
          </div>
        </div>
      ) : (
        pages.map((p) => (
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
                {p.paragraphs.length > 0 ? (
                  p.paragraphs.map((para, idx) => (
                    <p key={idx} className="selectable-pdf-plain-para">
                      {para}
                    </p>
                  ))
                ) : (
                  <p className="selectable-pdf-plain-para">No text content on this page.</p>
                )}
              </div>
            ) : (
              <div
                ref={(el) => {
                  if (el) pageWrapRefs.current.set(p.pageNumber, el);
                  else pageWrapRefs.current.delete(p.pageNumber);
                }}
                className="selectable-pdf-canvas-wrap"
                style={{ aspectRatio: `${p.baseWidth} / ${p.baseHeight}` }}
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
        ))
      )}
    </div>
  );
}
