import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { History, Pencil, Search, X } from 'lucide-react';
import { useBodyScrollLock } from '../../hooks/useBodyScrollLock';
import { useDialogA11y } from '../../hooks/useDialogA11y';
import { useEventContext } from '../../hooks/useEventContext';
import { fetchActiveRubric } from '../../services/eventService';
import {
  adminEditEvaluation,
  fetchTeamHeadQueue,
} from '../../services/evaluationService';
import { RubricVersion, SubmissionRound, TeamHeadSubmissionItem } from '../../types/domain';
import {
  computeWeightedTotal,
  CriterionDraftValue,
  validateRubricDraft,
} from '../../utils/scoring';

type EditableEvalRow = {
  submission: TeamHeadSubmissionItem;
  evaluation: TeamHeadSubmissionItem['evaluations'][number];
};

export function AdminScoreEditor() {
  const { events, selectedEventId, selectedRound } = useEventContext();
  const [eventId, setEventId] = useState(selectedEventId);
  const [round, setRound] = useState<SubmissionRound>(selectedRound);
  const [rubric, setRubric] = useState<RubricVersion | null>(null);
  const [rows, setRows] = useState<EditableEvalRow[]>([]);
  const [search, setSearch] = useState('');
  const [judgeFilter, setJudgeFilter] = useState<string>('all');
  const [editedOnly, setEditedOnly] = useState(false);
  const [showPreviousVersions, setShowPreviousVersions] = useState(false);
  const [loading, setLoading] = useState(false);
  const [msg, setMsg] = useState<{ text: string; type: 'success' | 'error' } | null>(null);

  const [editing, setEditing] = useState<EditableEvalRow | null>(null);
  const [drafts, setDrafts] = useState<Record<string, CriterionDraftValue>>({});
  const [overallComment, setOverallComment] = useState('');
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const editModalRef = useRef<HTMLDivElement>(null);

  useBodyScrollLock(Boolean(editing));
  useDialogA11y({
    open: Boolean(editing),
    onClose: () => setEditing(null),
    disabled: saving,
    dialogRef: editModalRef,
  });

  useEffect(() => {
    if (!eventId && events.length > 0) {
      setEventId(selectedEventId || events[0].id);
    }
  }, [events, eventId, selectedEventId]);

  const currentEventObj = events.find((e) => e.id === eventId) ?? null;
  useEffect(() => {
    if (currentEventObj && currentEventObj.round_mode !== 'prelims_and_finals' && round === 'finals') {
      setRound('prelims');
    }
  }, [currentEventObj, round]);

  const judgeNames = useMemo(
    () =>
      Array.from(new Set(rows.map((r) => r.evaluation.judge_name))).sort((a, b) =>
        a.localeCompare(b),
      ),
    [rows],
  );

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((row) => {
      if (judgeFilter !== 'all' && row.evaluation.judge_name !== judgeFilter) return false;
      if (editedOnly && row.evaluation.version_number <= 1) return false;
      if (!q) return true;
      return (
        (row.submission.blind_code ?? '').toLowerCase().includes(q) ||
        row.submission.participant_name.toLowerCase().includes(q) ||
        row.submission.title.toLowerCase().includes(q) ||
        (row.submission.department ?? '').toLowerCase().includes(q) ||
        row.evaluation.judge_name.toLowerCase().includes(q)
      );
    });
  }, [rows, judgeFilter, editedOnly, search]);

  const loadData = useCallback(async () => {
    if (!eventId) return;
    setLoading(true);
    setMsg(null);
    try {
      const [rv, subs] = await Promise.all([
        fetchActiveRubric(eventId, round),
        fetchTeamHeadQueue(eventId, round, {
          includeScoreHistory: showPreviousVersions,
        }),
      ]);
      setRubric(rv);
      const flattened: EditableEvalRow[] = [];
      for (const s of subs) {
        for (const ev of s.evaluations) {
          flattened.push({ submission: s, evaluation: ev });
        }
      }
      setRows(flattened);
    } catch (err) {
      setMsg({ text: err instanceof Error ? err.message : 'Failed loading evaluations', type: 'error' });
    } finally {
      setLoading(false);
    }
  }, [eventId, round, showPreviousVersions]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const openEditor = (row: EditableEvalRow) => {
    const initial: Record<string, CriterionDraftValue> = {};
    for (const sc of row.evaluation.scores) {
      initial[sc.criterion_id] = {
        score_numeric: sc.score_numeric,
        score_label: sc.score_label,
        comment: sc.comment ?? '',
      };
    }
    setDrafts(initial);
    setOverallComment(row.evaluation.overall_comment ?? '');
    setReason('');
    setEditing(row);
  };

  const criteria = rubric?.judging_criteria ?? [];
  const activeEvent = events.find((e) => e.id === eventId) ?? null;
  const showDepartment = activeEvent?.requires_department !== false;

  const handleSave = async () => {
    if (!editing) return;
    const manualOverride = Boolean(editing.evaluation.is_manual_override);
    const validationErr = validateRubricDraft(criteria, drafts, { manualOverride });
    if (validationErr) {
      setMsg({ text: validationErr, type: 'error' });
      return;
    }
    if (reason.trim().length < 5) {
      setMsg({
        text: 'Please provide an administrative edit reason (minimum 5 characters).',
        type: 'error',
      });
      return;
    }

    setSaving(true);
    setMsg(null);
    try {
      const res = await adminEditEvaluation({
        evaluationId: editing.evaluation.evaluation_id,
        drafts,
        overallComment,
        reason,
      });
      setEditing(null);
      setMsg({
        text: `Evaluation updated to v${res.version_number} (Total: ${res.total_weighted_score}) and logged in audit trail.`,
        type: 'success',
      });
      await loadData();
    } catch (err) {
      setMsg({ text: err instanceof Error ? err.message : 'Failed editing score', type: 'error' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="card">
      <div className="section-header">
        <div>
          <h2 style={{ fontSize: '17px' }}>Edit Scores (Administrator Audited Override)</h2>
          <p style={{ fontSize: '12px', color: 'var(--text-muted)', fontWeight: 400 }}>
            Every score edit creates a new evaluation version and preserves the original judge score
            in audit history.
          </p>
        </div>

        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <select
            aria-label="Select event for score editing"
            className="select"
            style={{ width: 'auto', minWidth: 0, maxWidth: '100%' }}
            value={eventId}
            onChange={(e) => {
              setEventId(e.target.value);
              setJudgeFilter('all');
            }}
          >
            {events.map((ev) => (
              <option key={ev.id} value={ev.id}>
                {ev.name}
              </option>
            ))}
          </select>
          {currentEventObj?.round_mode === 'prelims_and_finals' && (
            <select
              aria-label="Select round for score editing"
              className="select"
              style={{ width: 'auto', minWidth: 0, maxWidth: '100%' }}
              value={round}
              onChange={(e) => setRound(e.target.value as SubmissionRound)}
            >
              <option value="prelims">Prelims Round</option>
              <option value="finals">Finals Round</option>
            </select>
          )}
        </div>
      </div>

      {/* Filter Toolbar */}
      <div
        style={{
          display: 'flex',
          gap: '10px',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          marginBottom: '12px',
        }}
      >
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
          <select
            aria-label="Filter evaluations by judge"
            className="select"
            style={{ width: 'auto' }}
            value={judgeFilter}
            onChange={(e) => setJudgeFilter(e.target.value)}
          >
            <option value="all">All Judges ({rows.length})</option>
            {judgeNames.map((jn) => (
              <option key={jn} value={jn}>
                {jn}
              </option>
            ))}
          </select>

          <button
            type="button"
            aria-pressed={editedOnly}
            className={`plasma-filter-pill ${editedOnly ? 'active' : ''}`}
            onClick={() => setEditedOnly((v) => !v)}
          >
            Audited Overrides (v2+)
          </button>

          <button
            type="button"
            aria-pressed={showPreviousVersions}
            className={`plasma-filter-pill ${showPreviousVersions ? 'active' : ''}`}
            onClick={() => setShowPreviousVersions((v) => !v)}
            title="Show superseded earlier re-evaluation versions read-only alongside final active scores"
          >
            <History size={13} aria-hidden="true" style={{ marginRight: '4px', verticalAlign: '-2px' }} />
            Show Previous Versions
          </button>
        </div>

        <div style={{ position: 'relative', width: 'min(100%, 280px)', flex: '1 1 200px' }}>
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
            aria-label="Search evaluations by blind code, participant, title, or judge"
            className="input"
            style={{ paddingLeft: '30px' }}
            placeholder="Search blind code, participant, judge..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
      </div>

      {msg && (
        <div
          className={`alert ${msg.type}`}
          role={msg.type === 'error' ? 'alert' : 'status'}
          aria-live={msg.type === 'error' ? 'assertive' : 'polite'}
        >
          {msg.text}
        </div>
      )}

      {loading ? (
        <div className="table-skeleton" role="status" aria-live="polite" aria-label="Loading active evaluations">
          <div className="table-skeleton-row" />
          <div className="table-skeleton-row" />
          <div className="table-skeleton-row" />
          <div className="table-skeleton-row" />
          <span className="sr-only">Loading active evaluations...</span>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Blind Code</th>
                <th>Participant</th>
                {showDepartment && <th>Department</th>}
                <th className="col-title">Abstract Title</th>
                <th>Judge</th>
                {criteria.map((c) => (
                  <th key={c.id} className="col-score">
                    {c.name}
                  </th>
                ))}
                <th className="col-score">Total</th>
                <th>Version</th>
                <th className="col-actions">Edit</th>
              </tr>
            </thead>
            <tbody>
              {filteredRows.map((row) => {
                const isSuperseded = row.evaluation.is_active === false;
                return (
                  <tr
                    key={row.evaluation.evaluation_id}
                    style={isSuperseded ? { opacity: 0.7 } : undefined}
                  >
                    <td>
                      <span className="plasma-code-chip">{row.submission.blind_code}</span>
                    </td>
                    <td>{row.submission.participant_name}</td>
                    {showDepartment && <td>{row.submission.department ?? '—'}</td>}
                    <td className="col-title">
                      <div className="title-clamp-3" title={row.submission.title}>
                        {row.submission.title}
                      </div>
                    </td>
                    <td>
                      {row.evaluation.judge_name}
                      {row.evaluation.is_manual_override && (
                        <span
                          className="status-badge info"
                          style={{ marginLeft: '6px', fontSize: '10.5px' }}
                        >
                          Manual
                        </span>
                      )}
                    </td>
                    {criteria.map((c) => {
                      const m = row.evaluation.scores.find((s) => s.criterion_id === c.id);
                      return (
                        <td key={c.id} className="col-score">
                          {m?.score_label ?? m?.score_numeric ?? '—'}
                        </td>
                      );
                    })}
                    <td className="col-score">
                      <strong>{row.evaluation.total_weighted_score}</strong>
                    </td>
                    <td>
                      {isSuperseded ? (
                        <span className="status-badge neutral">
                          v{row.evaluation.version_number} · Superseded
                        </span>
                      ) : (
                        <span
                          className={`status-badge ${row.evaluation.version_number > 1 ? 'warning' : 'neutral'}`}
                        >
                          v{row.evaluation.version_number} · Final
                        </span>
                      )}
                    </td>
                    <td className="col-actions">
                      {isSuperseded ? (
                        <span className="status-badge neutral">Audit Only</span>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-sm btn-warning"
                          onClick={() => openEditor(row)}
                        >
                          <Pencil size={13} /> Edit Score
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
              {filteredRows.length === 0 && (
                <tr>
                  <td colSpan={criteria.length + 7 + (showDepartment ? 1 : 0)} style={{ textAlign: 'center', padding: '18px' }}>
                    {rows.length === 0
                      ? 'No submitted evaluations found for this event round.'
                      : 'No evaluations match the selected judge or search query.'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {editing &&
        createPortal(
          <div
            className="modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-labelledby="edit-eval-modal-title"
            onClick={(e) => {
              if (e.target === e.currentTarget && !saving) setEditing(null);
            }}
          >
            <div
              className="modal-card"
              ref={editModalRef}
              tabIndex={-1}
              style={{ maxWidth: 'min(100%, 620px)' }}
            >
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '10px',
                marginBottom: '12px',
              }}
            >
              <div>
                <h3 id="edit-eval-modal-title" style={{ fontSize: '17px' }}>
                  Edit Evaluation — {editing.submission.blind_code} ({editing.submission.participant_name})
                </h3>
                <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                  Judge: {editing.evaluation.judge_name} • Current Version: v
                  {editing.evaluation.version_number} • New Total:{' '}
                  <strong>
                    {computeWeightedTotal(criteria, drafts, {
                      manualOverride: Boolean(editing.evaluation.is_manual_override),
                    })}
                  </strong>
                </div>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                aria-label="Close score editor modal"
                disabled={saving}
                onClick={() => setEditing(null)}
              >
                <X size={15} aria-hidden="true" />
              </button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginBottom: '14px' }}>
              {criteria.map((c) => {
                const cur = drafts[c.id];
                const inputId = `admin-edit-crit-${c.id}`;
                return (
                  <div
                    key={c.id}
                    style={{
                      border: '1px solid var(--border)',
                      borderRadius: '6px',
                      padding: '10px',
                    }}
                  >
                    <label
                      className="field-label"
                      htmlFor={c.criterion_type !== 'binary_decision' ? inputId : undefined}
                    >
                      {c.name}{' '}
                      {editing.evaluation.is_manual_override
                        ? '(Manual Entry — Unweighted)'
                        : `(Weight ×${c.weight})`}
                    </label>
                    {c.criterion_type === 'binary_decision' &&
                    !editing.evaluation.is_manual_override ? (
                      <div className="score-buttons-binary" role="group" aria-label={c.name}>
                        {(['Accept', 'Reject'] as const).map((opt) => (
                          <button
                            key={opt}
                            type="button"
                            aria-pressed={cur?.score_label === opt}
                            className={`score-btn ${cur?.score_label === opt ? 'active' : ''}`}
                            onClick={() =>
                              setDrafts((p) => ({
                                ...p,
                                [c.id]: { ...p[c.id], score_label: opt },
                              }))
                            }
                          >
                            {opt}
                          </button>
                        ))}
                      </div>
                    ) : (
                      <input
                        id={inputId}
                        type="number"
                        className="input"
                        min={editing.evaluation.is_manual_override ? 0 : c.min_score}
                        max={editing.evaluation.is_manual_override ? undefined : c.max_score}
                        step={editing.evaluation.is_manual_override ? 'any' : '0.5'}
                        value={cur?.score_numeric ?? ''}
                        onChange={(e) =>
                          setDrafts((p) => ({
                            ...p,
                            [c.id]: {
                              ...p[c.id],
                              score_numeric: e.target.value === '' ? null : Number(e.target.value),
                            },
                          }))
                        }
                      />
                    )}
                  </div>
                );
              })}

              <div>
                <label className="field-label" htmlFor="admin-edit-overall-feedback">
                  Overall Feedback
                </label>
                <textarea
                  id="admin-edit-overall-feedback"
                  className="textarea"
                  rows={2}
                  value={overallComment}
                  onChange={(e) => setOverallComment(e.target.value)}
                />
              </div>

              <div>
                <label className="field-label" htmlFor="admin-edit-reason">
                  Mandatory Administrative Edit Reason *
                </label>
                <textarea
                  id="admin-edit-reason"
                  className="textarea"
                  rows={2}
                  placeholder="Document why this evaluation score is being corrected..."
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                />
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', flexWrap: 'wrap' }}>
              <button type="button" className="btn" onClick={() => setEditing(null)} disabled={saving}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-warning"
                disabled={saving}
                onClick={handleSave}
              >
                {saving ? 'Saving Version...' : 'Save Audited Score Edit'}
              </button>
            </div>
          </div>
        </div>,
          document.body,
        )}
    </div>
  );
}

