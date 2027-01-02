import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Archive, Award, BookmarkCheck, ChevronDown, ChevronRight, ExternalLink, FolderOpen, PlayCircle, RefreshCw } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { isVideoSubmissionType } from '../../config/fileTypes';
import { useAuth } from '../../hooks/useAuth';
import { useEventContext } from '../../hooks/useEventContext';
import { fetchActiveRubric } from '../../services/eventService';
import {
  fetchJudgeQueue,
  fetchTeamHeadDriveFolders,
  fetchTeamHeadQueue,
  submitJudgeEvaluation,
  warmScreeningPreviews,
} from '../../services/evaluationService';
import { fetchRankingJudgeStats, syncFinalistDriveFolder } from '../../services/rankingService';
import {
  clearScreeningMediaCache,
  prefetchScreeningMediaQueue,
} from '../../utils/screeningMediaCache';
import {
  JudgeSubmissionItem,
  RankingJudgeStat,
  RubricVersion,
  TeamHeadDriveFolder,
  TeamHeadSubmissionItem,
} from '../../types/domain';
import { buildDriveFolderUrl } from '../../utils/driveUrl';
import { CriterionDraftValue } from '../../utils/scoring';
import {
  computeJudgeCompletionSummary,
  computeSubmissionAverageSummary,
} from '../../utils/scoreAggregation';
import { DriveEmbedViewer } from './DriveEmbedViewer';
import { RubricPanel } from './RubricPanel';
import { StructuredCopyReader } from './StructuredCopyReader';
import { TeamHeadSidebar } from './TeamHeadSidebar';

function isVideoFilename(filename?: string | null): boolean {
  return /\.(mp4|mov|webm|mkv|avi|m4v)(\?|$)/i.test(filename ?? '');
}

function resolveExtraFilesForItem(
  item: JudgeSubmissionItem | TeamHeadSubmissionItem | null | undefined,
) {
  if (!item) return [];
  if (item.extra_files && item.extra_files.length > 0) {
    return item.extra_files;
  }
  if (item.extra_drive_file_id || item.extra_drive_preview_url) {
    return [
      {
        slot_key: 'slot-1',
        heading: item.extra_file_heading || 'Additional File',
        drive_file_id: item.extra_drive_file_id ?? null,
        drive_preview_url: item.extra_drive_preview_url ?? null,
        original_filename: item.extra_original_filename ?? 'additional-file',
      },
    ];
  }
  return [];
}

