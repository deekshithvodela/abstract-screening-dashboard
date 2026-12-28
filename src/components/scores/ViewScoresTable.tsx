import { useCallback, useEffect, useMemo, useState } from 'react';
import { Download, FileSpreadsheet, RotateCcw } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../../hooks/useAuth';
import { useEventContext } from '../../hooks/useEventContext';
import { fetchActiveRubric } from '../../services/eventService';
import {
  fetchJudgeScores,
  fetchTeamHeadQueue,
  JudgeScoreRow,
} from '../../services/evaluationService';
import { fetchRankingJudgeStats } from '../../services/rankingService';
import {
  RankingJudgeStat,
  RubricVersion,
  TeamHeadSubmissionItem,
} from '../../types/domain';
import { downloadCsv } from '../../utils/exportCsv';
import { downloadWorkbookXlsx } from '../../utils/exportWorkbook';
import {
  buildScoresWorkbookSheets,
  computeJudgeCompletionSummary,
  computeSubmissionAverageSummary,
  SubmissionAverageSummary,
  TeamHeadEvaluationItem,
} from '../../utils/scoreAggregation';
import { formatAccountIdentifier } from '../../utils/usernameAuth';
import { StatusBadge } from '../common/StatusBadge';

interface OversightIndividualRow {
  groupKey: string;
  submission: TeamHeadSubmissionItem;
  versions: TeamHeadEvaluationItem[];
  activeEvaluation: TeamHeadEvaluationItem | null;
}

interface OversightAverageRow {
  submission: TeamHeadSubmissionItem;
  summary: SubmissionAverageSummary;
  hiddenPartialCount: number;
}

