import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ViewScoresTable } from '../../src/components/scores/ViewScoresTable';
import { ScreeningWorkspace } from '../../src/components/screening/ScreeningWorkspace';
import { signInWithUsernamePassword } from '../../src/services/authService';
import {
  localSandbox,
  resetLocalSandbox,
  setLocalTestPersona,
} from '../../src/testing/localSandbox';
import { downloadWorkbookXlsx, buildWorkbookXlsxBytes } from '../../src/utils/exportWorkbook';
import {
  buildScoresWorkbookSheets,
  computeJudgeCompletionSummary,
  computeSubmissionAverageSummary,
} from '../../src/utils/scoreAggregation';

vi.mock('../../src/testing/localSandbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/testing/localSandbox')>();
  return {
    ...actual,
    isLocalSandboxActive: () => true,
  };
});

vi.mock('../../src/utils/exportWorkbook', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/exportWorkbook')>();
  return {
    ...actual,
    downloadWorkbookXlsx: vi.fn(),
  };
});

vi.mock('../../src/hooks/useAuth', () => ({
  useAuth: () => ({
    profile: {
      id: 'prof-admin',
      full_name: 'Dr. Admin Coordinator',
      email: 'admin@kriti2027.local',
      is_platform_admin: true,
      is_chronicles_team: true,
    },
    eventRoles: [],
    registrations: [],
    hasRoleForEvent: (_eventId: string, role: string) => role === 'team_head',
    revalidate: vi.fn(async () => {}),
    signOut: vi.fn(),
  }),
}));

vi.mock('../../src/hooks/useEventContext', () => ({
  useEventContext: () => ({
    events: localSandbox.fetchAccessibleEvents(),
    selectedEventId: 'ev-kriti',
    selectedEvent: localSandbox.fetchAccessibleEvents()[0] ?? null,
    selectedRound: 'prelims' as const,
    setSelectedEventId: vi.fn(),
    setSelectedRound: vi.fn(),
    refreshEvents: vi.fn(async () => {}),
  }),
}));

function decodeStoreZipEntry(zipBytes: Uint8Array, targetName: string): string | null {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const decoder = new TextDecoder();
  let offset = 0;
  while (offset + 30 <= zipBytes.length) {
    const sig = view.getUint32(offset, true);
    if (sig !== 0x04034b50) break;
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const compSize = view.getUint32(offset + 18, true);
    const nameStart = offset + 30;
    const fileName = decoder.decode(zipBytes.slice(nameStart, nameStart + nameLen));
    const dataStart = nameStart + nameLen + extraLen;
    if (fileName === targetName) {
      return decoder.decode(zipBytes.slice(dataStart, dataStart + compSize));
    }
    offset = dataStart + compSize;
  }
  return null;
}

