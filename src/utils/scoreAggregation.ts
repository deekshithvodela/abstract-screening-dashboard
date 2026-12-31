import {
  JudgingCriterion,
  RankingJudgeStat,
  TeamHeadSubmissionItem,
} from '../types/domain';
import { WorkbookSheetInput } from './exportWorkbook';

export type TeamHeadEvaluationItem = TeamHeadSubmissionItem['evaluations'][number];

export interface JudgeCompletionRecord {
  judge_profile_id: string;
  judge_name: string;
  judge_email: string;
  evaluated_count: number;
  total_evaluable: number;
  is_complete: boolean;
  is_excluded: boolean;
  is_eligible_for_average: boolean;
}

export interface JudgeCompletionSummary {
  totalEvaluable: number;
  judgesById: Map<string, JudgeCompletionRecord>;
  eligibleJudgeIds: Set<string>;
  completeJudgeCount: number;
  excludedJudgeCount: number;
  partialJudges: JudgeCompletionRecord[];
}

export interface CriterionAverageCell {
  display: string;
  numeric: number | null;
}

export interface SubmissionAverageSummary {
  eligibleEvals: TeamHeadEvaluationItem[];
  averageTotal: number | null;
  criterionAverages: Map<string, CriterionAverageCell>;
  contributorNames: string[];
  minScore: number | null;
  maxScore: number | null;
}

export function isEvaluableSubmissionStatus(status: string): boolean {
  return (
    status === 'final' ||
    status === 'under_evaluation' ||
    status === 'evaluation_completed'
  );
}

/**
 * Normalizes a single criterion score so standard weighted rubric scores (`score * weight`)
 * and manual-entry direct scores (`score`) aggregate on the same scale.
 */
export function getEffectiveCriterionNumeric(
  scoreNumeric: number | null | undefined,
  criterionWeight: number,
  isManualOverride?: boolean,
): number | null {
  if (typeof scoreNumeric !== 'number' || Number.isNaN(scoreNumeric)) {
    return null;
  }
  const value = isManualOverride ? scoreNumeric : scoreNumeric * Number(criterionWeight);
  return Number(value.toFixed(2));
}

export function computeJudgeCompletionSummary(
  submissions: TeamHeadSubmissionItem[],
  judgeStats: RankingJudgeStat[] = [],
  options?: { includePartial?: boolean },
): JudgeCompletionSummary {
  const includePartial = Boolean(options?.includePartial);
  const evaluableSubs = submissions.filter((s) => isEvaluableSubmissionStatus(s.status));
  const totalEvaluable = evaluableSubs.length;

  const statByJudgeId = new Map<string, RankingJudgeStat>();
  for (const st of judgeStats) {
    statByJudgeId.set(st.judge_profile_id, st);
  }

  const evalSubIdsByJudge = new Map<string, Set<string>>();
  const judgeMetaById = new Map<string, { name: string; email: string }>();

  for (const st of judgeStats) {
    judgeMetaById.set(st.judge_profile_id, {
      name: st.judge_name,
      email: st.judge_email,
    });
  }

  for (const sub of evaluableSubs) {
    for (const ev of sub.evaluations) {
      if (ev.is_active === false) continue;
      if (!judgeMetaById.has(ev.judge_profile_id)) {
        judgeMetaById.set(ev.judge_profile_id, {
          name: ev.judge_name,
          email: ev.judge_email,
        });
      }
      const set = evalSubIdsByJudge.get(ev.judge_profile_id) ?? new Set<string>();
      set.add(sub.submission_id);
      evalSubIdsByJudge.set(ev.judge_profile_id, set);
    }
  }

  const judgesById = new Map<string, JudgeCompletionRecord>();
  const eligibleJudgeIds = new Set<string>();
  const partialJudges: JudgeCompletionRecord[] = [];
  let completeJudgeCount = 0;
  let excludedJudgeCount = 0;

  for (const [jpId, meta] of judgeMetaById.entries()) {
    const stat = statByJudgeId.get(jpId);
    const evaluatedCount = evalSubIdsByJudge.get(jpId)?.size ?? stat?.evaluated_count ?? 0;
    const denominator = totalEvaluable > 0 ? totalEvaluable : stat?.total_submissions ?? 0;
    const isComplete =
      stat && denominator === 0
        ? stat.is_complete
        : denominator > 0 && evaluatedCount >= denominator;
    const isExcluded = Boolean(stat?.is_excluded);
    const isEligible = !isExcluded && (isComplete || (includePartial && evaluatedCount > 0));

    const record: JudgeCompletionRecord = {
      judge_profile_id: jpId,
      judge_name: meta.name,
      judge_email: meta.email,
      evaluated_count: evaluatedCount,
      total_evaluable: denominator,
      is_complete: isComplete,
      is_excluded: isExcluded,
      is_eligible_for_average: isEligible,
    };

    judgesById.set(jpId, record);
    if (isComplete) completeJudgeCount++;
    if (isExcluded) excludedJudgeCount++;
    if (isEligible) {
      eligibleJudgeIds.add(jpId);
    } else if (!isComplete && evaluatedCount > 0) {
      partialJudges.push(record);
    }
  }

  partialJudges.sort((a, b) => a.judge_name.localeCompare(b.judge_name));

  return {
    totalEvaluable,
    judgesById,
    eligibleJudgeIds,
    completeJudgeCount,
    excludedJudgeCount,
    partialJudges,
  };
}

