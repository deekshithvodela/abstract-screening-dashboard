import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

export interface RenderedPosterImage {
  pageNumber: number;
  totalPages: number;
  width: number;
  height: number;
  filename: string;
  pngBlob: Blob;
  objectUrl: string;
}

const TARGET_LONG_EDGE_PX = 2200;
const MIN_PDF_RENDER_SCALE = 2.0;
const MAX_PDF_RENDER_SCALE = 3.5;
const MAX_CANVAS_EDGE_PX = 2600;
const MAX_CANVAS_AREA_PX = 4_200_000;

function sanitizeBaseFilename(name: string): string {
  const stripped = name.replace(/\.[a-z0-9]{1,8}$/i, '').trim();
  const cleaned = stripped.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned || 'submission';
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Failed encoding high-resolution PNG image'));
    }, 'image/png');
  });
}

/**
 * Detects sparse light/white ink rendered over a transparent PDF backdrop (common when authors
 * write or paste in Dark Mode) and remaps those pixels into high-contrast dark slate ink before
 * compositing onto white paper. Leaves normal documents and full-bleed dark posters untouched.
 */
export function remapInvisibleLightInk(data: Uint8ClampedArray): {
  remapped: boolean;
  nonTransparentCount: number;
  visibleInkCount: number;
} {
  const totalPixels = Math.floor(data.length / 4);
  if (totalPixels === 0) {
    return { remapped: false, nonTransparentCount: 0, visibleInkCount: 0 };
  }

  let nonTransparentCount = 0;
  let pureWhiteCount = 0;
  let visibleInkCount = 0;
  let brightInkCount = 0;
  let darkInkCount = 0;
  let faintNeutralInkCount = 0;

  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3];
    if (a <= 20) continue;
    nonTransparentCount++;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);

    if (r >= 248 && g >= 248 && b >= 248) {
      pureWhiteCount++;
    } else {
      visibleInkCount++;
      if (lum > 185) {
        brightInkCount++;
        if (lum <= 245 && chroma <= 36) {
          faintNeutralInkCount++;
        }
      } else {
        if (lum >= 160 && chroma <= 36) {
          faintNeutralInkCount++;
        }
        if (lum <= 155) {
          darkInkCount++;
        }
      }
    }
  }

  const coverage = nonTransparentCount / totalPixels;
  const totalBrightPixels = brightInkCount + pureWhiteCount;
  const isSparseTransparentLightInk =
    nonTransparentCount > 0 &&
    coverage < 0.35 &&
    totalBrightPixels >= 20 &&
    darkInkCount < nonTransparentCount * 0.12;

  if (isSparseTransparentLightInk) {
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] <= 20) continue;
      const lum = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
      if (lum > 185) {
        data[i] = 28;
        data[i + 1] = 46;
        data[i + 2] = 56;
      }
    }
    return {
      remapped: true,
      nonTransparentCount,
      visibleInkCount: Math.max(visibleInkCount, totalBrightPixels),
    };
  }

  const isOpaqueWhitePaperWithFaintInk =
    nonTransparentCount >= totalPixels * 0.75 &&
    pureWhiteCount >= nonTransparentCount * 0.7 &&
    darkInkCount <= totalPixels * 0.006 &&
    faintNeutralInkCount >= 20;

  if (isOpaqueWhitePaperWithFaintInk) {
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] <= 20) continue;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      if (r >= 248 && g >= 248 && b >= 248) continue;
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const chroma = Math.max(r, g, b) - Math.min(r, g, b);
      if (lum >= 160 && lum <= 245 && chroma <= 36) {
        data[i] = 28;
        data[i + 1] = 46;
        data[i + 2] = 56;
      }
    }
    return {
      remapped: true,
      nonTransparentCount,
      visibleInkCount,
    };
  }

  return { remapped: false, nonTransparentCount, visibleInkCount };
}

function computeSafePdfScale(baseWidth: number, baseHeight: number): number {
  const maxBaseEdge = Math.max(baseWidth, baseHeight, 1);
  const desiredScale = Math.max(
    MIN_PDF_RENDER_SCALE,
    Math.min(MAX_PDF_RENDER_SCALE, TARGET_LONG_EDGE_PX / maxBaseEdge),
  );
  const edgeCapScale = MAX_CANVAS_EDGE_PX / maxBaseEdge;
  const areaCapScale = Math.sqrt(MAX_CANVAS_AREA_PX / Math.max(1, baseWidth * baseHeight));
  return Math.max(1, Math.min(desiredScale, edgeCapScale, areaCapScale));
}

