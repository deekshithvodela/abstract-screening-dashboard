import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { StructuredParagraphBlock } from '../types/domain';

export interface PdfSelectableExtractionResult {
  blocks: StructuredParagraphBlock[];
  pageTexts: string[];
  pageParagraphs: string[][];
  hasTextLayer: boolean;
  totalPages: number;
}

interface PositionedTextRun {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export async function loadPdfJsDocument(pdfBytes: Uint8Array) {
  const pdfjs = await import('pdfjs-dist');
  if (typeof window !== 'undefined' && pdfjs.GlobalWorkerOptions) {
    pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  }
  const loadingTask = pdfjs.getDocument({
    data: pdfBytes.slice(),
    useSystemFonts: true,
  });
  const pdfDoc = await loadingTask.promise;
  return { pdfjs, loadingTask, pdfDoc };
}

function groupTextItemsIntoLines(
  items: unknown[],
): Array<{ y: number; text: string; startX: number; endX: number }> {
  const runs: PositionedTextRun[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as { str?: unknown; transform?: unknown; width?: unknown; height?: unknown };
    const text = typeof rec.str === 'string' ? rec.str : '';
    if (!text.trim()) continue;
    const transform = Array.isArray(rec.transform) ? rec.transform : [1, 0, 0, 1, 0, 0];
    const x = Number(transform[4] ?? 0);
    const y = Number(transform[5] ?? 0);
    const width = Number(rec.width ?? 0);
    const height = Math.max(8, Math.abs(Number(rec.height ?? transform[3] ?? 11)));
    runs.push({ text, x, y, width, height });
  }

  if (runs.length === 0) return [];

  // Sort top-to-bottom (higher Y is higher on a PDF page), then left-to-right
  runs.sort((a, b) => {
    if (Math.abs(a.y - b.y) > 3.5) return b.y - a.y;
    return a.x - b.x;
  });

  const lines: Array<{ y: number; runs: PositionedTextRun[] }> = [];
  for (const run of runs) {
    const lastLine = lines[lines.length - 1];
    if (lastLine && Math.abs(lastLine.y - run.y) <= Math.max(3.5, run.height * 0.35)) {
      lastLine.runs.push(run);
    } else {
      lines.push({ y: run.y, runs: [run] });
    }
  }

  return lines
    .map((line) => {
      line.runs.sort((a, b) => a.x - b.x);
      let joined = '';
      let prevEndX = Number.NEGATIVE_INFINITY;
      let startX = line.runs[0]?.x ?? 0;
      for (const r of line.runs) {
        const clean = r.text.replace(/\s+/g, ' ');
        if (!clean.trim()) continue;
        if (joined.length === 0) {
          startX = r.x;
          joined = clean.trimStart();
        } else {
          const gap = r.x - prevEndX;
          const needsSpace = gap > 2 && !joined.endsWith(' ') && !clean.startsWith(' ');
          joined += (needsSpace ? ' ' : '') + clean;
        }
        prevEndX = Math.max(prevEndX, r.x + Math.max(r.width, clean.length * 3.5));
      }
      return {
        y: line.y,
        text: joined.replace(/\s+/g, ' ').trim(),
        startX,
        endX: prevEndX,
      };
    })
    .filter((l) => l.text.length > 0);
}

/**
 * Splits PDF page textContent items into well-separated paragraphs (detecting vertical
 * spacing gaps as well as short heading/bullet transitions).
 */
export function extractPageParagraphs(items: unknown[]): string[] {
  const lines = groupTextItemsIntoLines(items);
  if (lines.length === 0) return [];

  const gaps: number[] = [];
  const spans: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    spans.push(Math.max(1, lines[i].endX - lines[i].startX));
    if (i > 0) {
      const d = lines[i - 1].y - lines[i].y;
      if (d > 2 && d < 60) gaps.push(d);
    }
  }
  gaps.sort((a, b) => a - b);
  spans.sort((a, b) => a - b);
  const medianGap = gaps.length > 0 ? gaps[Math.floor(gaps.length / 2)] : 14;
  const maxSpan = spans.length > 0 ? spans[Math.floor(spans.length * 0.85)] : 420;
  const breakThreshold = Math.max(medianGap * 1.32, medianGap + 3.5);

  const paragraphs: string[] = [];
  let currentPara: string[] = [lines[0].text];

  for (let i = 1; i < lines.length; i++) {
    const prev = lines[i - 1];
    const curr = lines[i];
    const verticalGap = prev.y - curr.y;
    const prevShortLine = prev.endX - prev.startX < maxSpan * 0.68;
    const prevEndsBoundary = /[:.!?]$/.test(prev.text);
    const currLooksListOrHeading =
      /^(\d+[.)]|[•\-*]|\(?[a-z]\)|(?:abstract|introduction|background|methods?|methodology|results?|discussion|conclusion|references|objectives?|case|summary)\b)/i.test(
        curr.text,
      );

    if (
      verticalGap > breakThreshold ||
      (prevShortLine && prevEndsBoundary && verticalGap >= medianGap * 0.92) ||
      (currLooksListOrHeading && verticalGap >= medianGap * 0.95 && prevShortLine)
    ) {
      paragraphs.push(currentPara.join(' ').replace(/\s+/g, ' ').trim());
      currentPara = [curr.text];
    } else {
      currentPara.push(curr.text);
    }
  }

  if (currentPara.length > 0) {
    paragraphs.push(currentPara.join(' ').replace(/\s+/g, ' ').trim());
  }

  return paragraphs.filter(Boolean);
}

/**
 * Extracts selectable plain text & logical paragraph blocks from any PDF byte buffer
 * (native PDFs as well as Google-Drive-exported Office/Docs/Slides PDFs).
 */
export async function extractPdfTextBlocks(
  pdfBytes: Uint8Array,
): Promise<PdfSelectableExtractionResult> {
  const { loadingTask, pdfDoc } = await loadPdfJsDocument(pdfBytes);

  try {
    const blocks: StructuredParagraphBlock[] = [];
    const pageTexts: string[] = [];
    const pageParagraphs: string[][] = [];
    let blockIdx = 0;

    for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
      const page = await pdfDoc.getPage(pageNum);
      try {
        const textContent = await page.getTextContent();
        const filtered = extractPageParagraphs(textContent.items);
        pageParagraphs.push(filtered);
        pageTexts.push(filtered.join('\n\n'));
        for (const paraText of filtered) {
          blocks.push({
            type: 'paragraph',
            index: blockIdx++,
            text: paraText,
          });
        }
      } finally {
        page.cleanup();
      }
    }

    return {
      blocks,
      pageTexts,
      pageParagraphs,
      hasTextLayer: blocks.length > 0,
      totalPages: pdfDoc.numPages,
    };
  } finally {
    await loadingTask.destroy().catch(() => undefined);
  }
}
