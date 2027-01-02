import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BarChart3,
  CheckSquare,
  Download,
  EyeOff,
  FolderOpen,
  LockOpen,
  Megaphone,
  RotateCcw,
  Search,
  Users,
  X,
} from 'lucide-react';
import { useAuth } from '../../hooks/useAuth';
import { useEventContext } from '../../hooks/useEventContext';
import { fetchActiveRubric, upsertEvent } from '../../services/eventService';
import { fetchTeamHeadQueue } from '../../services/evaluationService';
import {
  bulkExcludeIncompleteJudges,
  fetchEventRankings,
  fetchRankingJudgeStats,
  publishShortlistNotifications,
  revokeAllPublishedFinalists,
  revokeIndividualFinalist,
  setRankingJudgeExclusion,
  syncFinalistDriveFolder,
  toggleIndividualFinalist,
  updateFinalistsBatchRange,
} from '../../services/rankingService';
import {
  JudgingCriterion,
  RankingJudgeStat,
  RankingRow,
  TeamHeadSubmissionItem,
} from '../../types/domain';
import { downloadCsv } from '../../utils/exportCsv';
import { buildRankingExportTable } from '../../utils/rankingExport';
import { formatAccountIdentifier } from '../../utils/usernameAuth';
import { ConfirmModal } from '../common/ConfirmModal';

type RankingRowFilter = 'all' | 'finalists' | 'published' | 'draft';

