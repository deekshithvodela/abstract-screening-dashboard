import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Archive,
  Download,
  ExternalLink,
  FileCheck2,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  Webhook,
} from 'lucide-react';
import { useAuth } from '../../hooks/useAuth';
import { useEventContext } from '../../hooks/useEventContext';
import { fetchTeamHeadQueue } from '../../services/evaluationService';
import {
  archiveOldSubmissionVersions,
  fetchKritiBridgeReadiness,
} from '../../services/storageAdminService';
import {
  archiveSubmissionFromScreening,
  reinstateArchivedSubmission,
  reopenFinalSubmission,
} from '../../services/submissionService';
import { KritiBridgeReadinessResponse } from '../../types/api';
import { SubmissionRound, TeamHeadSubmissionItem } from '../../types/domain';
import { buildDriveOpenUrl } from '../../utils/driveUrl';
import { downloadCsv } from '../../utils/exportCsv';
import { ConfirmModal } from '../common/ConfirmModal';
import { StatusBadge } from '../common/StatusBadge';
import { KritiBridgePanel } from './KritiBridgePanel';

type StatusFilter = 'all' | 'locked' | 'reopened' | 'with_extra' | 'archived';

interface SubmissionManagementProps {
  onNavigateTab?: (tab: 'events' | 'participants' | 'roles' | 'edit_scores' | 'analytics') => void;
}

