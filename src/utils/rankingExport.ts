import {
  JudgingCriterion,
  RankingJudgeStat,
  RankingRow,
  TeamHeadSubmissionItem,
} from '../types/domain';

export interface RankingExportResult {
  headers: string[];
  csvRows: unknown[][];
}

export function buildRankingExportTable(params: {
  rows: RankingRow[];
  judgeStats: RankingJudgeStat[];
  teamHeadItems: TeamHeadSubmissionItem[];
  criteria: JudgingCriterion[];
  showDepartment: boolean;
  finalistsOnly?: boolean;
}): RankingExportResult {
  const {
    rows,
    judgeStats,
    teamHeadItems,
    criteria,
    showDepartment,
    finalistsOnly = false,
  } = params;

  const targetRows = finalistsOnly ? rows.filter((r) => r.is_finalist) : rows;
  const excludedJudgeIds = new Set(
    judgeStats.filter((j) => j.is_excluded).map((j) => j.judge_profile_id),
  );

  // Build map of submissionId -> (judgeProfileId -> active evaluation)
  const teamHeadBySubmission = new Map<string, TeamHeadSubmissionItem>();
  for (const item of teamHeadItems) {
    teamHeadBySubmission.set(item.submission_id, item);
  }

  // Collect all non-excluded judges who appear in judgeStats or active evaluations
  const judgeNameMap = new Map<string, string>();
  for (const stat of judgeStats) {
    if (!stat.is_excluded) {
      judgeNameMap.set(stat.judge_profile_id, stat.judge_name);
    }
  }
  for (const item of teamHeadItems) {
    for (const ev of item.evaluations) {
      if (ev.is_active === false || excludedJudgeIds.has(ev.judge_profile_id)) continue;
      if (!judgeNameMap.has(ev.judge_profile_id)) {
        judgeNameMap.set(ev.judge_profile_id, ev.judge_name);
      }
    }
  }

  const includedJudges = Array.from(judgeNameMap.entries())
    .map(([judge_profile_id, judge_name]) => ({ judge_profile_id, judge_name }))
    .sort((a, b) => a.judge_name.localeCompare(b.judge_name));

  // Ensure unique judge labels in case two judges share the same display name
  const nameCounts = new Map<string, number>();
  const disambiguatedJudges = includedJudges.map((j) => {
    const count = (nameCounts.get(j.judge_name) ?? 0) + 1;
    nameCounts.set(j.judge_name, count);
    return {
      ...j,
      columnPrefix: count > 1 ? `${j.judge_name} (#${count})` : j.judge_name,
    };
  });

  const headers: string[] = [
    'Rank',
    'Tied',
    'Blind Code',
    'Participant Name',
    'Email',
    ...(showDepartment ? ['Department'] : []),
    'College',
    ...(finalistsOnly ? ['Team Name', 'Team Members'] : []),
    'Abstract Title',
    'Evaluations Count',
    'Average Score',
    'Min Score',
    'Max Score',
    ...criteria.map((c) => `Avg — ${c.name}`),
    ...disambiguatedJudges.flatMap((j) => [
      ...criteria.map((c) => `${j.columnPrefix} — ${c.name}`),
      `${j.columnPrefix} — Total`,
    ]),
    finalistsOnly ? 'Publication Status' : 'Finalist',
    'Selection Method',
  ];

  const csvRows: unknown[][] = targetRows.map((r) => {
    const subItem = teamHeadBySubmission.get(r.submission_id);
    const activeEvals = (subItem?.evaluations ?? []).filter(
      (ev) => ev.is_active !== false && !excludedJudgeIds.has(ev.judge_profile_id),
    );
    const evalByJudge = new Map(activeEvals.map((ev) => [ev.judge_profile_id, ev]));

    const criterionAvgCells = criteria.map((c) => {
      const numericVals = activeEvals
        .map((ev) => ev.scores.find((s) => s.criterion_id === c.id)?.score_numeric)
        .filter((v): v is number => typeof v === 'number' && !Number.isNaN(v));
      if (numericVals.length > 0) {
        const mean = numericVals.reduce((acc, v) => acc + v, 0) / numericVals.length;
        return Number(mean.toFixed(2));
      }
      const rpcCritAvg = (r.criterion_averages ?? []).find((ca) => ca.criterion_id === c.id);
      return rpcCritAvg?.avg_score ?? '';
    });

    const perJudgeCells = disambiguatedJudges.flatMap((j) => {
      const ev = evalByJudge.get(j.judge_profile_id);
      if (!ev) {
        return [...criteria.map(() => ''), ''];
      }
      const critValues = criteria.map((c) => {
        const match = ev.scores.find((s) => s.criterion_id === c.id);
        return match?.score_label ?? match?.score_numeric ?? '';
      });
      return [...critValues, ev.total_weighted_score];
    });

    return [
      r.avg_weighted_score !== null ? r.rank_position : '',
      r.is_tied ? 'Yes' : 'No',
      r.blind_code,
      r.participant_name,
      r.participant_email,
      ...(showDepartment ? [r.department ?? ''] : []),
      r.college ?? '',
      ...(finalistsOnly
        ? [
            r.team_name ?? '',
            (r.team_members ?? [])
              .map((m) => m.full_name)
              .filter(Boolean)
              .join('; '),
          ]
        : []),
      r.title,
      r.evaluations_count,
      r.avg_weighted_score ?? '',
      r.min_score ?? '',
      r.max_score ?? '',
      ...criterionAvgCells,
      ...perJudgeCells,
      finalistsOnly
        ? r.finalist_published
          ? 'Published'
          : 'Draft Shortlist'
        : r.is_finalist
          ? 'Finalist'
          : 'No',
      r.finalist_selection_method === 'group_range'
        ? 'Rank Range'
        : r.finalist_selection_method === 'individual'
          ? finalistsOnly
            ? 'Manual'
            : 'individual'
          : '',
    ];
  });

  return { headers, csvRows };
}
