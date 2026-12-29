import { useCallback, useEffect, useRef, useState } from 'react';
import { BookOpen, Eye, FileText, Image as ImageIcon, RefreshCw, Sparkles } from 'lucide-react';
import { useAuth } from '../../hooks/useAuth';
import { useEventContext } from '../../hooks/useEventContext';
import { upsertEvent } from '../../services/eventService';
import {
  fetchChroniclesRenderMedia,
  fetchChroniclesShortlistedFallback,
  fetchChroniclesSubmissions,
  fetchScreeningFileMedia,
  triggerChroniclesExtraction,
  warmScreeningPreviews,
} from '../../services/evaluationService';
import {
  ChroniclesDisplayMode,
  ChroniclesSubmissionItem,
  StructuredContentBlock,
  SubmissionRound,
} from '../../types/domain';
import { extractPdfTextBlocks } from '../../utils/pdfToSelectableDocument';
import {
  imageBytesToHighResPng,
  RenderedPosterImage,
  renderPdfBytesToHighResImages,
} from '../../utils/pdfToImages';
import { loadScreeningMedia, prefetchScreeningMediaQueue } from '../../utils/screeningMediaCache';
import { isPlaceholderSubmissionTitle } from '../../utils/submissionTitle';
import { DriveEmbedViewer } from '../screening/DriveEmbedViewer';
import { StructuredCopyReader } from '../screening/StructuredCopyReader';
import { ChroniclesMetadataBar } from './ChroniclesMetadataBar';
import { ChroniclesSidebar } from './ChroniclesSidebar';

type ChroniclesWorkspaceView = 'copy_paste' | 'preview';

function isClientHandledBinary(filename?: string | null): boolean {
  return /\.(pdf|ppt|pptx|odp|txt|png|jpe?g|webp)$/i.test((filename ?? '').trim());
}