export function ScreeningWorkspace() {
  const [searchParams, setSearchParams] = useSearchParams();
  const { profile, eventRoles = [], hasRoleForEvent } = useAuth();
  const { selectedEvent, selectedRound, setSelectedRound } = useEventContext();

  const isAdmin = Boolean(profile?.is_platform_admin);
  const isJudge = selectedEvent ? hasRoleForEvent(selectedEvent.id, 'judge') : false;
  const isTeamHead = selectedEvent ? hasRoleForEvent(selectedEvent.id, 'team_head') : false;
  const isJudgeManualOverride = Boolean(
    selectedEvent &&
    (eventRoles ?? []).some(
      (r) =>
        r.event_id === selectedEvent.id &&
        r.role === 'judge' &&
        r.is_active &&
        Boolean(r.allow_manual_score_entry),
    ),
  );

  // Initialize directly from active event roles so Team Heads land in oversight without flashing Judge view first
  const [viewMode, setViewMode] = useState<'judge' | 'team_head'>(() =>
    isJudge ? 'judge' : isTeamHead || isAdmin ? 'team_head' : 'judge',
  );

  useEffect(() => {
    if (isJudge) setViewMode('judge');
    else if (isTeamHead || isAdmin) setViewMode('team_head');
  }, [selectedEvent?.id, isJudge, isTeamHead, isAdmin]);

  const [judgeQueue, setJudgeQueue] = useState<JudgeSubmissionItem[]>([]);
  const [teamHeadQueue, setTeamHeadQueue] = useState<TeamHeadSubmissionItem[]>([]);
  const [teamHeadJudgeStats, setTeamHeadJudgeStats] = useState<RankingJudgeStat[]>([]);
  const [teamHeadDriveFolders, setTeamHeadDriveFolders] = useState<TeamHeadDriveFolder[]>([]);
  const [rubric, setRubric] = useState<RubricVersion | null>(null);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [pendingOnly, setPendingOnly] = useState(false);
  const [previewFileSlot, setPreviewFileSlot] = useState<string>('primary');
  const [lastViewedSubmissionId, setLastViewedSubmissionId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isMobileCompact, setIsMobileCompact] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 768 : false,
  );
  const [mobileDriveFoldersOpen, setMobileDriveFoldersOpen] = useState(false);
  const [mobileDetailsOpen, setMobileDetailsOpen] = useState(false);
  const [syncingFinalistFolder, setSyncingFinalistFolder] = useState(false);
  const [finalistFolderNotice, setFinalistFolderNotice] = useState<string | null>(null);
  const autoPositionedContextRef = useRef<string | null>(null);

  useEffect(() => {
    const handleResize = () => {
      setIsMobileCompact(window.innerWidth <= 768);
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const resumeStorageKey =
    profile && selectedEvent
      ? `kriti_judge_resume_${profile.id}_${selectedEvent.id}_${selectedRound}`
      : null;

  // Respect explicit ?round= query param when navigated from View Scores links
  useEffect(() => {
    const roundParam = searchParams.get('round');
    if (
      selectedEvent?.round_mode === 'prelims_and_finals' &&
      (roundParam === 'prelims' || roundParam === 'finals') &&
      roundParam !== selectedRound
    ) {
      setSelectedRound(roundParam);
    }
  }, [searchParams, selectedEvent?.round_mode, selectedRound, setSelectedRound]);

  const loadWorkspace = useCallback(async () => {
    if (!selectedEvent) return;
    const canJudgeEvent = isJudge || isAdmin;
    const canOversightEvent = isTeamHead || isAdmin;
    if (!canJudgeEvent && !canOversightEvent) {
      setJudgeQueue([]);
      setTeamHeadQueue([]);
      setTeamHeadDriveFolders([]);
      setRubric(null);
      setError(null);
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const effectiveMode =
        viewMode === 'judge' && canJudgeEvent ? 'judge' : canOversightEvent ? 'team_head' : 'judge';

      const [activeRubric, items, driveFolders, jStats] = await Promise.all([
        fetchActiveRubric(selectedEvent.id, selectedRound),
        effectiveMode === 'judge'
          ? fetchJudgeQueue(selectedEvent.id, selectedRound)
          : fetchTeamHeadQueue(selectedEvent.id, selectedRound),
        effectiveMode === 'team_head'
          ? fetchTeamHeadDriveFolders(selectedEvent.id, selectedRound)
          : Promise.resolve([]),
        effectiveMode === 'team_head'
          ? fetchRankingJudgeStats(selectedEvent.id, selectedRound).catch(() => [])
          : Promise.resolve([]),
      ]);

      setRubric(activeRubric);
      if (effectiveMode === 'judge') {
        const q = (items as JudgeSubmissionItem[]).filter((i) => i.status !== 'archived');
        setJudgeQueue(q);
        setTeamHeadQueue([]);
        setTeamHeadJudgeStats([]);
        setTeamHeadDriveFolders([]);

        const savedId = resumeStorageKey ? localStorage.getItem(resumeStorageKey) : null;
        setLastViewedSubmissionId(savedId);

        const targetSubId = searchParams.get('submissionId');
        const contextKey = `${selectedEvent.id}:${selectedRound}:${viewMode}`;
        if (targetSubId) {
          setPendingOnly(false);
          const matchedIdx = q.findIndex((i) => i.submission_id === targetSubId);
          setCurrentIndex(matchedIdx >= 0 ? matchedIdx : 0);
          autoPositionedContextRef.current = contextKey;
        } else if (autoPositionedContextRef.current !== contextKey) {
          // Auto-resume at the first unevaluated submission (or last viewed if all scored)
          const firstPendingIdx = q.findIndex((i) => i.my_evaluation_id === null);
          const savedIdx = savedId ? q.findIndex((i) => i.submission_id === savedId) : -1;
          setCurrentIndex(firstPendingIdx >= 0 ? firstPendingIdx : savedIdx >= 0 ? savedIdx : 0);
          autoPositionedContextRef.current = contextKey;
        } else {
          setCurrentIndex((prev) => (prev < q.length ? prev : 0));
        }
      } else {
        const tq = (items as TeamHeadSubmissionItem[]).filter((i) => i.status !== 'archived');
        setTeamHeadQueue(tq);
        setTeamHeadJudgeStats(jStats as RankingJudgeStat[]);
        setJudgeQueue([]);
        setTeamHeadDriveFolders(driveFolders);
        const targetSubId = searchParams.get('submissionId');
        if (targetSubId) {
          const matchedIdx = tq.findIndex((i) => i.submission_id === targetSubId);
          setCurrentIndex(matchedIdx >= 0 ? matchedIdx : 0);
        } else {
          setCurrentIndex((prev) => (prev < tq.length ? prev : 0));
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load screening workspace');
    } finally {
      setLoading(false);
    }
  }, [selectedEvent, selectedRound, viewMode, isJudge, isAdmin, resumeStorageKey, searchParams]);

  useEffect(() => {
    loadWorkspace();
  }, [loadWorkspace]);

  const handleSyncFinalistFolder = useCallback(async () => {
    if (!selectedEvent) return;
    setSyncingFinalistFolder(true);
    setError(null);
    try {
      const res = await syncFinalistDriveFolder(selectedEvent.id, selectedRound);
      const folders = await fetchTeamHeadDriveFolders(selectedEvent.id, selectedRound);
      setTeamHeadDriveFolders(folders);
      setFinalistFolderNotice(
        `Synced ${res.totalShortlistedFiles} finalist file(s) to "${res.folderName}" (${res.copiedCount} copied, anyone with link can view).`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sync finalists folder');
    } finally {
      setSyncingFinalistFolder(false);
    }
  }, [selectedEvent, selectedRound]);

  const visibleJudgeQueue = useMemo(
    () =>
      pendingOnly ? judgeQueue.filter((item) => item.my_evaluation_id === null) : judgeQueue,
    [judgeQueue, pendingOnly],
  );
  const activeList = viewMode === 'judge' ? visibleJudgeQueue : teamHeadQueue;
  const safeIndex = activeList.length > 0 ? Math.min(currentIndex, activeList.length - 1) : 0;
  const currentItem = activeList[safeIndex] ?? null;
  const showSidebar = viewMode === 'team_head' && (isTeamHead || isAdmin);
  const oversightJudgeCompletion = useMemo(
    () => computeJudgeCompletionSummary(teamHeadQueue, teamHeadJudgeStats),
    [teamHeadQueue, teamHeadJudgeStats],
  );
  const currentOversightSummary = useMemo(() => {
    if (!currentItem || !('evaluations' in currentItem)) return null;
    return computeSubmissionAverageSummary(
      currentItem,
      rubric?.judging_criteria ?? [],
      oversightJudgeCompletion.eligibleJudgeIds,
    );
  }, [currentItem, rubric?.judging_criteria, oversightJudgeCompletion.eligibleJudgeIds]);
  const hiddenPartialCount =
    currentItem && 'evaluations' in currentItem
      ? currentItem.evaluations.filter(
          (ev) =>
            ev.is_active !== false &&
            !oversightJudgeCompletion.eligibleJudgeIds.has(ev.judge_profile_id),
        ).length
      : 0;

  useEffect(() => {
    setPreviewFileSlot('primary');
    setMobileDetailsOpen(false);
  }, [currentItem?.submission_id]);

  // Clear preview memory cache when switching event or persona/viewMode cleanly
  useEffect(() => {
    return () => {
      clearScreeningMediaCache();
    };
  }, [selectedEvent?.id, selectedRound, viewMode]);

  // Quietly trigger event-level preview warmup once per event in both Judge & Oversight modes
  const warmedEventsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const canWarm =
      (viewMode === 'team_head' && (isTeamHead || isAdmin)) ||
      (viewMode === 'judge' && (isJudge || isAdmin));
    if (!canWarm || !selectedEvent?.id || warmedEventsRef.current.has(selectedEvent.id)) {
      return;
    }
    const eventId = selectedEvent.id;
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
  }, [viewMode, isTeamHead, isJudge, isAdmin, selectedEvent?.id]);

  // Preload current submission's additional documents + neighbor abstracts & extra files cleanly
  useEffect(() => {
    if (loading || activeList.length === 0) return;
    const targets: Array<{ submissionId: string; slotKey?: string; title?: string }> = [];

    const active = activeList[safeIndex];
    if (active) {
      const activeTitle = viewMode === 'judge' ? `Submission ${active.blind_code}` : active.title;
      for (const ef of resolveExtraFilesForItem(active)) {
        if (!ef.drive_file_id || isVideoFilename(ef.original_filename)) continue;
        targets.push({
          submissionId: active.submission_id,
          slotKey: ef.slot_key,
          title: `${activeTitle} — ${ef.heading}`,
        });
      }
    }

    const neighborIndices = [safeIndex + 1, safeIndex - 1, safeIndex + 2].filter(
      (idx) => idx >= 0 && idx < activeList.length && idx !== safeIndex,
    );
    for (const idx of neighborIndices) {
      const item = activeList[idx];
      if (!item) continue;
      const itemTitle = viewMode === 'judge' ? `Submission ${item.blind_code}` : item.title;
      if (item.drive_file_id && !isVideoSubmissionType(item.submission_type)) {
        targets.push({
          submissionId: item.submission_id,
          slotKey: 'primary',
          title: itemTitle,
        });
      }
      for (const ef of resolveExtraFilesForItem(item)) {
        if (!ef.drive_file_id || isVideoFilename(ef.original_filename)) continue;
        targets.push({
          submissionId: item.submission_id,
          slotKey: ef.slot_key,
          title: `${itemTitle} — ${ef.heading}`,
        });
      }
    }

    if (targets.length > 0) {
      prefetchScreeningMediaQueue(targets);
    }
  }, [loading, activeList, safeIndex, viewMode]);

  const showDepartment = selectedEvent?.requires_department !== false;

  useEffect(() => {
    if (viewMode === 'judge' && resumeStorageKey && currentItem) {
      localStorage.setItem(resumeStorageKey, currentItem.submission_id);
      setLastViewedSubmissionId(currentItem.submission_id);
    }
  }, [viewMode, resumeStorageKey, currentItem]);

  const judgeScoredCount = useMemo(
    () => judgeQueue.filter((i) => i.my_evaluation_id !== null).length,
    [judgeQueue],
  );
  const judgePendingCount = judgeQueue.length - judgeScoredCount;
  const firstPendingSubmission = useMemo(
    () => judgeQueue.find((i) => i.my_evaluation_id === null) ?? null,
    [judgeQueue],
  );
  const savedLastItem = useMemo(
    () =>
      lastViewedSubmissionId
        ? judgeQueue.find((i) => i.submission_id === lastViewedSubmissionId) ?? null
        : null,
    [judgeQueue, lastViewedSubmissionId],
  );

  const clearDeepLinkParams = () => {
    if (
      searchParams.has('submissionId') ||
      searchParams.has('reevaluate') ||
      searchParams.has('round')
    ) {
      setSearchParams({}, { replace: true });
    }
  };

  const jumpToJudgeSubmission = (submissionId: string) => {
    clearDeepLinkParams();
    const idx = visibleJudgeQueue.findIndex((i) => i.submission_id === submissionId);
    if (idx >= 0) {
      setCurrentIndex(idx);
      return;
    }
    const fullIdx = judgeQueue.findIndex((i) => i.submission_id === submissionId);
    if (fullIdx >= 0) {
      setPendingOnly(false);
      setCurrentIndex(fullIdx);
    }
  };

  if (!selectedEvent) {
    return (
      <div className="card">
        <div className="alert info">Select an event from the top navigation to begin screening.</div>
      </div>
    );
  }

  if (!isJudge && !isTeamHead && !isAdmin) {
    return (
      <div className="card">
        <div className="alert warning">
          You do not hold a Judge or Team Head assignment for <strong>{selectedEvent.name}</strong>.
          Select an event where you hold staff permissions from the top menu.
        </div>
      </div>
    );
  }

  const handlePrev = () => {
    if (safeIndex > 0) {
      clearDeepLinkParams();
      setCurrentIndex(safeIndex - 1);
    }
  };

  const handleNext = () => {
    if (safeIndex < activeList.length - 1) {
      clearDeepLinkParams();
      setCurrentIndex(safeIndex + 1);
    }
  };

  const handleSubmitEval = async (params: {
    drafts: Record<string, CriterionDraftValue>;
    overallComment: string;
    isReevaluation: boolean;
    manualOverride?: boolean;
  }) => {
    if (!currentItem) return;
    await submitJudgeEvaluation({
      submissionId: currentItem.submission_id,
      drafts: params.drafts,
      overallComment: params.overallComment,
      isReevaluation: params.isReevaluation,
      manualOverride: params.manualOverride,
    });
    await loadWorkspace();
    if (!pendingOnly) {
      window.setTimeout(() => {
        setCurrentIndex((idx) => (idx < activeList.length - 1 ? idx + 1 : idx));
      }, 1400);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
      {(isJudge && (isTeamHead || isAdmin)) && (
        <div
          className="card"
          style={{
            padding: '10px 16px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '10px',
          }}
        >
          <span style={{ fontSize: '13px', fontWeight: 600 }}>
            Workspace Perspective ({selectedEvent.name}):
          </span>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }} role="group" aria-label="Workspace Perspective">
            <button
              type="button"
              className={`btn btn-sm ${viewMode === 'judge' ? 'btn-primary' : ''}`}
              aria-pressed={viewMode === 'judge'}
              onClick={() => {
                setViewMode('judge');
                setCurrentIndex(0);
              }}
            >
              Blinded Judge Scoring
            </button>
            <button
              type="button"
              className={`btn btn-sm ${viewMode === 'team_head' ? 'btn-primary' : ''}`}
              aria-pressed={viewMode === 'team_head'}
              onClick={() => {
                setViewMode('team_head');
                setCurrentIndex(0);
              }}
            >
              Team Head Oversight (With Participant Details)
            </button>
          </div>
        </div>
      )}

      {viewMode === 'team_head' && (isTeamHead || isAdmin) && (
        <div
          className="card"
          style={{
            padding: '10px 14px',
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
          }}
        >
          {isMobileCompact ? (
            <button
              type="button"
              aria-expanded={mobileDriveFoldersOpen}
              onClick={() => setMobileDriveFoldersOpen((o) => !o)}
              style={{
                width: '100%',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '8px',
                background: 'none',
                border: 'none',
                padding: 0,
                color: 'var(--text)',
                cursor: 'pointer',
                textAlign: 'left',
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12.5px', fontWeight: 700 }}>
                <FolderOpen size={14} color="var(--primary)" />
                Google Drive Folders ({teamHeadDriveFolders.length})
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '11.5px', color: 'var(--text-muted)' }}>
                {selectedRound === 'finals' ? 'Finals' : 'Prelims'}
                {mobileDriveFoldersOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
              </span>
            </button>
          ) : (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: '6px',
              }}
            >
              <span style={{ fontSize: '12.5px', fontWeight: 700 }}>
                Google Drive Folders
              </span>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                  {selectedEvent.name} • {selectedRound === 'finals' ? 'Finals' : 'Prelims'}
                </span>
                {isAdmin && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={syncingFinalistFolder}
                    onClick={handleSyncFinalistFolder}
                  >
                    <RefreshCw size={12} aria-hidden="true" />
                    {syncingFinalistFolder ? 'Syncing Finalists…' : 'Sync Finalists Folder'}
                  </button>
                )}
              </div>
            </div>
          )}

          {(!isMobileCompact || mobileDriveFoldersOpen) && (
            <>
              {isMobileCompact && isAdmin && (
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={syncingFinalistFolder}
                    onClick={handleSyncFinalistFolder}
                  >
                    <RefreshCw size={12} aria-hidden="true" />
                    {syncingFinalistFolder ? 'Syncing Finalists…' : 'Sync Finalists Folder'}
                  </button>
                </div>
              )}

              {finalistFolderNotice && (
                <div className="alert success" role="status" style={{ margin: 0, padding: '6px 10px', fontSize: '12px' }}>
                  {finalistFolderNotice}
                </div>
              )}

              {teamHeadDriveFolders.length > 0 ? (
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  {teamHeadDriveFolders.map((folder) => {
                    const isArchive = folder.scope === 'archive';
                    const isExtra = folder.scope === 'extra';
                    const isFinalists = folder.scope === 'finalists';
                    return (
                      <a
                        key={`${folder.scope}-${folder.folder_id}`}
                        href={buildDriveFolderUrl(folder.folder_id)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={`btn btn-sm ${
                          isArchive
                            ? 'drive-folder-pill archive'
                            : isFinalists
                              ? 'drive-folder-pill finalists'
                              : isExtra
                                ? 'drive-folder-pill extra'
                                : 'drive-folder-pill active'
                        }`}
                        title={
                          isArchive
                            ? 'Older superseded submission files moved to archive/'
                            : isFinalists
                              ? 'Shared copies of shortlisted finalist submissions (anyone with link can view)'
                              : isExtra
                                ? 'Active additional upload slot folder'
                                : 'Current event round submission folder'
                        }
                      >
                        {isArchive ? (
                          <Archive size={13} />
                        ) : isFinalists ? (
                          <Award size={13} />
                        ) : (
                          <FolderOpen size={13} />
                        )}
                        <span
                          className={`drive-folder-tag ${
                            isArchive ? 'archive' : isFinalists ? 'finalists' : isExtra ? 'extra' : 'active'
                          }`}
                        >
                          {isArchive ? 'Archive' : isFinalists ? 'Finalists' : isExtra ? 'Slot' : 'Active'}
                        </span>
                        <span>{folder.label}</span>
                        <ExternalLink size={11} />
                      </a>
                    );
                  })}
                </div>
              ) : (
                <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                  No files uploaded to Drive for this round yet — once submissions arrive (or Admin runs
                  Sync Folder Access under Storage Nodes), clickable event folder links appear here.
                </span>
              )}
            </>
          )}
        </div>
      )}

      {viewMode === 'judge' && !loading && judgeQueue.length > 0 && (
        <div
          className="card"
          style={{
            padding: '10px 16px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '10px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <span className="status-badge info">
              Progress: {judgeScoredCount} / {judgeQueue.length} Scored • {judgePendingCount}{' '}
              Pending
            </span>
            <button
              type="button"
              className={`btn btn-sm ${!pendingOnly ? 'btn-primary' : ''}`}
              aria-pressed={!pendingOnly}
              onClick={() => {
                setPendingOnly(false);
                setCurrentIndex(0);
              }}
            >
              All ({judgeQueue.length})
            </button>
            <button
              type="button"
              className={`btn btn-sm ${pendingOnly ? 'btn-primary' : ''}`}
              aria-pressed={pendingOnly}
              disabled={judgePendingCount === 0}
              onClick={() => {
                setPendingOnly(true);
                setCurrentIndex(0);
              }}
            >
              Pending Only ({judgePendingCount})
            </button>
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              flexWrap: 'wrap',
              flex: '1 1 min(100%, 240px)',
              minWidth: 0,
            }}
          >
            {firstPendingSubmission &&
              firstPendingSubmission.submission_id !== currentItem?.submission_id && (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => jumpToJudgeSubmission(firstPendingSubmission.submission_id)}
                >
                  <PlayCircle size={14} /> Resume Next Pending (#
                  {judgeQueue.findIndex(
                    (i) => i.submission_id === firstPendingSubmission.submission_id,
                  ) + 1}{' '}
                  · {firstPendingSubmission.blind_code})
                </button>
              )}
            {savedLastItem && savedLastItem.submission_id !== currentItem?.submission_id && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => jumpToJudgeSubmission(savedLastItem.submission_id)}
              >
                <BookmarkCheck size={14} /> Last Viewed ({savedLastItem.blind_code})
              </button>
            )}
            <select
              aria-label="Jump to Abstract"
              className="select"
              style={{
                flex: '1 1 210px',
                minWidth: 0,
                maxWidth: '100%',
                fontSize: '13px',
                padding: '6px 8px',
              }}
              value={currentItem?.submission_id ?? ''}
              onChange={(e) => jumpToJudgeSubmission(e.target.value)}
            >
              {judgeQueue.map((item, idx) => (
                <option key={item.submission_id} value={item.submission_id}>
                  #{idx + 1} · {item.blind_code}
                  {showDepartment && item.department ? ` · ${item.department}` : ''} (
                  {item.my_evaluation_id
                    ? `✓ ${item.my_total_weighted_score}`
                    : 'Pending'}
                  )
                </option>
              ))}
            </select>
          </div>
        </div>
      )}

      {error && (
        <div className="alert error" role="alert">
          {error}
        </div>
      )}

      {loading ? (
        <div
          className="card"
          role="status"
          aria-live="polite"
          style={{ display: 'flex', alignItems: 'center', gap: '12px' }}
        >
          <div className="spinner" aria-hidden="true" style={{ width: '24px', height: '24px' }} />
          <span>Loading submissions and rubric...</span>
        </div>
      ) : activeList.length === 0 ? (
        <div className="card">
          {viewMode === 'judge' && pendingOnly && judgeQueue.length > 0 ? (
            <div
              className="alert success"
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' }}
            >
              <span>
                All {judgeQueue.length} submitted abstract(s) for{' '}
                <strong>{selectedEvent.name}</strong> ({selectedRound} round) have been scored!
              </span>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => {
                  setPendingOnly(false);
                  setCurrentIndex(0);
                }}
              >
                Show All Submissions ({judgeQueue.length})
              </button>
            </div>
          ) : (
            <div className="alert info">
              No submitted entries are available yet for <strong>{selectedEvent.name}</strong> (
              {selectedRound} round).
            </div>
          )}
        </div>
      ) : (
        <div className={`screening-layout ${showSidebar ? 'with-sidebar' : ''}`}>
          {showSidebar && (
            <TeamHeadSidebar
              submissions={teamHeadQueue}
              selectedSubmissionId={currentItem?.submission_id ?? null}
              onSelectSubmission={(id) => {
                const idx = teamHeadQueue.findIndex((s) => s.submission_id === id);
                if (idx >= 0) setCurrentIndex(idx);
              }}
            />
          )}

          {/* Left Panel: Document / Kakatiya / Video Preview + Prev/Next */}
          <section className="preview-panel">
            <div
              style={{
                borderBottom: '2px solid var(--border)',
                paddingBottom: '12px',
                marginBottom: '14px',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '10px',
                  flexWrap: 'wrap',
                }}
              >
                <h2 style={{ fontSize: '18px', fontWeight: 700 }}>
                  {viewMode === 'judge'
                    ? `Submission ${currentItem.blind_code}`
                    : currentItem.title}
                </h2>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  {showDepartment && currentItem.department && (
                    <span className="status-badge pending" title="Canonical Specialty Department">
                      Dept: {currentItem.department}
                    </span>
                  )}
                  <span className="status-badge info">
                    Blind ID: {currentItem.blind_code}
                  </span>
                </div>
              </div>

              {viewMode === 'team_head' && 'participant_name' in currentItem && (
                <div style={{ marginTop: '8px' }}>
                  {isMobileCompact && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      aria-expanded={mobileDetailsOpen}
                      onClick={() => setMobileDetailsOpen((o) => !o)}
                      style={{
                        width: '100%',
                        justifyContent: 'space-between',
                        fontSize: '12px',
                        padding: '6px 10px',
                      }}
                    >
                      <span
                        style={{
                          minWidth: 0,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        Participant Details • {currentItem.participant_name}
                      </span>
                      {mobileDetailsOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    </button>
                  )}

                  {(!isMobileCompact || mobileDetailsOpen) && (
                    <div
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        gap: '12px',
                        fontSize: '12px',
                        color: 'var(--text-muted)',
                        marginTop: isMobileCompact ? '8px' : '6px',
                      }}
                    >
                      <span>
                        <strong style={{ color: 'var(--text)' }}>Delegate:</strong>{' '}
                        {currentItem.participant_name}
                      </span>
                      <span>
                        <strong style={{ color: 'var(--text)' }}>Email:</strong>{' '}
                        {currentItem.participant_email}
                      </span>
                      {currentItem.college && (
                        <span>
                          <strong style={{ color: 'var(--text)' }}>College:</strong>{' '}
                          {currentItem.college}
                        </span>
                      )}
                      {showDepartment && currentItem.department && (
                        <span>
                          <strong style={{ color: 'var(--text)' }}>Dept:</strong>{' '}
                          {currentItem.department}
                        </span>
                      )}
                      {(currentItem.team_name ||
                        (currentItem.team_members && currentItem.team_members.length > 0)) && (
                          <span>
                            <strong style={{ color: 'var(--text)' }}>Team:</strong>{' '}
                            {currentItem.team_name || 'Assigned Team'}
                            {currentItem.team_members && currentItem.team_members.length > 0
                              ? ` (${currentItem.team_members.map((m) => m.full_name).filter(Boolean).join(', ')})`
                              : ''}
                          </span>
                        )}
                      {currentItem.drive_folder_id && (
                        <a
                          href={buildDriveFolderUrl(currentItem.drive_folder_id)}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="btn btn-sm"
                          style={{ padding: '4px 10px', fontSize: '12px' }}
                        >
                          <FolderOpen size={13} /> Open Event Folder <ExternalLink size={11} />
                        </a>
                      )}
                      {(() => {
                        const folderLinks: Array<{ id: string; heading: string }> = [];
                        const seenFolders = new Set<string>(
                          currentItem.drive_folder_id ? [currentItem.drive_folder_id] : [],
                        );
                        for (const ef of currentItem.extra_files ?? []) {
                          if (ef.drive_folder_id && !seenFolders.has(ef.drive_folder_id)) {
                            seenFolders.add(ef.drive_folder_id);
                            folderLinks.push({ id: ef.drive_folder_id, heading: ef.heading });
                          }
                        }
                        if (
                          folderLinks.length === 0 &&
                          currentItem.extra_drive_folder_id &&
                          !seenFolders.has(currentItem.extra_drive_folder_id)
                        ) {
                          folderLinks.push({
                            id: currentItem.extra_drive_folder_id,
                            heading: currentItem.extra_file_heading || 'Additional',
                          });
                        }
                        return folderLinks.map((fl) => (
                          <a
                            key={fl.id}
                            href={buildDriveFolderUrl(fl.id)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="btn btn-sm"
                            style={{ padding: '4px 10px', fontSize: '12px' }}
                          >
                            <FolderOpen size={13} /> Open {fl.heading} Folder <ExternalLink size={11} />
                          </a>
                        ));
                      })()}
                    </div>
                  )}
                </div>
              )}
            </div>

            {(() => {
              const extraFilesList = resolveExtraFilesForItem(currentItem);
              const activeExtra =
                extraFilesList.find((ef) => ef.slot_key === previewFileSlot) ?? null;

              return (
                <>
                  {extraFilesList.length > 0 && (
                    <div
                      style={{
                        display: 'flex',
                        gap: '8px',
                        flexWrap: 'wrap',
                        marginBottom: '10px',
                      }}
                      role="tablist"
                      aria-label="Submission Files"
                    >
                      <button
                        type="button"
                        role="tab"
                        aria-selected={!activeExtra}
                        className={`btn btn-sm ${!activeExtra ? 'btn-primary' : ''}`}
                        onClick={() => setPreviewFileSlot('primary')}
                      >
                        {isVideoSubmissionType(currentItem.submission_type)
                          ? 'Primary Video'
                          : 'Primary Submission'}
                      </button>
                      {extraFilesList.map((ef) => (
                        <button
                          key={ef.slot_key}
                          type="button"
                          role="tab"
                          aria-selected={previewFileSlot === ef.slot_key}
                          className={`btn btn-sm ${previewFileSlot === ef.slot_key ? 'btn-primary' : ''}`}
                          onClick={() => setPreviewFileSlot(ef.slot_key)}
                        >
                          {ef.heading}
                        </button>
                      ))}
                    </div>
                  )}

                  {activeExtra ? (
                    <DriveEmbedViewer
                      key={`${currentItem.submission_id}-${activeExtra.slot_key}`}
                      previewUrl={activeExtra.drive_preview_url ?? null}
                      fileId={activeExtra.drive_file_id ?? null}
                      title={
                        viewMode === 'judge'
                          ? `Submission ${currentItem.blind_code} — ${activeExtra.heading}`
                          : `${currentItem.title} — ${activeExtra.heading}`
                      }
                      isVideo={isVideoFilename(activeExtra.original_filename)}
                      hideExternalLink={viewMode === 'judge'}
                      allowForceRefresh={isAdmin && viewMode === 'team_head'}
                      screeningMediaContext={{
                        submissionId: currentItem.submission_id,
                        slotKey: activeExtra.slot_key,
                      }}
                    />
                  ) : currentItem.preview_mode === 'structured_copy' &&
                    currentItem.submission_type === 'document' ? (
                    <StructuredCopyReader
                      blocks={currentItem.structured_content}
                      status={currentItem.structured_status}
                      driveFileId={currentItem.drive_file_id}
                      previewUrl={currentItem.drive_preview_url}
                      hideExternalLinks={viewMode === 'judge'}
                    />
                  ) : (
                    <DriveEmbedViewer
                      key={`${currentItem.submission_id}-primary`}
                      previewUrl={currentItem.drive_preview_url ?? currentItem.drive_url}
                      fileId={currentItem.drive_file_id}
                      title={
                        viewMode === 'judge'
                          ? `Submission ${currentItem.blind_code}`
                          : currentItem.title
                      }
                      isVideo={isVideoSubmissionType(currentItem.submission_type)}
                      hideExternalLink={viewMode === 'judge'}
                      allowForceRefresh={isAdmin && viewMode === 'team_head'}
                      screeningMediaContext={{
                        submissionId: currentItem.submission_id,
                        slotKey: 'primary',
                      }}
                    />
                  )}
                </>
              );
            })()}

            <div style={{ display: 'flex', gap: '10px', marginTop: '14px' }}>
              <button
                type="button"
                className="btn"
                style={{ flex: 1 }}
                disabled={safeIndex === 0}
                onClick={handlePrev}
              >
                ← Previous
              </button>
              <button
                type="button"
                className="btn"
                style={{ flex: 1 }}
                disabled={safeIndex >= activeList.length - 1}
                onClick={handleNext}
              >
                Next →
              </button>
            </div>
          </section>

          {/* Right Panel: Rubric Scoring (or Team Head Score Breakdown) */}
          {viewMode === 'judge' && 'my_scores' in currentItem ? (
            <RubricPanel
              key={`${selectedEvent.id}-${currentItem.submission_id}`}
              submissionId={currentItem.submission_id}
              rubricTitle={rubric?.title ?? 'Rubric Scoring'}
              criteria={rubric?.judging_criteria ?? []}
              allowReevaluation={selectedEvent.allow_reevaluation}
              manualOverrideEnabled={isJudgeManualOverride}
              existingEvaluationId={currentItem.my_evaluation_id}
              existingScores={currentItem.my_scores}
              existingOverallComment={currentItem.my_overall_comment}
              progressLabel={`Document ${safeIndex + 1} of ${activeList.length}`}
              initialOpenReeval={
                searchParams.get('reevaluate') === '1' &&
                searchParams.get('submissionId') === currentItem.submission_id
              }
              onSubmitEvaluation={async (evalParams) => {
                if (searchParams.has('reevaluate')) {
                  setSearchParams({}, { replace: true });
                }
                await handleSubmitEval(evalParams);
              }}
            />
          ) : (
            <aside className="details-panel">
              <div className="section-header" style={{ marginBottom: '12px' }}>
                <div>
                  <span>Evaluation Overview</span>
                  {currentOversightSummary?.averageTotal !== null &&
                    currentOversightSummary?.averageTotal !== undefined && (
                      <div style={{ fontSize: '11.5px', color: 'var(--primary)', fontWeight: 700 }}>
                        Complete Judges Avg: {currentOversightSummary.averageTotal}
                      </div>
                    )}
                </div>
                <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                  Read-Only
                </span>
              </div>
              <div className="rubric-scroll">
                {(currentOversightSummary?.eligibleEvals ?? []).length === 0 ? (
                  <div className="alert warning">
                    {hiddenPartialCount > 0
                      ? `Waiting for complete judge evaluations (${hiddenPartialCount} partial or excluded judge score(s) omitted until all submissions are scored).`
                      : 'No completed judge evaluations submitted yet.'}
                  </div>
                ) : (
                  <>
                    {(currentOversightSummary?.eligibleEvals ?? []).map((ev) => (
                      <div
                        key={ev.evaluation_id}
                        style={{
                          border: '1px solid var(--border)',
                          borderRadius: '6px',
                          padding: '12px',
                          marginBottom: '10px',
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            marginBottom: '8px',
                          }}
                        >
                          <strong style={{ fontSize: '13px' }}>{ev.judge_name}</strong>
                          <span className="status-badge completed">
                            Total: {ev.total_weighted_score}
                          </span>
                        </div>
                        {(rubric?.judging_criteria ?? []).map((c) => {
                          const match = ev.scores.find((s) => s.criterion_id === c.id);
                          return (
                            <div
                              key={c.id}
                              style={{
                                display: 'flex',
                                justifyContent: 'space-between',
                                fontSize: '12px',
                                padding: '3px 0',
                                borderBottom: '1px dashed var(--border-hairline)',
                              }}
                            >
                              <span>{c.name}</span>
                              <strong>{match?.score_label ?? match?.score_numeric ?? '—'}</strong>
                            </div>
                          );
                        })}
                        {ev.overall_comment && (
                          <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '6px' }}>
                            Note: {ev.overall_comment}
                          </div>
                        )}
                      </div>
                    ))}
                    {hiddenPartialCount > 0 && (
                      <div className="alert info" style={{ fontSize: '11.5px', padding: '8px 10px' }}>
                        +{hiddenPartialCount} partial or excluded judge score(s) hidden until judge
                        completes all submissions.
                      </div>
                    )}
                  </>
                )}
              </div>
              <div style={{ fontSize: '12px', color: 'var(--text-muted)', textAlign: 'center' }}>
                Document {safeIndex + 1} of {activeList.length}
              </div>
            </aside>
          )}
        </div>
      )}
    </div>
  );
}

