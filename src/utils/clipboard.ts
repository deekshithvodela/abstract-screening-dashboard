import { StructuredContentBlock, StructuredListBlock } from '../types/domain';

export async function copyPlainText(text: string): Promise<void> {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();
  const ok = document.execCommand('copy');
  document.body.removeChild(textarea);
  if (!ok) {
    throw new Error('Clipboard copy not permitted by browser');
  }
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildNestedListHtml(block: StructuredListBlock): string {
  const tag = block.listType === 'ordered' ? 'ol' : 'ul';
  const lines: string[] = [`<${tag}>`];
  let currentLevel = 0;

  for (const item of block.items) {
    const level = Math.max(0, Math.min(3, item.level ?? 0));
    while (currentLevel < level) {
      lines.push(`<${tag}>`);
      currentLevel++;
    }
    while (currentLevel > level) {
      lines.push(`</${tag}>`);
      currentLevel--;
    }
    lines.push(`<li>${escapeHtml(item.text).replace(/\n/g, '<br>')}</li>`);
  }

  while (currentLevel > 0) {
    lines.push(`</${tag}>`);
    currentLevel--;
  }
  lines.push(`</${tag}>`);
  return lines.join('');
}

export function buildListHtml(block: StructuredListBlock): string {
  return buildNestedListHtml(block);
}

export function buildListPlainText(block: StructuredListBlock): string {
  return block.items
    .map((item, idx) => {
      const indent = '  '.repeat(Math.max(0, Math.min(3, item.level ?? 0)));
      const marker = block.listType === 'ordered' ? `${idx + 1}.` : '-';
      return `${indent}${marker} ${item.text}`;
    })
    .join('\n');
}

export function buildAllContentClipboardPayload(blocks: StructuredContentBlock[]): {
  html: string;
  text: string;
} {
  const htmlParts: string[] = [];
  const textParts: string[] = [];

  for (const block of blocks) {
    if (block.type === 'paragraph') {
      htmlParts.push(`<p>${escapeHtml(block.text).replace(/\n/g, '<br>')}</p>`);
      textParts.push(block.text);
    } else if (block.type === 'list') {
      htmlParts.push(buildListHtml(block));
      textParts.push(buildListPlainText(block));
    }
  }

  return {
    html: htmlParts.join(''),
    text: textParts.join('\n\n'),
  };
}

/**
 * Copy both rich HTML (ul/ol/p for native Canva list & paragraph formatting) and plain text fallback.
 */
export async function copyRichContent(payload: { html: string; text: string }): Promise<void> {
  if (
    navigator.clipboard &&
    typeof ClipboardItem !== 'undefined' &&
    typeof navigator.clipboard.write === 'function' &&
    window.isSecureContext
  ) {
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/html': new Blob([payload.html], { type: 'text/html' }),
          'text/plain': new Blob([payload.text], { type: 'text/plain' }),
        }),
      ]);
      return;
    } catch {
      // Fall through to legacy selection copy or plain text fallback
    }
  }

  if (typeof document !== 'undefined' && document.createRange && window.getSelection) {
    const container = document.createElement('div');
    container.contentEditable = 'true';
    container.style.position = 'fixed';
    container.style.left = '-9999px';
    container.innerHTML = payload.html;
    document.body.appendChild(container);
    try {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(container);
      selection?.removeAllRanges();
      selection?.addRange(range);
      if (document.execCommand('copy')) {
        selection?.removeAllRanges();
        return;
      }
      selection?.removeAllRanges();
    } catch {
      // Fall through to plain text copy
    } finally {
      document.body.removeChild(container);
    }
  }

  await copyPlainText(payload.text);
}

export function dataUrlToBlob(dataUrl: string): Blob | null {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1 || !dataUrl.startsWith('data:')) return null;
  const header = dataUrl.slice(5, commaIdx);
  const payload = dataUrl.slice(commaIdx + 1);
  const mimePart = header.split(';')[0]?.trim() || 'application/octet-stream';
  const isBase64 = /;base64$/i.test(header) || header.toLowerCase().includes(';base64');

  try {
    if (isBase64) {
      const binary = atob(payload);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return new Blob([bytes], { type: mimePart });
    }
    return new Blob([decodeURIComponent(payload)], { type: mimePart });
  } catch {
    return null;
  }
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    if (typeof FileReader === 'undefined') {
      reject(new Error('FileReader unavailable'));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Unable to serialize image data URL'));
      }
    };
    reader.onerror = () => reject(new Error('Unable to read image data'));
    reader.readAsDataURL(blob);
  });
}

function tryRestoreDocumentFocus(): void {
  if (typeof window !== 'undefined' && typeof window.focus === 'function') {
    try {
      window.focus();
    } catch {
      // ignore window focus failures
    }
  }
}

function copyImageViaExecCommand(dataUrl: string): boolean {
  if (typeof document === 'undefined' || !document.createRange || !window.getSelection) {
    return false;
  }
  const container = document.createElement('div');
  container.contentEditable = 'true';
  container.style.position = 'fixed';
  container.style.left = '-9999px';
  container.style.top = '0';
  container.style.opacity = '0';
  const img = document.createElement('img');
  img.src = dataUrl;
  container.appendChild(img);
  document.body.appendChild(container);
  try {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNode(img);
    selection?.removeAllRanges();
    selection?.addRange(range);
    const ok = document.execCommand('copy');
    selection?.removeAllRanges();
    return ok;
  } catch {
    return false;
  } finally {
    document.body.removeChild(container);
  }
}