function normalizeDedupKey(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function buildChroniclesTeamMeta(item: ChroniclesSubmissionItem | undefined) {
  if (!item) {
    return {
      authorsText: '',
      collegeText: '',
      isIntercollegiate: false,
      headerTeamSummary: null as string | null,
    };
  }

  const members = item.team_members ?? [];
  const authorMap = new Map<string, string>();
  const pushAuthor = (name: string | null | undefined) => {
    const clean = name?.trim();
    if (!clean) return;
    const key = normalizeDedupKey(clean);
    if (!authorMap.has(key)) authorMap.set(key, clean);
  };
  pushAuthor(item.participant_name);
  members.forEach((m) => pushAuthor(m.full_name));

  const collegeMap = new Map<string, string>();
  const pushCollege = (college: string | null | undefined) => {
    const clean = college?.trim();
    if (!clean) return;
    const key = normalizeDedupKey(clean);
    if (!collegeMap.has(key)) collegeMap.set(key, clean);
  };
  pushCollege(item.college);
  members.forEach((m) => pushCollege(m.college));

  const uniqueColleges = Array.from(collegeMap.values());
  const isIntercollegiate = uniqueColleges.length > 1;
  const collegeSep = uniqueColleges.some((c) => c.includes(',')) ? '; ' : ', ';

  let headerTeamSummary: string | null = null;
  if (item.team_name || members.length > 0) {
    const memberLabels = members
      .map((m) => {
        const name = m.full_name?.trim();
        if (!name) return null;
        if (isIntercollegiate && m.college?.trim()) {
          return `${name} — ${m.college.trim()}`;
        }
        return name;
      })
      .filter((v): v is string => Boolean(v));
    if (memberLabels.length > 0) {
      headerTeamSummary = isIntercollegiate
        ? memberLabels.join('; ')
        : memberLabels.join(', ');
    }
  }

  return {
    authorsText: Array.from(authorMap.values()).join(', ') || item.participant_name,
    collegeText: uniqueColleges.join(collegeSep) || item.college || '',
    isIntercollegiate,
    headerTeamSummary,
  };
}

export function KakatiyaChroniclesPage() {
  let auth: ReturnType<typeof useAuth> | null = null;
  try {
    auth = useAuth();
  } catch {
    auth = null;
  }
  const isAdmin = Boolean(auth?.profile?.is_platform_admin);
  const { events, selectedEventId, setSelectedEventId, refreshEvents } = useEventContext();
  const chroniclesEvents = events.filter((ev) => ev.expose_in_chronicles);

  const [activeEventId, setActiveEventId] = useState<string>('');
  const [items, setItems] = useState<ChroniclesSubmissionItem[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [workspaceView, setWorkspaceView] = useState<ChroniclesWorkspaceView>('copy_paste');
  const [backupNotice, setBackupNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [clientBlocksById, setClientBlocksById] = useState<Record<string, StructuredContentBlock[]>>({});
  const [clientExtractStatusById, setClientExtractStatusById] = useState<
    Record<string, { state: 'loading' | 'scanned' | 'error'; message: string }>
  >({});
  const [renderingImages, setRenderingImages] = useState(false);
  const [renderedImages, setRenderedImages] = useState<RenderedPosterImage[]>([]);
  const [imageError, setImageError] = useState<string | null>(null);
  const [renderNonce, setRenderNonce] = useState(0);
  const [updatingConfig, setUpdatingConfig] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const autoExtractedIdsRef = useRef<Set<string>>(new Set());
  const completedClientIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (chroniclesEvents.length === 0) {
      setActiveEventId('');
      return;
    }
    if (selectedEventId && chroniclesEvents.some((e) => e.id === selectedEventId)) {
      if (activeEventId !== selectedEventId) {
        setActiveEventId(selectedEventId);
      }
      return;
    }
    if (!chroniclesEvents.some((e) => e.id === activeEventId)) {
      setActiveEventId(chroniclesEvents[0].id);
    }
  }, [chroniclesEvents, activeEventId, selectedEventId]);

  const activeEvent = chroniclesEvents.find((e) => e.id === activeEventId) ?? null;
  const activeRound: SubmissionRound =
    activeEvent?.round_mode === 'prelims_and_finals'
      ? (activeEvent.chronicles_round ?? 'prelims')
      : 'prelims';
  const activeDisplayMode: ChroniclesDisplayMode =
    activeEvent?.chronicles_display_mode ?? 'structured_text';

  const loadSubmissions = useCallback(
    async (preserveSubmissionId?: string) => {
      if (!activeEventId) {
        setItems([]);
        setBackupNotice(null);
        return;
      }
      setLoading(true);
      setError(null);
      setBackupNotice(null);
      try {
        const data = await fetchChroniclesSubmissions(activeEventId, activeRound);
        setItems(data);
        if (preserveSubmissionId) {
          const preservedIdx = data.findIndex((d) => d.submission_id === preserveSubmissionId);
          setSelectedIndex(preservedIdx >= 0 ? preservedIdx : 0);
        } else {
          setSelectedIndex(0);
        }
      } catch (primaryErr) {
      const primaryMessage =
        primaryErr instanceof Error ? primaryErr.message : 'Failed loading Kakatiya Chronicles content';
      try {
        const fallbackData = await fetchChroniclesShortlistedFallback(
          activeEventId,
          activeRound,
          activeEvent?.name ?? '',
        );
        if (fallbackData.length > 0) {
          setItems(fallbackData);
          setSelectedIndex(0);
          setWorkspaceView('preview');
          setBackupNotice(
            `Chronicles extraction list encountered an error (${primaryMessage}). Loaded backup shortlisted list cleanly in Document Preview mode.`,
          );
          return;
        }
        setItems([]);
        setError(primaryMessage);
      } catch {
        setItems([]);
        setError(primaryMessage);
      }
    } finally {
      setLoading(false);
    }
  }, [activeEventId, activeRound, activeEvent?.name]);

  useEffect(() => {
    loadSubmissions();
  }, [loadSubmissions]);

  const warmedEventsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const eventId = activeEvent?.id;
    if (!eventId || warmedEventsRef.current.has(eventId)) return;
    warmedEventsRef.current.add(eventId);
    let cancelled = false;
    void (async () => {
      try {
        for (let pass = 0; pass < 4; pass++) {
          if (cancelled) break;
          const res = await warmScreeningPreviews(eventId);
          if (!res || !res.remainingCount || res.processedCount === 0) break;
        }
      } catch {
        // Non-blocking background cache warmup
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeEvent?.id]);

  // Preload current & adjacent Chronicles submissions with preferSelectableText so Document Preview
  // opens instantaneously when switching from Copy-Paste View or stepping entries.
  useEffect(() => {
    if (loading || items.length === 0) return;
    const order = [selectedIndex, selectedIndex + 1, selectedIndex - 1, selectedIndex + 2];
    const seen = new Set<number>();
    const targets: Array<{
      submissionId: string;
      slotKey?: string;
      title?: string;
      preferSelectableText?: boolean;
    }> = [];
    for (const idx of order) {
      if (idx < 0 || idx >= items.length || seen.has(idx)) continue;
      seen.add(idx);
      const item = items[idx];
      if (!item?.submission_id || !item.drive_file_id) continue;
      targets.push({
        submissionId: item.submission_id,
        slotKey: 'primary',
        title: item.title || item.participant_name || 'Submission',
        preferSelectableText: true,
      });
    }
    if (targets.length > 0) {
      prefetchScreeningMediaQueue(targets);
    }
  }, [loading, items, selectedIndex]);

  const currentItem = items[selectedIndex] ?? null;

  const handleExtractOnDemand = useCallback(
    async (force = true) => {
      if (!currentItem) return;
      const subId = currentItem.submission_id;
      if (force) {
        completedClientIdsRef.current.delete(subId);
        setClientExtractStatusById((prev) => {
          const next = { ...prev };
          delete next[subId];
          return next;
        });
      }
      if (isClientHandledBinary(currentItem.original_filename)) {
        // Trigger clean client-side extraction pass for PDF/PPT/Text binaries
        setClientBlocksById((prev) => {
          const next = { ...prev };
          delete next[subId];
          return next;
        });
        return;
      }
      setExtracting(true);
      setError(null);
      try {
        await triggerChroniclesExtraction(subId, force);
        await loadSubmissions(subId);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Extraction failed');
      } finally {
        setExtracting(false);
      }
    },
    [currentItem, loadSubmissions],
  );

  // Auto-extract any unextracted or legacy v1 DOC/DOCX/Google Doc entry when in Text mode
  useEffect(() => {
    if (activeDisplayMode === 'image') return;
    if (!currentItem || loading || extracting) return;
    if (isClientHandledBinary(currentItem.original_filename)) return;
    const needsAutoExtract =
      currentItem.structured_status === 'not_applicable' ||
      currentItem.structured_status === 'pending' ||
      (currentItem.structured_status === 'ready' &&
        (currentItem.extraction_version ?? 1) < 2);
    if (!needsAutoExtract) return;
    if (autoExtractedIdsRef.current.has(currentItem.submission_id)) return;

    autoExtractedIdsRef.current.add(currentItem.submission_id);
    handleExtractOnDemand(false);
  }, [activeDisplayMode, currentItem, loading, extracting, handleExtractOnDemand]);

  // Client-side selectable PDF / Office / text extraction fallback for Copy-Paste View
  // (reuses cached screening media stream first, with direct Chronicles fallback).
  const currentSubId = currentItem?.submission_id ?? '';
  const hasCurrentServerBlocks =
    Array.isArray(currentItem?.structured_content) && currentItem.structured_content.length > 0;
  const currentClientBlocksCount = currentSubId ? (clientBlocksById[currentSubId]?.length ?? 0) : 0;

  useEffect(() => {
    if (activeDisplayMode === 'image' || workspaceView !== 'copy_paste') return;
    if (!currentItem || loading || extracting) return;
    if (hasCurrentServerBlocks || currentClientBlocksCount > 0) return;
    const subId = currentItem.submission_id;
    if (completedClientIdsRef.current.has(subId)) return;

    let cancelled = false;
    setClientExtractStatusById((prev) => ({
      ...prev,
      [subId]: { state: 'loading', message: 'Extracting selectable text from document…' },
    }));

    (async () => {
      try {
        const loadedMedia = await loadScreeningMedia(
          subId,
          'primary',
          currentItem.title || currentItem.participant_name || 'Submission',
          { preferSelectableText: true },
        ).catch(() => null);
        if (cancelled) return;

        if (loadedMedia?.kind === 'selectable_pdf' && loadedMedia.pdfBytes.byteLength > 0) {
          const parsed = await extractPdfTextBlocks(loadedMedia.pdfBytes);
          if (cancelled) return;
          completedClientIdsRef.current.add(subId);
          if (parsed.blocks.length > 0) {
            setClientBlocksById((prev) => ({ ...prev, [subId]: parsed.blocks }));
            setClientExtractStatusById((prev) => {
              const next = { ...prev };
              delete next[subId];
              return next;
            });
          } else {
            setClientExtractStatusById((prev) => ({
              ...prev,
              [subId]: {
                state: 'scanned',
                message:
                  'This PDF appears to be a scanned image without extractable text. View pages in Document Preview or switch event mode to High-Res Image.',
              },
            }));
          }
          return;
        }

        if (loadedMedia?.kind === 'text') {
          const paras = loadedMedia.text
            .split(/\n{2,}/)
            .map((p) => p.replace(/\s+/g, ' ').trim())
            .filter(Boolean);
          completedClientIdsRef.current.add(subId);
          if (paras.length > 0) {
            setClientBlocksById((prev) => ({
              ...prev,
              [subId]: paras.map((text, idx) => ({ type: 'paragraph', index: idx, text })),
            }));
          }
          setClientExtractStatusById((prev) => {
            const next = { ...prev };
            delete next[subId];
            return next;
          });
          return;
        }

        let media = await fetchScreeningFileMedia(subId, 'primary', {
          preferSelectableText: true,
        }).catch(() => ({
          bytes: new Uint8Array(),
          contentType: '',
        }));
        if (!media.bytes || media.bytes.byteLength === 0) {
          media = await fetchChroniclesRenderMedia(subId);
        }
        if (cancelled) return;

        const ctype = (media.contentType || '').toLowerCase();
        if (ctype.includes('pdf') && media.bytes.byteLength > 0) {
          const parsed = await extractPdfTextBlocks(media.bytes);
          if (cancelled) return;
          completedClientIdsRef.current.add(subId);
          if (parsed.blocks.length > 0) {
            setClientBlocksById((prev) => ({ ...prev, [subId]: parsed.blocks }));
            setClientExtractStatusById((prev) => {
              const next = { ...prev };
              delete next[subId];
              return next;
            });
          } else {
            setClientExtractStatusById((prev) => ({
              ...prev,
              [subId]: {
                state: 'scanned',
                message:
                  'This PDF appears to be a scanned image without extractable text. View pages in Document Preview or switch event mode to High-Res Image.',
              },
            }));
          }
          return;
        }

        if (ctype.startsWith('text/') && media.bytes.byteLength > 0) {
          const decoded = new TextDecoder('utf-8').decode(media.bytes);
          const paras = decoded
            .split(/\n{2,}/)
            .map((p) => p.replace(/\s+/g, ' ').trim())
            .filter(Boolean);
          completedClientIdsRef.current.add(subId);
          if (paras.length > 0) {
            setClientBlocksById((prev) => ({
              ...prev,
              [subId]: paras.map((text, idx) => ({ type: 'paragraph', index: idx, text })),
            }));
            setClientExtractStatusById((prev) => {
              const next = { ...prev };
              delete next[subId];
              return next;
            });
          } else {
            setClientExtractStatusById((prev) => {
              const next = { ...prev };
              delete next[subId];
              return next;
            });
          }
          return;
        }

        completedClientIdsRef.current.add(subId);
        setClientExtractStatusById((prev) => {
          const next = { ...prev };
          delete next[subId];
          return next;
        });
      } catch (err) {
        if (cancelled) return;
        completedClientIdsRef.current.add(subId);
        setClientExtractStatusById((prev) => ({
          ...prev,
          [subId]: {
            state: 'error',
            message:
              err instanceof Error
                ? `Unable to extract PDF text automatically (${err.message}). Try Document Preview or Open GDrive Preview.`
                : 'Unable to extract PDF text automatically. Try Document Preview or Open GDrive Preview.',
          },
        }));
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    activeDisplayMode,
    workspaceView,
    currentSubId,
    currentItem,
    hasCurrentServerBlocks,
    currentClientBlocksCount,
    loading,
    extracting,
  ]);

  // Keyboard arrow stepping (Left/Right) when focus is not inside a form control
  useEffect(() => {
    if (items.length <= 1) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName ?? '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) {
        return;
      }
      if (e.key === 'ArrowLeft') {
        setSelectedIndex((i) => Math.max(0, i - 1));
      } else if (e.key === 'ArrowRight') {
        setSelectedIndex((i) => Math.min(items.length - 1, i + 1));
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [items.length]);

  // High-Res Image Rendering effect when Display Mode is set to 'image'
  useEffect(() => {
    if (activeDisplayMode !== 'image' || !currentItem || loading) {
      setRenderedImages((prev) => {
        prev.forEach((img) => {
          if (typeof URL.revokeObjectURL === 'function' && img.objectUrl.startsWith('blob:')) {
            URL.revokeObjectURL(img.objectUrl);
          }
        });
        return [];
      });
      setImageError(null);
      setRenderingImages(false);
      return;
    }

    let cancelled = false;
    let produced: RenderedPosterImage[] = [];
    setRenderingImages(true);
    setImageError(null);

    (async () => {
      try {
        const media = await fetchChroniclesRenderMedia(currentItem.submission_id);
        if (cancelled) return;

        if (media.sandboxImages) {
          produced = media.sandboxImages;
        } else {
          const filename =
            currentItem.original_filename || `${currentItem.blind_code || 'submission'}.pdf`;
          if (media.contentType.toLowerCase().includes('pdf')) {
            produced = await renderPdfBytesToHighResImages(media.bytes, filename);
          } else {
            produced = [await imageBytesToHighResPng(media.bytes, media.contentType, filename)];
          }
        }

        if (cancelled) {
          produced.forEach((img) => {
            if (typeof URL.revokeObjectURL === 'function' && img.objectUrl.startsWith('blob:')) {
              URL.revokeObjectURL(img.objectUrl);
            }
          });
          return;
        }

        setRenderedImages((prev) => {
          prev.forEach((img) => {
            if (typeof URL.revokeObjectURL === 'function' && img.objectUrl.startsWith('blob:')) {
              URL.revokeObjectURL(img.objectUrl);
            }
          });
          return produced;
        });
      } catch (err) {
        if (!cancelled) {
          setImageError(
            err instanceof Error
              ? err.message
              : 'Unable to render submission as high-resolution images',
          );
          setRenderedImages([]);
        }
      } finally {
        if (!cancelled) {
          setRenderingImages(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [activeDisplayMode, currentItem, loading, renderNonce]);

  const handleToggleRound = async (nextRound: SubmissionRound) => {
    if (!activeEvent || !isAdmin || updatingConfig) return;
    if (activeRound === nextRound) return;
    setUpdatingConfig(true);
    setError(null);
    try {
      await upsertEvent({ id: activeEvent.id, chronicles_round: nextRound });
      await refreshEvents();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed updating Kakatiya Chronicles round');
    } finally {
      setUpdatingConfig(false);
    }
  };

  const handleToggleDisplayMode = async (nextMode: ChroniclesDisplayMode) => {
    if (!activeEvent || !isAdmin || updatingConfig) return;
    if (activeDisplayMode === nextMode) return;
    setUpdatingConfig(true);
    setError(null);
    try {
      await upsertEvent({ id: activeEvent.id, chronicles_display_mode: nextMode });
      await refreshEvents();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Failed updating Kakatiya Chronicles display mode',
      );
    } finally {
      setUpdatingConfig(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
      <div className="card">
        <div className="section-header" style={{ marginBottom: '12px', paddingBottom: '8px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <BookOpen size={18} color="var(--primary)" aria-hidden="true" />
            <h1 style={{ fontSize: 'clamp(1rem, 0.92rem + 0.35vw, 1.15rem)' }}>
              Kakatiya Chronicles
            </h1>
            {items.length > 0 && (
              <span className="status-badge neutral" style={{ padding: '3px 9px' }}>
                {items.length} Shortlisted
              </span>
            )}
          </div>

          {chroniclesEvents.length > 0 && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                flexWrap: 'wrap',
                maxWidth: '100%',
              }}
            >
              <label htmlFor="chronicles-event-select" className="sr-only">
                Source Event
              </label>
              <select
                id="chronicles-event-select"
                aria-label="Source Event"
                className="select chronicles-event-select"
                value={activeEventId}
                onChange={(e) => {
                  setActiveEventId(e.target.value);
                  setSelectedEventId(e.target.value);
                }}
              >
                {chroniclesEvents.map((ev) => (
                  <option key={ev.id} value={ev.id}>
                    {ev.name}
                  </option>
                ))}
              </select>

              {activeEvent?.round_mode === 'prelims_and_finals' &&
                (isAdmin ? (
                  <div
                    className="plasma-subtabs"
                    role="group"
                    aria-label="Chronicles Round Toggle"
                  >
                    <button
                      type="button"
                      disabled={updatingConfig}
                      className={`plasma-subtab ${activeRound === 'prelims' ? 'active' : ''}`}
                      aria-pressed={activeRound === 'prelims'}
                      onClick={() => handleToggleRound('prelims')}
                    >
                      Prelims
                    </button>
                    <button
                      type="button"
                      disabled={updatingConfig}
                      className={`plasma-subtab ${activeRound === 'finals' ? 'active' : ''}`}
                      aria-pressed={activeRound === 'finals'}
                      onClick={() => handleToggleRound('finals')}
                    >
                      Finals
                    </button>
                  </div>
                ) : (
                  <span className="status-badge info">
                    {activeRound === 'finals' ? 'Finals' : 'Prelims'}
                  </span>
                ))}

              {isAdmin && activeEvent && (
                <button
                  type="button"
                  disabled={updatingConfig}
                  className={`btn btn-sm ${activeDisplayMode === 'image' ? 'btn-primary' : ''}`}
                  aria-pressed={activeDisplayMode === 'image'}
                  onClick={() =>
                    handleToggleDisplayMode(
                      activeDisplayMode === 'image' ? 'structured_text' : 'image',
                    )
                  }
                >
                  {activeDisplayMode === 'image' ? (
                    <>
                      <ImageIcon size={14} aria-hidden="true" /> Display: High-Res Image
                    </>
                  ) : (
                    <>
                      <FileText size={14} aria-hidden="true" /> Display: Text &amp; Media
                    </>
                  )}
                </button>
              )}
            </div>
          )}
        </div>

        {error && (
          <div className="alert error" role="alert">
            {error}
          </div>
        )}

        {backupNotice && (
          <div className="alert warning" role="status">
            {backupNotice}
          </div>
        )}

        {chroniclesEvents.length === 0 ? (
          <div className="alert info">
            No events are currently enabled for Kakatiya Chronicles. An Administrator can toggle{' '}
            <strong>"Display in Kakatiya Chronicles"</strong> on any document event under{' '}
            <strong>Admin → Events & Rubrics</strong>.
          </div>
        ) : loading ? (
          <div role="status" aria-live="polite" style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '14px 0' }}>
            <div className="spinner" aria-hidden="true" style={{ width: '22px', height: '22px' }} />
            <span>Loading shortlisted submissions...</span>
          </div>
        ) : items.length === 0 ? (
          <div className="alert info">
            No shortlisted entries with submissions found for <strong>{activeEvent?.name}</strong> (
            {activeRound} round). Shortlist participants in <strong>Rankings & Finalists</strong>{' '}
            first.
          </div>
        ) : (() => {
          const teamMeta = buildChroniclesTeamMeta(currentItem);
          const showEntryTitle =
            Boolean(activeEvent?.requires_abstract_title) &&
            !isPlaceholderSubmissionTitle(
              currentItem.title,
              currentItem.participant_name,
              currentItem.blind_code,
            );
          const displayEntryTitle = showEntryTitle ? currentItem.title.trim() : '';
          const clientExtractedIds = new Set(Object.keys(clientBlocksById));
          const serverBlocks = currentItem?.structured_content;
          const clientBlocks = currentItem ? clientBlocksById[currentItem.submission_id] : undefined;
          const effectiveBlocks =
            Array.isArray(serverBlocks) && serverBlocks.length > 0
              ? serverBlocks
              : clientBlocks ?? null;
          const effectiveStatus =
            clientBlocks && clientBlocks.length > 0
              ? 'ready'
              : currentItem?.structured_status ?? 'pending';

          return (
            <div className="chronicles-layout">
              <ChroniclesSidebar
                items={items}
                selectedSubmissionId={currentItem?.submission_id ?? null}
                renderedOverrideIds={clientExtractedIds}
                onSelectSubmission={(submissionId) => {
                  const idx = items.findIndex((i) => i.submission_id === submissionId);
                  if (idx >= 0) setSelectedIndex(idx);
                }}
              />

              <section style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: '10px' }}>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '10px',
                    flexWrap: 'wrap',
                    borderBottom: '1px solid var(--border)',
                    paddingBottom: '8px',
                  }}
                >
                  <div style={{ minWidth: 0, flex: '1 1 280px' }}>
                    {showEntryTitle ? (
                      <h2 style={{ fontSize: '16px', fontWeight: 700, lineHeight: 1.25 }}>
                        {displayEntryTitle}
                      </h2>
                    ) : (
                      <h2
                        style={{
                          fontSize: '16px',
                          fontWeight: 700,
                          lineHeight: 1.25,
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                          flexWrap: 'wrap',
                        }}
                      >
                        <span>{currentItem.participant_name}</span>
                        <code style={{ fontSize: '12px', fontWeight: 600 }}>{currentItem.blind_code}</code>
                      </h2>
                    )}
                    <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '3px' }}>
                      {showEntryTitle ? (
                        <>
                          <strong>{currentItem.participant_name}</strong> ({currentItem.participant_email})
                        </>
                      ) : (
                        <span>{currentItem.participant_email}</span>
                      )}
                      {(currentItem.team_name || teamMeta.headerTeamSummary) && (
                        <>
                          {' '}
                          • <strong>Team:</strong> {currentItem.team_name || 'Assigned Team'}
                          {teamMeta.headerTeamSummary ? ` (${teamMeta.headerTeamSummary})` : ''}
                        </>
                      )}
                      {teamMeta.isIntercollegiate && (
                        <>
                          {' '}
                          <span
                            className="status-badge neutral"
                            style={{ fontSize: '10px', padding: '1px 6px', verticalAlign: 'middle' }}
                          >
                            Intercollegiate
                          </span>
                        </>
                      )}
                      {teamMeta.collegeText && (
                        <>
                          {' '}
                          • <strong>College{teamMeta.isIntercollegiate ? 's' : ''}:</strong>{' '}
                          {teamMeta.collegeText}
                        </>
                      )}
                      {currentItem.department ? (
                        <>
                          {' '}
                          • <strong>Dept:</strong> {currentItem.department}
                        </>
                      ) : null}
                      {showEntryTitle ? (
                        <>
                          {' '}
                          • <code>{currentItem.blind_code}</code>
                        </>
                      ) : null}{' '}
                      ({currentItem.submission_round})
                    </div>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                    <div
                      style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                      aria-label="Entry navigation"
                    >
                      <button
                        type="button"
                        className="btn btn-sm"
                        aria-label="Previous shortlisted entry"
                        disabled={selectedIndex === 0}
                        onClick={() => setSelectedIndex((i) => i - 1)}
                      >
                        ←
                      </button>
                      <span
                        style={{
                          fontSize: '12px',
                          fontWeight: 600,
                          color: 'var(--text-muted)',
                          padding: '0 4px',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {selectedIndex + 1} / {items.length}
                      </span>
                      <button
                        type="button"
                        className="btn btn-sm"
                        aria-label="Next shortlisted entry"
                        disabled={selectedIndex >= items.length - 1}
                        onClick={() => setSelectedIndex((i) => i + 1)}
                      >
                        →
                      </button>
                    </div>

                    <div
                      className="plasma-subtabs plasma-subtabs-discoverable"
                      role="group"
                      aria-label="Chronicles Workspace View"
                    >
                      <button
                        type="button"
                        className={`plasma-subtab ${workspaceView === 'copy_paste' ? 'active' : ''}`}
                        aria-pressed={workspaceView === 'copy_paste'}
                        onClick={() => setWorkspaceView('copy_paste')}
                      >
                        <FileText size={13} aria-hidden="true" style={{ marginRight: '4px', verticalAlign: '-2px' }} />
                        Copy-Paste View
                      </button>
                      <button
                        type="button"
                        className={`plasma-subtab ${workspaceView === 'preview' ? 'active' : ''}`}
                        aria-pressed={workspaceView === 'preview'}
                        onClick={() => setWorkspaceView('preview')}
                      >
                        <Eye size={13} aria-hidden="true" style={{ marginRight: '4px', verticalAlign: '-2px' }} />
                        Document Preview
                      </button>
                    </div>

                    {isAdmin &&
                      workspaceView === 'copy_paste' &&
                      (activeDisplayMode === 'image' ? (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={renderingImages}
                          onClick={() => setRenderNonce((n) => n + 1)}
                        >
                          <RefreshCw size={14} aria-hidden="true" />
                          {renderingImages ? 'Rendering…' : 'Re-render Images'}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={extracting}
                          onClick={() => handleExtractOnDemand(true)}
                        >
                          <Sparkles size={14} aria-hidden="true" />
                          {extracting
                            ? 'Extracting…'
                            : effectiveStatus === 'ready'
                              ? 'Re-extract'
                              : 'Extract Text'}
                        </button>
                      ))}
                  </div>
                </div>

                {/* Shared Metadata Copy Strip + Always-Visible #181818 QR Code (visible in BOTH Copy-Paste View & Document Preview) */}
                <ChroniclesMetadataBar
                  submissionMeta={{
                    title: displayEntryTitle,
                    authorsText: teamMeta.authorsText,
                    teamName: currentItem.team_name ?? null,
                    college: teamMeta.collegeText || currentItem.college,
                    department: currentItem.department,
                  }}
                  driveFileId={currentItem.drive_file_id}
                  previewUrl={currentItem.drive_preview_url}
                  statusLabel={
                    workspaceView === 'preview'
                      ? 'Document Preview & Candidate Details'
                      : activeDisplayMode === 'image'
                        ? `Poster Images (${renderedImages.length})`
                        : `Selectable Text (${effectiveBlocks?.length ?? 0} block${(effectiveBlocks?.length ?? 0) === 1 ? '' : 's'})`
                  }
                />

                {workspaceView === 'preview' ? (
                  <DriveEmbedViewer
                    previewUrl={currentItem.drive_preview_url}
                    fileId={currentItem.drive_file_id}
                    title={displayEntryTitle || currentItem.participant_name}
                    hideToolbarExternalLink={true}
                    allowForceRefresh={isAdmin}
                    preferSelectableText={true}
                    structuredBlocks={effectiveBlocks}
                    screeningMediaContext={{
                      submissionId: currentItem.submission_id,
                      slotKey: 'primary',
                    }}
                  />
                ) : (
                  <StructuredCopyReader
                    blocks={effectiveBlocks}
                    status={effectiveStatus}
                    driveFileId={currentItem.drive_file_id}
                    previewUrl={currentItem.drive_preview_url}
                    submissionId={currentItem.submission_id}
                    displayMode={activeDisplayMode}
                    renderedImages={renderedImages}
                    imageLoading={renderingImages}
                    imageError={imageError}
                    hideMetaBar={true}
                    clientStatusMessage={
                      clientExtractStatusById[currentItem.submission_id]?.message ?? null
                    }
                    submissionMeta={{
                      title: displayEntryTitle,
                      authorsText: teamMeta.authorsText,
                      teamName: currentItem.team_name ?? null,
                      college: teamMeta.collegeText || currentItem.college,
                      department: currentItem.department,
                    }}
                  />
                )}

                <div style={{ display: 'flex', gap: '10px' }}>
                  <button
                    type="button"
                    className="btn"
                    style={{ flex: 1 }}
                    disabled={selectedIndex === 0}
                    onClick={() => setSelectedIndex((i) => i - 1)}
                  >
                    ← Previous
                  </button>
                  <button
                    type="button"
                    className="btn"
                    style={{ flex: 1 }}
                    disabled={selectedIndex >= items.length - 1}
                    onClick={() => setSelectedIndex((i) => i + 1)}
                  >
                    Next →
                  </button>
                </div>
              </section>
            </div>
          );
        })()}
      </div>
    </div>
  );
}