export function computeSubmissionAverageSummary(
  submission: TeamHeadSubmissionItem,
  criteria: JudgingCriterion[],
  eligibleJudgeIds: Set<string>,
): SubmissionAverageSummary {
  const eligibleEvals = submission.evaluations
    .filter((ev) => ev.is_active !== false && eligibleJudgeIds.has(ev.judge_profile_id))
    .sort((a, b) => a.judge_name.localeCompare(b.judge_name));

  const criterionAverages = new Map<string, CriterionAverageCell>();

  for (const c of criteria) {
    if (c.criterion_type === 'binary_decision') {
      const decisions = eligibleEvals
        .map((ev) => ev.scores.find((s) => s.criterion_id === c.id)?.score_label)
        .filter((lbl): lbl is string => Boolean(lbl));
      const numericVals = eligibleEvals
        .map((ev) => {
          const m = ev.scores.find((s) => s.criterion_id === c.id);
          return getEffectiveCriterionNumeric(
            m?.score_numeric,
            Number(c.weight),
            Boolean(ev.is_manual_override),
          );
        })
        .filter((n): n is number => n !== null);
      const avgNum =
        numericVals.length > 0
          ? Number(
              (numericVals.reduce((acc, v) => acc + v, 0) / numericVals.length).toFixed(2),
            )
          : null;

      if (decisions.length > 0) {
        const acceptCount = decisions.filter((d) => d === 'Accept').length;
        criterionAverages.set(c.id, {
          display: `${acceptCount}/${decisions.length} Accept`,
          numeric: avgNum,
        });
      } else if (avgNum !== null) {
        criterionAverages.set(c.id, {
          display: String(avgNum),
          numeric: avgNum,
        });
      } else {
        criterionAverages.set(c.id, { display: '—', numeric: null });
      }
      continue;
    }

    const numericVals = eligibleEvals
      .map((ev) => {
        const m = ev.scores.find((s) => s.criterion_id === c.id);
        return getEffectiveCriterionNumeric(
          m?.score_numeric,
          Number(c.weight),
          Boolean(ev.is_manual_override),
        );
      })
      .filter((n): n is number => n !== null);

    if (numericVals.length === 0) {
      criterionAverages.set(c.id, { display: '—', numeric: null });
    } else {
      const mean = Number(
        (numericVals.reduce((acc, v) => acc + v, 0) / numericVals.length).toFixed(2),
      );
      criterionAverages.set(c.id, {
        display: String(mean),
        numeric: mean,
      });
    }
  }

  const totals = eligibleEvals.map((ev) => Number(ev.total_weighted_score));
  const averageTotal =
    totals.length > 0
      ? Number((totals.reduce((acc, v) => acc + v, 0) / totals.length).toFixed(2))
      : null;

  return {
    eligibleEvals,
    averageTotal,
    criterionAverages,
    contributorNames: eligibleEvals.map((ev) => ev.judge_name),
    minScore: totals.length > 0 ? Math.min(...totals) : null,
    maxScore: totals.length > 0 ? Math.max(...totals) : null,
  };
}