function formatImageClipboardError(err: unknown): Error {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (/not focused|notallowed|permission|denied/i.test(msg)) {
    return new Error(
      'Browser blocked image clipboard copy (window lacked focus or permission). Tap the page once and retry, or use Download.',
    );
  }
  return err instanceof Error
    ? err
    : new Error('Browser blocked image clipboard write; please use Download.');
}

async function rawBlobToPngBlob(rawBlob: Blob): Promise<Blob> {
  if (rawBlob.type === 'image/png') return rawBlob;

  const bitmapUrl = URL.createObjectURL(rawBlob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed decoding image for PNG conversion'));
      el.src = bitmapUrl;
    });
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable');
    ctx.drawImage(img, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('PNG conversion failed'));
      }, 'image/png');
    });
  } finally {
    URL.revokeObjectURL(bitmapUrl);
  }
}

async function imageElementToPngBlob(
  url: string,
  fallbackFetcher?: () => Promise<Blob>,
): Promise<Blob> {
  const preferProxyFirst =
    Boolean(fallbackFetcher) && /^https:\/\/drive\.google\.com\/uc\b/i.test(url);

  if (preferProxyFirst && fallbackFetcher) {
    const proxyBlob = await fallbackFetcher();
    return await rawBlobToPngBlob(proxyBlob);
  }

  try {
    const resp = await fetch(url, { mode: 'cors' });
    if (!resp.ok) {
      throw new Error(`Unable to fetch image (${resp.status})`);
    }
    return await rawBlobToPngBlob(await resp.blob());
  } catch (err) {
    if (fallbackFetcher) {
      const fallbackBlob = await fallbackFetcher();
      return await rawBlobToPngBlob(fallbackBlob);
    }
    throw err;
  }
}

async function writePngBlobWithFocusRecovery(
  pngBlob: Blob,
  precomputedDataUrl?: string | null,
): Promise<void> {
  tryRestoreDocumentFocus();

  if (!navigator.clipboard || typeof ClipboardItem === 'undefined') {
    if (precomputedDataUrl && copyImageViaExecCommand(precomputedDataUrl)) {
      return;
    }
    throw new Error('Image clipboard copy is not supported in this browser; please use Download.');
  }

  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
    return;
  } catch (primaryErr) {
    tryRestoreDocumentFocus();
    if (precomputedDataUrl && copyImageViaExecCommand(precomputedDataUrl)) {
      return;
    }
    const resolvedDataUrl = precomputedDataUrl ?? (await blobToDataUrl(pngBlob).catch(() => null));
    if (resolvedDataUrl && copyImageViaExecCommand(resolvedDataUrl)) {
      return;
    }
    throw formatImageClipboardError(primaryErr);
  }
}

export async function copyPngBlobToClipboard(
  pngBlob: Blob,
  precomputedDataUrl?: string | null,
): Promise<void> {
  tryRestoreDocumentFocus();

  if (pngBlob.type === 'image/png') {
    await writePngBlobWithFocusRecovery(pngBlob, precomputedDataUrl);
    return;
  }

  if (navigator.clipboard && typeof ClipboardItem !== 'undefined') {
    try {
      await navigator.clipboard.write([
        new ClipboardItem({ 'image/png': rawBlobToPngBlob(pngBlob) }),
      ]);
      return;
    } catch {
      // Fall through to resolved PNG write + execCommand fallback
    }
  }

  const normalized = await rawBlobToPngBlob(pngBlob);
  await writePngBlobWithFocusRecovery(normalized, precomputedDataUrl);
}

export async function copyImageToClipboard(
  imageUrl: string,
  fallbackFetcher?: () => Promise<Blob>,
): Promise<void> {
  tryRestoreDocumentFocus();

  if (imageUrl.startsWith('data:')) {
    const decoded = dataUrlToBlob(imageUrl);
    if (decoded) {
      await copyPngBlobToClipboard(
        decoded,
        decoded.type === 'image/png' ? imageUrl : undefined,
      );
      return;
    }
  }

  if (!navigator.clipboard || typeof ClipboardItem === 'undefined') {
    const pngBlob = await imageElementToPngBlob(imageUrl, fallbackFetcher);
    const dataUrl = await blobToDataUrl(pngBlob).catch(() => null);
    if (dataUrl && copyImageViaExecCommand(dataUrl)) {
      return;
    }
    throw new Error('Image clipboard copy is not supported in this browser; please use Download Image.');
  }

  // Kick off ClipboardItem write immediately on the click gesture tick using a Blob Promise
  // so slow network/canvas hops never expire document focus or transient user activation.
  let cachedResolvedPng: Blob | null = null;
  const pngPromise = imageElementToPngBlob(imageUrl, fallbackFetcher).then((b) => {
    cachedResolvedPng = b;
    return b;
  });

  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngPromise })]);
    return;
  } catch (deferredErr) {
    const resolved = cachedResolvedPng ?? (await pngPromise.catch(() => null));
    if (resolved) {
      await writePngBlobWithFocusRecovery(resolved);
      return;
    }
    throw formatImageClipboardError(deferredErr);
  }
}

