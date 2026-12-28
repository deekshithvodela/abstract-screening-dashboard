import { useEffect, useState } from 'react';
import { JudgingCriterion } from '../../types/domain';
import {
  computeWeightedTotal,
  CriterionDraftValue,
  validateRubricDraft,
} from '../../utils/scoring';
import { ConfirmModal } from '../common/ConfirmModal';
import { StatusBadge } from '../common/StatusBadge';

interface RubricPanelProps {
  submissionId: string;
  rubricTitle: string;
  criteria: JudgingCriterion[];
  allowReevaluation: boolean;
  readOnlyOversight?: boolean;
  manualOverrideEnabled?: boolean;
  existingEvaluationId: string | null;
  existingScores: Array<{
    criterion_id: string;
    score_numeric: number | null;
    score_label: string | null;
    comment: string | null;
  }>;
  existingOverallComment: string | null;
  progressLabel: string;
  initialOpenReeval?: boolean;
  onSubmitEvaluation: (params: {
    drafts: Record<string, CriterionDraftValue>;
    overallComment: string;
    isReevaluation: boolean;
    manualOverride?: boolean;
  }) => Promise<void>;
}

export function RubricPanel({
  submissionId,
  rubricTitle,
  criteria,
  allowReevaluation,
  readOnlyOversight = false,
  manualOverrideEnabled = false,
  existingEvaluationId,
  existingScores,
  existingOverallComment,
  progressLabel,
  initialOpenReeval = false,
  onSubmitEvaluation,
}: RubricPanelProps) {
  const [drafts, setDrafts] = useState<Record<string, CriterionDraftValue>>({});
  const [overallComment, setOverallComment] = useState('');
  const [isReevalMode, setIsReevalMode] = useState(false);
  const [confirmReevalOpen, setConfirmReevalOpen] = useState(false);
  const [message, setMessage] = useState<{ text: string; type: 'success' | 'error' | 'info' } | null>(
    null,
  );
  const [submitting, setSubmitting] = useState(false);

  // Sync draft state when switching submissions (prevents stale scores across Prev/Next)
  useEffect(() => {
    const initial: Record<string, CriterionDraftValue> = {};
    for (const sc of existingScores) {
      initial[sc.criterion_id] = {
        score_numeric: sc.score_numeric,
        score_label: sc.score_label,
        comment: sc.comment ?? '',
      };
    }
    setDrafts(initial);
    setOverallComment(existingOverallComment ?? '');
    setIsReevalMode(false);
    setConfirmReevalOpen(Boolean(initialOpenReeval && existingEvaluationId && allowReevaluation));
    setMessage(null);
  }, [
    submissionId,
    existingEvaluationId,
    existingScores,
    existingOverallComment,
    initialOpenReeval,
    allowReevaluation,
  ]);

  const isLockedEvaluated = Boolean(existingEvaluationId) && !isReevalMode;
  const weightedTotal = computeWeightedTotal(criteria, drafts, {
    manualOverride: manualOverrideEnabled,
  });

  const setNumericScore = (criterionId: string, val: number | null) => {
    if (isLockedEvaluated || readOnlyOversight) return;
    setDrafts((prev) => ({
      ...prev,
      [criterionId]: { ...prev[criterionId], score_numeric: val },
    }));
  };

  const setBinaryDecision = (criterionId: string, label: 'Accept' | 'Reject') => {
    if (isLockedEvaluated || readOnlyOversight) return;
    setDrafts((prev) => ({
      ...prev,
      [criterionId]: { ...prev[criterionId], score_label: label },
    }));
  };

  const setCriterionComment = (criterionId: string, comment: string) => {
    if (isLockedEvaluated || readOnlyOversight) return;
    setDrafts((prev) => ({
      ...prev,
      [criterionId]: { ...prev[criterionId], comment },
    }));
  };

  const handleSubmit = async () => {
    const err = validateRubricDraft(criteria, drafts, {
      manualOverride: manualOverrideEnabled,
    });
    if (err) {
      setMessage({ text: err, type: 'error' });
      return;
    }

    setSubmitting(true);
    setMessage(null);
    try {
      await onSubmitEvaluation({
        drafts,
        overallComment,
        isReevaluation: Boolean(existingEvaluationId),
        manualOverride: manualOverrideEnabled,
      });
      setIsReevalMode(false);
      setMessage({ text: 'Scores saved! Moving to next submission...', type: 'success' });
    } catch (e) {
      setMessage({
        text: e instanceof Error ? e.message : 'Failed saving scores',
        type: 'error',
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <aside className="details-panel">
      <div className="section-header" style={{ marginBottom: '12px' }}>
        <span>{rubricTitle || 'Rubric Scoring'}</span>
        <span style={{ fontSize: '13px', fontWeight: 700, color: 'var(--primary)' }}>
          Total: {weightedTotal}
        </span>
      </div>

      <div style={{ marginBottom: '12px' }}>
        <StatusBadge status={existingEvaluationId ? 'completed' : 'pending'} />
      </div>

      {manualOverrideEnabled && (
        <div className="alert info" style={{ marginBottom: '12px', fontSize: '12px' }}>
          <strong>Manual Score Entry Enabled:</strong> Enter numeric scores directly (no buttons or
          weightage multiplier — e.g. enter 39 for a 39 total).
        </div>
      )}

      {message && (
        <div
          className={`alert ${message.type}`}
          role={message.type === 'error' ? 'alert' : 'status'}
          aria-live={message.type === 'error' ? 'assertive' : 'polite'}
        >
          {message.text}
        </div>
      )}

      {criteria.length === 0 ? (
        <div className="alert warning">
          No active rubric criteria configured for this event round yet. Ask an administrator to
          configure the rubric.
        </div>
      ) : (
        <div className="rubric-scroll">
          {criteria.map((c) => {
            const current = drafts[c.id];
            const min = Math.floor(Number(c.min_score));
            const max = Math.floor(Number(c.max_score));
            const discreteRange = max - min + 1;
            const useButtonGrid =
              !manualOverrideEnabled &&
              c.criterion_type === 'numeric_scale' &&
              discreteRange >= 2 &&
              discreteRange <= 10;
            const labelId = `rubric-crit-label-${c.id}`;
            const scoreInputId = `rubric-crit-score-${c.id}`;
            const commentInputId = `rubric-crit-comment-${c.id}`;

            return (
              <div
                key={c.id}
                role="group"
                aria-labelledby={labelId}
                style={{
                  marginBottom: '14px',
                  paddingBottom: '14px',
                  borderBottom: '1px solid var(--border)',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', marginBottom: '4px' }}>
                  <label
                    id={labelId}
                    htmlFor={!useButtonGrid && c.criterion_type !== 'binary_decision' ? scoreInputId : undefined}
                    style={{ fontSize: '13px', fontWeight: 600 }}
                  >
                    {c.name} {!manualOverrideEnabled && c.is_mandatory ? '*' : ''}
                  </label>
                  {manualOverrideEnabled ? (
                    <span style={{ fontSize: '11px', color: 'var(--primary)', fontWeight: 600 }}>
                      Direct score
                    </span>
                  ) : (
                    Number(c.weight) !== 1 && (
                      <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                        ×{c.weight}
                      </span>
                    )
                  )}
                </div>

                {c.description && (
                  <p style={{ fontSize: '12px', color: 'var(--text-muted)', marginBottom: '8px' }}>
                    {c.description}
                  </p>
                )}

                {c.criterion_type === 'binary_decision' && !manualOverrideEnabled ? (
                  <div className="score-buttons-binary">
                    {(['Accept', 'Reject'] as const).map((opt) => (
                      <button
                        key={opt}
                        type="button"
                        aria-pressed={current?.score_label === opt}
                        disabled={isLockedEvaluated || readOnlyOversight}
                        className={`score-btn ${current?.score_label === opt ? 'active' : ''}`}
                        onClick={() => setBinaryDecision(c.id, opt)}
                      >
                        {opt}
                      </button>
                    ))}
                  </div>
                ) : useButtonGrid ? (
                  <div className="score-buttons-grid">
                    {Array.from({ length: discreteRange }, (_, i) => min + i).map((val) => (
                      <button
                        key={val}
                        type="button"
                        aria-pressed={current?.score_numeric === val}
                        aria-label={`${c.name}: ${val}`}
                        disabled={isLockedEvaluated || readOnlyOversight}
                        className={`score-btn ${current?.score_numeric === val ? 'active' : ''}`}
                        onClick={() => setNumericScore(c.id, val)}
                      >
                        {val}
                      </button>
                    ))}
                  </div>
                ) : (
                  <input
                    id={scoreInputId}
                    type="number"
                    className="input"
                    aria-label={
                      manualOverrideEnabled
                        ? `${c.name} manual score`
                        : `${c.name} score`
                    }
                    min={manualOverrideEnabled ? 0 : c.min_score}
                    max={manualOverrideEnabled ? undefined : c.max_score}
                    step="any"
                    disabled={isLockedEvaluated || readOnlyOversight}
                    value={current?.score_numeric ?? ''}
                    onChange={(e) => {
                      const raw = e.target.value;
                      if (raw === '') {
                        setNumericScore(c.id, null);
                        return;
                      }
                      const num = Number(raw);
                      if (!Number.isNaN(num)) setNumericScore(c.id, num);
                    }}
                    placeholder={
                      manualOverrideEnabled
                        ? 'Enter manual score (unweighted)...'
                        : `Score (${c.min_score}–${c.max_score})`
                    }
                  />
                )}

                {((!manualOverrideEnabled && c.comment_required) ||
                  (!readOnlyOversight && !isLockedEvaluated)) && (
                  <input
                    id={commentInputId}
                    type="text"
                    className="input"
                    aria-label={`${c.name} note`}
                    style={{ marginTop: '8px', fontSize: '12px', padding: '6px 8px' }}
                    disabled={isLockedEvaluated || readOnlyOversight}
                    placeholder={
                      !manualOverrideEnabled && c.comment_required
                        ? 'Comment required...'
                        : 'Optional criterion note...'
                    }
                    value={current?.comment ?? ''}
                    onChange={(e) => setCriterionComment(c.id, e.target.value)}
                  />
                )}
              </div>
            );
          })}

          {!readOnlyOversight && (
            <div style={{ marginTop: '6px' }}>
              <label
                className="field-label"
                htmlFor={`overall-feedback-${submissionId}`}
                style={{ fontSize: '12px' }}
              >
                Overall Feedback (Optional)
              </label>
              <textarea
                id={`overall-feedback-${submissionId}`}
                className="textarea"
                rows={2}
                disabled={isLockedEvaluated}
                value={overallComment}
                onChange={(e) => setOverallComment(e.target.value)}
                placeholder="Optional summary comments..."
              />
            </div>
          )}
        </div>
      )}

      {!readOnlyOversight && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <button
            type="button"
            className="btn btn-primary"
            style={{ width: '100%' }}
            disabled={isLockedEvaluated || submitting || criteria.length === 0}
            onClick={handleSubmit}
          >
            {submitting
              ? 'Saving...'
              : isReevalMode
                ? 'Save Updated Scores'
                : 'Submit Scores'}
          </button>

          {existingEvaluationId && allowReevaluation && !isReevalMode && (
            <button
              type="button"
              className="btn btn-warning"
              style={{ width: '100%' }}
              onClick={() => setConfirmReevalOpen(true)}
            >
              Re-evaluate
            </button>
          )}
        </div>
      )}

      <div
        style={{
          fontSize: '12px',
          color: 'var(--text-muted)',
          textAlign: 'center',
          marginTop: '10px',
        }}
      >
        {progressLabel}
      </div>

      <ConfirmModal
        open={confirmReevalOpen}
        title="Confirm Re-evaluation"
        description="Your updated scores will replace your current rating, while earlier entries remain saved in history. Do you want to edit your scores?"
        confirmLabel="Re-evaluate"
        variant="primary"
        onCancel={() => setConfirmReevalOpen(false)}
        onConfirm={() => {
          setConfirmReevalOpen(false);
          setIsReevalMode(true);
          setMessage({
            text: 'You can now update your scores and click Save Updated Scores.',
            type: 'info',
          });
        }}
      />
    </aside>
  );
}

