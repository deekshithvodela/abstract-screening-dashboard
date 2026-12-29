import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { StructuredParagraphBlock } from '../types/domain';

export interface PdfSelectableExtractionResult {
  blocks: StructuredParagraphBlock[];
  pageTexts: string[];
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

function groupTextItemsIntoLines(items: unknown[]): Array<{ y: number; text: string }> {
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
      for (const r of line.runs) {
        const clean = r.text.replace(/\s+/g, ' ');
        if (!clean.trim()) continue;
        if (joined.length === 0) {
          joined = clean.trimStart();
        } else {
          const gap = r.x - prevEndX;
          const needsSpace = gap > 2 && !joined.endsWith(' ') && !clean.startsWith(' ');
          joined += (needsSpace ? ' ' : '') + clean;
        }
        prevEndX = Math.max(prevEndX, r.x + Math.max(r.width, clean.length * 3.5));
      }
      return { y: line.y, text: joined.replace(/\s+/g, ' ').trim() };
    })
    .filter((l) => l.text.length > 0);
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
    let blockIdx = 0;

    for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
      const page = await pdfDoc.getPage(pageNum);
      try {
        const textContent = await page.getTextContent();
        const lines = groupTextItemsIntoLines(textContent.items);
        if (lines.length === 0) {
          pageTexts.push('');
          continue;
        }

        const gaps: number[] = [];
        for (let i = 1; i < lines.length; i++) {
          const d = lines[i - 1].y - lines[i].y;
          if (d > 2 && d < 60) gaps.push(d);
        }
        gaps.sort((a, b) => a - b);
        const medianGap = gaps.length > 0 ? gaps[Math.floor(gaps.length / 2)] : 14;
        const breakThreshold = Math.max(medianGap * 1.45, medianGap + 5);

        const pageParagraphs: string[] = [];
        let currentPara: string[] = [lines[0].text];
        for (let i = 1; i < lines.length; i++) {
          const verticalGap = lines[i - 1].y - lines[i].y;
          if (verticalGap > breakThreshold) {
            pageParagraphs.push(currentPara.join(' ').replace(/\s+/g, ' ').trim());
            currentPara = [lines[i].text];
          } else {
            currentPara.push(lines[i].text);
          }
        }
        if (currentPara.length > 0) {
          pageParagraphs.push(currentPara.join(' ').replace(/\s+/g, ' ').trim());
        }

        const filtered = pageParagraphs.filter(Boolean);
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
      hasTextLayer: blocks.length > 0,
      totalPages: pdfDoc.numPages,
    };
  } finally {
    await loadingTask.destroy().catch(() => undefined);
  }
}
