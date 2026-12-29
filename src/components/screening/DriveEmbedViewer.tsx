import { PointerEvent as ReactPointerEvent, useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ExternalLink, Maximize2, Minimize2, RefreshCw } from 'lucide-react';
import { useBodyScrollLock } from '../../hooks/useBodyScrollLock';
import { buildDriveOpenUrl, buildDrivePreviewUrl } from '../../utils/driveUrl';
import type { StructuredContentBlock } from '../../types/domain';
import {
  type CachedNativeMedia,
  getCachedScreeningMedia,
  invalidateScreeningMedia,
  loadScreeningMedia,
  pinScreeningMediaKey,
} from '../../utils/screeningMediaCache';
import { SelectablePdfViewer } from './SelectablePdfViewer';

interface DriveEmbedViewerProps {
  previewUrl: string | null;
  fileId: string | null;
  title: string;
  isVideo?: boolean;
  hideExternalLink?: boolean;
  hideToolbarExternalLink?: boolean;
  allowForceRefresh?: boolean;
  preferSelectableText?: boolean;
  structuredBlocks?: StructuredContentBlock[] | null;
  screeningMediaContext?: {
    submissionId: string;
    slotKey?: string;
  } | null;
}

type NativeMediaPayload = CachedNativeMedia;

const MIN_ZOOM = 1;
const MAX_ZOOM = 4;
const DOUBLE_TAP_ZOOM = 2.25;

function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(value * 1000) / 1000));
}

