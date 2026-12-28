import { useCallback, useEffect, useMemo, useState } from 'react';
import { Download, History, RotateCcw } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../../hooks/useAuth';
import { useEventContext } from '../../hooks/useEventContext';
import { fetchActiveRubric } from '../../services/eventService';
import {
  fetchJudgeScores,
  fetchTeamHeadQueue,
  JudgeScoreRow,
} from '../../services/evaluationService';
import { RubricVersion, TeamHeadSubmissionItem } from '../../types/domain';
import { downloadCsv } from '../../utils/exportCsv';
import { formatAccountIdentifier } from '../../utils/usernameAuth';
import { StatusBadge } from '../common/StatusBadge';

export function ViewScoresTable() {
  const navigate = useNavigate();
  const { profile, hasRoleForEvent } = useAuth();
  const { selectedEvent, selectedRound } = useEventContext();

  const isAdmin = Boolean(profile?.is_platform_admin);
  const isTeamHead = selectedEvent ? hasRoleForEvent(selectedEvent.id, 'team_head') : false;
  const isJudge = selectedEvent ? hasRoleForEvent(selectedEvent.id, 'judge') : false;

  const canSeeIdentities = isAdmin || isTeamHead;

  const [rubric, setRubric] = useState<RubricVersion | null>(null);
  const [judgeRows, setJudgeRows] = useState<JudgeScoreRow[]>([]);
  const [oversightRows, setOversightRows] = useState<TeamHeadSubmissionItem[]>([]);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'evaluated' | 'pending'>('all');
  const [judgeFilter, setJudgeFilter] = useState<string>('all');
  const [sortAsc, setSortAsc] = useState(false);
  const [showPreviousVersions, setShowPreviousVersions] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!selectedEvent) return;
    if (!canSeeIdentities && !isJudge) {
      setOversightRows([]);
      setJudgeRows([]);
      setRubric(null);
      setError(null);
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const rv = await fetchActiveRubric(selectedEvent.id, selectedRound);
      setRubric(rv);

      if (canSeeIdentities) {
        const items = await fetchTeamHeadQueue(selectedEvent.id, selectedRound, {
          includeScoreHistory: showPreviousVersions,
        });
        setOversightRows(items.filter((i) => i.status !== 'archived'));
        setJudgeRows([]);
      } else if (isJudge) {
        const items = await fetchJudgeScores(selectedEvent.id, selectedRound, {
          includeScoreHistory: showPreviousVersions,
        });
        setJudgeRows(items);
        setOversightRows([]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed loading scores');
    } finally {
      setLoading(false);
    }
  }, [selectedEvent, selectedRound, canSeeIdentities, isJudge, showPreviousVersions]);

  useEffect(() => {
    setJudgeFilter('all');
    load();
  }, [load]);

  const criteria = rubric?.judging_criteria ?? [];

  // Active final version only drives submission average scores (superseded audit versions never count)
  const submissionAverageMap = useMemo(() => {
    const map = new Map<string, number | null>();
    for (const sub of oversightRows) {
      const activeEvals = sub.evaluations.filter((ev) => ev.is_active !== false);
      if (activeEvals.length === 0) {
        map.set(sub.submission_id, null);
      } else {
        const sum = activeEvals.reduce(
          (acc, ev) => acc + Number(ev.total_weighted_score),
          0,
        );
        map.set(sub.submission_id, Number((sum / activeEvals.length).toFixed(2)));
      }
    }
    return map;
  }, [oversightRows]);

  const judgeOptions = useMemo(() => {
    const map = new Map<string, { id: string; name: string; email: string }>();
    for (const sub of oversightRows) {
      for (const ev of sub.evaluations) {
        if (!map.has(ev.judge_profile_id)) {
          map.set(ev.judge_profile_id, {
            id: ev.judge_profile_id,
            name: ev.judge_name,
            email: formatAccountIdentifier({ email: ev.judge_email }),
          });
        }
      }
    }
    return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
  }, [oversightRows]);

  const showDepartment = selectedEvent?.requires_department !== false;
  const showOversightTitleColumn = selectedEvent?.requires_abstract_title !== false;

  const displayedOversightRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const flattened: Array<{
      submission: TeamHeadSubmissionItem;
      evaluation: TeamHeadSubmissionItem['evaluations'][number] | null;
    }> = [];

    for (const sub of oversightRows) {
      if (q) {
        const matchesQuery =
          sub.participant_name.toLowerCase().includes(q) ||
          sub.participant_email.toLowerCase().includes(q) ||
          (showDepartment && (sub.department ?? '').toLowerCase().includes(q)) ||
          (sub.blind_code ?? '').toLowerCase().includes(q) ||
          sub.title.toLowerCase().includes(q);
        if (!matchesQuery) continue;
      }

      if (judgeFilter === 'all') {
        const evaluated = sub.evaluations.length > 0;
        if (statusFilter === 'evaluated' && !evaluated) continue;
        if (statusFilter === 'pending' && evaluated) continue;
        if (sub.evaluations.length === 0) {
          flattened.push({ submission: sub, evaluation: null });
        } else {
          for (const ev of sub.evaluations) {
            flattened.push({ submission: sub, evaluation: ev });
          }
        }
      } else {
        const matchingEvals = sub.evaluations.filter((ev) => ev.judge_profile_id === judgeFilter);
        if (statusFilter === 'evaluated' && matchingEvals.length === 0) continue;
        if (statusFilter === 'pending' && matchingEvals.length > 0) continue;
        if (statusFilter === 'all' && matchingEvals.length === 0) continue;
        if (matchingEvals.length === 0) {
          flattened.push({ submission: sub, evaluation: null });
        } else {
          for (const ev of matchingEvals) {
            flattened.push({ submission: sub, evaluation: ev });
          }
        }
      }
    }

    return flattened.sort((a, b) => {
      const scoreA = a.evaluation ? Number(a.evaluation.total_weighted_score) : -1;
      const scoreB = b.evaluation ? Number(b.evaluation.total_weighted_score) : -1;
      if (scoreA !== scoreB) {
        return sortAsc ? scoreA - scoreB : scoreB - scoreA;
      }
      const verA = a.evaluation?.version_number ?? 0;
      const verB = b.evaluation?.version_number ?? 0;
      return verB - verA;
    });
  }, [oversightRows, search, statusFilter, judgeFilter, sortAsc, showDepartment]);

  const filteredJudgeRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = judgeRows.filter((r) => {
      if (!q) return true;
      return (
        r.blind_code.toLowerCase().includes(q) ||
        (showDepartment && (r.department ?? '').toLowerCase().includes(q))
      );
    });
    return [...list].sort((a, b) => {
      const scoreDiff = sortAsc
        ? Number(a.total_weighted_score) - Number(b.total_weighted_score)
        : Number(b.total_weighted_score) - Number(a.total_weighted_score);
      return scoreDiff !== 0 ? scoreDiff : b.version_number - a.version_number;
    });
  }, [judgeRows, search, sortAsc, showDepartment]);

  const handleExport = () => {
    if (!selectedEvent) return;
    const headers = canSeeIdentities
      ? [
          'Blind Code',
          'Participant Name',
          'Email',
          ...(showDepartment ? ['Department'] : []),
          ...(showOversightTitleColumn ? ['Abstract Title'] : []),
          'Judge',
          'Version',
          'Version Status',
          ...criteria.map((c) => c.name),
          'Total Score',
          'Submission Average Score',
          'Submitted At',
        ]
      : [
          'Blind Code',
          ...(showDepartment ? ['Department'] : []),
          'Judge',
          'Version',
          'Version Status',
          ...criteria.map((c) => c.name),
          'Total Score',
        ];

    const rows: unknown[][] = [];
    if (canSeeIdentities) {
      for (const { submission: sub, evaluation: ev } of displayedOversightRows) {
        const subAvg = submissionAverageMap.get(sub.submission_id) ?? '';
        if (!ev) {
          rows.push([
            sub.blind_code,
            sub.participant_name,
            sub.participant_email,
            ...(showDepartment ? [sub.department ?? ''] : []),
            ...(showOversightTitleColumn ? [sub.title] : []),
            judgeFilter !== 'all'
              ? `Pending (${judgeOptions.find((j) => j.id === judgeFilter)?.name ?? 'Judge'})`
              : 'Pending',
            '',
            'Pending',
            ...criteria.map(() => ''),
            '',
            subAvg,
            '',
          ]);
        } else {
          rows.push([
            sub.blind_code,
            sub.participant_name,
            sub.participant_email,
            ...(showDepartment ? [sub.department ?? ''] : []),
            ...(showOversightTitleColumn ? [sub.title] : []),
            ev.judge_name,
            `v${ev.version_number}`,
            ev.is_active === false ? 'Superseded (Audit Only)' : 'Final',
            ...criteria.map((c) => {
              const m = ev.scores.find((s) => s.criterion_id === c.id);
              return m?.score_label ?? m?.score_numeric ?? '';
            }),
            ev.total_weighted_score,
            subAvg,
            ev.submitted_at,
          ]);
        }
      }
    } else {
      for (const r of filteredJudgeRows) {
        rows.push([
          r.blind_code,
          ...(showDepartment ? [r.department ?? ''] : []),
          r.judge_label,
          `v${r.version_number}`,
          r.is_active === false ? 'Superseded (Audit Only)' : 'Final',
          ...criteria.map((c) => {
            const m = r.scores.find((s) => s.criterion_id === c.id);
            return m?.score_label ?? m?.score_numeric ?? '';
          }),
          r.total_weighted_score,
        ]);
      }
    }

    downloadCsv(`${selectedEvent.slug}_${selectedRound}_scores.csv`, headers, rows);
  };

  const renderBlindCodeLink = (submissionId: string, blindCode: string) => (
    <button
      type="button"
      className="plasma-code-chip"
      onClick={() => navigate(`/screening?submissionId=${submissionId}&round=${selectedRound}`)}
      style={{
        cursor: 'pointer',
        border: '1px solid var(--primary-border, var(--border))',
      }}
      title={`Open Submission ${blindCode} in Screening Workspace`}
    >
      {blindCode}
    </button>
  );

  const renderTitleLink = (submissionId: string, title: string) => (
    <button
      type="button"
      className="title-clamp-3"
      onClick={() => navigate(`/screening?submissionId=${submissionId}&round=${selectedRound}`)}
      style={{
        background: 'none',
        border: 'none',
        padding: 0,
        textAlign: 'left',
        color: 'var(--primary)',
        fontWeight: 600,
        cursor: 'pointer',
        textDecoration: 'underline',
      }}
      title={`${title} (Open in Screening Workspace)`}
    >
      {title}
    </button>
  );

  if (!selectedEvent) {
    return (
      <div className="card">
        <div className="alert info">Select an event to view scores.</div>
      </div>
    );
  }

  if (!canSeeIdentities && !isJudge) {
    return (
      <div className="card">
        <div className="alert warning">
          You do not hold a Judge or Team Head assignment for <strong>{selectedEvent.name}</strong>.
          Switch to an event where you hold judging or oversight permissions.
        </div>
      </div>
    );
  }

  return (
    <div className="card">
      <div className="section-header">
        <div>
          <h1 style={{ fontSize: 'clamp(1.05rem, 0.96rem + 0.4vw, 1.2rem)' }}>
            View Scores — {selectedEvent.name} ({selectedRound})
          </h1>
          <p style={{ fontSize: '12px', color: 'var(--text-muted)', fontWeight: 400 }}>
            {canSeeIdentities
              ? 'Full oversight view with participant identities and judge-level scores.'
              : 'Blinded judge evaluation summary (participant identities hidden).'}
          </p>
        </div>

        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <button
            type="button"
            className={`btn btn-sm ${showPreviousVersions ? 'btn-primary' : ''}`}
            aria-pressed={showPreviousVersions}
            onClick={() => setShowPreviousVersions((v) => !v)}
            title="Show superseded earlier re-evaluation versions alongside final active scores (audit only; final version alone determines official scores)"
          >
            <History size={14} aria-hidden="true" /> Show Previous Versions
          </button>
          <button type="button" className="btn btn-sm" onClick={() => setSortAsc((s) => !s)}>
            Sort Score: {sortAsc ? 'Low → High' : 'High → Low'}
          </button>
          <button type="button" className="btn btn-sm btn-primary" onClick={handleExport}>
            <Download size={14} aria-hidden="true" /> Export CSV
          </button>
        </div>
      </div>

      <div style={{ display: 'flex', gap: '10px', marginBottom: '14px', flexWrap: 'wrap' }}>
        <input
          className="input"
          aria-label={
            canSeeIdentities
              ? 'Filter scores by name, email, blind code, or title'
              : showDepartment
                ? 'Filter scores by blind code or department'
                : 'Filter scores by blind code'
          }
          style={{ flex: '1 1 min(100%, 220px)', maxWidth: '100%' }}
          placeholder={
            canSeeIdentities
              ? 'Filter by name, email, blind code, title...'
              : showDepartment
                ? 'Filter by blind code or department...'
                : 'Filter by blind code...'
          }
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {canSeeIdentities && (
          <>
            <select
              aria-label="Filter by Judge"
              className="select"
              style={{ flex: '1 1 min(100%, 170px)', width: 'auto', minWidth: 0, maxWidth: '100%' }}
              value={judgeFilter}
              onChange={(e) => setJudgeFilter(e.target.value)}
            >
              <option value="all">All Judges ({judgeOptions.length})</option>
              {judgeOptions.map((j) => (
                <option key={j.id} value={j.id}>
                  {j.name}
                </option>
              ))}
            </select>
            <select
              aria-label="Filter by Status"
              className="select"
              style={{ flex: '1 1 min(100%, 140px)', width: 'auto', minWidth: 0, maxWidth: '100%' }}
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as 'all' | 'evaluated' | 'pending')}
            >
              <option value="all">All Statuses</option>
              <option value="evaluated">Evaluated</option>
              <option value="pending">Pending Evaluation</option>
            </select>
          </>
        )}
      </div>

      {error && (
        <div className="alert error" role="alert">
          {error}
        </div>
      )}
      {loading ? (
        <div className="table-skeleton" role="status" aria-live="polite" aria-label="Loading scores">
          <div className="table-skeleton-row" />
          <div className="table-skeleton-row" />
          <div className="table-skeleton-row" />
          <div className="table-skeleton-row" />
          <span className="sr-only">Loading scores...</span>
        </div>
      ) : canSeeIdentities ? (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Blind Code</th>
                <th>Participant</th>
                <th>Email</th>
                {showDepartment && <th>Department</th>}
                {showOversightTitleColumn && <th className="col-title">Abstract Title</th>}
                <th>Judge</th>
                {criteria.map((c) => (
                  <th key={c.id} className="col-score">
                    {c.name}
                  </th>
                ))}
                <th className="col-score">Total</th>
                <th className="col-score">Avg Score</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {displayedOversightRows.map(({ submission: sub, evaluation: ev }) => {
                const subAvg = submissionAverageMap.get(sub.submission_id);
                const isSuperseded = ev ? ev.is_active === false : false;
                return !ev ? (
                  <tr key={`${sub.submission_id}-pending-${judgeFilter}`}>
                    <td>{renderBlindCodeLink(sub.submission_id, sub.blind_code)}</td>
                    <td>{sub.participant_name}</td>
                    <td>{sub.participant_email}</td>
                    {showDepartment && <td>{sub.department ?? '—'}</td>}
                    {showOversightTitleColumn && (
                      <td className="col-title">{renderTitleLink(sub.submission_id, sub.title)}</td>
                    )}
                    <td style={{ color: 'var(--text-muted)' }}>—</td>
                    {criteria.map((c) => (
                      <td key={c.id} className="col-score">
                        —
                      </td>
                    ))}
                    <td className="col-score">—</td>
                    <td className="col-score">{subAvg ?? '—'}</td>
                    <td>
                      <StatusBadge status="pending" />
                    </td>
                  </tr>
                ) : (
                  <tr
                    key={ev.evaluation_id}
                    style={isSuperseded ? { opacity: 0.7 } : undefined}
                  >
                    <td>{renderBlindCodeLink(sub.submission_id, sub.blind_code)}</td>
                    <td>{sub.participant_name}</td>
                    <td>{sub.participant_email}</td>
                    {showDepartment && <td>{sub.department ?? '—'}</td>}
                    {showOversightTitleColumn && (
                      <td className="col-title">{renderTitleLink(sub.submission_id, sub.title)}</td>
                    )}
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                        <span>
                          {ev.judge_name} (v{ev.version_number})
                        </span>
                        {isSuperseded ? (
                          <span className="status-badge neutral">Superseded</span>
                        ) : (
                          (showPreviousVersions || ev.version_number > 1) && (
                            <span className="status-badge info">Final</span>
                          )
                        )}
                      </div>
                    </td>
                    {criteria.map((c) => {
                      const match = ev.scores.find((s) => s.criterion_id === c.id);
                      return (
                        <td key={c.id} className="col-score">
                          {match?.score_label ?? match?.score_numeric ?? '—'}
                        </td>
                      );
                    })}
                    <td className="col-score">
                      <strong>{ev.total_weighted_score}</strong>
                    </td>
                    <td className="col-score">{subAvg ?? '—'}</td>
                    <td>
                      {isSuperseded ? (
                        <span className="status-badge neutral">Audit Only</span>
                      ) : (
                        <StatusBadge status="completed" />
                      )}
                    </td>
                  </tr>
                );
              })}
              {displayedOversightRows.length === 0 && (
                <tr>
                  <td
                    colSpan={criteria.length + 7 + (showDepartment ? 1 : 0) + (showOversightTitleColumn ? 1 : 0)}
                    style={{ textAlign: 'center', padding: '20px' }}
                  >
                    No matching evaluations found.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Blind Code</th>
                {showDepartment && <th>Department</th>}
                <th>Evaluator</th>
                {criteria.map((c) => (
                  <th key={c.id} className="col-score">
                    {c.name}
                  </th>
                ))}
                <th className="col-score">Total</th>
                <th>Status</th>
                <th className="col-actions">Action</th>
              </tr>
            </thead>
            <tbody>
              {filteredJudgeRows.map((r) => {
                const isSuperseded = r.is_active === false;
                return (
                  <tr
                    key={r.evaluation_id}
                    style={isSuperseded ? { opacity: 0.7 } : undefined}
                  >
                    <td>{renderBlindCodeLink(r.submission_id, r.blind_code)}</td>
                    {showDepartment && <td>{r.department ?? '—'}</td>}
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                        <span>
                          {r.judge_label} (v{r.version_number})
                        </span>
                        {isSuperseded ? (
                          <span className="status-badge neutral">Superseded</span>
                        ) : (
                          (showPreviousVersions || r.version_number > 1) && (
                            <span className="status-badge info">Final</span>
                          )
                        )}
                      </div>
                    </td>
                    {criteria.map((c) => {
                      const match = r.scores.find((s) => s.criterion_id === c.id);
                      return (
                        <td key={c.id} className="col-score">
                          {match?.score_label ?? match?.score_numeric ?? '—'}
                        </td>
                      );
                    })}
                    <td className="col-score">
                      <strong>{r.total_weighted_score}</strong>
                    </td>
                    <td>
                      {isSuperseded ? (
                        <span className="status-badge neutral">Audit Only</span>
                      ) : (
                        <StatusBadge status="completed" />
                      )}
                    </td>
                    <td className="col-actions">
                      {!isSuperseded && r.is_own_evaluation && selectedEvent.allow_reevaluation ? (
                        <button
                          type="button"
                          className="btn btn-sm btn-warning"
                          onClick={() =>
                            navigate(
                              `/screening?submissionId=${r.submission_id}&round=${selectedRound}&reevaluate=1`,
                            )
                          }
                        >
                          <RotateCcw size={13} /> Re-evaluate
                        </button>
                      ) : (
                        <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
              {filteredJudgeRows.length === 0 && (
                <tr>
                  <td colSpan={criteria.length + 5 + (showDepartment ? 1 : 0)} style={{ textAlign: 'center', padding: '20px' }}>
                    No evaluations recorded yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