describe('Section 70: All-Judges Averages, Complete-Judge Screening Gating & 3-Sheet Workbook Export', () => {
  beforeEach(() => {
    sessionStorage.clear();
    resetLocalSandbox();
    setLocalTestPersona('admin');
    vi.mocked(downloadWorkbookXlsx).mockClear();
  });

  it('aggregates complete judges only (normalizing manual + weighted criterion scales) and excludes partial judges in ViewScoresTable and ScreeningWorkspace', async () => {
    const rubric = localSandbox.fetchActiveRubric('ev-kriti', 'prelims')!;
    const criteria = rubric.judging_criteria!;

    // 1. Make prof-judge complete all 3 submissions (sub-k1 already 36, sub-k3 scored, score sub-k2 = min)
    setLocalTestPersona('judge');
    localSandbox.submitJudgeEvaluation({
      submissionId: 'sub-k2',
      drafts: Object.fromEntries(
        criteria.map((c) => [
          c.id,
          c.criterion_type === 'numeric_scale' ? { score_numeric: 6 } : { score_label: 'Accept' },
        ]),
      ),
      isReevaluation: false,
    });

    // 2. Create a manual-override judge and complete ALL 3 submissions (sub-k1 gives manual 40 total)
    setLocalTestPersona('admin');
    localSandbox.createUsernameStaffBatch({
      accounts: [{ fullName: 'Manual Complete Judge', username: 'mancomp', password: 'password1' }],
      isPlatformAdmin: false,
      isChroniclesTeam: false,
      assignments: [{ eventId: 'ev-kriti', role: 'judge', allowManualScoreEntry: true }],
    });
    await signInWithUsernamePassword('mancomp', 'password1');
    for (const subId of ['sub-k1', 'sub-k2', 'sub-k3']) {
      localSandbox.submitJudgeEvaluation({
        submissionId: subId,
        drafts: {
          [criteria[0].id]: { score_numeric: subId === 'sub-k1' ? 20 : 12 },
          [criteria[1].id]: { score_numeric: subId === 'sub-k1' ? 20 : 12 },
        },
        isReevaluation: false,
        manualOverride: true,
      });
    }

    // Back to Admin: prof-judge (3/3 Complete), Manual Complete Judge (3/3 Complete), Dr. Meera Nair (1/3 Partial on sub-k1 = 24)
    setLocalTestPersona('admin');
    const subs = localSandbox.fetchTeamHeadQueue('ev-kriti', 'prelims', {
      includeScoreHistory: true,
    });
    const stats = localSandbox.fetchRankingJudgeStats('ev-kriti', 'prelims');
    const completion = computeJudgeCompletionSummary(subs, stats);

    expect(completion.completeJudgeCount).toBe(2);
    expect(completion.partialJudges.map((p) => p.judge_name)).toEqual(['Dr. Meera Nair']);

    const subK1 = subs.find((s) => s.submission_id === 'sub-k1')!;
    const k1Summary = computeSubmissionAverageSummary(
      subK1,
      criteria,
      completion.eligibleJudgeIds,
    );
    // sub-k1 complete judges: prof-judge (36) + Manual Complete Judge (40) => avg = 38 (Dr. Meera Nair 24 excluded!)
    expect(k1Summary.eligibleEvals).toHaveLength(2);
    expect(k1Summary.averageTotal).toBe(38);

    // ScreeningWorkspace Team Head Evaluation Overview omits partial Dr. Meera Nair and shows Complete Judges Avg: 38
    const screening = render(
      <MemoryRouter initialEntries={['/screening?submissionId=sub-k1&round=prelims']}>
        <ScreeningWorkspace />
      </MemoryRouter>,
    );
    expect(await screen.findByText(/Complete Judges Avg: 38/i)).toBeInTheDocument();
    expect(screen.getByText('Manual Complete Judge')).toBeInTheDocument();
    expect(screen.getByText('Dr. Reviewer Judge')).toBeInTheDocument();
    expect(screen.queryByText('Dr. Meera Nair')).toBeNull();
    expect(
      screen.getByText(/\+1 partial or excluded judge score\(s\) hidden/i),
    ).toBeInTheDocument();
    screening.unmount();

    // ViewScoresTable All Judges displays 1 consolidated average row per submission & excludes Dr. Meera Nair from averages
    render(
      <MemoryRouter>
        <ViewScoresTable />
      </MemoryRouter>,
    );
    expect(await screen.findByText(/Excluded partial judges: Dr\. Meera Nair \(1\/3\)/i)).toBeInTheDocument();
    expect(screen.getAllByText(/Average \(2 Judges\)/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('38')).toBeInTheDocument();

    // Clicking Export Excel (.xlsx) sends all 3 worksheets to downloadWorkbookXlsx
    fireEvent.click(screen.getByRole('button', { name: /Export Excel \(\.xlsx\)/i }));
    expect(downloadWorkbookXlsx).toHaveBeenCalledTimes(1);
    const [filename, sheets] = vi.mocked(downloadWorkbookXlsx).mock.calls[0];
    expect(filename).toBe('kriti-2027_prelims_scores.xlsx');
    expect(sheets.map((s) => s.name)).toEqual([
      'Final Averages',
      'Individual Final Scores',
      'Score Audit Trail',
    ]);
  });

  it('builds a valid multi-sheet .xlsx workbook containing Final Averages, Individual Final Scores, and full Score Audit Trail', () => {
    const rubric = localSandbox.fetchActiveRubric('ev-kriti', 'prelims')!;
    const criteria = rubric.judging_criteria!;

    // Complete prof-judge (3/3) and create a re-evaluation v2 so Audit Trail has v2 Final AND v1 Superseded
    setLocalTestPersona('judge');
    localSandbox.submitJudgeEvaluation({
      submissionId: 'sub-k2',
      drafts: Object.fromEntries(
        criteria.map((c) => [
          c.id,
          c.criterion_type === 'numeric_scale' ? { score_numeric: 7 } : { score_label: 'Accept' },
        ]),
      ),
      isReevaluation: false,
    });
    setLocalTestPersona('admin');

    const beforeSubs = localSandbox.fetchTeamHeadQueue('ev-kriti', 'prelims', {
      includeScoreHistory: true,
    });
    const targetEval = beforeSubs
      .find((s) => s.submission_id === 'sub-k1')!
      .evaluations.find((e) => e.judge_profile_id === 'prof-judge')!;

    localSandbox.adminEditEvaluation({
      evaluationId: targetEval.evaluation_id,
      drafts: Object.fromEntries(
        criteria.map((c) => [
          c.id,
          c.criterion_type === 'numeric_scale' ? { score_numeric: 8 } : { score_label: 'Accept' },
        ]),
      ),
      overallComment: 'Moderation update',
      reason: 'Verify multi-version audit sheet export',
    });

    const subs = localSandbox.fetchTeamHeadQueue('ev-kriti', 'prelims', {
      includeScoreHistory: true,
    });
    const stats = localSandbox.fetchRankingJudgeStats('ev-kriti', 'prelims');
    const completion = computeJudgeCompletionSummary(subs, stats);

    const sheets = buildScoresWorkbookSheets({
      submissions: subs,
      criteria,
      judgeCompletion: completion,
      showDepartment: true,
      showTitleColumn: true,
    });

    // Sheet 1 (Final Averages) excludes partial judge Dr. Meera Nair (24) on sub-k1
    const sheet1AvgK1 = sheets[0].rows.find((r) => r[1] === 'A7K2P')!;
    expect(sheet1AvgK1).toContain('Dr. Reviewer Judge');
    expect(sheet1AvgK1.join('|')).not.toContain('Dr. Meera Nair');

    // Sheet 2 (Individual Final Scores) has only v2 for prof-judge on A7K2P AND still includes partial Dr. Meera Nair clearly tagged
    const k1Individual = sheets[1].rows.filter((r) => r[0] === 'A7K2P');
    expect(k1Individual).toHaveLength(2);
    expect(k1Individual.some((r) => String(r[6]).startsWith('Partial'))).toBe(true);
    expect(k1Individual.every((r) => r[8] === 'v1' || r[8] === 'v2')).toBe(true);

    // Sheet 3 (Score Audit Trail) includes BOTH v2 Final and v1 Superseded (Audit)
    const k1Audit = sheets[2].rows.filter((r) => r[0] === 'A7K2P' && r[5] === 'Dr. Reviewer Judge');
    expect(k1Audit).toHaveLength(2);
    expect(k1Audit.map((r) => `${r[6]}:${r[7]}`)).toEqual(['v2:Final', 'v1:Superseded (Audit)']);

    // Serialize to real OOXML .xlsx ZIP binary & verify 3 worksheet XML files inside
    const xlsxBytes = buildWorkbookXlsxBytes(sheets);
    const workbookXml = decodeStoreZipEntry(xlsxBytes, 'xl/workbook.xml');
    const sheet1Xml = decodeStoreZipEntry(xlsxBytes, 'xl/worksheets/sheet1.xml');
    const sheet2Xml = decodeStoreZipEntry(xlsxBytes, 'xl/worksheets/sheet2.xml');
    const sheet3Xml = decodeStoreZipEntry(xlsxBytes, 'xl/worksheets/sheet3.xml');

    expect(workbookXml).toContain('Final Averages');
    expect(workbookXml).toContain('Individual Final Scores');
    expect(workbookXml).toContain('Score Audit Trail');
    expect(sheet1Xml).toContain('Average Total Score');
    expect(sheet2Xml).toContain('Partial (1/3)');
    expect(sheet3Xml).toContain('Superseded (Audit)');
  });
});