export function DriveEmbedViewer({
  previewUrl,
  fileId,
  title,
  isVideo = false,
  hideExternalLink = false,
  hideToolbarExternalLink = false,
  allowForceRefresh = false,
  preferSelectableText = false,
  structuredBlocks = null,
  screeningMediaContext = null,
}: DriveEmbedViewerProps) {
  const mediaSubmissionId = screeningMediaContext?.submissionId ?? null;
  const mediaSlotKey = screeningMediaContext?.slotKey ?? 'primary';

  const initialCachedMedia =
    mediaSubmissionId && !isVideo && fileId
      ? getCachedScreeningMedia(mediaSubmissionId, mediaSlotKey, preferSelectableText)
      : null;

  const [fullscreen, setFullscreen] = useState(false);
  const [iframeLoaded, setIframeLoaded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const forceNextRefreshRef = useRef(false);
  const [nativeStatus, setNativeStatus] = useState<'idle' | 'loading' | 'ready' | 'fallback'>(() =>
    mediaSubmissionId && !isVideo && fileId
      ? initialCachedMedia
        ? 'ready'
        : 'loading'
      : 'fallback',
  );
  const [nativePayload, setNativePayload] = useState<NativeMediaPayload | null>(
    () => initialCachedMedia,
  );
  const [zoom, setZoom] = useState(1);
  const [dragging, setDragging] = useState(false);

  const boxRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;

  const pinchRef = useRef<{
    dist: number;
    startZoom: number;
  } | null>(null);

  const tapRef = useRef<{
    time: number;
    x: number;
    y: number;
  } | null>(null);

  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
  } | null>(null);

  useBodyScrollLock(fullscreen);

  const resolvedPreview =
    previewUrl ?? (fileId ? buildDrivePreviewUrl(fileId) : null);
  const hideOpenButton = hideExternalLink || hideToolbarExternalLink;
  const resolvedOpen =
    !hideOpenButton && fileId
      ? buildDriveOpenUrl(fileId)
      : !hideOpenButton
        ? resolvedPreview
        : null;

  useEffect(() => {
    setIframeLoaded(false);
    setZoom(1);
    if (stageRef.current) {
      stageRef.current.scrollLeft = 0;
      stageRef.current.scrollTop = 0;
    }
  }, [resolvedPreview, fileId, mediaSubmissionId, mediaSlotKey]);

  useEffect(() => {
    if (!mediaSubmissionId || isVideo || !fileId) {
      forceNextRefreshRef.current = false;
      setRefreshing(false);
      setNativeStatus('fallback');
      setNativePayload(null);
      return;
    }

    const shouldForce = forceNextRefreshRef.current;
    forceNextRefreshRef.current = false;

    const unpin = pinScreeningMediaKey(mediaSubmissionId, mediaSlotKey, preferSelectableText);
    const cached = !shouldForce
      ? getCachedScreeningMedia(mediaSubmissionId, mediaSlotKey, preferSelectableText)
      : null;
    if (cached) {
      setRefreshing(false);
      setNativePayload(cached);
      setNativeStatus('ready');
      return () => {
        unpin();
      };
    }

    let cancelled = false;
    setNativeStatus('loading');
    setNativePayload(null);

    loadScreeningMedia(mediaSubmissionId, mediaSlotKey, title, {
      forceRefresh: shouldForce,
      preferSelectableText,
    }).then((loaded) => {
      if (cancelled) return;
      setRefreshing(false);
      if (loaded) {
        setNativePayload(loaded);
        setNativeStatus('ready');
      } else {
        setNativePayload(null);
        setNativeStatus('fallback');
      }
    });

    return () => {
      cancelled = true;
      unpin();
    };
  }, [mediaSubmissionId, mediaSlotKey, isVideo, fileId, title, refreshNonce, preferSelectableText]);

  const handleForceRefresh = useCallback(() => {
    if (!mediaSubmissionId || refreshing) return;
    invalidateScreeningMedia(mediaSubmissionId, mediaSlotKey);
    if (isVideo || !fileId) {
      setIframeLoaded(false);
      setRefreshNonce((n) => n + 1);
      return;
    }
    forceNextRefreshRef.current = true;
    setRefreshing(true);
    setRefreshNonce((n) => n + 1);
  }, [mediaSubmissionId, mediaSlotKey, refreshing, isVideo, fileId]);

  useEffect(() => {
    if (!fullscreen) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setFullscreen(false);
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [fullscreen]);

  const applyZoomAnchored = useCallback(
    (nextZoomRaw: number, clientX?: number, clientY?: number) => {
      const prevZoom = zoomRef.current;
      const nextZoom = clampZoom(nextZoomRaw);
      if (nextZoom === prevZoom) return;

      const stage = stageRef.current;
      zoomRef.current = nextZoom;
      setZoom(nextZoom);

      if (!stage) return;

      const rect = stage.getBoundingClientRect();
      const focalX = clientX !== undefined ? clientX - rect.left : rect.width / 2;
      const focalY = clientY !== undefined ? clientY - rect.top : rect.height / 2;
      const anchorContentX = stage.scrollLeft + focalX;
      const anchorContentY = stage.scrollTop + focalY;
      const ratio = nextZoom / prevZoom;

      requestAnimationFrame(() => {
        if (!stageRef.current) return;
        if (nextZoom <= 1.001) {
          stageRef.current.scrollLeft = 0;
          return;
        }
        stageRef.current.scrollLeft = Math.max(0, anchorContentX * ratio - focalX);
        stageRef.current.scrollTop = Math.max(0, anchorContentY * ratio - focalY);
      });
    },
    [],
  );

  // Lock out browser pinch/ctrl+wheel zoom on the outer preview panel & fullscreen shell
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;

    const guardTouchMove = (e: TouchEvent) => {
      if (e.touches.length >= 2) {
        e.preventDefault();
      }
    };

    const guardWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
      }
    };

    box.addEventListener('touchmove', guardTouchMove, { passive: false });
    box.addEventListener('wheel', guardWheel, { passive: false });
    return () => {
      box.removeEventListener('touchmove', guardTouchMove);
      box.removeEventListener('wheel', guardWheel);
    };
  }, [fullscreen]);

  // Capture pinch, Ctrl/trackpad wheel, and double-tap inside the native preview stage
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || nativeStatus !== 'ready') return;

    const handleTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 2) {
        const t0 = e.touches[0];
        const t1 = e.touches[1];
        pinchRef.current = {
          dist: Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY),
          startZoom: zoomRef.current,
        };
        tapRef.current = null;
        return;
      }

      if (e.touches.length === 1) {
        const touch = e.touches[0];
        const now = Date.now();
        const prev = tapRef.current;
        if (
          prev &&
          now - prev.time < 280 &&
          Math.hypot(touch.clientX - prev.x, touch.clientY - prev.y) < 28
        ) {
          tapRef.current = null;
          e.preventDefault();
          applyZoomAnchored(
            zoomRef.current > 1.05 ? MIN_ZOOM : DOUBLE_TAP_ZOOM,
            touch.clientX,
            touch.clientY,
          );
        } else {
          tapRef.current = { time: now, x: touch.clientX, y: touch.clientY };
        }
      }
    };

    const handleTouchMove = (e: TouchEvent) => {
      if (e.touches.length === 2 && pinchRef.current && pinchRef.current.dist > 0) {
        e.preventDefault();
        const t0 = e.touches[0];
        const t1 = e.touches[1];
        const nextDist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
        const midX = (t0.clientX + t1.clientX) / 2;
        const midY = (t0.clientY + t1.clientY) / 2;
        const targetZoom = pinchRef.current.startZoom * (nextDist / pinchRef.current.dist);
        applyZoomAnchored(targetZoom, midX, midY);
      }
    };

    const handleTouchEnd = (e: TouchEvent) => {
      if (e.touches.length < 2) {
        pinchRef.current = null;
      }
    };

    const handleWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const factor = Math.exp(-e.deltaY * 0.008);
        applyZoomAnchored(zoomRef.current * factor, e.clientX, e.clientY);
      }
    };

    stage.addEventListener('touchstart', handleTouchStart, { passive: false });
    stage.addEventListener('touchmove', handleTouchMove, { passive: false });
    stage.addEventListener('touchend', handleTouchEnd, { passive: true });
    stage.addEventListener('touchcancel', handleTouchEnd, { passive: true });
    stage.addEventListener('wheel', handleWheel, { passive: false });

    return () => {
      stage.removeEventListener('touchstart', handleTouchStart);
      stage.removeEventListener('touchmove', handleTouchMove);
      stage.removeEventListener('touchend', handleTouchEnd);
      stage.removeEventListener('touchcancel', handleTouchEnd);
      stage.removeEventListener('wheel', handleWheel);
    };
  }, [nativeStatus, fullscreen, applyZoomAnchored]);

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'mouse' || e.button !== 0 || zoomRef.current <= 1.01) return;
    const stage = stageRef.current;
    if (!stage) return;
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      scrollLeft: stage.scrollLeft,
      scrollTop: stage.scrollTop,
    };
    setDragging(true);
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const stage = stageRef.current;
    if (!drag || !stage || drag.pointerId !== e.pointerId) return;
    stage.scrollLeft = drag.scrollLeft - (e.clientX - drag.startX);
    stage.scrollTop = drag.scrollTop - (e.clientY - drag.startY);
  };

  const handlePointerEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId === e.pointerId) {
      dragRef.current = null;
      setDragging(false);
    }
  };

  if (!resolvedPreview && !fileId) {
    return (
      <div className="alert warning">
        No Google Drive preview URL is attached to this submission yet.
      </div>
    );
  }

  const useNativeViewer = nativeStatus === 'loading' || (nativeStatus === 'ready' && nativePayload !== null);
  const isSelectableDoc =
    Boolean(preferSelectableText) &&
    nativeStatus === 'ready' &&
    (nativePayload?.kind === 'selectable_pdf' || nativePayload?.kind === 'text');
  const isZoomed = zoom > 1.01;

  const viewerBox = (
    <div
      ref={boxRef}
      className={`preview-frame-box ${fullscreen ? 'fullscreen' : ''} ${isVideo ? 'is-video' : ''} ${isSelectableDoc ? 'is-selectable-doc' : ''}`}
      data-testid="drive-embed-viewer"
    >
      <div className="preview-frame-toolbar">
        <div className="preview-frame-toolbar-actions">
          {allowForceRefresh && mediaSubmissionId && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={handleForceRefresh}
              disabled={refreshing}
              aria-label="Refresh from Drive"
              title="Sync latest changes from Google Drive"
            >
              <RefreshCw size={14} aria-hidden="true" />
              {refreshing ? 'Refreshing…' : 'Refresh'}
            </button>
          )}
          {resolvedOpen && (
            <a
              href={resolvedOpen}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-sm"
            >
              <ExternalLink size={14} aria-hidden="true" />{' '}
              {fullscreen ? 'Pop Out' : 'Open in Drive'}
            </a>
          )}
          <button
            type="button"
            className={`btn btn-sm ${fullscreen ? 'btn-primary' : ''}`}
            onClick={() => setFullscreen((f) => !f)}
            aria-label={fullscreen ? 'Exit Fullscreen' : 'Enter Fullscreen'}
          >
            {fullscreen ? <Minimize2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
            {fullscreen ? 'Exit Fullscreen' : 'Fullscreen'}
          </button>
        </div>
      </div>

      {useNativeViewer ? (
        <div
          ref={stageRef}
          className={`preview-frame-stage preview-zoom-stage ${isZoomed ? 'is-zoomed' : ''} ${dragging ? 'is-dragging' : ''} ${fullscreen ? 'is-fullscreen' : ''}`}
          data-zoom={zoom.toFixed(2)}
          onDoubleClick={(e) =>
            applyZoomAnchored(zoomRef.current > 1.05 ? MIN_ZOOM : DOUBLE_TAP_ZOOM, e.clientX, e.clientY)
          }
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerEnd}
          onPointerCancel={handlePointerEnd}
        >
          {nativeStatus === 'loading' && (
            <div className="preview-frame-loading" role="status" aria-live="polite">
              <div className="spinner" aria-hidden="true" />
              <span>Preparing crisp document view…</span>
            </div>
          )}

          {nativeStatus === 'ready' && nativePayload && (
            <div
              className="preview-zoom-canvas"
              style={{
                width: `${zoom * 100}%`,
                minWidth: `${zoom * 100}%`,
              }}
            >
              {nativePayload.kind === 'selectable_pdf' && (
                <SelectablePdfViewer
                  pdfBytes={nativePayload.pdfBytes}
                  title={nativePayload.title || title}
                  structuredBlocks={structuredBlocks}
                />
              )}

              {nativePayload.kind === 'pages' &&
                nativePayload.pages.map((page) => (
                  <div
                    key={`${page.pageNumber}-${page.filename}`}
                    className="preview-native-sheet"
                  >
                    <img
                      src={page.objectUrl}
                      alt={`${title} — Page ${page.pageNumber}`}
                      width={page.width}
                      height={page.height}
                      draggable={false}
                      style={{ width: '100%', height: 'auto', display: 'block' }}
                    />
                  </div>
                ))}

              {nativePayload.kind === 'image' && (
                <div className="preview-native-sheet">
                  <img
                    src={nativePayload.objectUrl}
                    alt={title}
                    draggable={false}
                    style={{ width: '100%', height: 'auto', display: 'block' }}
                  />
                </div>
              )}

              {nativePayload.kind === 'text' && (
                <pre className="preview-native-text">{nativePayload.text}</pre>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="preview-frame-stage">
          {!iframeLoaded && (
            <div className="preview-frame-loading" role="status" aria-live="polite">
              <div className="spinner" aria-hidden="true" />
              <span>Loading embedded document from Google Drive…</span>
            </div>
          )}
          {hideExternalLink && !isVideo && (
            <div
              className="preview-blind-top-shield"
              aria-hidden="true"
              title="Blinded judge mode"
            />
          )}
          {resolvedPreview && (
            <iframe
              key={refreshNonce}
              src={resolvedPreview}
              title={title}
              allow="autoplay; fullscreen"
              onLoad={() => setIframeLoaded(true)}
            />
          )}
        </div>
      )}
    </div>
  );

  if (fullscreen && typeof document !== 'undefined') {
    return createPortal(viewerBox, document.body);
  }

  return viewerBox;
}
