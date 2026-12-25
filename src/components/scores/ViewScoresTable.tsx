import { useCallback, useEffect, useMemo, useState } from 'react';
import { Download, RotateCcw } from 'lucide-react';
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
        const items = await fetchTeamHeadQueue(selectedEvent.id, selectedRound);
        setOversightRows(items.filter((i) => i.status !== 'archived'));
        setJudgeRows([]);
      } else if (isJudge) {
        const items = await fetchJudgeScores(selectedEvent.id, selectedRound);
        setJudgeRows(items);
        setOversightRows([]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed loading scores');
    } finally {
      setLoading(false);
    }
  }, [selectedEvent, selectedRound, canSeeIdentities, isJudge]);

  useEffect(() => {
    setJudgeFilter('all');
    load();
  }, [load]);

  const criteria = rubric?.judging_criteria ?? [];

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
        const matchEval = sub.evaluations.find((ev) => ev.judge_profile_id === judgeFilter) ?? null;
        if (statusFilter === 'evaluated' && !matchEval) continue;
        if (statusFilter === 'pending' && matchEval) continue;
        if (statusFilter === 'all' && !matchEval) continue;
        flattened.push({ submission: sub, evaluation: matchEval });
      }
    }

    return flattened.sort((a, b) => {
      const scoreA = a.evaluation ? Number(a.evaluation.total_weighted_score) : -1;
      const scoreB = b.evaluation ? Number(b.evaluation.total_weighted_score) : -1;
      return sortAsc ? scoreA - scoreB : scoreB - scoreA;
    });
  }, [oversightRows, search, statusFilter, judgeFilter, sortAsc]);

  const showDepartment = selectedEvent?.requires_department !== false;
  const showOversightTitleColumn = selectedEvent?.requires_abstract_title !== false;

  const filteredJudgeRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = judgeRows.filter((r) => {
      if (!q) return true;
      return (
        r.blind_code.toLowerCase().includes(q) ||
        (showDepartment && (r.department ?? '').toLowerCase().includes(q))
      );
    });
    return [...list].sort((a, b) =>
      sortAsc
        ? Number(a.total_weighted_score) - Number(b.total_weighted_score)
        : Number(b.total_weighted_score) - Number(a.total_weighted_score),
    );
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
          ...criteria.map((c) => c.name),
          'Total Score',
          'Submitted At',
        ]
      : [
          'Blind Code',
          ...(showDepartment ? ['Department'] : []),
          'Judge',
          ...criteria.map((c) => c.name),
          'Total Score',
        ];

    const rows: unknown[][] = [];
    if (canSeeIdentities) {
      for (const { submission: sub, evaluation: ev } of displayedOversightRows) {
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
            ...criteria.map(() => ''),
            '',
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
            ...criteria.map((c) => {
              const m = ev.scores.find((s) => s.criterion_id === c.id);
              return m?.score_label ?? m?.score_numeric ?? '';
            }),
            ev.total_weighted_score,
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
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {displayedOversightRows.map(({ submission: sub, evaluation: ev }) =>
                !ev ? (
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
                    <td>
                      <StatusBadge status="pending" />
                    </td>
                  </tr>
                ) : (
                  <tr key={ev.evaluation_id}>
                    <td>{renderBlindCodeLink(sub.submission_id, sub.blind_code)}</td>
                    <td>{sub.participant_name}</td>
                    <td>{sub.participant_email}</td>
                    {showDepartment && <td>{sub.department ?? '—'}</td>}
                    {showOversightTitleColumn && (
                      <td className="col-title">{renderTitleLink(sub.submission_id, sub.title)}</td>
                    )}
                    <td>
                      {ev.judge_name} (v{ev.version_number})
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
                    <td>
                      <StatusBadge status="completed" />
                    </td>
                  </tr>
                ),
              )}
              {displayedOversightRows.length === 0 && (
                <tr>
                  <td
                    colSpan={criteria.length + 6 + (showDepartment ? 1 : 0) + (showOversightTitleColumn ? 1 : 0)}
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
              {filteredJudgeRows.map((r) => (
                <tr key={r.evaluation_id}>
                  <td>{renderBlindCodeLink(r.submission_id, r.blind_code)}</td>
                  {showDepartment && <td>{r.department ?? '—'}</td>}
                  <td>
                    {r.judge_label} (v{r.version_number})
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
                    <StatusBadge status="completed" />
                  </td>
                  <td className="col-actions">
                    {r.is_own_evaluation && selectedEvent.allow_reevaluation ? (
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
              ))}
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

