import { fetchScreeningFileMedia } from '../services/evaluationService';
import type { RenderedPosterImage } from './pdfToImages';

export type CachedNativeMedia =
  | { kind: 'pages'; pages: RenderedPosterImage[] }
  | { kind: 'selectable_pdf'; pdfBytes: Uint8Array; title: string }
  | { kind: 'image'; objectUrl: string }
  | { kind: 'text'; text: string };

const MAX_CACHED_ENTRIES = 24;

const mediaCache = new Map<string, CachedNativeMedia>();
const inFlightLoads = new Map<string, Promise<CachedNativeMedia | null>>();
const pinnedKeys = new Set<string>();

function makeCacheKey(
  submissionId: string,
  slotKey = 'primary',
  preferSelectableText = false,
): string {
  return `${submissionId}:${slotKey || 'primary'}:${preferSelectableText ? 'selectable' : 'raster'}`;
}

function revokeEntryUrls(entry: CachedNativeMedia): void {
  try {
    if (entry.kind === 'pages') {
      for (const page of entry.pages) {
        if (page.objectUrl.startsWith('blob:')) {
          URL.revokeObjectURL(page.objectUrl);
        }
      }
    } else if (entry.kind === 'image' && entry.objectUrl.startsWith('blob:')) {
      URL.revokeObjectURL(entry.objectUrl);
    }
  } catch {
    // Ignore revoke errors on already freed URLs or non-browser test envs
  }
}

function evictOverflowIfNeeded(): void {
  if (mediaCache.size <= MAX_CACHED_ENTRIES) return;
  for (const key of Array.from(mediaCache.keys())) {
    if (mediaCache.size <= MAX_CACHED_ENTRIES) break;
    if (pinnedKeys.has(key)) continue;
    const entry = mediaCache.get(key);
    mediaCache.delete(key);
    if (entry) revokeEntryUrls(entry);
  }
}

export function pinScreeningMediaKey(
  submissionId: string,
  slotKey = 'primary',
  preferSelectableText = false,
): () => void {
  const key = makeCacheKey(submissionId, slotKey, preferSelectableText);
  pinnedKeys.add(key);
  return () => {
    pinnedKeys.delete(key);
  };
}

export function getCachedScreeningMedia(
  submissionId: string,
  slotKey = 'primary',
  preferSelectableText = false,
): CachedNativeMedia | null {
  const key = makeCacheKey(submissionId, slotKey, preferSelectableText);
  const existing = mediaCache.get(key);
  if (!existing) return null;
  // Refresh LRU order cleanly
  mediaCache.delete(key);
  mediaCache.set(key, existing);
  return existing;
}

export function invalidateScreeningMedia(
  submissionId: string,
  slotKey = 'primary',
): void {
  for (const flag of [false, true]) {
    const key = makeCacheKey(submissionId, slotKey, flag);
    inFlightLoads.delete(key);
    const existing = mediaCache.get(key);
    if (existing) {
      mediaCache.delete(key);
      revokeEntryUrls(existing);
    }
  }
}

export function clearScreeningMediaCache(): void {
  inFlightLoads.clear();
  for (const [, entry] of mediaCache.entries()) {
    revokeEntryUrls(entry);
  }
  mediaCache.clear();
}

export async function loadScreeningMedia(
  submissionId: string,
  slotKey = 'primary',
  title = 'Submission',
  options?: { forceRefresh?: boolean; preferSelectableText?: boolean },
): Promise<CachedNativeMedia | null> {
  const preferSelectableText = Boolean(options?.preferSelectableText);
  const key = makeCacheKey(submissionId, slotKey, preferSelectableText);
  if (options?.forceRefresh) {
    invalidateScreeningMedia(submissionId, slotKey);
  } else {
    const hit = getCachedScreeningMedia(submissionId, slotKey, preferSelectableText);
    if (hit) return hit;

    const existingPromise = inFlightLoads.get(key);
    if (existingPromise) return await existingPromise;
  }

  const task = (async (): Promise<CachedNativeMedia | null> => {
    try {
      const res = await fetchScreeningFileMedia(submissionId, slotKey, {
        forceRefresh: options?.forceRefresh,
        ...(preferSelectableText ? { preferSelectableText: true } : {}),
      });
      let decoded: CachedNativeMedia | null = null;

      if (res.sandboxImages && res.sandboxImages.length > 0) {
        decoded = { kind: 'pages', pages: res.sandboxImages };
      } else {
        const ctype = (res.contentType || '').toLowerCase();
        if (ctype.includes('pdf')) {
          if (preferSelectableText) {
            decoded = { kind: 'selectable_pdf', pdfBytes: res.bytes, title };
          } else {
            const { renderPdfBytesToHighResImages } = await import('./pdfToImages');
            const pages = await renderPdfBytesToHighResImages(res.bytes, title);
            decoded = { kind: 'pages', pages };
          }
        } else if (ctype.startsWith('image/')) {
          try {
            const { imageBytesToHighResPng } = await import('./pdfToImages');
            const rendered = await imageBytesToHighResPng(res.bytes, ctype, title);
            decoded = { kind: 'pages', pages: [rendered] };
          } catch {
            const blob = new Blob([res.bytes.slice()], { type: ctype });
            decoded = { kind: 'image', objectUrl: URL.createObjectURL(blob) };
          }
        } else if (ctype.startsWith('text/')) {
          decoded = { kind: 'text', text: new TextDecoder('utf-8').decode(res.bytes) };
        }
      }

      if (!decoded) return null;
      mediaCache.delete(key);
      mediaCache.set(key, decoded);
      evictOverflowIfNeeded();
      return decoded;
    } catch {
      return null;
    } finally {
      inFlightLoads.delete(key);
    }
  })();

  inFlightLoads.set(key, task);
  return await task;
}

export function prefetchScreeningMediaQueue(
  targets: Array<{
    submissionId: string;
    slotKey?: string;
    title?: string;
    preferSelectableText?: boolean;
  }>,
): void {
  void (async () => {
    for (const target of targets) {
      if (!target.submissionId) continue;
      const slot = target.slotKey ?? 'primary';
      const preferSelectableText = Boolean(target.preferSelectableText);
      if (getCachedScreeningMedia(target.submissionId, slot, preferSelectableText)) continue;
      await loadScreeningMedia(target.submissionId, slot, target.title ?? 'Submission', {
        preferSelectableText,
      });
    }
  })();
}

