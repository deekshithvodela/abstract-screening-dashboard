import { JudgingCriterion } from '../types/domain';

export interface CriterionDraftValue {
  score_numeric?: number | null;
  score_label?: string | null;
  comment?: string;
}

export interface ScoringComputationOptions {
  manualOverride?: boolean;
}

export function computeWeightedTotal(
  criteria: JudgingCriterion[],
  drafts: Record<string, CriterionDraftValue>,
  options?: ScoringComputationOptions,
): number {
  const manualOverride = Boolean(options?.manualOverride);
  let total = 0;
  for (const c of criteria) {
    const val = drafts[c.id];
    if (!val) continue;
    if (
      c.criterion_type === 'numeric_scale' &&
      typeof val.score_numeric === 'number' &&
      !Number.isNaN(val.score_numeric)
    ) {
      total += manualOverride
        ? val.score_numeric
        : val.score_numeric * Number(c.weight);
    } else if (c.criterion_type === 'binary_decision' && val.score_label) {
      const numeric = val.score_label === 'Accept' ? 1 : 0;
      total += manualOverride ? numeric : numeric * Number(c.weight);
    }
  }
  return Number(total.toFixed(2));
}

export function validateRubricDraft(
  criteria: JudgingCriterion[],
  drafts: Record<string, CriterionDraftValue>,
  options?: ScoringComputationOptions,
): string | null {
  const manualOverride = Boolean(options?.manualOverride);
  let scoredCount = 0;

  for (const c of criteria) {
    const val = drafts[c.id];
    if (c.criterion_type === 'numeric_scale') {
      const hasScore =
        val?.score_numeric !== undefined &&
        val?.score_numeric !== null &&
        !Number.isNaN(val.score_numeric);
      if (hasScore) {
        scoredCount += 1;
      }
      if (!manualOverride && c.is_mandatory && !hasScore) {
        return `Please select a score for "${c.name}".`;
      }
      if (hasScore) {
        if (manualOverride) {
          if (val!.score_numeric! < 0) {
            return `Manual score for "${c.name}" cannot be negative.`;
          }
        } else if (
          val!.score_numeric! < c.min_score ||
          val!.score_numeric! > c.max_score
        ) {
          return `Score for "${c.name}" must be between ${c.min_score} and ${c.max_score}.`;
        }
      }
    } else {
      const hasLabel = val?.score_label === 'Accept' || val?.score_label === 'Reject';
      if (hasLabel) {
        scoredCount += 1;
      }
      if (!manualOverride && c.is_mandatory && !hasLabel) {
        return `Please select Accept or Reject for "${c.name}".`;
      }
    }

    if (!manualOverride && c.comment_required && !(val?.comment ?? '').trim()) {
      return `Please enter a comment for "${c.name}".`;
    }
  }

  if (manualOverride && scoredCount === 0) {
    return 'Please enter at least one score before submitting.';
  }

  return null;
}