export function formatJudgeCompletionLabel(rec: JudgeCompletionRecord | undefined): string {
  if (!rec) return 'Complete';
  if (rec.is_excluded) {
    return `Admin Excluded (${rec.evaluated_count}/${rec.total_evaluable})`;
  }
  if (!rec.is_complete) {
    return `Partial (${rec.evaluated_count}/${rec.total_evaluable}) — Excluded from Avg`;
  }
  return `Complete (${rec.evaluated_count}/${rec.total_evaluable})`;
}

export function buildScoresWorkbookSheets(params: {
  submissions: TeamHeadSubmissionItem[];
  criteria: JudgingCriterion[];
  judgeCompletion: JudgeCompletionSummary;
  showDepartment: boolean;
  showTitleColumn: boolean;
}): WorkbookSheetInput[] {
  const { submissions, criteria, judgeCompletion, showDepartment, showTitleColumn } = params;
  const activeSubs = submissions.filter((s) => s.status !== 'archived');

  // Sort submissions for Sheet 1 by Official Complete Average desc (Unscored at bottom)
  const summaryRowsWithMeta = activeSubs
    .map((sub) => {
      const avg = computeSubmissionAverageSummary(
        sub,
        criteria,
        judgeCompletion.eligibleJudgeIds,
      );
      return { sub, avg };
    })
    .sort((a, b) => {
      if (a.avg.averageTotal === null && b.avg.averageTotal === null) {
        return a.sub.participant_name.localeCompare(b.sub.participant_name);
      }
      if (a.avg.averageTotal === null) return 1;
      if (b.avg.averageTotal === null) return -1;
      if (b.avg.averageTotal !== a.avg.averageTotal) {
        return b.avg.averageTotal - a.avg.averageTotal;
      }
      return a.sub.participant_name.localeCompare(b.sub.participant_name);
    });

  let currentRank = 0;
  let lastScore: number | null = null;
  const rankBySubId = new Map<string, number | ''>();
  summaryRowsWithMeta.forEach((item, idx) => {
    if (item.avg.averageTotal === null) {
      rankBySubId.set(item.sub.submission_id, '');
    } else {
      if (item.avg.averageTotal !== lastScore) {
        currentRank = idx + 1;
        lastScore = item.avg.averageTotal;
      }
      rankBySubId.set(item.sub.submission_id, currentRank);
    }
  });

  const avgBySubId = new Map<string, SubmissionAverageSummary>(
    summaryRowsWithMeta.map((item) => [item.sub.submission_id, item.avg]),
  );

  // Sheet 1: Final Averages (Complete non-excluded judges only)
  const avgHeaders = [
    'Rank',
    'Blind Code',
    'Participant Name',
    'Email',
    ...(showDepartment ? ['Department'] : []),
    ...(showTitleColumn ? ['Abstract Title'] : []),
    'Complete Judges',
    'Complete Evaluations',
    ...criteria.map((c) => `Avg — ${c.name}`),
    'Average Total Score',
    'Min Score',
    'Max Score',
    'Status',
  ];

  const avgRows = summaryRowsWithMeta.map(({ sub, avg }) => [
    rankBySubId.get(sub.submission_id) ?? '',
    sub.blind_code,
    sub.participant_name,
    sub.participant_email,
    ...(showDepartment ? [sub.department ?? ''] : []),
    ...(showTitleColumn ? [sub.title] : []),
    avg.contributorNames.join('; ') || 'Waiting for complete judge',
    avg.eligibleEvals.length,
    ...criteria.map((c) => {
      const cell = avg.criterionAverages.get(c.id);
      if (!cell || cell.display === '—') return '';
      return cell.numeric !== null && c.criterion_type === 'numeric_scale'
        ? cell.numeric
        : cell.display;
    }),
    avg.averageTotal ?? '',
    avg.minScore ?? '',
    avg.maxScore ?? '',
    avg.eligibleEvals.length > 0 ? 'Completed' : 'Pending Complete Judges',
  ]);

  // Sheet 2: Individual Judge Final Version Only
  const hasNonUnitWeights = criteria.some((c) => Number(c.weight) !== 1);
  const individualHeaders = [
    'Blind Code',
    'Participant Name',
    'Email',
    ...(showDepartment ? ['Department'] : []),
    ...(showTitleColumn ? ['Abstract Title'] : []),
    'Judge',
    'Judge Completion',
    'Scoring Mode',
    'Version',
    ...criteria.flatMap((c) =>
      hasNonUnitWeights ? [`${c.name} (Raw)`, `${c.name} (Weighted)`] : [c.name],
    ),
    'Judge Total',
    'Official Complete Avg',
    'Submitted At',
  ];

  const individualRows: unknown[][] = [];
  for (const { sub, avg } of summaryRowsWithMeta) {
    const activeEvals = sub.evaluations
      .filter((ev) => ev.is_active !== false)
      .sort((a, b) => a.judge_name.localeCompare(b.judge_name));

    for (const ev of activeEvals) {
      const rec = judgeCompletion.judgesById.get(ev.judge_profile_id);
      individualRows.push([
        sub.blind_code,
        sub.participant_name,
        sub.participant_email,
        ...(showDepartment ? [sub.department ?? ''] : []),
        ...(showTitleColumn ? [sub.title] : []),
        ev.judge_name,
        formatJudgeCompletionLabel(rec),
        ev.is_manual_override ? 'Manual Direct' : 'Standard Rubric',
        `v${ev.version_number}`,
        ...criteria.flatMap((c) => {
          const m = ev.scores.find((s) => s.criterion_id === c.id);
          const rawVal = m?.score_label ?? m?.score_numeric ?? '';
          if (!hasNonUnitWeights) return [rawVal];
          const effective = getEffectiveCriterionNumeric(
            m?.score_numeric,
            Number(c.weight),
            Boolean(ev.is_manual_override),
          );
          return [rawVal, effective ?? rawVal];
        }),
        Number(ev.total_weighted_score),
        avg.averageTotal ?? '',
        ev.submitted_at,
      ]);
    }
  }

  // Sheet 3: Score Audit Trail (ALL versions: Final + Superseded)
  const auditHeaders = [
    'Blind Code',
    'Participant Name',
    'Email',
    ...(showDepartment ? ['Department'] : []),
    ...(showTitleColumn ? ['Abstract Title'] : []),
    'Judge',
    'Version',
    'Version Status',
    'Judge Completion',
    'Scoring Mode',
    ...criteria.map((c) => c.name),
    'Total Score',
    'Official Complete Avg',
    'Overall Comment',
    'Criterion Notes',
    'Submitted At',
  ];

  const auditRows: unknown[][] = [];
  for (const sub of activeSubs) {
    const officialAvg = avgBySubId.get(sub.submission_id)?.averageTotal ?? '';
    const sortedAllEvals = [...sub.evaluations].sort(
      (a, b) =>
        a.judge_name.localeCompare(b.judge_name) ||
        Number(b.is_active !== false) - Number(a.is_active !== false) ||
        b.version_number - a.version_number,
    );

    for (const ev of sortedAllEvals) {
      const rec = judgeCompletion.judgesById.get(ev.judge_profile_id);
      const notes = criteria
        .map((c) => {
          const comment = ev.scores.find((s) => s.criterion_id === c.id)?.comment?.trim();
          return comment ? `${c.name}: ${comment}` : null;
        })
        .filter(Boolean)
        .join(' | ');

      auditRows.push([
        sub.blind_code,
        sub.participant_name,
        sub.participant_email,
        ...(showDepartment ? [sub.department ?? ''] : []),
        ...(showTitleColumn ? [sub.title] : []),
        ev.judge_name,
        `v${ev.version_number}`,
        ev.is_active === false ? 'Superseded (Audit)' : 'Final',
        formatJudgeCompletionLabel(rec),
        ev.is_manual_override ? 'Manual Direct' : 'Standard Rubric',
        ...criteria.map((c) => {
          const m = ev.scores.find((s) => s.criterion_id === c.id);
          return m?.score_label ?? m?.score_numeric ?? '';
        }),
        Number(ev.total_weighted_score),
        officialAvg,
        ev.overall_comment ?? '',
        notes,
        ev.submitted_at,
      ]);
    }
  }

  return [
    { name: 'Final Averages', headers: avgHeaders, rows: avgRows },
    { name: 'Individual Final Scores', headers: individualHeaders, rows: individualRows },
    { name: 'Score Audit Trail', headers: auditHeaders, rows: auditRows },
  ];
}