export function SubmissionManagement({ onNavigateTab }: SubmissionManagementProps) {
  const { profile } = useAuth();
  const isAdmin = Boolean(profile?.is_platform_admin);
  const { events, selectedEvent, selectedRound, setSelectedEventId, setSelectedRound } =
    useEventContext();

  const [submissions, setSubmissions] = useState<TeamHeadSubmissionItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [reopenTarget, setReopenTarget] = useState<TeamHeadSubmissionItem | null>(null);
  const [reopenReason, setReopenReason] = useState('');
  const [archiveTarget, setArchiveTarget] = useState<TeamHeadSubmissionItem | null>(null);
  const [archiveReason, setArchiveReason] = useState('');
  const [reinstateTarget, setReinstateTarget] = useState<TeamHeadSubmissionItem | null>(null);
  const [bridgeReadiness, setBridgeReadiness] = useState<KritiBridgeReadinessResponse | null>(null);
  const [showBridgePanel, setShowBridgePanel] = useState(false);

  const effectiveRound: SubmissionRound =
    selectedEvent?.round_mode === 'prelims_and_finals' ? selectedRound : 'prelims';

  const loadBridgeReadiness = useCallback(async () => {
    try {
      const readiness = await fetchKritiBridgeReadiness();
      setBridgeReadiness(readiness);
    } catch {
      // Non-fatal in case caller lacks edge permission or bridge secrets are pending
    }
  }, []);

  const loadSubmissions = useCallback(async () => {
    if (!selectedEvent) {
      setSubmissions([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const items = await fetchTeamHeadQueue(selectedEvent.id, effectiveRound, {
        includeArchived: isAdmin,
      });
      setSubmissions(items);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed loading submissions');
    } finally {
      setLoading(false);
    }
  }, [selectedEvent, effectiveRound, isAdmin]);

  useEffect(() => {
    loadSubmissions();
  }, [loadSubmissions]);

  useEffect(() => {
    loadBridgeReadiness();
  }, [loadBridgeReadiness]);

  const countByEventId = useMemo(() => {
    const map = new Map<string, number>();
    for (const ev of bridgeReadiness?.events ?? []) {
      map.set(ev.id, ev.counts.total + ev.counts.uploading);
    }
    return map;
  }, [bridgeReadiness]);

  const bridgeAlertCount = useMemo(() => {
    if (!bridgeReadiness) return 0;
    const errLogs = bridgeReadiness.recent_logs.filter((l) => l.action === 'kriti_ingest_error').length;
    const stuck = bridgeReadiness.events.reduce((sum, ev) => sum + ev.counts.uploading, 0);
    return errLogs + stuck;
  }, [bridgeReadiness]);

  const handleOrganizeArchives = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await archiveOldSubmissionVersions();
      setNotice(
        `Moved ${res.archivedCount} older submission file(s) into event archive folders${
          res.warnings.length > 0 ? ` (${res.warnings.length} warning(s))` : ''
        }.`,
      );
      await loadSubmissions();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed organizing archive folders');
    } finally {
      setBusy(false);
    }
  };

  const counts = useMemo(() => {
    const activeSubs = submissions.filter((s) => s.status !== 'archived');
    const total = activeSubs.length;
    const locked = activeSubs.filter((s) => s.is_locked).length;
    const reopened = activeSubs.filter(
      (s) => s.status === 'administratively_reopened' || !s.is_locked,
    ).length;
    const withExtra = activeSubs.filter((s) => (s.extra_files?.length ?? 0) > 0).length;
    const archived = submissions.filter((s) => s.status === 'archived').length;
    return { total, locked, reopened, withExtra, archived };
  }, [submissions]);

  const filteredSubs = useMemo(() => {
    const q = search.trim().toLowerCase();
    return submissions.filter((s) => {
      if (statusFilter === 'archived') {
        if (s.status !== 'archived') return false;
      } else {
        if (s.status === 'archived') return false;
        if (statusFilter === 'locked' && !s.is_locked) return false;
        if (
          statusFilter === 'reopened' &&
          s.status !== 'administratively_reopened' &&
          s.is_locked
        ) {
          return false;
        }
        if (statusFilter === 'with_extra' && (s.extra_files?.length ?? 0) === 0) return false;
      }

      if (!q) return true;
      return (
        s.participant_name.toLowerCase().includes(q) ||
        s.participant_email.toLowerCase().includes(q) ||
        (s.blind_code ?? '').toLowerCase().includes(q) ||
        s.title.toLowerCase().includes(q) ||
        (s.department ?? '').toLowerCase().includes(q) ||
        (s.team_name ?? '').toLowerCase().includes(q)
      );
    });
  }, [submissions, statusFilter, search]);

  const handleReopenSubmit = async () => {
    if (!reopenTarget || reopenReason.trim().length < 5) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await reopenFinalSubmission(reopenTarget.submission_id, reopenReason);
      const code = reopenTarget.blind_code ?? reopenTarget.participant_name;
      setReopenTarget(null);
      setReopenReason('');
      setNotice(
        `Submission ${code} reopened for delegate resubmission and recorded in audit logs.`,
      );
      await loadSubmissions();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Reopen failed');
    } finally {
      setBusy(false);
    }
  };

  const handleArchiveConfirm = async () => {
    if (!archiveTarget || !isAdmin) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await archiveSubmissionFromScreening(archiveTarget.submission_id, archiveReason);
      const code = archiveTarget.blind_code ?? archiveTarget.participant_name;
      setArchiveTarget(null);
      setArchiveReason('');
      setNotice(
        `Removed ${code} from screening across all roles and moved ${res.moved_files} file(s) to Drive archive.${
          res.warnings.length > 0 ? ` (${res.warnings[0]})` : ''
        }`,
      );
      await loadSubmissions();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed removing submission from screening');
    } finally {
      setBusy(false);
    }
  };

  const handleReinstateConfirm = async () => {
    if (!reinstateTarget || !isAdmin) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await reinstateArchivedSubmission(reinstateTarget.submission_id);
      const code = reinstateTarget.blind_code ?? reinstateTarget.participant_name;
      setReinstateTarget(null);
      setNotice(
        `Reinstated ${code} (${res.restored_status.replace(/_/g, ' ')}) and moved ${res.moved_files} file(s) back to active submissions.${
          res.warnings.length > 0 ? ` (${res.warnings[0]})` : ''
        }`,
      );
      await loadSubmissions();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed reinstating submission');
    } finally {
      setBusy(false);
    }
  };

  const showDepartment = selectedEvent?.requires_department !== false;

  const handleExportCsv = () => {
    if (!selectedEvent) return;
    const headers = [
      'Blind Code',
      'Delegate Name',
      'Delegate Email',
      ...(showDepartment ? ['Department'] : []),
      'Team',
      'Title',
      'Version',
      'Status',
      'Locked',
      'Evaluations',
      'Submitted At',
    ];
    const rows = filteredSubs.map((s) => [
      s.blind_code ?? '',
      s.participant_name,
      s.participant_email,
      ...(showDepartment ? [s.department ?? ''] : []),
      s.team_name ?? '',
      s.title,
      `v${s.submission_version}`,
      s.status,
      s.is_locked ? 'Locked' : 'Unlocked',
      s.evaluations.length,
      s.submitted_at ? new Date(s.submitted_at).toISOString() : '',
    ]);
    downloadCsv(`${selectedEvent.slug}_${effectiveRound}_submissions.csv`, headers, rows);
  };

  if (!selectedEvent) {
    return (
      <div className="card">
        <div className="alert info" style={{ marginBottom: 0 }}>
          No active event selected. Create or select an event from <strong>Events &amp; Rubrics</strong>{' '}
          or the top navigation bar to manage submissions.
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <div className="card">
        <div className="section-header">
          <div>
            <h2 style={{ fontSize: '17px', display: 'flex', alignItems: 'center', gap: '8px' }}>
              <FileCheck2 size={18} color="var(--primary)" aria-hidden="true" />
              Submissions &amp; Resubmission Control — {selectedEvent.name} ({effectiveRound})
            </h2>
            <p style={{ fontSize: '12px', color: 'var(--text-muted)', fontWeight: 400 }}>
              Review delegate submissions, track version history, and unlock entries for audited
              resubmission when a delegate submits an incorrect or non-blinded file.
            </p>
          </div>

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            {events.length > 1 && (
              <select
                aria-label="Filter submissions by event"
                className="select"
                style={{ width: 'auto' }}
                value={selectedEvent.id}
                onChange={(e) => setSelectedEventId(e.target.value)}
              >
                {events.map((ev) => {
                  const totalCount = countByEventId.get(ev.id);
                  return (
                    <option key={ev.id} value={ev.id}>
                      {ev.name}
                      {totalCount !== undefined ? ` (${totalCount})` : ''}
                    </option>
                  );
                })}
              </select>
            )}
            {selectedEvent.round_mode === 'prelims_and_finals' && (
              <select
                aria-label="Filter submissions by round"
                className="select"
                style={{ width: 'auto' }}
                value={effectiveRound}
                onChange={(e) => setSelectedRound(e.target.value as SubmissionRound)}
              >
                <option value="prelims">Prelims Round</option>
                <option value="finals">Finals Round</option>
              </select>
            )}
            <button
              type="button"
              className={`btn btn-sm ${showBridgePanel ? 'btn-primary' : ''}`}
              aria-expanded={showBridgePanel}
              onClick={() => setShowBridgePanel((v) => !v)}
            >
              <Webhook size={14} aria-hidden="true" /> KRITI Bridge &amp; Reconcile
              {bridgeAlertCount > 0 ? ` (${bridgeAlertCount})` : ''}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={loading || busy}
              onClick={handleOrganizeArchives}
              title="Move superseded older submission files on Google Drive into each event folder's archive subfolder"
            >
              <Archive size={14} aria-hidden="true" /> Organize Archive Folders
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={filteredSubs.length === 0}
              onClick={handleExportCsv}
            >
              <Download size={14} aria-hidden="true" /> Export CSV
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={loading || busy}
              onClick={() => {
                loadSubmissions();
                loadBridgeReadiness();
              }}
            >
              <RefreshCw size={14} aria-hidden="true" /> Refresh
            </button>
          </div>
        </div>

        {/* Summary KPI Strip */}
        <div className="plasma-kpi-grid" style={{ marginBottom: '14px' }}>
          <div className="plasma-kpi-card">
            <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>Total Submissions</div>
            <div style={{ fontSize: '1.2rem', fontWeight: 700, color: 'var(--primary)' }}>
              {counts.total}
            </div>
          </div>
          <div className="plasma-kpi-card">
            <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
              Final / Locked
            </div>
            <div style={{ fontSize: '1.2rem', fontWeight: 700 }}>{counts.locked}</div>
          </div>
          <div className="plasma-kpi-card">
            <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>Reopened</div>
            <div
              style={{
                fontSize: '1.2rem',
                fontWeight: 700,
                color: counts.reopened > 0 ? 'var(--warning)' : 'var(--text)',
              }}
            >
              {counts.reopened}
            </div>
          </div>
          <div className="plasma-kpi-card">
            <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
              With Additional Files
            </div>
            <div style={{ fontSize: '1.2rem', fontWeight: 700 }}>{counts.withExtra}</div>
          </div>
        </div>

        {notice && (
          <div className="alert success" role="status" aria-live="polite">
            {notice}
          </div>
        )}
        {error && (
          <div className="alert error" role="alert">
            {error}
          </div>
        )}

        {bridgeReadiness && bridgeReadiness.events.some((ev) => ev.counts.total > 0 || ev.counts.uploading > 0) && (
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginBottom: '10px', alignItems: 'center' }}>
            <span style={{ fontSize: '11.5px', color: 'var(--text-muted)', fontWeight: 600 }}>
              Active Submissions Across Events:
            </span>
            {bridgeReadiness.events
              .filter((ev) => ev.counts.total > 0 || ev.counts.uploading > 0)
              .map((ev) => (
                <button
                  key={ev.id}
                  type="button"
                  className={`btn btn-sm ${ev.id === selectedEvent.id ? 'btn-primary' : ''}`}
                  onClick={() => {
                    setSelectedEventId(ev.id);
                    if (ev.counts.prelims === 0 && ev.counts.finals > 0) {
                      setSelectedRound('finals');
                    } else {
                      setSelectedRound('prelims');
                    }
                  }}
                >
                  {ev.name}: {ev.counts.total}
                  {ev.counts.uploading > 0 ? ` (+${ev.counts.uploading} uploading)` : ''}
                </button>
              ))}
          </div>
        )}

        {showBridgePanel && (
          <div style={{ marginBottom: '16px' }}>
            <KritiBridgePanel
              readiness={bridgeReadiness}
              loading={loading}
              onRefreshReadiness={loadBridgeReadiness}
              onSelectEventAndRound={(evId, round) => {
                setSelectedEventId(evId);
                setSelectedRound(round);
              }}
              onReconciled={async (msg) => {
                setNotice(msg);
                await loadSubmissions();
              }}
              onError={(msg) => setError(msg)}
            />
          </div>
        )}

        {/* Filter Pills & Search */}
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
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            {(
              [
                { id: 'all', label: `All (${counts.total})` },
                { id: 'locked', label: `Locked (${counts.locked})` },
                { id: 'reopened', label: `Reopened (${counts.reopened})` },
                { id: 'with_extra', label: `With Attachments (${counts.withExtra})` },
                ...(isAdmin ? [{ id: 'archived' as const, label: `Removed (${counts.archived})` }] : []),
              ] as Array<{ id: StatusFilter; label: string }>
            ).map((pill) => (
              <button
                key={pill.id}
                type="button"
                aria-pressed={statusFilter === pill.id}
                className={`plasma-filter-pill ${statusFilter === pill.id ? 'active' : ''}`}
                onClick={() => setStatusFilter(pill.id)}
              >
                {pill.label}
              </button>
            ))}
          </div>

          <div style={{ position: 'relative', width: 'min(100%, 300px)', flex: '1 1 220px' }}>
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
              aria-label="Search submissions by delegate, blind code, or title"
              className="input"
              style={{ paddingLeft: '30px' }}
              placeholder="Search delegate, blind code, title..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
        </div>

        {loading ? (
          <div className="table-skeleton" role="status" aria-live="polite" aria-label="Loading submissions">
            <div className="table-skeleton-row" />
            <div className="table-skeleton-row" />
            <div className="table-skeleton-row" />
            <div className="table-skeleton-row" />
            <span className="sr-only">Loading submissions...</span>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Blind Code</th>
                  <th>Delegate</th>
                  <th>{showDepartment ? 'Title & Department' : 'Title'}</th>
                  <th>Attachments</th>
                  <th>Version</th>
                  <th>Evaluations</th>
                  <th>Status</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {filteredSubs.map((s) => (
                  <tr key={s.submission_id}>
                    <td>
                      <span className="plasma-code-chip">{s.blind_code ?? '—'}</span>
                    </td>
                    <td>
                      <div style={{ fontWeight: 600 }}>{s.participant_name}</div>
                      <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                        {s.participant_email}
                      </div>
                      {s.team_name && (
                        <div style={{ fontSize: '11px', color: 'var(--primary)', fontWeight: 600 }}>
                          Team: {s.team_name}
                          {s.team_members && s.team_members.length > 0
                            ? ` (${s.team_members.map((m) => m.full_name).filter(Boolean).join(', ')})`
                            : ''}
                        </div>
                      )}
                    </td>
                    <td>
                      <div style={{ fontWeight: 500 }}>{s.title}</div>
                      {showDepartment && (
                        <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                          {s.department ?? 'No department'}
                        </div>
                      )}
                    </td>
                    <td>
                      <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap', alignItems: 'center' }}>
                        {(s.drive_preview_url || s.drive_file_id) && (
                          <a
                            href={s.drive_preview_url ?? buildDriveOpenUrl(s.drive_file_id!)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="status-badge info"
                            style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: '3px' }}
                          >
                            Primary <ExternalLink size={11} aria-hidden="true" />
                          </a>
                        )}
                        {s.extra_files &&
                          s.extra_files.length > 0 &&
                          s.extra_files.map((ef) => {
                            const url =
                              ef.drive_preview_url ||
                              (ef.drive_file_id ? buildDriveOpenUrl(ef.drive_file_id) : null);
                            return url ? (
                              <a
                                key={ef.slot_key}
                                href={url}
                                target="_blank"
                                rel="noopener noreferrer"
                                title={ef.original_filename ?? ef.heading}
                                className="status-badge neutral"
                                style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: '3px' }}
                              >
                                {ef.heading} <ExternalLink size={11} aria-hidden="true" />
                              </a>
                            ) : (
                              <span key={ef.slot_key} className="status-badge neutral">
                                {ef.heading}
                              </span>
                            );
                          })}
                        {!s.drive_preview_url && !s.drive_file_id && (s.extra_files?.length ?? 0) === 0 && (
                          <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>Primary only</span>
                        )}
                      </div>
                    </td>
                    <td>v{s.submission_version}</td>
                    <td>
                      <span className="status-badge neutral">
                        {s.evaluations.length} Judge{s.evaluations.length === 1 ? '' : 's'}
                      </span>
                    </td>
                    <td>
                      <StatusBadge status={s.status} />
                    </td>
                    <td>
                      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                        {s.status === 'archived' ? (
                          isAdmin && (
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={busy}
                              aria-label={`Reinstate ${s.blind_code ?? s.participant_name}`}
                              onClick={() => setReinstateTarget(s)}
                            >
                              <RotateCcw size={13} aria-hidden="true" /> Reinstate
                            </button>
                          )
                        ) : (
                          <>
                            {s.is_locked ? (
                              <button
                                type="button"
                                className="btn btn-sm btn-warning"
                                disabled={busy}
                                onClick={() => setReopenTarget(s)}
                              >
                                <RefreshCw size={13} aria-hidden="true" /> Allow Resubmit
                              </button>
                            ) : (
                              <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                                Unlocked for delegate
                              </span>
                            )}
                            {isAdmin && (
                              <button
                                type="button"
                                className="btn btn-sm btn-danger"
                                disabled={busy}
                                aria-label={`Remove ${s.blind_code ?? s.participant_name} from screening`}
                                onClick={() => setArchiveTarget(s)}
                              >
                                <Trash2 size={13} aria-hidden="true" /> Remove
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
                {filteredSubs.length === 0 && (
                  <tr>
                    <td colSpan={8} style={{ textAlign: 'center', padding: '24px' }}>
                      <div style={{ marginBottom: onNavigateTab && counts.total === 0 ? '10px' : 0 }}>
                        {counts.total === 0
                          ? 'No delegates have submitted entries for this round yet.'
                          : 'No submissions match your search or status filter.'}
                      </div>
                      {onNavigateTab && counts.total === 0 && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => onNavigateTab('participants')}
                        >
                          Check Registered Delegates →
                        </button>
                      )}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <ConfirmModal
        open={reopenTarget !== null}
        title="Allow Resubmission (Audited Reopen)"
        description={`Reopening submission ${reopenTarget?.blind_code} for ${reopenTarget?.participant_name} unlocks a new submission version while preserving all previous file versions and audit logs.`}
        confirmLabel="Unlock for Resubmission"
        variant="warning"
        busy={busy}
        onCancel={() => {
          setReopenTarget(null);
          setReopenReason('');
        }}
        onConfirm={handleReopenSubmit}
      >
        <label className="field-label" htmlFor="reopen-reason-textarea">
          Mandatory Administrative Reason * (min 5 characters)
        </label>
        <textarea
          id="reopen-reason-textarea"
          className="textarea"
          rows={3}
          placeholder="Explain why this final submission is being unlocked for resubmission..."
          value={reopenReason}
          onChange={(e) => setReopenReason(e.target.value)}
        />
      </ConfirmModal>

      <ConfirmModal
        open={archiveTarget !== null}
        title="Remove Listing from Screening"
        description={`Removing submission ${archiveTarget?.blind_code} (${archiveTarget?.participant_name}) hides it from Screening for all roles (Judges, Team Heads, Admin Screening), Rankings, View Scores, and Kakatiya Chronicles, and moves its Drive file(s) into the event archive folder. You can reinstate it later if needed.`}
        confirmLabel="Remove from Screening"
        variant="danger"
        busy={busy}
        onCancel={() => {
          setArchiveTarget(null);
          setArchiveReason('');
        }}
        onConfirm={handleArchiveConfirm}
      >
        <label className="field-label" htmlFor="archive-reason-textarea">
          Administrative Note (Optional)
        </label>
        <textarea
          id="archive-reason-textarea"
          className="textarea"
          rows={2}
          placeholder="Optional reason for removing this entry from screening..."
          value={archiveReason}
          onChange={(e) => setArchiveReason(e.target.value)}
        />
      </ConfirmModal>

      <ConfirmModal
        open={reinstateTarget !== null}
        title="Reinstate Submission to Active Screening"
        description={`Reinstating submission ${reinstateTarget?.blind_code} (${reinstateTarget?.participant_name}) moves its active Drive file(s) back from the archive folder into active submissions and restores its previous status across Screening and Evaluations.`}
        confirmLabel="Reinstate Submission"
        busy={busy}
        onCancel={() => setReinstateTarget(null)}
        onConfirm={handleReinstateConfirm}
      />
    </div>
  );
}