interface GroupedJudgeRow {
  groupKey: string;
  latest: JudgeScoreRow;
  versions: JudgeScoreRow[];
}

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
  const [judgeStats, setJudgeStats] = useState<RankingJudgeStat[]>([]);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'evaluated' | 'pending'>('all');
  const [judgeFilter, setJudgeFilter] = useState<string>('all');
  const [sortAsc, setSortAsc] = useState(false);
  const [versionIdxByKey, setVersionIdxByKey] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!selectedEvent) return;
    if (!canSeeIdentities && !isJudge) {
      setOversightRows([]);
      setJudgeRows([]);
      setJudgeStats([]);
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
        const [items, stats] = await Promise.all([
          fetchTeamHeadQueue(selectedEvent.id, selectedRound, {
            includeScoreHistory: true,
          }),
          fetchRankingJudgeStats(selectedEvent.id, selectedRound).catch(() => []),
        ]);
        setOversightRows(items.filter((i) => i.status !== 'archived'));
        setJudgeStats(stats);
        setJudgeRows([]);
      } else if (isJudge) {
        const items = await fetchJudgeScores(selectedEvent.id, selectedRound, {
          includeScoreHistory: true,
        });
        setJudgeRows(items);
        setOversightRows([]);
        setJudgeStats([]);
      }
      setVersionIdxByKey({});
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
  const showDepartment = selectedEvent?.requires_department !== false;
  const showOversightTitleColumn = selectedEvent?.requires_abstract_title !== false;

  const judgeCompletion = useMemo(
    () => computeJudgeCompletionSummary(oversightRows, judgeStats),
    [oversightRows, judgeStats],
  );

  // Official complete-judge average summary per submission
  const submissionSummaryMap = useMemo(() => {
    const map = new Map<string, SubmissionAverageSummary>();
    for (const sub of oversightRows) {
      map.set(
        sub.submission_id,
        computeSubmissionAverageSummary(
          sub,
          criteria,
          judgeCompletion.eligibleJudgeIds,
        ),
      );
    }
    return map;
  }, [oversightRows, criteria, judgeCompletion.eligibleJudgeIds]);

  const judgeOptions = useMemo(() => {
    const map = new Map<string, { id: string; name: string; email: string }>();
    for (const [jpId, rec] of judgeCompletion.judgesById.entries()) {
      map.set(jpId, {
        id: jpId,
        name: rec.judge_name,
        email: formatAccountIdentifier({ email: rec.judge_email }),
      });
    }
    return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
  }, [judgeCompletion]);

  const matchesSearch = useCallback(
    (sub: TeamHeadSubmissionItem) => {
      const q = search.trim().toLowerCase();
      if (!q) return true;
      return (
        sub.participant_name.toLowerCase().includes(q) ||
        sub.participant_email.toLowerCase().includes(q) ||
        (showDepartment && (sub.department ?? '').toLowerCase().includes(q)) ||
        (sub.blind_code ?? '').toLowerCase().includes(q) ||
        sub.title.toLowerCase().includes(q)
      );
    },
    [search, showDepartment],
  );

  // Consolidated All-Judges View (1 row per submission, complete judges only)
  const displayedAverageRows = useMemo<OversightAverageRow[]>(() => {
    if (judgeFilter !== 'all') return [];
    const list: OversightAverageRow[] = [];

    for (const sub of oversightRows) {
      if (!matchesSearch(sub)) continue;
      const summary =
        submissionSummaryMap.get(sub.submission_id) ??
        computeSubmissionAverageSummary(
          sub,
          criteria,
          judgeCompletion.eligibleJudgeIds,
        );
      const isEvaluated = summary.eligibleEvals.length > 0;
      if (statusFilter === 'evaluated' && !isEvaluated) continue;
      if (statusFilter === 'pending' && isEvaluated) continue;

      const hiddenPartialCount = sub.evaluations.filter(
        (ev) =>
          ev.is_active !== false &&
          !judgeCompletion.eligibleJudgeIds.has(ev.judge_profile_id),
      ).length;

      list.push({ submission: sub, summary, hiddenPartialCount });
    }

    return list.sort((a, b) => {
      const scoreA = a.summary.averageTotal;
      const scoreB = b.summary.averageTotal;
      if (scoreA === null && scoreB === null) {
        return a.submission.participant_name.localeCompare(b.submission.participant_name);
      }
      if (scoreA === null) return 1;
      if (scoreB === null) return -1;
      if (scoreA !== scoreB) return sortAsc ? scoreA - scoreB : scoreB - scoreA;
      return a.submission.participant_name.localeCompare(b.submission.participant_name);
    });
  }, [
    judgeFilter,
    oversightRows,
    matchesSearch,
    submissionSummaryMap,
    criteria,
    judgeCompletion.eligibleJudgeIds,
    statusFilter,
    sortAsc,
  ]);

  // Individual Judge View (when specific judge is chosen in Filter by Judge)
  const displayedIndividualRows = useMemo<OversightIndividualRow[]>(() => {
    if (judgeFilter === 'all') return [];
    const list: OversightIndividualRow[] = [];

    for (const sub of oversightRows) {
      if (!matchesSearch(sub)) continue;
      const versions = sub.evaluations
        .filter((ev) => ev.judge_profile_id === judgeFilter)
        .sort(
          (a, b) =>
            Number(b.is_active !== false) - Number(a.is_active !== false) ||
            b.version_number - a.version_number,
        );
      const activeEvaluation =
        versions.find((ev) => ev.is_active !== false) ?? versions[0] ?? null;

      if (statusFilter === 'evaluated' && !activeEvaluation) continue;
      if (statusFilter === 'pending' && activeEvaluation) continue;
      if (statusFilter === 'all' && !activeEvaluation) continue;

      list.push({
        groupKey: `${sub.submission_id}::${judgeFilter}`,
        submission: sub,
        versions,
        activeEvaluation,
      });
    }

    return list.sort((a, b) => {
      const scoreA = a.activeEvaluation ? Number(a.activeEvaluation.total_weighted_score) : -1;
      const scoreB = b.activeEvaluation ? Number(b.activeEvaluation.total_weighted_score) : -1;
      if (scoreA !== scoreB) return sortAsc ? scoreA - scoreB : scoreB - scoreA;
      return a.submission.participant_name.localeCompare(b.submission.participant_name);
    });
  }, [judgeFilter, oversightRows, matchesSearch, statusFilter, sortAsc]);

  // Blinded Judge View: grouped by (submission_id, judge_label, is_own_evaluation)
  const groupedJudgeRows = useMemo<GroupedJudgeRow[]>(() => {
    const q = search.trim().toLowerCase();
    const groups = new Map<string, JudgeScoreRow[]>();

    for (const r of judgeRows) {
      if (q) {
        const match =
          r.blind_code.toLowerCase().includes(q) ||
          (showDepartment && (r.department ?? '').toLowerCase().includes(q));
        if (!match) continue;
      }
      const key = `${r.submission_id}::${r.is_own_evaluation ? 'own' : 'peer'}::${r.judge_label}`;
      const list = groups.get(key) ?? [];
      list.push(r);
      groups.set(key, list);
    }

    const result: GroupedJudgeRow[] = Array.from(groups.entries()).map(([groupKey, list]) => {
      const sortedVersions = [...list].sort(
        (a, b) =>
          Number(b.is_active !== false) - Number(a.is_active !== false) ||
          b.version_number - a.version_number,
      );
      const latest = sortedVersions.find((v) => v.is_active !== false) ?? sortedVersions[0];
      return { groupKey, latest, versions: sortedVersions };
    });

    return result.sort((a, b) =>
      sortAsc
        ? Number(a.latest.total_weighted_score) - Number(b.latest.total_weighted_score)
        : Number(b.latest.total_weighted_score) - Number(a.latest.total_weighted_score),
    );
  }, [judgeRows, search, showDepartment, sortAsc]);

  const cycleRowVersion = (groupKey: string, versionCount: number) => {
    if (versionCount <= 1) return;
    setVersionIdxByKey((prev) => ({
      ...prev,
      [groupKey]: ((prev[groupKey] ?? 0) + 1) % versionCount,
    }));
  };

  const handleExport = () => {
    if (!selectedEvent) return;

    if (canSeeIdentities) {
      const sheets = buildScoresWorkbookSheets({
        submissions: oversightRows,
        criteria,
        judgeCompletion,
        showDepartment,
        showTitleColumn: showOversightTitleColumn,
      });
      downloadWorkbookXlsx(`${selectedEvent.slug}_${selectedRound}_scores.xlsx`, sheets);
      return;
    }

    const headers = [
      'Blind Code',
      ...(showDepartment ? ['Department'] : []),
      'Judge',
      'Version',
      'Version Status',
      ...criteria.map((c) => c.name),
      'Total Score',
    ];
    const csvRows = judgeRows.map((r) => [
      r.blind_code,
      ...(showDepartment ? [r.department ?? ''] : []),
      r.judge_label,
      `v${r.version_number}`,
      r.is_active === false ? 'Superseded (Audit)' : 'Final',
      ...criteria.map((c) => {
        const m = r.scores.find((s) => s.criterion_id === c.id);
        return m?.score_label ?? m?.score_numeric ?? '';
      }),
      r.total_weighted_score,
    ]);
    downloadCsv(`${selectedEvent.slug}_${selectedRound}_scores.csv`, headers, csvRows);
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

  const isAllJudgesMode = canSeeIdentities && judgeFilter === 'all';
  const selectedJudgeCompletion =
    judgeFilter !== 'all' ? judgeCompletion.judgesById.get(judgeFilter) : undefined;

  return (
    <div className="card">
      <div className="section-header">
        <div>
          <h1 style={{ fontSize: 'clamp(1.05rem, 0.96rem + 0.4vw, 1.2rem)' }}>
            View Scores — {selectedEvent.name} ({selectedRound})
          </h1>
          <p style={{ fontSize: '12px', color: 'var(--text-muted)', fontWeight: 400 }}>
            {isAllJudgesMode
              ? 'Consolidated averages across complete scored judges (select a specific judge to inspect individual ratings & version history).'
              : canSeeIdentities
                ? 'Individual judge breakdown — click FINAL on re-evaluated rows to cycle through previous versions.'
                : 'Blinded judge evaluation summary (participant identities hidden).'}
          </p>
        </div>

        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-sm" onClick={() => setSortAsc((s) => !s)}>
            Sort Score: {sortAsc ? 'Low → High' : 'High → Low'}
          </button>
          <button type="button" className="btn btn-sm btn-primary" onClick={handleExport}>
            {canSeeIdentities ? (
              <>
                <FileSpreadsheet size={14} aria-hidden="true" /> Export Excel (.xlsx)
              </>
            ) : (
              <>
                <Download size={14} aria-hidden="true" /> Export CSV
              </>
            )}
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
              <option value="all">
                All Judges ({judgeOptions.length}) — Averages
              </option>
              {judgeOptions.map((j) => {
                const rec = judgeCompletion.judgesById.get(j.id);
                const suffix =
                  rec && !rec.is_complete
                    ? ` (Partial ${rec.evaluated_count}/${rec.total_evaluable})`
                    : rec?.is_excluded
                      ? ' (Excluded)'
                      : '';
                return (
                  <option key={j.id} value={j.id}>
                    {j.name}
                    {suffix}
                  </option>
                );
              })}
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

      {canSeeIdentities &&
        !loading &&
        ((isAllJudgesMode &&
          (judgeCompletion.partialJudges.length > 0 || judgeCompletion.excludedJudgeCount > 0)) ||
          (!isAllJudgesMode &&
            Boolean(selectedJudgeCompletion && !selectedJudgeCompletion.is_eligible_for_average))) && (
          <div className="alert info" style={{ marginBottom: '12px', fontSize: '12px' }}>
            {isAllJudgesMode ? (
              <>
                <strong>Complete Judges Only:</strong> Official averages include{' '}
                {judgeCompletion.eligibleJudgeIds.size} complete non-excluded judge(s).{' '}
                {judgeCompletion.partialJudges.length > 0 && (
                  <span>
                    Excluded partial judges:{' '}
                    {judgeCompletion.partialJudges
                      .map((pj) => `${pj.judge_name} (${pj.evaluated_count}/${pj.total_evaluable})`)
                      .join(', ')}
                    .{' '}
                  </span>
                )}
                {judgeCompletion.excludedJudgeCount > 0 && (
                  <span>
                    {judgeCompletion.excludedJudgeCount} admin-excluded judge(s) omitted.
                  </span>
                )}
              </>
            ) : selectedJudgeCompletion && !selectedJudgeCompletion.is_eligible_for_average ? (
              <>
                <strong>Excluded from Averages:</strong>{' '}
                {selectedJudgeCompletion.judge_name} has{' '}
                {selectedJudgeCompletion.is_excluded
                  ? 'been excluded from rankings by an administrator'
                  : `scored ${selectedJudgeCompletion.evaluated_count} of ${selectedJudgeCompletion.total_evaluable} evaluable submissions (partial)`}
                . Their scores appear here and in the Individual/Audit sheets, but do not enter
                Final Averages or Screening Dashboard totals.
              </>
            ) : null}
          </div>
        )}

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
      ) : isAllJudgesMode ? (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Blind Code</th>
                <th>Participant</th>
                <th>Email</th>
                {showDepartment && <th>Department</th>}
                {showOversightTitleColumn && <th className="col-title">Abstract Title</th>}
                <th>Evaluators</th>
                {criteria.map((c) => (
                  <th key={c.id} className="col-score">
                    {c.name}
                  </th>
                ))}
                <th className="col-score">Avg Score</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {displayedAverageRows.map(({ submission: sub, summary, hiddenPartialCount }) => {
                const count = summary.eligibleEvals.length;
                return (
                  <tr key={sub.submission_id}>
                    <td>{renderBlindCodeLink(sub.submission_id, sub.blind_code)}</td>
                    <td>{sub.participant_name}</td>
                    <td>{sub.participant_email}</td>
                    {showDepartment && <td>{sub.department ?? '—'}</td>}
                    {showOversightTitleColumn && (
                      <td className="col-title">
                        {renderTitleLink(sub.submission_id, sub.title)}
                      </td>
                    )}
                    <td>
                      {count > 0 ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                          <strong>
                            Average ({count} {count === 1 ? 'Judge' : 'Judges'})
                          </strong>
                          <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                            {summary.contributorNames.join(', ')}
                          </span>
                        </div>
                      ) : (
                        <span style={{ color: 'var(--text-muted)', fontSize: '12px' }}>
                          {hiddenPartialCount > 0
                            ? `Waiting (${hiddenPartialCount} partial)`
                            : 'Pending'}
                        </span>
                      )}
                    </td>
                    {criteria.map((c) => (
                      <td key={c.id} className="col-score">
                        {summary.criterionAverages.get(c.id)?.display ?? '—'}
                      </td>
                    ))}
                    <td className="col-score">
                      <strong>{summary.averageTotal ?? '—'}</strong>
                    </td>
                    <td>
                      <StatusBadge status={count > 0 ? 'completed' : 'pending'} />
                    </td>
                  </tr>
                );
              })}
              {displayedAverageRows.length === 0 && (
                <tr>
                  <td
                    colSpan={
                      criteria.length +
                      6 +
                      (showDepartment ? 1 : 0) +
                      (showOversightTitleColumn ? 1 : 0)
                    }
                    style={{ textAlign: 'center', padding: '20px' }}
                  >
                    No matching submissions found.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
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
              {displayedIndividualRows.map(({ groupKey, submission: sub, versions, activeEvaluation }) => {
                const subAvg = submissionSummaryMap.get(sub.submission_id)?.averageTotal ?? null;
                if (!activeEvaluation) {
                  return (
                    <tr key={groupKey}>
                      <td>{renderBlindCodeLink(sub.submission_id, sub.blind_code)}</td>
                      <td>{sub.participant_name}</td>
                      <td>{sub.participant_email}</td>
                      {showDepartment && <td>{sub.department ?? '—'}</td>}
                      {showOversightTitleColumn && (
                        <td className="col-title">
                          {renderTitleLink(sub.submission_id, sub.title)}
                        </td>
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
                  );
                }

                const previewIdx = versionIdxByKey[groupKey] ?? 0;
                const ev = versions[previewIdx] ?? activeEvaluation;
                const isViewingFinal = ev.is_active !== false;
                const hasMultiple = versions.length > 1;

                return (
                  <tr
                    key={groupKey}
                    style={!isViewingFinal ? { opacity: 0.78 } : undefined}
                  >
                    <td>{renderBlindCodeLink(sub.submission_id, sub.blind_code)}</td>
                    <td>{sub.participant_name}</td>
                    <td>{sub.participant_email}</td>
                    {showDepartment && <td>{sub.department ?? '—'}</td>}
                    {showOversightTitleColumn && (
                      <td className="col-title">
                        {renderTitleLink(sub.submission_id, sub.title)}
                      </td>
                    )}
                    <td>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', alignItems: 'flex-start' }}>
                        <span>
                          {ev.judge_name} (v{ev.version_number})
                        </span>
                        {hasMultiple && (
                          <button
                            type="button"
                            onClick={() => cycleRowVersion(groupKey, versions.length)}
                            className={`status-badge ${isViewingFinal ? 'info' : 'warning'}`}
                            style={{ cursor: 'pointer', border: '1px solid currentColor' }}
                            title={
                              isViewingFinal
                                ? `Click to cycle through ${versions.length} score versions`
                                : 'Click to cycle versions or return to FINAL'
                            }
                          >
                            {isViewingFinal ? 'FINAL' : `v${ev.version_number} · Audit`}
                          </button>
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
                      {isViewingFinal ? (
                        <StatusBadge status="completed" />
                      ) : (
                        <span className="status-badge neutral">Audit Only</span>
                      )}
                    </td>
                  </tr>
                );
              })}
              {displayedIndividualRows.length === 0 && (
                <tr>
                  <td
                    colSpan={
                      criteria.length +
                      7 +
                      (showDepartment ? 1 : 0) +
                      (showOversightTitleColumn ? 1 : 0)
                    }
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
              {groupedJudgeRows.map(({ groupKey, latest, versions }) => {
                const idx = versionIdxByKey[groupKey] ?? 0;
                const r = versions[idx] ?? latest;
                const isViewingFinal = r.is_active !== false;
                const hasMultiple = versions.length > 1;
                return (
                  <tr
                    key={groupKey}
                    style={!isViewingFinal ? { opacity: 0.78 } : undefined}
                  >
                    <td>{renderBlindCodeLink(r.submission_id, r.blind_code)}</td>
                    {showDepartment && <td>{r.department ?? '—'}</td>}
                    <td>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', alignItems: 'flex-start' }}>
                        <span>
                          {r.judge_label} (v{r.version_number})
                        </span>
                        {hasMultiple && (
                          <button
                            type="button"
                            onClick={() => cycleRowVersion(groupKey, versions.length)}
                            className={`status-badge ${isViewingFinal ? 'info' : 'warning'}`}
                            style={{ cursor: 'pointer', border: '1px solid currentColor' }}
                            title={
                              isViewingFinal
                                ? `Click to cycle through ${versions.length} score versions`
                                : 'Click to cycle versions or return to FINAL'
                            }
                          >
                            {isViewingFinal ? 'FINAL' : `v${r.version_number} · Audit`}
                          </button>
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
                      {isViewingFinal ? (
                        <StatusBadge status="completed" />
                      ) : (
                        <span className="status-badge neutral">Audit Only</span>
                      )}
                    </td>
                    <td className="col-actions">
                      {isViewingFinal && r.is_own_evaluation && selectedEvent.allow_reevaluation ? (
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
              {groupedJudgeRows.length === 0 && (
                <tr>
                  <td
                    colSpan={criteria.length + 5 + (showDepartment ? 1 : 0)}
                    style={{ textAlign: 'center', padding: '20px' }}
                  >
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