export function RankingDashboard() {
  const { profile, hasRoleForEvent } = useAuth();
  const { selectedEvent, selectedRound, refreshEvents } = useEventContext();
  const isAdmin = Boolean(profile?.is_platform_admin);
  const canViewRankings = selectedEvent
    ? isAdmin || hasRoleForEvent(selectedEvent.id, 'team_head')
    : false;

  const [rows, setRows] = useState<RankingRow[]>([]);
  const [judgeStats, setJudgeStats] = useState<RankingJudgeStat[]>([]);
  const [teamHeadItems, setTeamHeadItems] = useState<TeamHeadSubmissionItem[]>([]);
  const [criteria, setCriteria] = useState<JudgingCriterion[]>([]);
  const [showJudgeStats, setShowJudgeStats] = useState(false);
  const [showBatchRange, setShowBatchRange] = useState(false);
  const [includePartialJudges, setIncludePartialJudges] = useState(false);
  const [rowFilter, setRowFilter] = useState<RankingRowFilter>('all');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  // Group shortlisting range controls (e.g., Rank 1 to 25)
  const [rankFrom, setRankFrom] = useState(1);
  const [rankTo, setRankTo] = useState(25);
  const [includeTies, setIncludeTies] = useState(true);
  const [previewActive, setPreviewActive] = useState(false);
  const [confirmBatchMode, setConfirmBatchMode] = useState<'add_range' | 'replace_with_range' | null>(
    null,
  );
  const [confirmPublishAction, setConfirmPublishAction] = useState<'publish' | 'revoke_all' | null>(
    null,
  );
  const [busyAction, setBusyAction] = useState(false);

  const loadRankings = useCallback(async () => {
    if (!selectedEvent) return;
    if (!canViewRankings) {
      setRows([]);
      setJudgeStats([]);
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [data, stats, rv, queue] = await Promise.all([
        fetchEventRankings(selectedEvent.id, selectedRound, { includePartialJudges }),
        fetchRankingJudgeStats(selectedEvent.id, selectedRound),
        fetchActiveRubric(selectedEvent.id, selectedRound),
        fetchTeamHeadQueue(selectedEvent.id, selectedRound),
      ]);
      setRows(data);
      setJudgeStats(stats);
      setCriteria(rv?.judging_criteria ?? []);
      setTeamHeadItems(queue);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed loading rankings');
    } finally {
      setLoading(false);
    }
  }, [selectedEvent, selectedRound, canViewRankings, includePartialJudges]);

  useEffect(() => {
    setIncludePartialJudges(false);
  }, [selectedEvent?.id, selectedRound]);

  useEffect(() => {
    loadRankings();
    setPreviewActive(false);
  }, [loadRankings]);

  const previewMatchedIds = useMemo(() => {
    if (!previewActive) return new Set<string>();
    const ids = new Set<string>();
    rows.forEach((r, idx) => {
      if (r.avg_weighted_score === null) return;
      const inRange = includeTies
        ? r.rank_position >= rankFrom && r.rank_position <= rankTo
        : idx + 1 >= rankFrom && idx + 1 <= rankTo;
      if (inRange) ids.add(r.participant_id);
    });
    return ids;
  }, [rows, previewActive, rankFrom, rankTo, includeTies]);

  const finalistCount = useMemo(() => rows.filter((r) => r.is_finalist).length, [rows]);
  const publishedCount = useMemo(
    () => rows.filter((r) => r.is_finalist && r.finalist_published).length,
    [rows],
  );
  const draftShortlistCount = finalistCount - publishedCount;
  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (rowFilter === 'finalists' && !r.is_finalist) return false;
      if (rowFilter === 'published' && !(r.is_finalist && r.finalist_published)) return false;
      if (rowFilter === 'draft' && !(r.is_finalist && !r.finalist_published)) return false;
      if (!q) return true;
      const teamMemberText = (r.team_members ?? [])
        .map((m) => m.full_name ?? '')
        .join(' ')
        .toLowerCase();
      return (
        (r.blind_code ?? '').toLowerCase().includes(q) ||
        r.participant_name.toLowerCase().includes(q) ||
        r.participant_email.toLowerCase().includes(q) ||
        (r.department ?? '').toLowerCase().includes(q) ||
        (r.college ?? '').toLowerCase().includes(q) ||
        (r.team_name ?? '').toLowerCase().includes(q) ||
        teamMemberText.includes(q) ||
        r.title.toLowerCase().includes(q)
      );
    });
  }, [rows, rowFilter, search]);
  const excludedJudges = useMemo(
    () => judgeStats.filter((j) => j.is_excluded),
    [judgeStats],
  );
  const partialNonExcludedCount = useMemo(
    () => judgeStats.filter((j) => !j.is_complete && !j.is_excluded && j.evaluated_count > 0).length,
    [judgeStats],
  );
  const hasIncompleteIncludedJudge = useMemo(
    () => judgeStats.some((j) => !j.is_complete && !j.is_excluded),
    [judgeStats],
  );

  const handleToggleJudgeExclusion = async (stat: RankingJudgeStat) => {
    if (!selectedEvent) return;
    setBusyAction(true);
    setError(null);
    try {
      const nextExcluded = !stat.is_excluded;
      await setRankingJudgeExclusion({
        eventId: selectedEvent.id,
        round: selectedRound,
        judgeProfileId: stat.judge_profile_id,
        excluded: nextExcluded,
      });
      setStatusMsg(
        nextExcluded
          ? `Excluded ${stat.judge_name}'s scores from ranking averages & batch shortlisting (scores preserved in View Scores).`
          : `Re-included ${stat.judge_name}'s scores in ranking averages.`,
      );
      await loadRankings();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update judge ranking inclusion');
    } finally {
      setBusyAction(false);
    }
  };

  const handleBulkExcludeIncomplete = async (excludeIncomplete: boolean) => {
    if (!selectedEvent) return;
    setBusyAction(true);
    setError(null);
    try {
      const count = await bulkExcludeIncompleteJudges({
        eventId: selectedEvent.id,
        round: selectedRound,
        excludeIncomplete,
      });
      setStatusMsg(
        excludeIncomplete
          ? `Excluded ${count} incomplete judge(s) from ranking calculations.`
          : 'Re-included all judges in ranking calculations.',
      );
      await loadRankings();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update judge ranking exclusions');
    } finally {
      setBusyAction(false);
    }
  };

  const handleBatchConfirm = async () => {
    if (!selectedEvent || !confirmBatchMode) return;
    setBusyAction(true);
    setError(null);
    try {
      const res = await updateFinalistsBatchRange({
        eventId: selectedEvent.id,
        mode: confirmBatchMode,
        rankFrom,
        rankTo,
        includeTies,
        includePartialJudges,
      });
      setConfirmBatchMode(null);
      setPreviewActive(false);
      setStatusMsg(
        `Shortlist updated: ${res.selectedCount} participant(s) marked as finalists in range ${rankFrom}–${rankTo}.`,
      );
      await loadRankings();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Shortlist update failed');
    } finally {
      setBusyAction(false);
    }
  };

  const handleToggleIndividual = async (row: RankingRow) => {
    if (!selectedEvent) return;
    setBusyAction(true);
    setError(null);
    try {
      await toggleIndividualFinalist({
        eventId: selectedEvent.id,
        participantId: row.participant_id,
        isFinalist: !row.is_finalist,
      });
      setStatusMsg(
        `${row.participant_name} ${!row.is_finalist ? 'shortlisted in draft (click Publish Shortlist to notify delegates)' : 'removed from shortlist'}.`,
      );
      await loadRankings();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update finalist status');
    } finally {
      setBusyAction(false);
    }
  };

  const handleRevokeIndividual = async (row: RankingRow) => {
    if (!selectedEvent) return;
    setBusyAction(true);
    setError(null);
    try {
      await revokeIndividualFinalist(selectedEvent.id, row.participant_id);
      setStatusMsg(
        `Shortlist revoked for ${row.participant_name}. Their dashboard reverted to "Final submission received".`,
      );
      await loadRankings();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to revoke finalist');
    } finally {
      setBusyAction(false);
    }
  };

  const handleConfirmPublishOrRevokeAll = async () => {
    if (!selectedEvent || !confirmPublishAction) return;
    setBusyAction(true);
    setError(null);
    try {
      if (confirmPublishAction === 'publish') {
        const res = await publishShortlistNotifications(selectedEvent.id);
        setStatusMsg(
          `Published Shortlist & "Evaluation Completed" status to ${res.publishedCount} shortlisted delegate(s). Non-shortlisted delegates remain on "Final submission received".`,
        );
      } else {
        const res = await revokeAllPublishedFinalists(selectedEvent.id);
        setStatusMsg(
          `Revoked published shortlist & evaluation status for ${res.revokedCount} delegate(s). Their dashboard reverted to "Final submission received".`,
        );
      }
      setConfirmPublishAction(null);
      await loadRankings();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setBusyAction(false);
    }
  };

  const handleToggleFinalsWindow = async () => {
    if (!selectedEvent) return;
    setBusyAction(true);
    try {
      await upsertEvent({
        id: selectedEvent.id,
        finals_submission_open: !selectedEvent.finals_submission_open,
      });
      await refreshEvents();
      setStatusMsg(
        !selectedEvent.finals_submission_open
          ? 'Finals submission window is now OPEN for shortlisted finalists.'
          : 'Finals submission window is now CLOSED.',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed updating finals status');
    } finally {
      setBusyAction(false);
    }
  };

  const handleSyncFinalistDriveFolder = async () => {
    if (!selectedEvent) return;
    setBusyAction(true);
    setError(null);
    try {
      const res = await syncFinalistDriveFolder(selectedEvent.id, selectedRound);
      setStatusMsg(
        `Finalists Drive folder "${res.folderName}" synced (${res.totalShortlistedFiles} file(s); ${res.copiedCount} copied, ${res.skippedExistingCount} already present, ${res.removedCount} removed). Anyone with the link can view.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sync Finalists Drive folder');
    } finally {
      setBusyAction(false);
    }
  };

  const showDepartment = selectedEvent?.requires_department !== false;

  const handleExportCsv = () => {
    if (!selectedEvent) return;
    const { headers, csvRows } = buildRankingExportTable({
      rows,
      judgeStats,
      teamHeadItems,
      criteria,
      showDepartment,
      finalistsOnly: false,
      includePartialJudges,
    });
    downloadCsv(`${selectedEvent.slug}_${selectedRound}_rankings.csv`, headers, csvRows);
  };

  const handleExportFinalistsCsv = () => {
    if (!selectedEvent) return;
    const { headers, csvRows } = buildRankingExportTable({
      rows,
      judgeStats,
      teamHeadItems,
      criteria,
      showDepartment,
      finalistsOnly: true,
      includePartialJudges,
    });
    downloadCsv(`${selectedEvent.slug}_${selectedRound}_finalists.csv`, headers, csvRows);
  };

  if (!selectedEvent) {
    return (
      <div className="card">
        <div className="alert info">Select an event from the top navigation to view rankings.</div>
      </div>
    );
  }

  if (!canViewRankings) {
    return (
      <div className="card">
        <div className="alert warning">
          Team Head or Administrator permission is required to view rankings for{' '}
          <strong>{selectedEvent.name}</strong>. Switch to an event where you are Team Head.
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <div className="card">
        <div className="section-header">
          <div>
            <h1 style={{ fontSize: '18px' }}>
              Ranking & Finalist Selection — {selectedEvent.name} ({selectedRound})
            </h1>
            <p style={{ fontSize: '12px', color: 'var(--text-muted)', fontWeight: 400 }}>
              Ranked by average weighted judge score. Draft/Selected:{' '}
              <strong>{finalistCount}</strong> • Published to Delegates:{' '}
              <strong>{publishedCount}</strong>.
            </p>
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={finalistCount === 0}
              onClick={handleExportFinalistsCsv}
            >
              <Download size={14} aria-hidden="true" /> Export Finalists CSV ({finalistCount})
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={rows.length === 0}
              onClick={handleExportCsv}
            >
              <Download size={14} aria-hidden="true" /> Export All Rankings
            </button>
            {isAdmin && finalistCount > 0 && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={busyAction}
                onClick={handleSyncFinalistDriveFolder}
                title="Copy shortlisted finalist files into finalist-<EventName> Drive folder with anyone-with-link access"
              >
                <FolderOpen size={14} aria-hidden="true" /> Sync Finalists Folder
              </button>
            )}
            {isAdmin && finalistCount > 0 && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={busyAction}
                onClick={() => setConfirmPublishAction('publish')}
              >
                <Megaphone size={14} aria-hidden="true" /> Publish Shortlist ({finalistCount})
              </button>
            )}
            {isAdmin && publishedCount > 0 && (
              <button
                type="button"
                className="btn btn-sm btn-danger"
                disabled={busyAction}
                onClick={() => setConfirmPublishAction('revoke_all')}
              >
                <RotateCcw size={14} aria-hidden="true" /> Revoke Published ({publishedCount})
              </button>
            )}
            {isAdmin && selectedEvent.round_mode === 'prelims_and_finals' && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={busyAction}
                onClick={handleToggleFinalsWindow}
              >
                <LockOpen size={14} aria-hidden="true" />
                {selectedEvent.finals_submission_open
                  ? 'Close Finals Window'
                  : 'Open Finals Window'}
              </button>
            )}
          </div>
        </div>

        {/* Compact Filter + Utility Toggle Bar */}
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '10px',
            flexWrap: 'wrap',
            marginBottom: '12px',
          }}
        >
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }} role="group" aria-label="Filter ranked submissions">
            {(
              [
                { id: 'all', label: `All (${rows.length})` },
                { id: 'finalists', label: `Finalists Only (${finalistCount})` },
                { id: 'published', label: `Published (${publishedCount})` },
                { id: 'draft', label: `Draft (${draftShortlistCount})` },
              ] as Array<{ id: RankingRowFilter; label: string }>
            ).map((pill) => (
              <button
                key={pill.id}
                type="button"
                aria-pressed={rowFilter === pill.id}
                className={`plasma-filter-pill ${rowFilter === pill.id ? 'active' : ''}`}
                onClick={() => setRowFilter(pill.id)}
              >
                {pill.label}
              </button>
            ))}
          </div>

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', flex: '1 1 300px', justifyContent: 'flex-end' }}>
            <label
              className={`plasma-filter-pill ${includePartialJudges ? 'active' : ''}`}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                cursor: 'pointer',
                userSelect: 'none',
              }}
              title="Additional option for Admin & Team Heads: allow partially screened non-excluded judges into ranking averages and range shortlisting"
            >
              <input
                type="checkbox"
                checked={includePartialJudges}
                onChange={(e) => setIncludePartialJudges(e.target.checked)}
                style={{ accentColor: 'currentColor', margin: 0 }}
              />
              <span>
                Allow Partial Judges in Ranking
                {partialNonExcludedCount > 0 ? ` (${partialNonExcludedCount})` : ''}
              </span>
            </label>
            {judgeStats.length > 0 && (
              <button
                type="button"
                className={`btn btn-sm ${showJudgeStats ? 'btn-primary' : ''}`}
                onClick={() => setShowJudgeStats((v) => !v)}
              >
                <BarChart3 size={14} aria-hidden="true" />
                Judge Coverage ({judgeStats.length - excludedJudges.length}/{judgeStats.length})
              </button>
            )}
            {isAdmin && (
              <button
                type="button"
                className={`btn btn-sm ${showBatchRange ? 'btn-primary' : ''}`}
                onClick={() => setShowBatchRange((v) => !v)}
              >
                <Users size={14} aria-hidden="true" />
                Rank Range Shortlist
              </button>
            )}
            <div style={{ position: 'relative', width: 'min(100%, 240px)', flex: '1 1 180px' }}>
              <Search
                size={14}
                aria-hidden="true"
                style={{
                  position: 'absolute',
                  left: '10px',
                  top: '50%',
                  transform: 'translateY(-50%)',
                  color: 'var(--text-muted)',
                  pointerEvents: 'none',
                }}
              />
              <input
                aria-label="Search rankings by blind code, participant, team, or title"
                className="input"
                style={{ paddingLeft: '30px' }}
                placeholder="Search blind code, name, title..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
          </div>
        </div>

        {statusMsg && <div className="alert success">{statusMsg}</div>}
        {error && <div className="alert error">{error}</div>}

        {excludedJudges.length > 0 && (
          <div className="alert warning" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <EyeOff size={16} style={{ flexShrink: 0 }} />
            <span>
              Rankings below currently <strong>exclude</strong>{' '}
              {excludedJudges.map((j) => `${j.judge_name} (${j.evaluated_count}/${j.total_submissions})`).join(', ')}.
              Their raw scores remain preserved in View Scores & Audit Logs.
            </span>
          </div>
        )}

        {includePartialJudges && (
          <div className="alert info" role="status" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span>
              <strong>Partial Judges Included:</strong> Ranking scores
              {isAdmin ? ', Rank Range Shortlist,' : ''} and CSV exports currently include
              non-excluded partial judges alongside complete judges
              {excludedJudges.length > 0 ? ' (admin-excluded judges remain omitted)' : ''}.
            </span>
          </div>
        )}

        {/* Collapsible Judge Scoring Coverage Panel (opened via "Judge Coverage" button) */}
        {showJudgeStats && judgeStats.length > 0 && (
          <div
            style={{
              padding: '14px',
              borderRadius: '8px',
              background: 'var(--surface-subtle)',
              border: '1px solid var(--border)',
              marginBottom: '14px',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: '8px',
                marginBottom: '12px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 700, fontSize: '13.5px' }}>
                <BarChart3 size={15} color="var(--primary)" aria-hidden="true" />
                Judge Scoring Coverage &amp; Ranking Inclusion ({judgeStats.length - excludedJudges.length}/
                {judgeStats.length} Included)
              </div>

              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                {isAdmin && hasIncompleteIncludedJudge && (
                  <button
                    type="button"
                    className="btn btn-sm btn-warning"
                    disabled={busyAction}
                    onClick={() => handleBulkExcludeIncomplete(true)}
                  >
                    <EyeOff size={13} /> Exclude All Incomplete Judges
                  </button>
                )}
                {isAdmin && excludedJudges.length > 0 && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busyAction}
                    onClick={() => handleBulkExcludeIncomplete(false)}
                  >
                    <RotateCcw size={13} /> Include All Judges
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-sm"
                  aria-label="Close judge coverage panel"
                  onClick={() => setShowJudgeStats(false)}
                >
                  <X size={13} aria-hidden="true" /> Close
                </button>
              </div>
            </div>

            <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Judge</th>
                      <th>Abstracts Scored</th>
                      <th>Coverage</th>
                      <th>Avg / Range</th>
                      <th>Ranking Status</th>
                      {isAdmin && <th>Include in Ranking</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {judgeStats.map((st) => (
                      <tr
                        key={st.judge_profile_id}
                        style={{ opacity: st.is_excluded ? 0.65 : 1 }}
                      >
                        <td>
                          <div style={{ fontWeight: 600 }}>{st.judge_name}</div>
                          <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                            {formatAccountIdentifier({ email: st.judge_email })}
                          </div>
                        </td>
                        <td>
                          <strong>
                            {st.evaluated_count} / {st.total_submissions}
                          </strong>
                        </td>
                        <td style={{ minWidth: '160px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                            <div className="plasma-meter" style={{ flex: 1 }}>
                              <div
                                className="plasma-meter-fill"
                                style={{
                                  width: `${Math.min(100, st.completion_pct)}%`,
                                  background: st.is_complete ? 'var(--success)' : '#e67e22',
                                }}
                              />
                            </div>
                            <span style={{ fontSize: '12px', fontWeight: 600 }}>
                              {st.completion_pct}%
                            </span>
                            <span
                              className={`status-badge ${st.is_complete ? 'completed' : 'pending'}`}
                              style={{ fontSize: '10px' }}
                            >
                              {st.is_complete ? 'Complete' : 'Partial'}
                            </span>
                          </div>
                        </td>
                        <td style={{ fontSize: '12px' }}>
                          {st.avg_score_given !== null ? (
                            <>
                              <strong>{st.avg_score_given}</strong> ({st.min_score_given}–
                              {st.max_score_given})
                            </>
                          ) : (
                            <span style={{ color: 'var(--text-muted)' }}>No scores</span>
                          )}
                        </td>
                        <td>
                          <span
                            className={`status-badge ${
                              st.is_excluded
                                ? 'neutral'
                                : st.is_complete || (includePartialJudges && st.evaluated_count > 0)
                                  ? 'completed'
                                  : 'pending'
                            }`}
                          >
                            {st.is_excluded
                              ? 'Excluded by Admin'
                              : st.is_complete
                                ? 'Included (Complete)'
                                : st.evaluated_count === 0
                                  ? 'No Scores Yet'
                                  : includePartialJudges
                                    ? 'Included (Partial)'
                                    : 'Omitted (Partial)'}
                          </span>
                        </td>
                        {isAdmin && (
                          <td>
                            <button
                              type="button"
                              className={`btn btn-sm ${st.is_excluded ? 'btn-primary' : 'btn-warning'}`}
                              disabled={busyAction}
                              onClick={() => handleToggleJudgeExclusion(st)}
                            >
                              {st.is_excluded ? 'Include Scores' : 'Exclude Scores'}
                            </button>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
          </div>
        )}

        {/* Collapsible Group Range Shortlisting Panel (opened via "Rank Range Shortlist") */}
        {isAdmin && showBatchRange && (
          <div
            style={{
              padding: '14px',
              borderRadius: '8px',
              background: 'var(--surface-subtle)',
              border: '1px solid var(--border)',
              marginBottom: '14px',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '8px',
                marginBottom: '10px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 700, fontSize: '13.5px' }}>
                <Users size={15} color="var(--primary)" aria-hidden="true" />
                Group Shortlist by Rank Range (Preserves Individual Selections)
              </div>
              <button
                type="button"
                className="btn btn-sm"
                aria-label="Close rank range shortlist panel"
                onClick={() => setShowBatchRange(false)}
              >
                <X size={13} aria-hidden="true" /> Close
              </button>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              <label style={{ fontSize: '13px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                Rank From
                <input
                  type="number"
                  min={1}
                  className="input"
                  style={{ width: '80px', padding: '6px 8px' }}
                  value={rankFrom}
                  onChange={(e) => setRankFrom(Math.max(1, Number(e.target.value)))}
                />
              </label>
              <label style={{ fontSize: '13px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                To
                <input
                  type="number"
                  min={1}
                  className="input"
                  style={{ width: '80px', padding: '6px 8px' }}
                  value={rankTo}
                  onChange={(e) => setRankTo(Math.max(1, Number(e.target.value)))}
                />
              </label>
              <label style={{ fontSize: '13px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                <input
                  type="checkbox"
                  checked={includeTies}
                  onChange={(e) => setIncludeTies(e.target.checked)}
                />
                Include tied ranks at cutoff
              </label>

              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setPreviewActive((v) => !v)}
              >
                <CheckSquare size={14} />
                {previewActive
                  ? `Hide Preview (${previewMatchedIds.size} matched)`
                  : 'Preview Range Selection'}
              </button>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={busyAction}
                onClick={() => setConfirmBatchMode('add_range')}
              >
                Add Ranks {rankFrom}–{rankTo} to Shortlist
              </button>
              <button
                type="button"
                className="btn btn-sm btn-warning"
                disabled={busyAction}
                onClick={() => setConfirmBatchMode('replace_with_range')}
              >
                Replace Shortlist with Ranks {rankFrom}–{rankTo}
              </button>
            </div>
          </div>
        )}

        {loading ? (
          <div className="table-skeleton" role="status" aria-live="polite" aria-label="Calculating rankings">
            <div className="table-skeleton-row" />
            <div className="table-skeleton-row" />
            <div className="table-skeleton-row" />
            <div className="table-skeleton-row" />
            <span className="sr-only">Calculating rankings...</span>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th className="col-score">Rank</th>
                  <th>Blind Code</th>
                  <th>Participant</th>
                  <th className="col-title">Abstract Title</th>
                  <th className="col-score">Evals</th>
                  <th className="col-score">Avg Score</th>
                  <th className="col-score">Min–Max</th>
                  <th>Finalist Status</th>
                  {isAdmin && <th className="col-actions">Action</th>}
                </tr>
              </thead>
              <tbody>
                {filteredRows.map((r) => {
                  const highlighted = previewActive && previewMatchedIds.has(r.participant_id);
                  const methodLabel =
                    r.finalist_selection_method === 'group_range'
                      ? 'Rank Range'
                      : r.finalist_selection_method === 'individual'
                        ? 'Manual'
                        : 'Selected';
                  return (
                    <tr
                      key={r.submission_id}
                      style={{
                        background: highlighted ? 'var(--primary-soft)' : undefined,
                      }}
                    >
                      <td className="col-score">
                        <strong>#{r.avg_weighted_score !== null ? r.rank_position : '—'}</strong>
                        {r.is_tied && (
                          <span
                            className="status-badge pending"
                            style={{ marginLeft: '5px', fontSize: '10px' }}
                          >
                            Tie
                          </span>
                        )}
                      </td>
                      <td>
                        <span className="plasma-code-chip">{r.blind_code}</span>
                      </td>
                      <td>
                        <div style={{ fontWeight: 600 }}>{r.participant_name}</div>
                        <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                          {r.participant_email}
                          {showDepartment && r.department ? ` • ${r.department}` : ''}
                          {r.college ? ` • ${r.college}` : ''}
                        </div>
                        {r.team_name && (
                          <div style={{ fontSize: '11px', color: 'var(--primary)', fontWeight: 600, marginTop: '2px' }}>
                            Team: {r.team_name}
                            {r.team_members && r.team_members.length > 0
                              ? ` (${r.team_members.map((m) => m.full_name).filter(Boolean).join(', ')})`
                              : ''}
                          </div>
                        )}
                      </td>
                      <td className="col-title">
                        <div className="title-clamp-3" title={r.title}>
                          {r.title}
                        </div>
                      </td>
                      <td className="col-score">{r.evaluations_count}</td>
                      <td className="col-score" style={{ minWidth: '100px' }}>
                        {r.avg_weighted_score !== null ? (
                          <div>
                            <strong>{r.avg_weighted_score}</strong>
                            <div className="plasma-meter" style={{ marginTop: '4px' }}>
                              <div
                                className="plasma-meter-fill"
                                style={{
                                  width: `${Math.max(0, Math.min(100, Number(r.avg_weighted_score)))}%`,
                                }}
                              />
                            </div>
                          </div>
                        ) : (
                          <span style={{ color: 'var(--text-muted)' }}>Unscored</span>
                        )}
                      </td>
                      <td className="col-score" style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                        {r.min_score !== null ? `${r.min_score}–${r.max_score}` : '—'}
                      </td>
                      <td>
                        {r.is_finalist ? (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', alignItems: 'flex-start' }}>
                            <span
                              className={`rbac-chip ${r.finalist_published ? 'chronicles' : 'team_head'}`}
                            >
                              <span className="rbac-chip-dot" aria-hidden="true" />
                              {r.finalist_published ? 'Published' : 'Draft Shortlist'}
                            </span>
                            <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                              via {methodLabel}
                            </span>
                          </div>
                        ) : (
                          <span className="rbac-chip" style={{ color: 'var(--text-muted)' }}>
                            Not Shortlisted
                          </span>
                        )}
                      </td>
                      {isAdmin && (
                        <td className="col-actions">
                          <div style={{ display: 'inline-flex', gap: '6px', flexWrap: 'nowrap', justifyContent: 'flex-end' }}>
                            {!r.is_finalist ? (
                              <button
                                type="button"
                                className="btn btn-sm btn-primary"
                                disabled={busyAction}
                                onClick={() => handleToggleIndividual(r)}
                              >
                                Shortlist
                              </button>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  disabled={busyAction}
                                  onClick={() => handleToggleIndividual(r)}
                                >
                                  Remove
                                </button>
                                {r.finalist_published && (
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-danger"
                                    disabled={busyAction}
                                    title="Revoke published finalist status from delegate dashboard"
                                    onClick={() => handleRevokeIndividual(r)}
                                  >
                                    Revoke
                                  </button>
                                )}
                              </>
                            )}
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })}
                {filteredRows.length === 0 && (
                  <tr>
                    <td colSpan={isAdmin ? 9 : 8} style={{ textAlign: 'center', padding: '20px' }}>
                      {rows.length === 0
                        ? 'No submitted abstracts found for this round yet.'
                        : 'No entries match the active filter or search query.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <ConfirmModal
        open={confirmBatchMode !== null}
        title={
          confirmBatchMode === 'replace_with_range'
            ? 'Replace Shortlist with Rank Range?'
            : 'Add Rank Range to Shortlist?'
        }
        description={
          confirmBatchMode === 'replace_with_range'
            ? `This will clear existing finalist selections for ${selectedEvent.name} and shortlist ranks ${rankFrom} through ${rankTo} (${includeTies ? 'including tied entries at the cutoff' : 'strict count'}, ${includePartialJudges ? 'partial judges included' : 'complete judges only'}) in draft state until published.`
            : `This will shortlist ranks ${rankFrom} through ${rankTo} (${includeTies ? 'including tied entries at the cutoff' : 'strict count'}, ${includePartialJudges ? 'partial judges included' : 'complete judges only'}) in draft state while keeping any previously shortlisted individual finalists.`
        }
        confirmLabel="Apply Shortlist"
        variant={confirmBatchMode === 'replace_with_range' ? 'warning' : 'primary'}
        busy={busyAction}
        onCancel={() => setConfirmBatchMode(null)}
        onConfirm={handleBatchConfirm}
      />

      <ConfirmModal
        open={confirmPublishAction !== null}
        title={
          confirmPublishAction === 'publish'
            ? 'Publish Shortlist & Evaluation Completed Status?'
            : 'Revoke Published Shortlist & Evaluation Status?'
        }
        description={
          confirmPublishAction === 'publish'
            ? `This will update ONLY the ${finalistCount} shortlisted delegate(s) in ${selectedEvent.name} to "Evaluation Completed" + "Shortlisted Finalist" (unlocking Finals once open). Non-shortlisted delegates will NOT be updated and will continue seeing "Final submission received".`
            : `This will hide the published shortlist & "Evaluation Completed" status from all ${publishedCount} delegate(s) in ${selectedEvent.name}, reverting their dashboard back to "Final submission received".`
        }
        confirmLabel={
          confirmPublishAction === 'publish'
            ? 'Publish Shortlist & Status'
            : 'Revoke Published Status'
        }
        variant={confirmPublishAction === 'publish' ? 'primary' : 'danger'}
        busy={busyAction}
        onCancel={() => setConfirmPublishAction(null)}
        onConfirm={handleConfirmPublishOrRevokeAll}
      />
    </div>
  );
}