function drawWrappedTextFallback(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  lines: string[],
): void {
  const padX = Math.round(width * 0.07);
  const maxWidth = width - padX * 2;
  const fontSize = Math.max(16, Math.round(width / 54));
  const lineHeight = Math.round(fontSize * 1.45);
  ctx.fillStyle = '#1c2e38';
  ctx.font = `${fontSize}px sans-serif`;

  let y = Math.round(height * 0.08);
  for (const para of lines) {
    const words = para.split(/\s+/);
    let current = '';
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (ctx.measureText(candidate).width > maxWidth && current) {
        ctx.fillText(current, padX, y);
        y += lineHeight;
        current = word;
        if (y > height - padX) return;
      } else {
        current = candidate;
      }
    }
    if (current && y <= height - padX) {
      ctx.fillText(current, padX, y);
      y += Math.round(lineHeight * 1.3);
    }
  }
}

/**
 * Renders every page of a PDF buffer into crisp high-resolution PNG Blobs using PDF.js.
 * Automatically fixes white-on-transparent Dark-Mode text and mobile canvas area limits.
 */
export async function renderPdfBytesToHighResImages(
  pdfBytes: Uint8Array,
  originalFilename: string,
): Promise<RenderedPosterImage[]> {
  const pdfjs = await import('pdfjs-dist');
  if (typeof window !== 'undefined' && pdfjs.GlobalWorkerOptions) {
    pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  }

  const baseName = sanitizeBaseFilename(originalFilename);
  const loadingTask = pdfjs.getDocument({
    data: pdfBytes.slice(),
    useSystemFonts: true,
  });
  const pdfDoc = await loadingTask.promise;
  let pathFallbackDoc: Awaited<typeof loadingTask.promise> | null = null;
  let pathFallbackTask: ReturnType<typeof pdfjs.getDocument> | null = null;

  try {
    const totalPages = pdfDoc.numPages;
    const pages: RenderedPosterImage[] = [];

    for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
      const page = await pdfDoc.getPage(pageNum);
      try {
        const baseViewport = page.getViewport({ scale: 1 });
        const safeScale = computeSafePdfScale(baseViewport.width, baseViewport.height);
        const viewport = page.getViewport({ scale: safeScale });

        const canvasWidth = Math.max(1, Math.round(viewport.width));
        const canvasHeight = Math.max(1, Math.round(viewport.height));

        // 1. Render first onto unfilled transparent canvas to detect invisible white-ink pages
        const renderCanvas = document.createElement('canvas');
        renderCanvas.width = canvasWidth;
        renderCanvas.height = canvasHeight;
        const renderCtx = renderCanvas.getContext('2d', { willReadFrequently: true });
        if (!renderCtx) {
          throw new Error('Canvas 2D context is unavailable in this browser');
        }

        await page.render({
          canvas: renderCanvas,
          canvasContext: renderCtx,
          viewport,
        }).promise;

        let imgData = renderCtx.getImageData(0, 0, canvasWidth, canvasHeight);
        let audit = remapInvisibleLightInk(imgData.data);
        if (audit.remapped) {
          renderCtx.putImageData(imgData, 0, 0);
        }

        // 2. If page rendered visually empty (transparent or white-on-white), retry with glyph paths / text fallback
        let fallbackTextLines: string[] | null = null;
        if (!audit.remapped && audit.visibleInkCount < 10) {
          const textContent = await page.getTextContent().catch(() => null);
          const rawStrs = (textContent?.items ?? [])
            .map((it) => ('str' in it ? String(it.str ?? '') : ''))
            .map((s) => s.trim())
            .filter(Boolean);

          if (rawStrs.length > 0) {
            if (!pathFallbackTask) {
              pathFallbackTask = pdfjs.getDocument({
                data: pdfBytes.slice(),
                disableFontFace: true,
                useSystemFonts: false,
              });
              pathFallbackDoc = await pathFallbackTask.promise.catch(() => null);
            }
            if (pathFallbackDoc) {
              const fbPage = await pathFallbackDoc.getPage(pageNum).catch(() => null);
              if (fbPage) {
                try {
                  renderCtx.clearRect(0, 0, canvasWidth, canvasHeight);
                  await fbPage.render({
                    canvas: renderCanvas,
                    canvasContext: renderCtx,
                    viewport,
                  }).promise;
                  imgData = renderCtx.getImageData(0, 0, canvasWidth, canvasHeight);
                  audit = remapInvisibleLightInk(imgData.data);
                  if (audit.remapped) {
                    renderCtx.putImageData(imgData, 0, 0);
                  }
                } finally {
                  fbPage.cleanup();
                }
              }
            }
            if (!audit.remapped && audit.visibleInkCount < 10) {
              fallbackTextLines = [rawStrs.join(' ')];
            }
          }
        }

        // 3. Composite onto solid white paper so PNG always matches crisp paper contrast
        const paperCanvas = document.createElement('canvas');
        paperCanvas.width = canvasWidth;
        paperCanvas.height = canvasHeight;
        const paperCtx = paperCanvas.getContext('2d');
        if (!paperCtx) {
          throw new Error('Canvas 2D context is unavailable in this browser');
        }
        paperCtx.fillStyle = '#ffffff';
        paperCtx.fillRect(0, 0, canvasWidth, canvasHeight);
        if (fallbackTextLines) {
          drawWrappedTextFallback(paperCtx, canvasWidth, canvasHeight, fallbackTextLines);
        } else {
          paperCtx.drawImage(renderCanvas, 0, 0);
        }

        const pngBlob = await canvasToPngBlob(paperCanvas);
        const objectUrl = URL.createObjectURL(pngBlob);
        pages.push({
          pageNumber: pageNum,
          totalPages,
          width: canvasWidth,
          height: canvasHeight,
          filename: totalPages > 1 ? `${baseName}_page_${pageNum}.png` : `${baseName}.png`,
          pngBlob,
          objectUrl,
        });
      } finally {
        page.cleanup();
      }
    }

    return pages;
  } finally {
    await loadingTask.destroy().catch(() => undefined);
    if (pathFallbackTask) {
      await pathFallbackTask.destroy().catch(() => undefined);
    }
  }
}

