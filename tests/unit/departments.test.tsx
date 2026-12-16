import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { ViewScoresTable } from '../../src/components/scores/ViewScoresTable';
import {
  CANONICAL_DEPARTMENTS,
  DEPARTMENT_CATEGORIES,
  isCanonicalDepartment,
  normalizeDepartment,
} from '../../src/config/departments';
import { normalizeDepartment as normalizeDepartmentEdge } from '../../supabase/functions/_shared/departments';

const MOCK_JUDGE_AUTH = {
  profile: {
    id: 'prof-judge',
    full_name: 'Dr. Reviewer Judge',
    email: 'judge@kriti2027.local',
    is_platform_admin: false,
    is_chronicles_team: false,
  },
  hasRoleForEvent: (_eventId: string, role: string) => role === 'judge',
};

const MOCK_EVENT_CONTEXT = {
  selectedRound: 'prelims' as const,
  selectedEvent: {
    id: 'ev-kriti',
    slug: 'kriti-2027',
    name: 'KRITI 2027',
    description: null,
    round_mode: 'prelims_and_finals',
    submission_type: 'document',
    preview_mode: 'drive_preview',
    expose_in_chronicles: true,
    requires_abstract_title: true,
    requires_department: true,
    accepted_extensions: ['.doc', '.docx'],
    max_file_size_bytes: 5 * 1024 * 1024,
    submission_deadline: new Date(Date.now() + 86_400_000).toISOString(),
    finals_submission_open: true,
    finals_submission_type: 'document',
    finals_accepted_extensions: ['.doc', '.docx'],
    finals_max_file_size_bytes: 5 * 1024 * 1024,
    finals_deadline: null,
    status: 'active',
    allow_reevaluation: true,
    allow_cross_judge_scores: false,
    created_at: new Date().toISOString(),
  },
};

vi.mock('../../src/hooks/useAuth', () => ({
  useAuth: () => MOCK_JUDGE_AUTH,
}));

vi.mock('../../src/hooks/useEventContext', () => ({
  useEventContext: () => MOCK_EVENT_CONTEXT,
}));

vi.mock('../../src/services/eventService', () => ({
  fetchActiveRubric: vi.fn().mockResolvedValue({
    id: 'rub-1',
    event_id: 'ev-kriti',
    submission_round: 'prelims',
    version_number: 1,
    title: 'Rubric',
    is_active: true,
    created_at: new Date().toISOString(),
    judging_criteria: [],
  }),
}));

vi.mock('../../src/services/evaluationService', () => ({
  fetchJudgeScores: vi.fn().mockResolvedValue([
    {
      evaluation_id: 'eval-1',
      submission_id: 'sub-k1',
      blind_code: 'A7K2P',
      title: 'Body-Mind Responses',
      department: 'Psychiatry',
      is_own_evaluation: true,
      judge_label: 'You',
      version_number: 1,
      total_weighted_score: 36,
      submitted_at: new Date().toISOString(),
      scores: [],
    },
  ]),
  fetchTeamHeadQueue: vi.fn().mockResolvedValue([]),
}));

describe('Canonical medical department normalization', () => {
  it('maps common abbreviations and casing variants to single canonical names', () => {
    expect(normalizeDepartment('obg')).toBe('Obstetrics & Gynaecology');
    expect(normalizeDepartment('OB-GYN')).toBe('Obstetrics & Gynaecology');
    expect(normalizeDepartment('Obstetrics and Gynecology')).toBe('Obstetrics & Gynaecology');
    expect(normalizeDepartment('ENT')).toBe('Otorhinolaryngology (ENT)');
    expect(normalizeDepartment('Dept. of ENT')).toBe('Otorhinolaryngology (ENT)');
    expect(normalizeDepartment('PSM')).toBe('Community Medicine');
    expect(normalizeDepartment('SPM')).toBe('Community Medicine');
    expect(normalizeDepartment('Department of Medicine')).toBe('General Medicine');
    expect(normalizeDepartment('Surgery')).toBe('General Surgery');
    expect(normalizeDepartment('DVL')).toBe('Dermatology, Venereology & Leprology');
    expect(normalizeDepartment('Radio')).toBe('Radiodiagnosis');
    expect(normalizeDepartment('Pediatrics')).toBe('Paediatrics');
    expect(normalizeDepartment('Orthopedics')).toBe('Orthopaedics');
    expect(normalizeDepartment('FMT')).toBe('Forensic Medicine & Toxicology');
    expect(normalizeDepartment('CTVS')).toBe('Cardiothoracic & Vascular Surgery');
  });

  it('rejects empty or non-medical/unrecognized strings', () => {
    expect(normalizeDepartment('')).toBeNull();
    expect(normalizeDepartment('   ')).toBeNull();
    expect(normalizeDepartment(null)).toBeNull();
    expect(normalizeDepartment('Unknown Arbitrary Dept')).toBeNull();
  });

  it('keeps frontend and Edge Function normalizers synchronized across all canonical entries', () => {
    expect(DEPARTMENT_CATEGORIES.length).toBeGreaterThanOrEqual(5);
    for (const dept of CANONICAL_DEPARTMENTS) {
      expect(isCanonicalDepartment(dept.canonical)).toBe(true);
      expect(normalizeDepartment(dept.canonical)).toBe(dept.canonical);
      expect(normalizeDepartmentEdge(dept.canonical)).toBe(dept.canonical);
      for (const alias of dept.aliases) {
        expect(normalizeDepartmentEdge(alias)).toBe(dept.canonical);
      }
    }
  });

  it('shows canonical Department to Judges in ViewScoresTable without exposing participant PII', async () => {
    render(
      <MemoryRouter>
        <ViewScoresTable />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Psychiatry')).toBeInTheDocument();
    expect(screen.getByText('A7K2P')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Re-evaluate/i })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Department' })).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Participant' })).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Email' })).not.toBeInTheDocument();

    const searchInput = screen.getByPlaceholderText(/Filter by blind code or department/i);
    fireEvent.change(searchInput, { target: { value: 'Psychiatry' } });
    expect(screen.getByText('Psychiatry')).toBeInTheDocument();
  });
});