/**
 * Normalizes direct image uploads (.png/.jpg/.webp) to lossless same-origin PNG Blobs
 * for instant high-res display & clipboard copy-paste.
 */
export async function imageBytesToHighResPng(
  bytes: Uint8Array,
  contentType: string,
  originalFilename: string,
): Promise<RenderedPosterImage> {
  const baseName = sanitizeBaseFilename(originalFilename);
  const rawBlob = new Blob([bytes.slice()], { type: contentType || 'image/png' });
  const rawUrl = URL.createObjectURL(rawBlob);

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed decoding submitted image file'));
      el.src = rawUrl;
    });

    const width = Math.max(1, img.naturalWidth);
    const height = Math.max(1, img.naturalHeight);
    let pngBlob: Blob = rawBlob;

    if (typeof document !== 'undefined') {
      const renderCanvas = document.createElement('canvas');
      renderCanvas.width = width;
      renderCanvas.height = height;
      const renderCtx = renderCanvas.getContext('2d', { willReadFrequently: true });
      const paperCanvas = document.createElement('canvas');
      paperCanvas.width = width;
      paperCanvas.height = height;
      const paperCtx = paperCanvas.getContext('2d');

      if (renderCtx && paperCtx) {
        renderCtx.drawImage(img, 0, 0);
        const imgData = renderCtx.getImageData(0, 0, width, height);
        const audit = remapInvisibleLightInk(imgData.data);
        if (audit.remapped) {
          renderCtx.putImageData(imgData, 0, 0);
        }
        paperCtx.fillStyle = '#ffffff';
        paperCtx.fillRect(0, 0, width, height);
        paperCtx.drawImage(renderCanvas, 0, 0);
        pngBlob = await canvasToPngBlob(paperCanvas);
      }
    }

    return {
      pageNumber: 1,
      totalPages: 1,
      width,
      height,
      filename: `${baseName}.png`,
      pngBlob,
      objectUrl: URL.createObjectURL(pngBlob),
    };
  } finally {
    URL.revokeObjectURL(rawUrl);
  }
}
