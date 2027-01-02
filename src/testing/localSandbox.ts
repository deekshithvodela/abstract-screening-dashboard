import { normalizeDepartment } from '../config/departments';
import { resolveEventExtraUploadSlots } from '../config/fileTypes';
import { ExtraFileUploadInput, ParticipantSubmissionView } from '../services/submissionService';
import { JudgeScoreRow } from '../services/evaluationService';
import {
  ExternalSourcePreviewResponse,
  ExternalSourcesListResponse,
  ExternalSourceSyncResponse,
  ImportParticipantsResponse,
  StorageOverviewResponse,
  VerifyAccessResponse,
} from '../types/api';
import {
  ChroniclesSubmissionItem,
  EventAnalytics,
  EventRecord,
  EventRegistration,
  EventRoleAssignment,
  EventRoleType,
  ExternalDelegateSource,
  JudgeSubmissionItem,
  Profile,
  RankingJudgeStat,
  RankingRow,
  RubricVersion,
  SubmissionRound,
  TeamHeadDriveFolder,
  TeamHeadSubmissionItem,
} from '../types/domain';
import { ParsedDelegateRow } from '../utils/importParser';
import { computeWeightedTotal, CriterionDraftValue, validateRubricDraft } from '../utils/scoring';
import {
  isSimplePasswordValid,
  isSyntheticCredentialEmail,
  isValidPlainUsername,
  normalizePlainUsername,
  SIMPLE_PASSWORD_MIN_LENGTH,
  toSyntheticCredentialEmail,
} from '../utils/usernameAuth';

export type LocalPersonaKey =
  | 'admin'
  | 'chronicles_team'
  | 'judge'
  | 'team_head'
  | 'participant'
  | 'unauthorised';

const PERSONA_STORAGE_KEY = 'local_test_persona';

export function isLocalSandboxActive(): boolean {
  return (
    import.meta.env.DEV === true &&
    import.meta.env.VITE_LOCAL_TEST_BYPASS === 'true'
  );
}

export function getLocalTestPersona(): LocalPersonaKey {
  const saved = sessionStorage.getItem(PERSONA_STORAGE_KEY) as LocalPersonaKey | null;
  return saved ?? 'admin';
}

export function setLocalTestPersona(persona: LocalPersonaKey): void {
  sessionStorage.setItem(PERSONA_STORAGE_KEY, persona);
  sessionStorage.removeItem('local_test_username_profile_id');
}

// Inline SVG data URI image for Kakatiya Chronicles local preview testing (no network needed)
const SAMPLE_SVG_IMAGE =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="420" viewBox="0 0 800 420">
      <rect width="800" height="420" fill="#eef6f7"/>
      <rect x="30" y="30" width="740" height="360" rx="12" fill="#ffffff" stroke="#1f7e8c" stroke-width="3"/>
      <text x="400" y="110" text-anchor="middle" font-family="sans-serif" font-size="28" font-weight="bold" fill="#134252">Kakatiya Chronicles — Extracted Diagram</text>
      <rect x="90" y="150" width="180" height="90" rx="8" fill="#1f7e8c"/>
      <text x="180" y="202" text-anchor="middle" font-family="sans-serif" font-size="16" fill="#ffffff">Phase I: Screening</text>
      <line x1="270" y1="195" x2="320" y2="195" stroke="#134252" stroke-width="3"/>
      <rect x="320" y="150" width="180" height="90" rx="8" fill="#32b8c6"/>
      <text x="410" y="202" text-anchor="middle" font-family="sans-serif" font-size="16" fill="#ffffff">Phase II: Shortlist</text>
      <line x1="500" y1="195" x2="550" y2="195" stroke="#134252" stroke-width="3"/>
      <rect x="550" y="150" width="160" height="90" rx="8" fill="#2ecc71"/>
      <text x="630" y="202" text-anchor="middle" font-family="sans-serif" font-size="16" fill="#ffffff">Finals</text>
      <text x="400" y="320" text-anchor="middle" font-family="sans-serif" font-size="15" fill="#5c727d">Sample extracted .docx figure (800 x 420) for Copy Image testing</text>
    </svg>`,
  );

interface SandboxState {
  profiles: Profile[];
  events: EventRecord[];
  registrations: Array<EventRegistration & { profile_id: string }>;
  roles: Array<EventRoleAssignment & { profiles?: Pick<Profile, 'id' | 'full_name' | 'email'> }>;
  rubrics: RubricVersion[];
  submissions: Array<{
    id: string;
    event_id: string;
    participant_id: string;
    submission_round: SubmissionRound;
    title: string;
    department: string | null;
    blind_code: string;
    status:
      | 'final'
      | 'under_evaluation'
      | 'evaluation_completed'
      | 'administratively_reopened'
      | 'archived';
    archived_previous_status?:
      | 'final'
      | 'under_evaluation'
      | 'evaluation_completed'
      | 'administratively_reopened'
      | null;
    archive_reason?: string | null;
    submission_version: number;
    is_locked: boolean;
    drive_file_id: string | null;
    drive_folder_id?: string | null;
    pre_archive_drive_folder_id?: string | null;
    drive_url: string | null;
    submitted_at: string;
    reopen_reason: string | null;
    original_filename: string;
    file_size_bytes: number;
    extraction_version?: number;
    structured_content: JudgeSubmissionItem['structured_content'];
    structured_status: JudgeSubmissionItem['structured_status'];
    extra_files?: Array<{
      slot_key: string;
      heading: string;
      drive_file_id: string;
      drive_folder_id: string;
      pre_archive_drive_folder_id?: string | null;
      drive_preview_url: string;
      original_filename: string;
      file_size_bytes: number;
    }>;
  }>;
  evaluations: Array<{
    id: string;
    submission_id: string;
    judge_profile_id: string;
    rubric_version_id: string;
    version_number: number;
    is_active: boolean;
    is_manual_override?: boolean;
    total_weighted_score: number;
    overall_comment: string | null;
    submitted_at: string;
    scores: Array<{
      criterion_id: string;
      score_numeric: number | null;
      score_label: string | null;
      comment: string | null;
    }>;
  }>;
  rankingExclusions: Array<{
    event_id: string;
    submission_round: SubmissionRound;
    judge_profile_id: string;
  }>;
  finalistDriveFolders: Record<
    string,
    TeamHeadDriveFolder & { synced_files_count: number; copied_sub_ids: string[] }
  >;
  storageOverview: StorageOverviewResponse;
  externalSources: ExternalDelegateSource[];
  usernamePasswords: Record<string, string>;
}

function createInitialState(
  includeUgPosterDemo = !(import.meta.env as Record<string, unknown>)?.VITEST,
): SandboxState {
  const now = Date.now();
  const future = new Date(now + 7 * 86_400_000).toISOString();
  const finalsFuture = new Date(now + 14 * 86_400_000).toISOString();

  const profiles: Profile[] = [
    {
      id: 'prof-admin',
      auth_user_id: 'auth-admin',
      email: 'admin@kriti2027.local',
      full_name: 'Dr. Admin Coordinator',
      phone: '9000000001',
      college: 'Kakatiya Medical College',
      department: 'Organizing Committee',
      is_platform_admin: true,
      is_chronicles_team: true,
      is_active: true,
      last_login_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
    },
    {
      id: 'prof-judge',
      auth_user_id: 'auth-judge',
      email: 'judge@kriti2027.local',
      full_name: 'Dr. Reviewer Judge',
      phone: '9000000002',
      college: 'NIMS Hyderabad',
      department: 'Community Medicine',
      is_platform_admin: false,
      is_active: true,
      last_login_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
    },
    {
      id: 'prof-head',
      auth_user_id: 'auth-head',
      email: 'teamhead@kriti2027.local',
      full_name: 'Riya Team Head',
      phone: '9000000003',
      college: 'Kakatiya Medical College',
      department: 'Scientific Committee',
      is_platform_admin: false,
      is_active: true,
      last_login_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
    },
    {
      id: 'prof-delegate',
      auth_user_id: 'auth-delegate',
      email: 'delegate@kriti2027.local',
      full_name: 'Adithya Delegate',
      phone: '9000000004',
      college: 'Osmania Medical College',
      department: 'Medicine',
      is_platform_admin: false,
      is_active: true,
      last_login_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
    },
    {
      id: 'prof-chronicles',
      auth_user_id: 'auth-chronicles',
      email: 'chronicles@kriti2027.local',
      full_name: 'Kavya Chronicles Editor',
      phone: '9000000007',
      college: 'Kakatiya Medical College',
      department: 'Editorial Board',
      is_platform_admin: false,
      is_chronicles_team: true,
      is_active: true,
      last_login_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
    },
    {
      id: 'prof-p2',
      auth_user_id: null,
      email: 'sneha@example.com',
      full_name: 'Sneha Reddy',
      phone: '9000000005',
      college: 'Gandhi Medical College',
      department: 'Surgery',
      is_platform_admin: false,
      is_active: true,
      last_login_at: null,
      created_at: new Date().toISOString(),
    },
    {
      id: 'prof-p3',
      auth_user_id: null,
      email: 'rahul@example.com',
      full_name: 'Rahul Sharma',
      phone: '9000000006',
      college: 'AIIMS Bibinagar',
      department: 'Pathology',
      is_platform_admin: false,
      is_active: true,
      last_login_at: null,
      created_at: new Date().toISOString(),
    },
    {
      id: 'prof-judge2',
      auth_user_id: null,
      email: 'meera.judge@kriti2027.local',
      full_name: 'Dr. Meera Nair',
      phone: '9000000008',
      college: 'Kakatiya Medical College',
      department: 'General Medicine',
      is_platform_admin: false,
      is_active: true,
      last_login_at: null,
      created_at: new Date().toISOString(),
    },
  ];

  const ugDelegates: Array<{
    key: string;
    name: string;
    email: string;
    college: string;
    department: string;
    blind_code: string;
    title: string;
    hasExtra: boolean;
  }> = [
    {
      key: '01',
      name: 'Ibrahim Bin Mohammed Bajubare',
      email: 'syedfaraz_uddin14@outlook.com',
      college: 'Shadan Institute of Medical Sciences',
      department: 'Oncology',
      blind_code: 'Q489O',
      title: 'SUB-YEDFY6',
      hasExtra: true,
    },
    {
      key: '02',
      name: 'Mantripragada Adithya',
      email: 'adithya.mantri@example.edu',
      college: 'Kakatiya Medical College',
      department: 'General Medicine',
      blind_code: 'R50TS',
      title: 'SUB-84210A',
      hasExtra: true,
    },
    {
      key: '03',
      name: 'Masoora Shaema',
      email: 'masoora.shaema@example.edu',
      college: 'Osmania Medical College',
      department: 'Pathology',
      blind_code: '7VLF0',
      title: 'SUB-91321B',
      hasExtra: true,
    },
    {
      key: '04',
      name: 'Rithika Guntha',
      email: 'rithika.guntha@example.edu',
      college: 'Gandhi Medical College',
      department: 'Pediatrics',
      blind_code: '71CUW',
      title: 'SUB-45102C',
      hasExtra: false,
    },
    {
      key: '05',
      name: 'VENGALADASU JIGNESH',
      email: 'jignesh.v@example.edu',
      college: 'AIIMS Bibinagar',
      department: 'Surgery',
      blind_code: 'DDVEV',
      title: 'SUB-22019D',
      hasExtra: true,
    },
    {
      key: '06',
      name: 'Samyuktha Chandana',
      email: 'samyuktha.c@example.edu',
      college: 'NIMS Hyderabad',
      department: 'Dermatology',
      blind_code: 'X2U12',
      title: 'SUB-67810E',
      hasExtra: false,
    },
    {
      key: '07',
      name: 'Godula Sravanthi',
      email: 'sravanthi.g@example.edu',
      college: 'Kakatiya Medical College',
      department: 'Obstetrics & Gynecology',
      blind_code: 'O2ACK',
      title: 'SUB-78214F',
      hasExtra: true,
    },
    {
      key: '08',
      name: 'Amrutha Patnam',
      email: 'amrutha.p@example.edu',
      college: 'Deccan College of Medical Sciences',
      department: 'Neurology',
      blind_code: 'OFACD',
      title: 'SUB-39401G',
      hasExtra: false,
    },
    {
      key: '09',
      name: 'Sai Laasya Reddy',
      email: 'sailaasya.r@example.edu',
      college: 'Apollo Institute of Medical Sciences',
      department: 'Cardiology',
      blind_code: 'DOGDF',
      title: 'SUB-55012H',
      hasExtra: true,
    },
    {
      key: '10',
      name: 'Syed Abdul Rafee',
      email: 'abdul.rafee@example.edu',
      college: 'Shadan Institute of Medical Sciences',
      department: 'Pulmonology',
      blind_code: '4G7FE',
      title: 'SUB-11298J',
      hasExtra: false,
    },
    {
      key: '11',
      name: 'Rasa Pravallika',
      email: 'pravallika.r@example.edu',
      college: 'MNR Medical College',
      department: 'Psychiatry',
      blind_code: '5NQJ4',
      title: 'SUB-66421K',
      hasExtra: false,
    },
    {
      key: '12',
      name: 'Deshini Vineethna',
      email: 'vineethna.d@example.edu',
      college: 'Chalmeda Anand Rao Institute',
      department: 'Ophthalmology',
      blind_code: 'OODVC',
      title: 'SUB-90211L',
      hasExtra: false,
    },
    {
      key: '13',
      name: 'G. Pallavi',
      email: 'pallavi.g@example.edu',
      college: 'Prathima Institute of Medical Sciences',
      department: 'Orthopedics',
      blind_code: 'ROVWW',
      title: 'SUB-33490M',
      hasExtra: false,
    },
    {
      key: '14',
      name: 'MOHAMMED ABDUL MURDI KHAN',
      email: 'abdul.murdi@example.edu',
      college: 'Owaisi Hospital & Research Centre',
      department: 'Emergency Medicine',
      blind_code: 'QL1FR',
      title: 'SUB-74018N',
      hasExtra: false,
    },
    {
      key: '15',
      name: 'Varamada Akshitha',
      email: 'akshitha.v@example.edu',
      college: 'Kamineni Academy of Medical Sciences',
      department: 'Microbiology',
      blind_code: 'WLLX4',
      title: 'SUB-88931P',
      hasExtra: false,
    },
  ];

  if (includeUgPosterDemo) {
    for (const d of ugDelegates) {
      profiles.push({
        id: `prof-ug-${d.key}`,
        auth_user_id: null,
        email: d.email,
        full_name: d.name,
        phone: `90000100${d.key}`,
        college: d.college,
        department: d.department,
        is_platform_admin: false,
        is_active: true,
        last_login_at: null,
        created_at: new Date().toISOString(),
      });
    }
  }

  const events: EventRecord[] = [
    {
      id: 'ev-kriti',
      slug: 'kriti-2027',
      name: 'KRITI 2027',
      description: 'Annual Undergraduate Medical Research Abstract Competition (Prelims & Finals)',
      round_mode: 'prelims_and_finals',
      submission_type: 'document',
      preview_mode: 'drive_preview',
      expose_in_chronicles: true,
      chronicles_display_mode: 'structured_text',
      chronicles_round: 'prelims',
      requires_abstract_title: true,
      requires_department: true,
      accepted_extensions: ['.doc', '.docx'],
      max_file_size_bytes: 5 * 1024 * 1024,
      submission_deadline: future,
      finals_submission_open: true,
      finals_submission_type: 'document',
      finals_accepted_extensions: ['.doc', '.docx'],
      finals_max_file_size_bytes: 5 * 1024 * 1024,
      finals_deadline: finalsFuture,
      status: 'active',
      allow_reevaluation: true,
      allow_cross_judge_scores: false,
      created_at: new Date().toISOString(),
    },
    {
      id: 'ev-workshop',
      slug: 'clinical-case-series',
      name: 'Clinical Case Series 2027',
      description: 'Case report submissions (also toggled on for Kakatiya Chronicles)',
      round_mode: 'single_round',
      submission_type: 'document',
      preview_mode: 'drive_preview',
      expose_in_chronicles: true,
      chronicles_display_mode: 'structured_text',
      chronicles_round: 'prelims',
      requires_abstract_title: true,
      requires_department: true,
      accepted_extensions: ['.doc', '.docx'],
      max_file_size_bytes: 5 * 1024 * 1024,
      submission_deadline: future,
      finals_submission_open: false,
      finals_submission_type: 'document',
      finals_accepted_extensions: ['.doc', '.docx'],
      finals_max_file_size_bytes: 5 * 1024 * 1024,
      finals_deadline: null,
      status: 'active',
      allow_reevaluation: true,
      allow_cross_judge_scores: false,
      created_at: new Date().toISOString(),
    },
    {
      id: 'ev-debate',
      slug: 'medical-debate',
      name: 'Medical Debate 2027',
      description: 'Video submission via Google Drive link (Anyone with the link – Viewer)',
      round_mode: 'single_round',
      submission_type: 'video_link',
      preview_mode: 'drive_preview',
      expose_in_chronicles: false,
      chronicles_display_mode: 'structured_text',
      chronicles_round: 'prelims',
      requires_abstract_title: true,
      requires_department: true,
      accepted_extensions: [],
      max_file_size_bytes: 5 * 1024 * 1024,
      submission_deadline: future,
      finals_submission_open: false,
      finals_submission_type: 'video_link',
      finals_accepted_extensions: [],
      finals_max_file_size_bytes: 5 * 1024 * 1024,
      finals_deadline: null,
      status: 'active',
      allow_reevaluation: true,
      allow_cross_judge_scores: false,
      created_at: new Date().toISOString(),
    },
    ...(includeUgPosterDemo
      ? [
          {
            id: 'ev-ug-poster',
            slug: 'ug-poster-case-presentation',
            name: 'UG Poster: Case Presentation',
            description:
              '15-delegate local sandbox case study & poster showcase with Attestation & Archive folders',
            round_mode: 'prelims_and_finals' as const,
            submission_type: 'document' as const,
            preview_mode: 'drive_preview' as const,
            expose_in_chronicles: true,
            chronicles_display_mode: 'image' as const,
            chronicles_round: 'prelims' as const,
            requires_abstract_title: false,
            requires_department: false,
            accepted_extensions: ['.pdf', '.doc', '.docx'],
            max_file_size_bytes: 10 * 1024 * 1024,
            submission_deadline: future,
            finals_submission_open: true,
            finals_submission_type: 'document' as const,
            finals_accepted_extensions: ['.pdf'],
            finals_max_file_size_bytes: 10 * 1024 * 1024,
            finals_deadline: finalsFuture,
            extra_upload_enabled: true,
            extra_upload_slots: [
              {
                id: 'attestation',
                heading: 'Attestation',
                description: 'Institutional clearance / attestation certificate',
                required: false,
                judges_can_view: false,
                include_in_prelims: true,
                include_in_finals: true,
                accepted_extensions: ['.pdf', '.png', '.jpg', '.jpeg'],
                max_file_size_bytes: 10 * 1024 * 1024,
              },
            ],
            status: 'active' as const,
            allow_reevaluation: true,
            allow_cross_judge_scores: false,
            created_at: new Date().toISOString(),
          },
        ]
      : []),
  ];

  const registrations: Array<EventRegistration & { profile_id: string }> = [
    {
      id: 'reg-1',
      event_id: 'ev-kriti',
      profile_id: 'prof-delegate',
      registration_source: 'import',
      status: 'active',
      is_finalist: true,
      finalist_published: false,
      finalist_published_at: null,
      finalist_selected_at: new Date().toISOString(),
      finalist_selection_method: 'group_range',
      finalist_note: 'Demo shortlisted finalist (draft until admin publishes)',
      team_id: 'TEAM-01',
      team_name: 'NeuroVanguard',
      team_role: 'Leader',
      team_members: [
        {
          full_name: 'Adithya Delegate',
          email: 'delegate@kriti2027.local',
          college: 'Kakatiya Medical College',
          department: 'Psychiatry',
          role: 'Leader',
        },
        {
          full_name: 'Sneha Reddy',
          email: 'sneha.reddy@medical.edu',
          college: 'Kakatiya Medical College',
          department: 'Community Medicine',
          role: 'Member',
        },
      ],
      events: events[0],
    },
    {
      id: 'reg-2',
      event_id: 'ev-workshop',
      profile_id: 'prof-delegate',
      registration_source: 'import',
      status: 'active',
      is_finalist: false,
      finalist_published: false,
      finalist_selected_at: null,
      finalist_selection_method: null,
      finalist_note: null,
      events: events[1],
    },
    {
      id: 'reg-3',
      event_id: 'ev-debate',
      profile_id: 'prof-delegate',
      registration_source: 'import',
      status: 'active',
      is_finalist: false,
      finalist_published: false,
      finalist_selected_at: null,
      finalist_selection_method: null,
      finalist_note: null,
      events: events[2],
    },
    {
      id: 'reg-4',
      event_id: 'ev-kriti',
      profile_id: 'prof-p2',
      registration_source: 'import',
      status: 'active',
      is_finalist: false,
      finalist_published: false,
      finalist_selected_at: null,
      finalist_selection_method: null,
      finalist_note: null,
      events: events[0],
    },
    {
      id: 'reg-4b',
      event_id: 'ev-workshop',
      profile_id: 'prof-p2',
      registration_source: 'import',
      status: 'active',
      is_finalist: true,
      finalist_published: true,
      finalist_selected_at: new Date().toISOString(),
      finalist_selection_method: 'individual',
      finalist_note: 'Shortlisted for Workshop Showcase',
      events: events[1],
    },
    {
      id: 'reg-5',
      event_id: 'ev-kriti',
      profile_id: 'prof-p3',
      registration_source: 'import',
      status: 'active',
      is_finalist: false,
      finalist_published: false,
      finalist_selected_at: null,
      finalist_selection_method: null,
      finalist_note: null,
      events: events[0],
    },
    ...(includeUgPosterDemo
      ? ugDelegates.map((d, idx) => ({
          id: `reg-ug-${d.key}`,
          event_id: 'ev-ug-poster',
          profile_id: `prof-ug-${d.key}`,
          registration_source: 'import' as const,
          status: 'active' as const,
          is_finalist: idx < 3,
          finalist_published: idx === 0,
          finalist_published_at: idx === 0 ? new Date().toISOString() : null,
          finalist_selected_at: idx < 3 ? new Date().toISOString() : null,
          finalist_selection_method: idx < 3 ? ('individual' as const) : null,
          finalist_note: null,
          events: events[3],
        }))
      : []),
  ];

  const roles: SandboxState['roles'] = [
    {
      id: 'role-j1',
      event_id: 'ev-kriti',
      profile_id: 'prof-judge',
      role: 'judge',
      is_active: true,
      events: events[0],
      profiles: profiles[1],
    },
    {
      id: 'role-j2',
      event_id: 'ev-workshop',
      profile_id: 'prof-judge',
      role: 'judge',
      is_active: true,
      events: events[1],
      profiles: profiles[1],
    },
    {
      id: 'role-j3',
      event_id: 'ev-debate',
      profile_id: 'prof-judge',
      role: 'judge',
      is_active: true,
      events: events[2],
      profiles: profiles[1],
    },
    {
      id: 'role-j4',
      event_id: 'ev-kriti',
      profile_id: 'prof-judge2',
      role: 'judge',
      is_active: true,
      events: events[0],
      profiles: profiles.find((p) => p.id === 'prof-judge2'),
    },
    {
      id: 'role-th1',
      event_id: 'ev-kriti',
      profile_id: 'prof-head',
      role: 'team_head',
      is_active: true,
      events: events[0],
      profiles: profiles[2],
    },
    {
      id: 'role-th2',
      event_id: 'ev-workshop',
      profile_id: 'prof-head',
      role: 'team_head',
      is_active: true,
      events: events[1],
      profiles: profiles[2],
    },
    ...(includeUgPosterDemo
      ? [
          {
            id: 'role-j-ug',
            event_id: 'ev-ug-poster',
            profile_id: 'prof-judge',
            role: 'judge' as const,
            is_active: true,
            events: events[3],
            profiles: profiles[1],
          },
          {
            id: 'role-th-ug',
            event_id: 'ev-ug-poster',
            profile_id: 'prof-head',
            role: 'team_head' as const,
            is_active: true,
            events: events[3],
            profiles: profiles[2],
          },
        ]
      : []),
  ];

  const rubrics: RubricVersion[] = [
    {
      id: 'rub-kriti-prelims',
      event_id: 'ev-kriti',
      submission_round: 'prelims',
      version_number: 1,
      title: 'KRITI 2027 Prelims Rubric (1–10)',
      is_active: true,
      created_at: new Date().toISOString(),
      judging_criteria: [
        {
          id: 'crit-k1',
          rubric_version_id: 'rub-kriti-prelims',
          name: 'Relevance and significance',
          description: null,
          criterion_type: 'numeric_scale',
          min_score: 1,
          max_score: 10,
          weight: 1,
          is_mandatory: true,
          comment_required: false,
          sort_order: 0,
        },
        {
          id: 'crit-k2',
          rubric_version_id: 'rub-kriti-prelims',
          name: 'Scientific content and accuracy',
          description: null,
          criterion_type: 'numeric_scale',
          min_score: 1,
          max_score: 10,
          weight: 1,
          is_mandatory: true,
          comment_required: false,
          sort_order: 1,
        },
        {
          id: 'crit-k3',
          rubric_version_id: 'rub-kriti-prelims',
          name: 'Methodology or case description',
          description: null,
          criterion_type: 'numeric_scale',
          min_score: 1,
          max_score: 10,
          weight: 1,
          is_mandatory: true,
          comment_required: false,
          sort_order: 2,
        },
        {
          id: 'crit-k4',
          rubric_version_id: 'rub-kriti-prelims',
          name: 'Clarity and structure',
          description: null,
          criterion_type: 'numeric_scale',
          min_score: 1,
          max_score: 10,
          weight: 1,
          is_mandatory: true,
          comment_required: false,
          sort_order: 3,
        },
      ],
    },
    {
      id: 'rub-workshop',
      event_id: 'ev-workshop',
      submission_round: 'prelims',
      version_number: 1,
      title: 'Case Series Decision Rubric',
      is_active: true,
      created_at: new Date().toISOString(),
      judging_criteria: [
        {
          id: 'crit-c1',
          rubric_version_id: 'rub-workshop',
          name: 'Case Uniqueness & Clinical Insight (1–10)',
          description: null,
          criterion_type: 'numeric_scale',
          min_score: 1,
          max_score: 10,
          weight: 1,
          is_mandatory: true,
          comment_required: false,
          sort_order: 0,
        },
        {
          id: 'crit-c2',
          rubric_version_id: 'rub-workshop',
          name: 'Acceptance Decision',
          description: null,
          criterion_type: 'binary_decision',
          min_score: 0,
          max_score: 1,
          weight: 5,
          is_mandatory: true,
          comment_required: false,
          sort_order: 1,
        },
      ],
    },
    ...(includeUgPosterDemo
      ? [
          {
            id: 'rub-ug-poster',
            event_id: 'ev-ug-poster',
            submission_round: 'prelims' as const,
            version_number: 1,
            title: 'UG Poster Case Evaluation Rubric (1–10)',
            is_active: true,
            created_at: new Date().toISOString(),
            judging_criteria: [
              {
                id: 'crit-ug-1',
                rubric_version_id: 'rub-ug-poster',
                name: 'Clinical Relevance',
                description: null,
                criterion_type: 'numeric_scale' as const,
                min_score: 1,
                max_score: 10,
                weight: 1,
                is_mandatory: true,
                comment_required: false,
                sort_order: 0,
              },
              {
                id: 'crit-ug-2',
                rubric_version_id: 'rub-ug-poster',
                name: 'Diagnostic Workup',
                description: null,
                criterion_type: 'numeric_scale' as const,
                min_score: 1,
                max_score: 10,
                weight: 1,
                is_mandatory: true,
                comment_required: false,
                sort_order: 1,
              },
              {
                id: 'crit-ug-3',
                rubric_version_id: 'rub-ug-poster',
                name: 'Case Management & Outcome',
                description: null,
                criterion_type: 'numeric_scale' as const,
                min_score: 1,
                max_score: 10,
                weight: 1,
                is_mandatory: true,
                comment_required: false,
                sort_order: 2,
              },
              {
                id: 'crit-ug-4',
                rubric_version_id: 'rub-ug-poster',
                name: 'Presentation & Literature',
                description: null,
                criterion_type: 'numeric_scale' as const,
                min_score: 1,
                max_score: 10,
                weight: 1,
                is_mandatory: true,
                comment_required: false,
                sort_order: 3,
              },
            ],
          },
        ]
      : []),
  ];

  const submissions: SandboxState['submissions'] = [
    {
      id: 'sub-k1',
      event_id: 'ev-kriti',
      participant_id: 'prof-delegate',
      submission_round: 'prelims',
      title: 'Emotional Attachment and Body–Mind Responses in Undergraduate Students',
      department: 'Psychiatry',
      blind_code: 'A7K2P',
      status: 'final',
      submission_version: 1,
      is_locked: true,
      drive_file_id: '1SamplePreviewIdForLocalDemo',
      drive_folder_id: '1DemoKritiPrelimsFolder',
      drive_url: 'about:blank',
      submitted_at: new Date(now - 3 * 3600_000).toISOString(),
      reopen_reason: null,
      original_filename: 'abstract_1.docx',
      file_size_bytes: 412_000,
      structured_status: 'ready',
      structured_content: [
        {
          type: 'paragraph',
          index: 0,
          text: 'Introduction: Emotional attachment patterns strongly modulate autonomic and somatic stress responses among undergraduate medical students during clinical rotations.',
        },
        {
          type: 'image',
          index: 1,
          filename: 'kriti_study_diagram.png',
          mimeType: 'image/svg+xml',
          width: 800,
          height: 420,
          driveFileId: 'img-kriti-1',
          viewUrl: SAMPLE_SVG_IMAGE,
        },
        {
          type: 'paragraph',
          index: 2,
          text: 'Conclusion: Structured peer-mentoring interventions reduced self-reported somatic symptoms by 28% across the 12-week cohort.',
        },
      ],
    },
    {
      id: 'sub-k2',
      event_id: 'ev-kriti',
      participant_id: 'prof-p2',
      submission_round: 'prelims',
      title: 'Community Screening Model for Early Hypertension Detection',
      department: 'Community Medicine',
      blind_code: 'M4X9B',
      status: 'final',
      submission_version: 1,
      is_locked: true,
      drive_file_id: '1SamplePreviewId2',
      drive_folder_id: '1DemoKritiPrelimsFolder',
      drive_url: 'about:blank',
      submitted_at: new Date(now - 2 * 3600_000).toISOString(),
      reopen_reason: null,
      original_filename: 'abstract_2.docx',
      file_size_bytes: 385_000,
      structured_status: 'ready',
      structured_content: [
        {
          type: 'paragraph',
          index: 0,
          text: 'Background: Door-to-door ASHA worker blood pressure screening identified previously undiagnosed stage-1 hypertension in 14.6% of rural adults aged 30–50.',
        },
      ],
    },
    {
      id: 'sub-k3',
      event_id: 'ev-kriti',
      participant_id: 'prof-p3',
      submission_round: 'prelims',
      title: 'Antimicrobial Stewardship Outcomes in Rural Tertiary Care',
      department: 'Pharmacology',
      blind_code: 'Q8R3D',
      status: 'final',
      submission_version: 1,
      is_locked: true,
      drive_file_id: '1SamplePreviewId3',
      drive_folder_id: '1DemoKritiPrelimsFolder',
      drive_url: 'about:blank',
      submitted_at: new Date(now - 3600_000).toISOString(),
      reopen_reason: null,
      original_filename: 'abstract_3.docx',
      file_size_bytes: 510_000,
      structured_status: 'ready',
      structured_content: [
        {
          type: 'paragraph',
          index: 0,
          text: 'Results: Implementing 48-hour antibiotic audit-and-feedback lowered broad-spectrum carbapenem days of therapy by 31% without increasing ICU mortality.',
        },
      ],
    },
    {
      id: 'sub-w1',
      event_id: 'ev-workshop',
      participant_id: 'prof-p2',
      submission_round: 'prelims',
      title: 'Campus Reflections & Rare Case Synthesis',
      department: 'General Medicine',
      blind_code: 'K9P4T',
      status: 'final',
      submission_version: 1,
      is_locked: true,
      drive_file_id: '1SampleChroniclesId',
      drive_folder_id: '1DemoWorkshopPrelimsFolder',
      drive_url: 'about:blank',
      submitted_at: new Date(now - 5400_000).toISOString(),
      reopen_reason: null,
      original_filename: 'case_series.docx',
      file_size_bytes: 790_000,
      structured_status: 'ready',
      structured_content: [
        {
          type: 'paragraph',
          index: 0,
          text: 'Medical training often teaches us to memorize pathways and protocols, yet the quiet conversations in hospital corridors leave the deepest mark on who we become as clinicians.',
        },
        {
          type: 'paragraph',
          index: 1,
          text: 'During our rural community posting, listening to patients describe daily barriers to follow-up care reshaped how our team designed educational pamphlets—turning dense clinical advice into clear visual stories.',
        },
        {
          type: 'image',
          index: 2,
          filename: 'community_workflow_diagram.png',
          mimeType: 'image/svg+xml',
          width: 800,
          height: 420,
          driveFileId: 'img-local-1',
          viewUrl: SAMPLE_SVG_IMAGE,
        },
        {
          type: 'paragraph',
          index: 3,
          text: 'Notice how each paragraph above copies as clean plain text with zero broken PDF line wraps, and the image above occupies a pre-sized frame with zero overlap or layout shift.',
        },
      ],
    },
    ...(includeUgPosterDemo
      ? ugDelegates.map((d, idx) => ({
          id: `sub-ug-${d.key}`,
          event_id: 'ev-ug-poster',
          participant_id: `prof-ug-${d.key}`,
          submission_round: 'prelims' as const,
          title: d.title,
          department: d.department,
          blind_code: d.blind_code,
          status: idx < 4 ? ('evaluation_completed' as const) : ('final' as const),
          submission_version: idx % 3 === 0 ? 2 : 1,
          is_locked: true,
          drive_file_id: `1DemoPosterFile_${d.key}`,
          drive_folder_id: '1DemoPosterPrelimsFolder',
          drive_url: 'about:blank',
          submitted_at: new Date(now - (15 - idx) * 1800_000).toISOString(),
          reopen_reason: null,
          original_filename: `${d.name} - ${d.college}.pdf`,
          file_size_bytes: 540_000 + idx * 24_000,
          structured_status: 'not_applicable' as const,
          structured_content: null,
          extra_files: d.hasExtra
            ? [
                {
                  slot_key: 'attestation',
                  heading: 'Attestation',
                  drive_file_id: `1DemoAttestation_${d.key}`,
                  drive_folder_id: '1DemoPosterAttestationFolder',
                  drive_preview_url: `https://drive.google.com/file/d/1DemoAttestation_${d.key}/preview`,
                  original_filename: `${d.name} - Attestation.pdf`,
                  file_size_bytes: 215_000,
                },
              ]
            : [],
        }))
      : []),
  ];

  const evaluations: SandboxState['evaluations'] = [
    {
      id: 'eval-1',
      submission_id: 'sub-k1',
      judge_profile_id: 'prof-judge',
      rubric_version_id: 'rub-kriti-prelims',
      version_number: 1,
      is_active: true,
      total_weighted_score: 36,
      overall_comment: 'Strong clinical relevance and clarity.',
      submitted_at: new Date(now - 1800_000).toISOString(),
      scores: [
        { criterion_id: 'crit-k1', score_numeric: 9, score_label: null, comment: null },
        { criterion_id: 'crit-k2', score_numeric: 9, score_label: null, comment: null },
        { criterion_id: 'crit-k3', score_numeric: 9, score_label: null, comment: null },
        { criterion_id: 'crit-k4', score_numeric: 9, score_label: null, comment: null },
      ],
    },
    {
      id: 'eval-2',
      submission_id: 'sub-k3',
      judge_profile_id: 'prof-judge',
      rubric_version_id: 'rub-kriti-prelims',
      version_number: 1,
      is_active: true,
      total_weighted_score: 31,
      overall_comment: null,
      submitted_at: new Date(now - 900_000).toISOString(),
      scores: [
        { criterion_id: 'crit-k1', score_numeric: 8, score_label: null, comment: null },
        { criterion_id: 'crit-k2', score_numeric: 8, score_label: null, comment: null },
        { criterion_id: 'crit-k3', score_numeric: 7, score_label: null, comment: null },
        { criterion_id: 'crit-k4', score_numeric: 8, score_label: null, comment: null },
      ],
    },
    {
      id: 'eval-3',
      submission_id: 'sub-k1',
      judge_profile_id: 'prof-judge2',
      rubric_version_id: 'rub-kriti-prelims',
      version_number: 1,
      is_active: true,
      total_weighted_score: 24,
      overall_comment: 'Partial evaluation sample (1 of 3 abstracts scored).',
      submitted_at: new Date(now - 600_000).toISOString(),
      scores: [
        { criterion_id: 'crit-k1', score_numeric: 6, score_label: null, comment: null },
        { criterion_id: 'crit-k2', score_numeric: 6, score_label: null, comment: null },
        { criterion_id: 'crit-k3', score_numeric: 6, score_label: null, comment: null },
        { criterion_id: 'crit-k4', score_numeric: 6, score_label: null, comment: null },
      ],
    },
    ...(includeUgPosterDemo
      ? ugDelegates.slice(0, 4).map((d, idx) => ({
          id: `eval-ug-${idx + 1}`,
          submission_id: `sub-ug-${d.key}`,
          judge_profile_id: 'prof-judge',
          rubric_version_id: 'rub-ug-poster',
          version_number: 1,
          is_active: true,
          total_weighted_score: 34 - idx * 2,
          overall_comment: `Scored sample case report #${idx + 1}.`,
          submitted_at: new Date(now - (5 - idx) * 900_000).toISOString(),
          scores: [
            { criterion_id: 'crit-ug-1', score_numeric: 9 - (idx % 2), score_label: null, comment: null },
            { criterion_id: 'crit-ug-2', score_numeric: 8, score_label: null, comment: null },
            { criterion_id: 'crit-ug-3', score_numeric: 9 - idx, score_label: null, comment: null },
            { criterion_id: 'crit-ug-4', score_numeric: 8, score_label: null, comment: null },
          ],
        }))
      : []),
  ];

  const storageOverview: StorageOverviewResponse = {
    nodes: [
      {
        id: 'node-a',
        node_key: 'node_a',
        provider_type: 'google_drive',
        node_name: 'Google Drive Node A (Primary)',
        project_identifier: 'kriti.storage.nodeA@gmail.com',
        bucket_or_folder_id: '1DemoDriveFolderNodeA',
        status: 'active',
        priority: 1,
        capacity_limit_bytes: 15 * 1024 * 1024 * 1024,
        used_storage_bytes: 2_097_000,
        last_usage_check: new Date().toISOString(),
        is_active: true,
      },
      {
        id: 'node-b',
        node_key: 'node_b',
        provider_type: 'google_drive',
        node_name: 'Google Drive Node B (Standby)',
        project_identifier: 'kriti.storage.nodeB@gmail.com',
        bucket_or_folder_id: '1DemoDriveFolderNodeB',
        status: 'standby',
        priority: 2,
        capacity_limit_bytes: 15 * 1024 * 1024 * 1024,
        used_storage_bytes: 0,
        last_usage_check: new Date().toISOString(),
        is_active: false,
      },
    ],
    config: {
      info_threshold_pct: 70,
      warning_threshold_pct: 75,
      recommend_threshold_pct: 85,
      stop_threshold_pct: 90,
    },
    alerts: [],
    logs: [
      {
        id: 'log-1',
        storage_node_id: 'node-a',
        submission_id: 'sub-k1',
        action: 'upload_routed',
        bytes_delta: 412_000,
        utilization_pct: 0.01,
        details: { node_key: 'node_a' },
        created_at: new Date().toISOString(),
      },
    ],
    files: submissions.map((s) => ({
      id: `file-${s.id}`,
      storage_node_id: 'node-a',
      original_filename: s.original_filename,
      file_size_bytes: s.file_size_bytes,
      uploaded_at: s.submitted_at,
      submission_id: s.id,
    })),
  };

  const externalSources: ExternalDelegateSource[] = [
    {
      id: 'ext-src-demo',
      source_name: 'Kriti Registration Portal (Demo)',
      connection_mode: 'external_supabase',
      external_supabase_url: 'https://registrations-demo.supabase.co',
      secret_env_key: 'EXTERNAL_DELEGATES_SUPABASE_SERVICE_KEY',
      source_table: 'delegate_registrations',
      col_full_name: 'full_name',
      col_email: 'email',
      col_events: 'registered_events',
      col_phone: 'phone',
      col_college: 'college',
      col_department: 'department',
      filter_column: null,
      filter_value: null,
      default_event_id: null,
      sync_mode: 'append_update',
      is_active: true,
      last_synced_at: null,
      last_sync_summary: null,
    },
  ];

  return {
    profiles,
    events,
    registrations,
    roles,
    rubrics,
    submissions,
    evaluations,
    rankingExclusions: [],
    finalistDriveFolders: {},
    storageOverview,
    externalSources,
    usernamePasswords: {},
  };
}

let state: SandboxState = createInitialState();

export function resetLocalSandbox(): void {
  state = createInitialState();
}

function getCurrentProfile(): Profile | null {
  const usernameProfileId =
    typeof sessionStorage !== 'undefined'
      ? sessionStorage.getItem('local_test_username_profile_id')
      : null;
  if (usernameProfileId) {
    const matched = state.profiles.find((p) => p.id === usernameProfileId);
    if (matched) return matched;
  }
  const persona = getLocalTestPersona();
  if (persona === 'unauthorised') return null;
  if (persona === 'admin') return state.profiles[0];
  if (persona === 'judge') return state.profiles[1];
  if (persona === 'team_head') return state.profiles[2];
  if (persona === 'chronicles_team') {
    return state.profiles.find((p) => p.id === 'prof-chronicles') ?? state.profiles[0];
  }
  return state.profiles[3];
}

function requireSandboxAdmin(): Profile {
  const profile = getCurrentProfile();
  if (!profile || !profile.is_platform_admin) {
    throw new Error('Forbidden: Platform administrator permission required.');
  }
  return profile;
}

function requireSandboxChroniclesOrAdmin(): Profile {
  const profile = getCurrentProfile();
  if (!profile || (!profile.is_platform_admin && !profile.is_chronicles_team)) {
    throw new Error('Forbidden: Administrator or Kakatiya Chronicles Team permission required.');
  }
  return profile;
}

function requireSandboxEventRole(eventId: string, role: EventRoleType): Profile {
  const profile = getCurrentProfile();
  if (!profile) throw new Error('Unauthorized');
  if (profile.is_platform_admin) return profile;
  const hasRole = state.roles.some(
    (r) => r.event_id === eventId && r.profile_id === profile.id && r.role === role && r.is_active,
  );
  if (!hasRole) {
    throw new Error(`Forbidden: Active ${role.replace('_', ' ')} role required for this event.`);
  }
  return profile;
}

export const localSandbox = {
  verifyAccess(): VerifyAccessResponse {
    const persona = getLocalTestPersona();
    if (persona === 'unauthorised') {
      throw new Error(
        'Access denied (Local Test Simulation): your Google account is not on the participant whitelist or staff list.',
      );
    }
    const profile = getCurrentProfile()!;
    if (!profile.is_active) {
      throw new Error('Account is deactivated. Contact an administrator.');
    }
    const activeRoles = state.roles.filter((r) => r.profile_id === profile.id && r.is_active);
    const activeRegistrations = state.registrations.filter(
      (r) => r.profile_id === profile.id && r.status === 'active',
    );

    if (
      !profile.is_platform_admin &&
      !profile.is_chronicles_team &&
      activeRoles.length === 0 &&
      activeRegistrations.length === 0
    ) {
      throw new Error(
        'Access denied: no active event registrations or staff roles remain on this account.',
      );
    }

    return {
      authorised: true,
      profile,
      eventRoles: activeRoles,
      registrations: activeRegistrations,
    };
  },

  fetchAccessibleEvents(): EventRecord[] {
    const profile = getCurrentProfile();
    if (!profile) return [];
    if (profile.is_platform_admin) return [...state.events];

    const registeredIds = new Set(
      state.registrations
        .filter((r) => r.profile_id === profile.id && r.status === 'active')
        .map((r) => r.event_id),
    );
    const roleEventIds = new Set(
      state.roles
        .filter((r) => r.profile_id === profile.id && r.is_active)
        .map((r) => r.event_id),
    );

    return state.events.filter((ev) => {
      if (profile.is_chronicles_team && ev.expose_in_chronicles) return true;
      if (ev.status === 'draft') return false;
      return registeredIds.has(ev.id) || roleEventIds.has(ev.id);
    });
  },

  upsertEvent(payload: Partial<EventRecord> & { id?: string }): EventRecord {
    if (payload.id) {
      const idx = state.events.findIndex((e) => e.id === payload.id);
      if (idx >= 0) {
        state.events[idx] = { ...state.events[idx], ...payload };
        return state.events[idx];
      }
    }
    const created: EventRecord = {
      id: `ev-${crypto.randomUUID().slice(0, 8)}`,
      slug: payload.slug ?? `event-${Date.now()}`,
      name: payload.name ?? 'New Event',
      description: payload.description ?? null,
      round_mode: payload.round_mode ?? 'single_round',
      submission_type: payload.submission_type ?? 'document',
      preview_mode: payload.preview_mode ?? 'drive_preview',
      expose_in_chronicles: payload.expose_in_chronicles ?? false,
      chronicles_display_mode: payload.chronicles_display_mode ?? 'structured_text',
      chronicles_round: payload.chronicles_round ?? 'prelims',
      requires_abstract_title: payload.requires_abstract_title ?? true,
      requires_department: payload.requires_department ?? true,
      accepted_extensions: payload.accepted_extensions ?? ['.doc', '.docx'],
      max_file_size_bytes: payload.max_file_size_bytes ?? 5 * 1024 * 1024,
      video_max_file_size_bytes: payload.video_max_file_size_bytes ?? 100 * 1024 * 1024,
      submission_deadline: payload.submission_deadline ?? new Date(Date.now() + 86400000).toISOString(),
      finals_submission_open: payload.finals_submission_open ?? false,
      finals_submission_type: payload.finals_submission_type ?? 'document',
      finals_accepted_extensions: payload.finals_accepted_extensions ?? ['.doc', '.docx'],
      finals_max_file_size_bytes: payload.finals_max_file_size_bytes ?? 5 * 1024 * 1024,
      finals_video_max_file_size_bytes: payload.finals_video_max_file_size_bytes ?? 100 * 1024 * 1024,
      finals_deadline: payload.finals_deadline ?? null,
      extra_upload_enabled: payload.extra_upload_enabled ?? false,
      extra_upload_required: payload.extra_upload_required ?? false,
      extra_upload_heading: payload.extra_upload_heading ?? null,
      extra_upload_description: payload.extra_upload_description ?? null,
      extra_upload_accepted_extensions:
        payload.extra_upload_accepted_extensions ?? [
          '.doc',
          '.docx',
          '.ppt',
          '.pptx',
          '.pdf',
          '.jpg',
          '.jpeg',
          '.png',
          '.webp',
        ],
      extra_upload_max_file_size_bytes:
        payload.extra_upload_max_file_size_bytes ?? 10 * 1024 * 1024,
      extra_upload_slots: payload.extra_upload_slots ?? [],
      status: payload.status ?? 'active',
      allow_reevaluation: payload.allow_reevaluation ?? true,
      allow_cross_judge_scores: payload.allow_cross_judge_scores ?? false,
      created_at: new Date().toISOString(),
    };
    state.events.push(created);
    return created;
  },

  fetchActiveRubric(eventId: string, round: SubmissionRound): RubricVersion | null {
    return (
      state.rubrics.find(
        (r) => r.event_id === eventId && r.submission_round === round && r.is_active,
      ) ?? null
    );
  },

  publishNewRubricVersion(params: {
    eventId: string;
    submissionRound: SubmissionRound;
    title: string;
    criteria: Array<{
      name: string;
      description: string;
      criterion_type: 'numeric_scale' | 'binary_decision';
      min_score: number;
      max_score: number;
      weight: number;
      is_mandatory: boolean;
      comment_required: boolean;
    }>;
  }): RubricVersion {
    state.rubrics.forEach((r) => {
      if (r.event_id === params.eventId && r.submission_round === params.submissionRound) {
        r.is_active = false;
      }
    });
    const rvId = `rub-${Date.now()}`;
    const created: RubricVersion = {
      id: rvId,
      event_id: params.eventId,
      submission_round: params.submissionRound,
      version_number: state.rubrics.length + 1,
      title: params.title,
      is_active: true,
      created_at: new Date().toISOString(),
      judging_criteria: params.criteria.map((c, idx) => ({
        ...c,
        id: `crit-${Date.now()}-${idx}`,
        rubric_version_id: rvId,
        sort_order: idx,
      })),
    };
    state.rubrics.push(created);
    return created;
  },

  fetchEventRoles(eventId: string) {
    return state.roles.filter((r) => r.event_id === eventId);
  },

  assignEventRoleByEmail(params: {
    eventId: string;
    email: string;
    fullName: string;
    role: EventRoleType;
  }) {
    const cleanEmail = params.email.trim().toLowerCase();
    let prof = state.profiles.find((p) => p.email === cleanEmail);
    if (!prof) {
      prof = {
        id: `prof-${Date.now()}`,
        auth_user_id: null,
        email: cleanEmail,
        full_name: params.fullName || cleanEmail.split('@')[0],
        phone: null,
        college: null,
        department: null,
        is_platform_admin: false,
        is_active: true,
        last_login_at: null,
        created_at: new Date().toISOString(),
      };
      state.profiles.push(prof);
    }
    const existing = state.roles.find(
      (r) => r.event_id === params.eventId && r.profile_id === prof!.id && r.role === params.role,
    );
    if (existing) {
      existing.is_active = true;
    } else {
      state.roles.push({
        id: `role-${Date.now()}`,
        event_id: params.eventId,
        profile_id: prof.id,
        role: params.role,
        is_active: true,
        events: state.events.find((e) => e.id === params.eventId),
        profiles: prof,
      });
    }
  },

  revokeEventRole(roleId: string) {
    const target = state.roles.find((r) => r.id === roleId);
    if (target) target.is_active = false;
  },

  fetchChroniclesTeamMembers(): Profile[] {
    return state.profiles.filter((p) => p.is_chronicles_team && p.is_active);
  },

  setChroniclesTeamAccessByEmail(params: {
    email: string;
    fullName?: string;
    granted: boolean;
  }) {
    requireSandboxAdmin();
    const cleanEmail = params.email.trim().toLowerCase();
    let prof = state.profiles.find((p) => p.email === cleanEmail);
    if (!prof) {
      if (!params.granted) return;
      prof = {
        id: `prof-${Date.now()}`,
        auth_user_id: null,
        email: cleanEmail,
        full_name: params.fullName?.trim() || cleanEmail.split('@')[0],
        phone: null,
        college: null,
        department: null,
        is_platform_admin: false,
        is_chronicles_team: true,
        is_active: true,
        last_login_at: null,
        created_at: new Date().toISOString(),
      };
      state.profiles.push(prof);
    } else {
      prof.is_chronicles_team = params.granted;
    }
  },

  fetchAllMembersWithRoles() {
    requireSandboxAdmin();
    return [...state.profiles]
      .sort((a, b) => a.full_name.localeCompare(b.full_name))
      .map((profile) => ({
        profile,
        eventRoles: state.roles
          .filter((r) => r.profile_id === profile.id && r.is_active)
          .map((r) => ({
            ...r,
            events: state.events.find((e) => e.id === r.event_id) ?? r.events,
          })),
        registrations: state.registrations
          .filter((reg) => reg.profile_id === profile.id && reg.status === 'active')
          .map((reg) => ({
            event_id: reg.event_id,
            event_name: state.events.find((e) => e.id === reg.event_id)?.name ?? reg.event_id,
            is_finalist: reg.is_finalist,
          })),
      }));
  },

  authenticateUsernameAccount(username: string, password: string): string {
    const cleanUsername = normalizePlainUsername(username);
    const prof = state.profiles.find(
      (p) =>
        (p.username && normalizePlainUsername(p.username) === cleanUsername) ||
        p.email.toLowerCase() === toSyntheticCredentialEmail(cleanUsername),
    );
    if (!prof) {
      throw new Error('Invalid username or password.');
    }
    const expectedPassword = state.usernamePasswords[prof.id];
    if (!expectedPassword || expectedPassword !== password) {
      throw new Error('Invalid username or password.');
    }
    if (!prof.is_active) {
      throw new Error('Account is deactivated. Contact an administrator.');
    }
    return prof.id;
  },

  createUsernameStaffBatch(params: {
    accounts: Array<{ fullName: string; username: string; password: string }>;
    isPlatformAdmin: boolean;
    isChroniclesTeam: boolean;
    assignments: Array<{
      eventId: string;
      role: EventRoleType;
      allowManualScoreEntry?: boolean;
    }>;
  }): Array<{ profileId: string; fullName: string; username: string; email: string }> {
    requireSandboxAdmin();
    if (!params.accounts.length) {
      throw new Error('Add at least one account row before creating credentials.');
    }
    if (
      !params.isPlatformAdmin &&
      !params.isChroniclesTeam &&
      params.assignments.length === 0
    ) {
      throw new Error('Select at least one role or event assignment for these accounts.');
    }

    const seen = new Set<string>();
    const prepared = params.accounts.map((acc, idx) => {
      const fullName = acc.fullName.trim();
      const username = normalizePlainUsername(acc.username);
      const password = acc.password ?? '';
      if (!fullName) throw new Error(`Row ${idx + 1}: Full name is required.`);
      if (!isValidPlainUsername(username)) {
        throw new Error(
          `Row ${idx + 1}: Username "${username || acc.username}" must be 3–32 characters using letters, numbers, dots, hyphens, or underscores.`,
        );
      }
      if (!isSimplePasswordValid(password)) {
        throw new Error(
          `Row ${idx + 1}: Password must be at least ${SIMPLE_PASSWORD_MIN_LENGTH} characters long.`,
        );
      }
      if (seen.has(username)) {
        throw new Error(`Duplicate username in batch: "${username}".`);
      }
      seen.add(username);
      const syntheticEmail = toSyntheticCredentialEmail(username);
      const conflict = state.profiles.some(
        (p) =>
          (p.username && normalizePlainUsername(p.username) === username) ||
          p.email.toLowerCase() === syntheticEmail,
      );
      if (conflict) {
        throw new Error(`These usernames already exist: ${username}.`);
      }
      return { fullName, username, syntheticEmail, password };
    });

    const created: Array<{ profileId: string; fullName: string; username: string; email: string }> =
      [];

    for (const acc of prepared) {
      const profileId = `prof-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const prof: Profile = {
        id: profileId,
        auth_user_id: `auth-${profileId}`,
        email: acc.syntheticEmail,
        username: acc.username,
        auth_type: 'username',
        full_name: acc.fullName,
        phone: null,
        college: null,
        department: null,
        is_platform_admin: params.isPlatformAdmin,
        is_chronicles_team: params.isChroniclesTeam,
        is_active: true,
        last_login_at: null,
        created_at: new Date().toISOString(),
      };
      state.profiles.push(prof);
      state.usernamePasswords[profileId] = acc.password;

      const seenPairs = new Set<string>();
      for (const sel of params.assignments) {
        const key = `${sel.eventId}:${sel.role}`;
        if (seenPairs.has(key)) continue;
        seenPairs.add(key);
        state.roles.push({
          id: `role-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          event_id: sel.eventId,
          profile_id: profileId,
          role: sel.role,
          allow_manual_score_entry:
            sel.role === 'judge' ? Boolean(sel.allowManualScoreEntry) : false,
          is_active: true,
          events: state.events.find((e) => e.id === sel.eventId),
          profiles: prof,
        });
      }

      created.push({
        profileId,
        fullName: acc.fullName,
        username: acc.username,
        email: acc.syntheticEmail,
      });
    }

    return created;
  },

  resetStaffPassword(profileId: string, newPassword: string) {
    requireSandboxAdmin();
    if (!isSimplePasswordValid(newPassword)) {
      throw new Error(
        `Password must be at least ${SIMPLE_PASSWORD_MIN_LENGTH} characters long.`,
      );
    }
    const prof = state.profiles.find((p) => p.id === profileId);
    if (!prof) throw new Error('Staff account not found.');
    const isUsernameAccount =
      prof.auth_type === 'username' || isSyntheticCredentialEmail(prof.email);
    if (!isUsernameAccount) {
      throw new Error('Only username-credential accounts support password resets.');
    }
    state.usernamePasswords[prof.id] = newPassword;
  },

  saveMemberRoleAllocations(params: {
    email: string;
    fullName?: string;
    isPlatformAdmin: boolean;
    isChroniclesTeam: boolean;
    isActive?: boolean;
    eventRoleSelections: Array<{
      eventId: string;
      role: EventRoleType;
      allowManualScoreEntry?: boolean;
    }>;
  }) {
    const caller = requireSandboxAdmin();
    const cleanEmail = params.email.trim().toLowerCase();
    if (!cleanEmail) throw new Error('Google email is required.');
    if (caller.email === cleanEmail && !params.isPlatformAdmin) {
      throw new Error('You cannot revoke your own Platform Administrator access while signed in.');
    }

    let prof = state.profiles.find((p) => p.email === cleanEmail);
    if (!prof) {
      prof = {
        id: `prof-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        auth_user_id: null,
        email: cleanEmail,
        full_name: params.fullName?.trim() || cleanEmail.split('@')[0],
        phone: null,
        college: null,
        department: null,
        is_platform_admin: params.isPlatformAdmin,
        is_chronicles_team: params.isChroniclesTeam,
        is_active: params.isActive ?? true,
        last_login_at: null,
        created_at: new Date().toISOString(),
      };
      state.profiles.push(prof);
    } else {
      if (params.fullName?.trim()) {
        prof.full_name = params.fullName.trim();
      }
      prof.is_platform_admin = params.isPlatformAdmin;
      prof.is_chronicles_team = params.isChroniclesTeam;
      if (typeof params.isActive === 'boolean') {
        prof.is_active = params.isActive;
      }
    }

    const desiredKeys = new Set(params.eventRoleSelections.map((s) => `${s.eventId}:${s.role}`));
    state.roles.forEach((r) => {
      if (r.profile_id === prof!.id) {
        r.is_active = desiredKeys.has(`${r.event_id}:${r.role}`);
      }
    });

    for (const sel of params.eventRoleSelections) {
      const exists = state.roles.find(
        (r) => r.profile_id === prof!.id && r.event_id === sel.eventId && r.role === sel.role,
      );
      if (!exists) {
        state.roles.push({
          id: `role-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          event_id: sel.eventId,
          profile_id: prof.id,
          role: sel.role,
          allow_manual_score_entry:
            sel.role === 'judge' ? Boolean(sel.allowManualScoreEntry) : false,
          is_active: true,
          events: state.events.find((e) => e.id === sel.eventId),
          profiles: prof,
        });
      } else {
        exists.is_active = true;
        exists.allow_manual_score_entry =
          sel.role === 'judge' ? Boolean(sel.allowManualScoreEntry) : false;
      }
    }
  },

  fetchMySubmissions(): ParticipantSubmissionView[] {
    const profile = getCurrentProfile();
    if (!profile) return [];
    return state.submissions
      .filter((s) => s.participant_id === profile.id)
      .map((s) => ({
        id: s.id,
        event_id: s.event_id,
        submission_round: s.submission_round,
        title: s.title,
        department: s.department,
        status: s.status,
        submission_version: s.submission_version,
        is_locked: s.is_locked,
        drive_file_id: s.drive_file_id,
        drive_url: s.drive_url,
        submitted_at: s.submitted_at,
        reopen_reason: s.reopen_reason,
        submission_files: [
          {
            id: `${s.id}-primary`,
            file_slot: 'primary' as const,
            file_slot_key: 'primary',
            slot_heading: null,
            original_filename: s.original_filename,
            file_size_bytes: s.file_size_bytes,
            drive_preview_url: s.drive_url,
            uploaded_at: s.submitted_at,
            is_current: true,
          },
          ...(s.extra_files ?? []).map((ef) => ({
            id: `${s.id}-${ef.slot_key}`,
            file_slot: 'extra' as const,
            file_slot_key: ef.slot_key,
            slot_heading: ef.heading,
            original_filename: ef.original_filename,
            file_size_bytes: ef.file_size_bytes,
            drive_preview_url: ef.drive_preview_url,
            uploaded_at: s.submitted_at,
            is_current: true,
          })),
        ],
      }));
  },

  submitFinalAbstract(params: {
    eventId: string;
    submissionRound: SubmissionRound;
    abstractTitle: string;
    department?: string | null;
    file: File;
    extraFile?: File | null;
    extraFiles?: ExtraFileUploadInput[];
  }): { submission: ParticipantSubmissionView } {
    const profile = getCurrentProfile()!;
    const ev = state.events.find((e) => e.id === params.eventId);
    const canonicalDepartment = params.department ? normalizeDepartment(params.department) : null;
    if (ev?.requires_department !== false && !canonicalDepartment) {
      throw new Error('Please select a canonical medical college / hospital department.');
    }
    const slots = resolveEventExtraUploadSlots(ev, params.submissionRound);
    const incomingExtra =
      params.extraFiles && params.extraFiles.length > 0
        ? params.extraFiles
        : params.extraFile
          ? [{ slotKey: slots[0]?.id ?? 'slot-1', file: params.extraFile }]
          : [];
    const bySlot = new Map(incomingExtra.map((entry) => [entry.slotKey, entry.file]));
    for (const slot of slots) {
      if (slot.required && !bySlot.has(slot.id)) {
        throw new Error(`"${slot.heading}" file upload is required for this event.`);
      }
    }
    const builtExtraFiles = slots
      .filter((slot) => bySlot.has(slot.id))
      .map((slot) => {
        const f = bySlot.get(slot.id)!;
        return {
          slot_key: slot.id,
          heading: slot.heading,
          drive_file_id: `1LocalDemoExtra_${slot.id}`,
          drive_folder_id: `1DemoLocalFolder_${slot.heading.replace(/\s+/g, '_')}`,
          drive_preview_url: 'about:blank',
          original_filename: f.name,
          file_size_bytes: f.size,
        };
      });
    const code = Math.random().toString(36).substring(2, 7).toUpperCase().padEnd(5, 'X');
    const id = `sub-${Date.now()}`;
    const existingIdx = state.submissions.findIndex(
      (s) =>
        s.event_id === params.eventId &&
        s.participant_id === profile.id &&
        s.submission_round === params.submissionRound,
    );

    const record: SandboxState['submissions'][number] = {
      id,
      event_id: params.eventId,
      participant_id: profile.id,
      submission_round: params.submissionRound,
      title: params.abstractTitle.trim(),
      department: canonicalDepartment,
      blind_code: existingIdx >= 0 ? state.submissions[existingIdx].blind_code : code,
      status: 'final',
      submission_version: existingIdx >= 0 ? state.submissions[existingIdx].submission_version + 1 : 1,
      is_locked: true,
      drive_file_id: '1LocalDemoUploadedDoc',
      drive_folder_id: '1DemoLocalUploadFolder',
      drive_url: 'about:blank',
      submitted_at: new Date().toISOString(),
      reopen_reason: null,
      original_filename: params.file.name,
      file_size_bytes: params.file.size,
      structured_status: 'ready',
      structured_content: [
        {
          type: 'paragraph',
          index: 0,
          text: `Local sandbox submission received for "${params.abstractTitle.trim()}" (${params.file.name}).`,
        },
      ],
      extra_files: builtExtraFiles,
    };

    if (existingIdx >= 0) {
      state.submissions[existingIdx] = record;
    } else {
      state.submissions.push(record);
    }

    return {
      submission: {
        id: record.id,
        event_id: record.event_id,
        submission_round: record.submission_round,
        title: record.title,
        department: record.department,
        status: record.status,
        submission_version: record.submission_version,
        is_locked: record.is_locked,
        drive_file_id: record.drive_file_id,
        drive_url: record.drive_url,
        submitted_at: record.submitted_at,
        reopen_reason: null,
      },
    };
  },

  submitDebateVideo(params: {
    eventId: string;
    submissionRound: SubmissionRound;
    abstractTitle: string;
    department?: string | null;
    driveUrl: string;
    extraFile?: File | null;
    extraFiles?: ExtraFileUploadInput[];
  }) {
    const lowerUrl = params.driveUrl.toLowerCase();
    if (lowerUrl.includes('private') || lowerUrl.includes('restricted')) {
      throw new Error(
        'Access verification failed (Simulated): File is private or does not have "Anyone with the link – Viewer" sharing enabled. (Note: live Drive API v3 permission check requires deployed Edge Functions + GOOGLE_DRIVE_API_KEY.)',
      );
    }
    const profile = getCurrentProfile()!;
    const ev = state.events.find((e) => e.id === params.eventId);
    const canonicalDepartment = params.department ? normalizeDepartment(params.department) : null;
    if (ev?.requires_department !== false && !canonicalDepartment) {
      throw new Error('Please select a canonical medical college / hospital department.');
    }
    const slots = resolveEventExtraUploadSlots(ev, params.submissionRound);
    const incomingExtra =
      params.extraFiles && params.extraFiles.length > 0
        ? params.extraFiles
        : params.extraFile
          ? [{ slotKey: slots[0]?.id ?? 'slot-1', file: params.extraFile }]
          : [];
    const bySlot = new Map(incomingExtra.map((entry) => [entry.slotKey, entry.file]));
    for (const slot of slots) {
      if (slot.required && !bySlot.has(slot.id)) {
        throw new Error(`"${slot.heading}" file upload is required for this event.`);
      }
    }
    const builtExtraFiles = slots
      .filter((slot) => bySlot.has(slot.id))
      .map((slot) => {
        const f = bySlot.get(slot.id)!;
        return {
          slot_key: slot.id,
          heading: slot.heading,
          drive_file_id: `1LocalDemoVideoExtra_${slot.id}`,
          drive_folder_id: `1DemoLocalFolder_${slot.heading.replace(/\s+/g, '_')}`,
          drive_preview_url: 'about:blank',
          original_filename: f.name,
          file_size_bytes: f.size,
        };
      });
    const code = Math.random().toString(36).substring(2, 7).toUpperCase().padEnd(5, 'X');
    const id = `sub-${Date.now()}`;
    const record: SandboxState['submissions'][number] = {
      id,
      event_id: params.eventId,
      participant_id: profile.id,
      submission_round: params.submissionRound,
      title: params.abstractTitle.trim(),
      department: canonicalDepartment,
      blind_code: code,
      status: 'final',
      submission_version: 1,
      is_locked: true,
      drive_file_id: '1DemoDebateVideo',
      drive_folder_id: '1DemoLocalVideoFolder',
      drive_url: params.driveUrl,
      submitted_at: new Date().toISOString(),
      reopen_reason: null,
      original_filename: 'debate_video_link',
      file_size_bytes: 0,
      structured_status: 'not_applicable',
      structured_content: null,
      extra_files: builtExtraFiles,
    };
    state.submissions.push(record);
    return { submission: record as unknown as ParticipantSubmissionView };
  },

  submitDirectVideoFile(params: {
    eventId: string;
    submissionRound: SubmissionRound;
    abstractTitle: string;
    department?: string | null;
    file: File;
    extraFiles?: ExtraFileUploadInput[];
    acknowledged?: boolean;
    onProgress?: (pct: number) => void;
  }): { submission: ParticipantSubmissionView } {
    const profile = getCurrentProfile()!;
    const ev = state.events.find((e) => e.id === params.eventId);
    const canonicalDepartment = params.department ? normalizeDepartment(params.department) : null;
    if (ev?.requires_department !== false && !canonicalDepartment) {
      throw new Error('Please select a canonical medical college / hospital department.');
    }
    const maxBytes =
      params.submissionRound === 'finals'
        ? (ev?.finals_video_max_file_size_bytes ?? 100 * 1024 * 1024)
        : (ev?.video_max_file_size_bytes ?? 100 * 1024 * 1024);
    if (params.file.size > maxBytes) {
      throw new Error(`Video exceeds the maximum allowed size (${Math.round(maxBytes / (1024 * 1024))} MB).`);
    }
    const slots = resolveEventExtraUploadSlots(ev, params.submissionRound);
    const bySlot = new Map((params.extraFiles ?? []).map((entry) => [entry.slotKey, entry.file]));
    for (const slot of slots) {
      if (slot.required && !bySlot.has(slot.id)) {
        throw new Error(`"${slot.heading}" file upload is required for this event.`);
      }
    }
    const builtExtraFiles = slots
      .filter((slot) => bySlot.has(slot.id))
      .map((slot) => {
        const f = bySlot.get(slot.id)!;
        return {
          slot_key: slot.id,
          heading: slot.heading,
          drive_file_id: `1LocalDemoVideoFileExtra_${slot.id}`,
          drive_folder_id: `1DemoLocalFolder_${slot.heading.replace(/\s+/g, '_')}`,
          drive_preview_url: 'about:blank',
          original_filename: f.name,
          file_size_bytes: f.size,
        };
      });
    params.onProgress?.(50);
    params.onProgress?.(100);
    const code = Math.random().toString(36).substring(2, 7).toUpperCase().padEnd(5, 'X');
    const id = `sub-${Date.now()}`;
    const record: SandboxState['submissions'][number] = {
      id,
      event_id: params.eventId,
      participant_id: profile.id,
      submission_round: params.submissionRound,
      title: params.abstractTitle.trim(),
      department: canonicalDepartment,
      blind_code: code,
      status: 'final',
      submission_version: 1,
      is_locked: true,
      drive_file_id: `1DemoVideoFile_${id}`,
      drive_folder_id: '1DemoLocalVideoFolder',
      drive_url: 'https://drive.google.com/file/d/1DemoVideoFile/view',
      submitted_at: new Date().toISOString(),
      reopen_reason: null,
      original_filename: params.file.name,
      file_size_bytes: params.file.size,
      structured_status: 'not_applicable',
      structured_content: null,
      extra_files: builtExtraFiles,
    };
    state.submissions.push(record);
    return {
      submission: {
        id: record.id,
        event_id: record.event_id,
        submission_round: record.submission_round,
        title: record.title,
        department: record.department,
        status: record.status,
        submission_version: record.submission_version,
        is_locked: record.is_locked,
        drive_file_id: record.drive_file_id,
        drive_url: record.drive_url,
        submitted_at: record.submitted_at,
        reopen_reason: null,
      },
    };
  },

  uploadLateExtraFiles(params: {
    submissionId: string;
    extraFiles: ExtraFileUploadInput[];
  }): { uploaded_count: number; uploaded_headings: string[] } {
    const profile = getCurrentProfile()!;
    const sub = state.submissions.find(
      (s) => s.id === params.submissionId && s.participant_id === profile.id,
    );
    if (!sub) {
      throw new Error('Submission not found');
    }
    const ev = state.events.find((e) => e.id === sub.event_id);
    if (!ev || ev.status !== 'active') {
      throw new Error('Event is not accepting additional uploads.');
    }
    const slots = resolveEventExtraUploadSlots(ev, sub.submission_round);
    const slotById = new Map(slots.map((s) => [s.id, s]));
    const existingKeys = new Set((sub.extra_files ?? []).map((ef) => ef.slot_key));

    const uploadedHeadings: string[] = [];
    const nextExtraFiles = [...(sub.extra_files ?? [])];

    for (const entry of params.extraFiles) {
      const slot = slotById.get(entry.slotKey);
      if (!slot) {
        throw new Error(`Unknown additional upload slot "${entry.slotKey}"`);
      }
      if (existingKeys.has(slot.id)) {
        throw new Error(`"${slot.heading}" has already been uploaded.`);
      }
      existingKeys.add(slot.id);
      nextExtraFiles.push({
        slot_key: slot.id,
        heading: slot.heading,
        drive_file_id: `1LocalDemoLateExtra_${slot.id}`,
        drive_folder_id: `1DemoLocalFolder_${slot.heading.replace(/\s+/g, '_')}`,
        drive_preview_url: 'about:blank',
        original_filename: entry.file.name,
        file_size_bytes: entry.file.size,
      });
      uploadedHeadings.push(slot.heading);
    }

    sub.extra_files = nextExtraFiles;
    return { uploaded_count: uploadedHeadings.length, uploaded_headings: uploadedHeadings };
  },

  reopenFinalSubmission(submissionId: string, reason: string) {
    requireSandboxAdmin();
    const sub = state.submissions.find((s) => s.id === submissionId);
    if (sub) {
      sub.status = 'administratively_reopened';
      sub.is_locked = false;
      sub.reopen_reason = reason;
    }
  },

  archiveSubmission(submissionId: string, reason?: string): { moved_files: number; warnings: string[] } {
    requireSandboxAdmin();
    const sub = state.submissions.find((s) => s.id === submissionId);
    if (!sub) throw new Error('Submission not found');
    if (sub.status === 'archived') {
      throw new Error('Submission is already removed from screening.');
    }

    const ev = state.events.find((e) => e.id === sub.event_id);
    const archiveFolderId = `1DemoArchiveFolder_${ev?.slug ?? sub.event_id}_${sub.submission_round}`;
    let movedFiles = 0;

    if (sub.drive_file_id) {
      sub.pre_archive_drive_folder_id =
        sub.pre_archive_drive_folder_id ??
        sub.drive_folder_id ??
        `1DemoDriveFolder_${ev?.slug ?? sub.event_id}_${sub.submission_round}`;
      sub.drive_folder_id = archiveFolderId;
      movedFiles += 1;
    }
    for (const ef of sub.extra_files ?? []) {
      if (ef.drive_file_id) {
        ef.pre_archive_drive_folder_id = ef.pre_archive_drive_folder_id ?? ef.drive_folder_id;
        ef.drive_folder_id = archiveFolderId;
        movedFiles += 1;
      }
    }

    sub.archived_previous_status = sub.status;
    sub.archive_reason = reason?.trim() || null;
    sub.status = 'archived';
    sub.is_locked = true;

    return { moved_files: movedFiles, warnings: [] };
  },

  reinstateSubmission(submissionId: string): {
    restored_status: string;
    moved_files: number;
    warnings: string[];
  } {
    requireSandboxAdmin();
    const sub = state.submissions.find((s) => s.id === submissionId);
    if (!sub) throw new Error('Submission not found');
    if (sub.status !== 'archived') {
      throw new Error('Only removed/archived submissions can be reinstated.');
    }

    const restoredStatus = sub.archived_previous_status ?? 'final';
    if (['final', 'under_evaluation', 'evaluation_completed'].includes(restoredStatus)) {
      const conflict = state.submissions.find(
        (other) =>
          other.id !== sub.id &&
          other.event_id === sub.event_id &&
          other.participant_id === sub.participant_id &&
          other.submission_round === sub.submission_round &&
          ['final', 'under_evaluation', 'evaluation_completed'].includes(other.status),
      );
      if (conflict) {
        throw new Error(
          `Cannot reinstate: delegate already has an active final submission (${conflict.blind_code}) in this round.`,
        );
      }
    }

    const ev = state.events.find((e) => e.id === sub.event_id);
    const defaultFolderId = `1DemoDriveFolder_${ev?.slug ?? sub.event_id}_${sub.submission_round}`;
    let movedFiles = 0;

    if (sub.drive_file_id) {
      sub.drive_folder_id = sub.pre_archive_drive_folder_id ?? defaultFolderId;
      sub.pre_archive_drive_folder_id = null;
      movedFiles += 1;
    }
    for (const ef of sub.extra_files ?? []) {
      if (ef.drive_file_id) {
        ef.drive_folder_id =
          ef.pre_archive_drive_folder_id ??
          `1DemoDriveFolder_${ev?.slug ?? sub.event_id}_${ef.slot_key}`;
        ef.pre_archive_drive_folder_id = null;
        movedFiles += 1;
      }
    }

    sub.status = restoredStatus;
    sub.is_locked = restoredStatus !== 'administratively_reopened';
    sub.archived_previous_status = null;
    sub.archive_reason = null;

    return { restored_status: restoredStatus, moved_files: movedFiles, warnings: [] };
  },

  fetchJudgeQueue(eventId: string, round: SubmissionRound): JudgeSubmissionItem[] {
    const profile = requireSandboxEventRole(eventId, 'judge');
    const ev = state.events.find((e) => e.id === eventId)!;
    const slotConfigById = new Map(
      resolveEventExtraUploadSlots(ev).map((slot) => [slot.id, slot]),
    );
    return state.submissions
      .filter(
        (s) =>
          s.event_id === eventId &&
          s.submission_round === round &&
          ['final', 'under_evaluation', 'evaluation_completed'].includes(s.status),
      )
      .map((s) => {
        const myEval = state.evaluations.find(
          (e) => e.submission_id === s.id && e.judge_profile_id === profile.id && e.is_active,
        );
        const visibleExtras = (s.extra_files ?? [])
          .filter((ef) => {
            const cfg = slotConfigById.get(ef.slot_key);
            return cfg ? cfg.judges_can_view : true;
          })
          .map((ef) => ({
            slot_key: ef.slot_key,
            heading: ef.heading,
            drive_file_id: ef.drive_file_id,
            drive_preview_url: ef.drive_preview_url,
            original_filename: ef.original_filename,
          }));
        return {
          submission_id: s.id,
          event_id: s.event_id,
          submission_round: s.submission_round,
          blind_code: s.blind_code,
          title: s.title,
          department: ev.requires_department !== false ? s.department : null,
          status: s.status,
          submission_type: round === 'finals' ? ev.finals_submission_type : ev.submission_type,
          preview_mode: ev.preview_mode,
          drive_file_id: s.drive_file_id,
          drive_preview_url: s.drive_url,
          drive_url: s.drive_url,
          submitted_at: s.submitted_at,
          structured_content: s.structured_content,
          extracted_media: null,
          structured_status: s.structured_status,
          extra_file_heading: visibleExtras[0]?.heading ?? null,
          extra_drive_file_id: visibleExtras[0]?.drive_file_id ?? null,
          extra_drive_preview_url: visibleExtras[0]?.drive_preview_url ?? null,
          extra_original_filename: visibleExtras[0]?.original_filename ?? null,
          extra_files: visibleExtras,
          my_evaluation_id: myEval?.id ?? null,
          my_total_weighted_score: myEval?.total_weighted_score ?? null,
          my_overall_comment: myEval?.overall_comment ?? null,
          my_evaluated_at: myEval?.submitted_at ?? null,
          my_scores: myEval?.scores ?? [],
        };
      });
  },

  fetchTeamHeadQueue(
    eventId: string,
    round: SubmissionRound,
    options?: { includeArchived?: boolean; includeScoreHistory?: boolean },
  ): TeamHeadSubmissionItem[] {
    const caller = requireSandboxEventRole(eventId, 'team_head');
    const includeArchived = Boolean(options?.includeArchived && caller.is_platform_admin);
    const includeScoreHistory = Boolean(options?.includeScoreHistory);
    const ev = state.events.find((e) => e.id === eventId)!;
    return state.submissions
      .filter(
        (s) =>
          s.event_id === eventId &&
          s.submission_round === round &&
          (includeArchived || s.status !== 'archived'),
      )
      .map((s) => {
        const p = state.profiles.find((pr) => pr.id === s.participant_id)!;
        const reg = state.registrations.find(
          (r) => r.event_id === s.event_id && r.profile_id === s.participant_id,
        );
        const evals = state.evaluations
          .filter((e) => e.submission_id === s.id && (includeScoreHistory || e.is_active))
          .sort(
            (a, b) =>
              Number(b.is_active) - Number(a.is_active) ||
              b.version_number - a.version_number,
          )
          .map((e) => {
            const jp = state.profiles.find((pr) => pr.id === e.judge_profile_id)!;
            return {
              evaluation_id: e.id,
              judge_profile_id: e.judge_profile_id,
              judge_name: jp?.full_name ?? 'Judge',
              judge_email: jp?.email ?? '',
              version_number: e.version_number,
              is_active: e.is_active,
              is_manual_override: Boolean(e.is_manual_override),
              total_weighted_score: e.total_weighted_score,
              overall_comment: e.overall_comment,
              submitted_at: e.submitted_at,
              scores: e.scores,
            };
          });
        const allExtras = (s.extra_files ?? []).map((ef) => ({
          slot_key: ef.slot_key,
          heading: ef.heading,
          drive_file_id: ef.drive_file_id,
          drive_folder_id: ef.drive_folder_id,
          drive_preview_url: ef.drive_preview_url,
          original_filename: ef.original_filename,
        }));
        return {
          submission_id: s.id,
          event_id: s.event_id,
          submission_round: s.submission_round,
          participant_id: p.id,
          participant_name: p.full_name,
          participant_email: p.email,
          phone: p.phone,
          college: p.college,
          department:
            ev.requires_department !== false
              ? (s.department ?? normalizeDepartment(p.department) ?? p.department)
              : null,
          team_id: reg?.team_id ?? null,
          team_name: reg?.team_name ?? null,
          team_role: reg?.team_role ?? null,
          team_members: reg?.team_members ?? null,
          blind_code: s.blind_code,
          title: s.title,
          status: s.status,
          is_locked: s.is_locked,
          is_finalist: Boolean(reg?.is_finalist),
          submission_version: s.submission_version,
          reopen_reason: s.reopen_reason,
          archived_previous_status: s.archived_previous_status ?? null,
          archive_reason: s.archive_reason ?? null,
          drive_folder_id: s.drive_folder_id ?? null,
          extra_drive_folder_id: allExtras[0]?.drive_folder_id ?? null,
          submission_type: round === 'finals' ? ev.finals_submission_type : ev.submission_type,
          preview_mode: ev.preview_mode,
          drive_file_id: s.drive_file_id,
          drive_preview_url: s.drive_url,
          drive_url: s.drive_url,
          submitted_at: s.submitted_at,
          structured_content: s.structured_content,
          extracted_media: null,
          structured_status: s.structured_status,
          extra_file_heading: allExtras[0]?.heading ?? null,
          extra_drive_file_id: allExtras[0]?.drive_file_id ?? null,
          extra_drive_preview_url: allExtras[0]?.drive_preview_url ?? null,
          extra_original_filename: allExtras[0]?.original_filename ?? null,
          extra_files: allExtras,
          evaluations: evals,
        };
      });
  },

  submitJudgeEvaluation(params: {
    submissionId: string;
    drafts: Record<string, CriterionDraftValue>;
    overallComment?: string;
    isReevaluation: boolean;
    manualOverride?: boolean;
  }) {
    const profile = getCurrentProfile()!;
    const sub = state.submissions.find((s) => s.id === params.submissionId)!;
    const manualOverride = Boolean(params.manualOverride);
    if (manualOverride && !profile.is_platform_admin) {
      const hasOverrideRole = state.roles.some(
        (r) =>
          r.event_id === sub.event_id &&
          r.profile_id === profile.id &&
          r.role === 'judge' &&
          r.is_active &&
          Boolean(r.allow_manual_score_entry),
      );
      if (!hasOverrideRole) {
        throw new Error(
          'Forbidden: Manual score entry override is not enabled for this judge account',
        );
      }
    }
    const rubric = this.fetchActiveRubric(sub.event_id, sub.submission_round)!;
    const validationErr = validateRubricDraft(rubric.judging_criteria ?? [], params.drafts, {
      manualOverride,
    });
    if (validationErr) throw new Error(validationErr);
    const total = computeWeightedTotal(rubric.judging_criteria ?? [], params.drafts, {
      manualOverride,
    });

    const prev = state.evaluations.find(
      (e) => e.submission_id === sub.id && e.judge_profile_id === profile.id && e.is_active,
    );
    let version = 1;
    if (prev) {
      prev.is_active = false;
      version = prev.version_number + 1;
    }

    const newEval = {
      id: `eval-${Date.now()}`,
      submission_id: sub.id,
      judge_profile_id: profile.id,
      rubric_version_id: rubric.id,
      version_number: version,
      is_active: true,
      is_manual_override: manualOverride,
      total_weighted_score: total,
      overall_comment: params.overallComment?.trim() || null,
      submitted_at: new Date().toISOString(),
      scores: Object.entries(params.drafts).map(([criterion_id, val]) => ({
        criterion_id,
        score_numeric: val.score_numeric ?? null,
        score_label: val.score_label ?? null,
        comment: val.comment?.trim() || null,
      })),
    };
    state.evaluations.push(newEval);
    return {
      evaluation_id: newEval.id,
      version_number: version,
      total_weighted_score: total,
    };
  },

  fetchJudgeScores(
    eventId: string,
    round: SubmissionRound,
    options?: { includeScoreHistory?: boolean },
  ): JudgeScoreRow[] {
    const profile = requireSandboxEventRole(eventId, 'judge');
    const ev = state.events.find((e) => e.id === eventId);
    const includeScoreHistory = Boolean(options?.includeScoreHistory);
    return state.evaluations
      .filter((e) => {
        const sub = state.submissions.find((s) => s.id === e.submission_id);
        return (
          (includeScoreHistory || e.is_active) &&
          sub?.event_id === eventId &&
          sub?.submission_round === round &&
          ['final', 'under_evaluation', 'evaluation_completed'].includes(sub.status) &&
          e.judge_profile_id === profile.id
        );
      })
      .sort(
        (a, b) =>
          Number(b.is_active) - Number(a.is_active) || b.version_number - a.version_number,
      )
      .map((e) => {
        const sub = state.submissions.find((s) => s.id === e.submission_id)!;
        return {
          evaluation_id: e.id,
          submission_id: sub.id,
          blind_code: sub.blind_code,
          title: sub.title,
          department: ev?.requires_department !== false ? sub.department : null,
          is_own_evaluation: true,
          judge_label: 'You',
          version_number: e.version_number,
          is_active: e.is_active,
          total_weighted_score: e.total_weighted_score,
          submitted_at: e.submitted_at,
          scores: e.scores,
        };
      });
  },

  fetchRankingJudgeStats(eventId: string, round: SubmissionRound): RankingJudgeStat[] {
    requireSandboxEventRole(eventId, 'team_head');
    const subs = state.submissions.filter(
      (s) =>
        s.event_id === eventId &&
        s.submission_round === round &&
        ['final', 'under_evaluation', 'evaluation_completed'].includes(s.status),
    );
    const totalSubmissions = subs.length;
    const subIds = new Set(subs.map((s) => s.id));

    const judgeIds = new Set<string>();
    state.roles
      .filter((r) => r.event_id === eventId && r.role === 'judge' && r.is_active)
      .forEach((r) => judgeIds.add(r.profile_id));
    state.evaluations
      .filter((e) => e.is_active && subIds.has(e.submission_id))
      .forEach((e) => judgeIds.add(e.judge_profile_id));

    const stats: RankingJudgeStat[] = Array.from(judgeIds).map((jpId) => {
      const p = state.profiles.find((pr) => pr.id === jpId);
      const evals = state.evaluations.filter(
        (e) => e.is_active && e.judge_profile_id === jpId && subIds.has(e.submission_id),
      );
      const evaluatedCount = new Set(evals.map((e) => e.submission_id)).size;
      const scores = evals.map((e) => Number(e.total_weighted_score));
      const isExcluded = state.rankingExclusions.some(
        (ex) =>
          ex.event_id === eventId &&
          ex.submission_round === round &&
          ex.judge_profile_id === jpId,
      );
      return {
        judge_profile_id: jpId,
        judge_name: p?.full_name ?? 'Judge',
        judge_email: p?.email ?? '',
        evaluated_count: evaluatedCount,
        total_submissions: totalSubmissions,
        completion_pct:
          totalSubmissions > 0
            ? Number(((evaluatedCount / totalSubmissions) * 100).toFixed(1))
            : 0,
        avg_score_given:
          scores.length > 0
            ? Number((scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(2))
            : null,
        min_score_given: scores.length > 0 ? Math.min(...scores) : null,
        max_score_given: scores.length > 0 ? Math.max(...scores) : null,
        is_complete: totalSubmissions > 0 && evaluatedCount >= totalSubmissions,
        is_excluded: isExcluded,
      };
    });

    return stats.sort(
      (a, b) =>
        Number(a.is_excluded) - Number(b.is_excluded) ||
        b.evaluated_count - a.evaluated_count ||
        a.judge_name.localeCompare(b.judge_name),
    );
  },

  setRankingJudgeExclusion(params: {
    eventId: string;
    round: SubmissionRound;
    judgeProfileId: string;
    excluded: boolean;
  }) {
    requireSandboxAdmin();
    state.rankingExclusions = state.rankingExclusions.filter(
      (ex) =>
        !(
          ex.event_id === params.eventId &&
          ex.submission_round === params.round &&
          ex.judge_profile_id === params.judgeProfileId
        ),
    );
    if (params.excluded) {
      state.rankingExclusions.push({
        event_id: params.eventId,
        submission_round: params.round,
        judge_profile_id: params.judgeProfileId,
      });
    }
  },

  bulkExcludeIncompleteJudges(params: {
    eventId: string;
    round: SubmissionRound;
    excludeIncomplete: boolean;
  }): number {
    requireSandboxAdmin();
    if (!params.excludeIncomplete) {
      const before = state.rankingExclusions.filter(
        (ex) => ex.event_id === params.eventId && ex.submission_round === params.round,
      ).length;
      state.rankingExclusions = state.rankingExclusions.filter(
        (ex) => !(ex.event_id === params.eventId && ex.submission_round === params.round),
      );
      return before;
    }

    const stats = this.fetchRankingJudgeStats(params.eventId, params.round);
    let added = 0;
    for (const st of stats) {
      if (!st.is_complete && !st.is_excluded) {
        this.setRankingJudgeExclusion({
          eventId: params.eventId,
          round: params.round,
          judgeProfileId: st.judge_profile_id,
          excluded: true,
        });
        added++;
      }
    }
    return added;
  },

  fetchEventRankings(
    eventId: string,
    round: SubmissionRound,
    includePartialJudges = false,
  ): RankingRow[] {
    requireSandboxEventRole(eventId, 'team_head');
    const excludedIds = new Set(
      state.rankingExclusions
        .filter((ex) => ex.event_id === eventId && ex.submission_round === round)
        .map((ex) => ex.judge_profile_id),
    );
    const subs = state.submissions.filter(
      (s) =>
        s.event_id === eventId &&
        s.submission_round === round &&
        ['final', 'under_evaluation', 'evaluation_completed'].includes(s.status),
    );
    const subIds = new Set(subs.map((s) => s.id));
    const eligibleJudgeIds = new Set<string>();
    if (subs.length > 0) {
      const evaluatedSubsByJudge = new Map<string, Set<string>>();
      for (const e of state.evaluations) {
        if (!e.is_active || !subIds.has(e.submission_id) || excludedIds.has(e.judge_profile_id)) {
          continue;
        }
        const set = evaluatedSubsByJudge.get(e.judge_profile_id) ?? new Set<string>();
        set.add(e.submission_id);
        evaluatedSubsByJudge.set(e.judge_profile_id, set);
      }
      for (const [jpId, evaluatedSet] of evaluatedSubsByJudge.entries()) {
        if (includePartialJudges || evaluatedSet.size >= subs.length) {
          eligibleJudgeIds.add(jpId);
        }
      }
    }

    const base = subs.map((s) => {
      const p = state.profiles.find((pr) => pr.id === s.participant_id)!;
      const reg = state.registrations.find(
        (r) => r.event_id === s.event_id && r.profile_id === s.participant_id,
      );
      const evals = state.evaluations.filter(
        (e) =>
          e.submission_id === s.id &&
          e.is_active &&
          eligibleJudgeIds.has(e.judge_profile_id),
      );
      const scores = evals.map((e) => e.total_weighted_score);
      const avg =
        scores.length > 0
          ? Number((scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(2))
          : null;
      return { s, p, reg, evals, scores, avg };
    });

    base.sort((a, b) => {
      if (a.avg === null && b.avg === null) return a.s.submitted_at.localeCompare(b.s.submitted_at);
      if (a.avg === null) return 1;
      if (b.avg === null) return -1;
      if (b.avg !== a.avg) return b.avg - a.avg;
      return a.s.submitted_at.localeCompare(b.s.submitted_at);
    });

    let rank = 0;
    let prev: number | null | undefined = undefined;
    const withRanks = base.map((item, idx) => {
      if (item.avg !== prev || idx === 0) {
        rank = idx + 1;
        prev = item.avg;
      }
      return { ...item, rank };
    });

    return withRanks.map((item) => {
      const ev = state.events.find((e) => e.id === item.s.event_id);
      return {
        rank_position: item.rank,
        is_tied:
          item.avg !== null && withRanks.filter((x) => x.rank === item.rank).length > 1,
        submission_id: item.s.id,
        registration_id: item.reg?.id ?? null,
        participant_id: item.p.id,
        participant_name: item.p.full_name,
        participant_email: item.p.email,
        college: item.p.college,
        department:
          ev?.requires_department !== false
            ? (item.s.department ?? normalizeDepartment(item.p.department) ?? item.p.department)
            : null,
        team_id: item.reg?.team_id ?? null,
        team_name: item.reg?.team_name ?? null,
        team_members: item.reg?.team_members ?? null,
        blind_code: item.s.blind_code,
        title: item.s.title,
        submission_status: item.s.status,
        submitted_at: item.s.submitted_at,
        evaluations_count: item.evals.length,
        avg_weighted_score: item.avg,
        total_score_sum: item.scores.reduce((a, b) => a + b, 0),
        min_score: item.scores.length > 0 ? Math.min(...item.scores) : null,
        max_score: item.scores.length > 0 ? Math.max(...item.scores) : null,
        is_finalist: Boolean(item.reg?.is_finalist),
        finalist_published: Boolean(item.reg?.finalist_published),
        finalist_published_at: item.reg?.finalist_published_at ?? null,
        finalist_selection_method: item.reg?.finalist_selection_method ?? null,
        finalist_selected_at: item.reg?.finalist_selected_at ?? null,
        criterion_averages: [],
      };
    });
  },

  fetchChroniclesSubmissions(
    eventId: string,
    round: SubmissionRound = 'prelims',
  ): ChroniclesSubmissionItem[] {
    requireSandboxChroniclesOrAdmin();
    const ev = state.events.find((e) => e.id === eventId);
    if (!ev || !ev.expose_in_chronicles) return [];
    const configuredRound: SubmissionRound =
      ev.round_mode === 'prelims_and_finals' ? (ev.chronicles_round ?? 'prelims') : 'prelims';
    if (round !== configuredRound) return [];
    return state.submissions
      .filter((s) => {
        if (
          s.event_id !== eventId ||
          s.submission_round !== round ||
          !['final', 'under_evaluation', 'evaluation_completed'].includes(s.status)
        ) {
          return false;
        }
        const reg = state.registrations.find(
          (r) =>
            r.event_id === s.event_id &&
            r.profile_id === s.participant_id &&
            r.status === 'active',
        );
        return Boolean(reg?.is_finalist);
      })
      .map((s) => {
        const p = state.profiles.find((pr) => pr.id === s.participant_id)!;
        const reg = state.registrations.find(
          (r) => r.event_id === s.event_id && r.profile_id === s.participant_id,
        );
        return {
          submission_id: s.id,
          event_id: s.event_id,
          event_name: ev.name,
          submission_round: s.submission_round,
          participant_name: p?.full_name ?? 'Unknown',
          participant_email: p?.email ?? '',
          college: p?.college ?? null,
          department:
            ev.requires_department !== false
              ? (s.department ?? normalizeDepartment(p?.department) ?? p?.department ?? null)
              : null,
          team_id: reg?.team_id ?? null,
          team_name: reg?.team_name ?? null,
          team_members: reg?.team_members ?? null,
          blind_code: s.blind_code,
          title: s.title,
          submitted_at: s.submitted_at,
          drive_file_id: s.drive_file_id,
          drive_preview_url: s.drive_url,
          structured_content: s.structured_content,
          extracted_media: null,
          structured_status: s.structured_status,
          structured_error: null,
          extraction_version: s.extraction_version ?? 2,
          chronicles_display_mode: ev.chronicles_display_mode ?? 'structured_text',
          chronicles_round: configuredRound,
          original_filename: s.original_filename,
        };
      });
  },

  extractChroniclesForSubmission(submissionId: string, force = false) {
    const s = state.submissions.find((x) => x.id === submissionId);
    if (s) {
      s.structured_status = 'ready';
      s.extraction_version = 2;
      if (force || !s.structured_content) {
        s.structured_content = [
          {
            type: 'paragraph',
            index: 0,
            text: `Extracted clean plain text for "${s.title}" (${s.original_filename}).`,
          },
        ];
      }
    }
  },

  extractChroniclesForEvent(eventId: string, force = false) {
    const targets = state.submissions.filter(
      (s) =>
        s.event_id === eventId &&
        (force || s.structured_status !== 'ready' || !s.structured_content),
    );
    for (const s of targets) {
      this.extractChroniclesForSubmission(s.id, force);
    }
    return {
      processedCount: targets.length,
      extractedCount: targets.length,
      failedCount: 0,
      remainingCount: 0,
    };
  },

  adminEditEvaluation(params: {
    evaluationId: string;
    drafts: Record<string, CriterionDraftValue>;
    overallComment: string;
    reason: string;
  }) {
    requireSandboxAdmin();
    const prev = state.evaluations.find((e) => e.id === params.evaluationId);
    if (!prev) throw new Error('Evaluation not found');
    const sub = state.submissions.find((s) => s.id === prev.submission_id)!;
    const rubric = this.fetchActiveRubric(sub.event_id, sub.submission_round)!;
    const manualOverride = Boolean(prev.is_manual_override);
    const total = computeWeightedTotal(rubric.judging_criteria ?? [], params.drafts, {
      manualOverride,
    });
    prev.is_active = false;
    const newVersion = prev.version_number + 1;
    const newEval = {
      id: `eval-${Date.now()}`,
      submission_id: prev.submission_id,
      judge_profile_id: prev.judge_profile_id,
      rubric_version_id: prev.rubric_version_id,
      version_number: newVersion,
      is_active: true,
      is_manual_override: manualOverride,
      total_weighted_score: total,
      overall_comment: params.overallComment.trim() || null,
      submitted_at: new Date().toISOString(),
      scores: Object.entries(params.drafts).map(([criterion_id, val]) => ({
        criterion_id,
        score_numeric: val.score_numeric ?? null,
        score_label: val.score_label ?? null,
        comment: val.comment?.trim() || null,
      })),
    };
    state.evaluations.push(newEval);
    return {
      evaluation_id: newEval.id,
      version_number: newVersion,
      total_weighted_score: total,
    };
  },

  publishShortlistNotifications(eventId: string) {
    requireSandboxAdmin();
    const publishedProfileIds = new Set<string>();
    state.registrations.forEach((r) => {
      if (r.event_id === eventId && r.status === 'active' && r.is_finalist) {
        r.finalist_published = true;
        r.finalist_published_at = new Date().toISOString();
        publishedProfileIds.add(r.profile_id);
      }
    });
    // Publish evaluation_completed status ONLY for shortlisted finalists
    state.submissions.forEach((s) => {
      if (
        s.event_id === eventId &&
        s.submission_round === 'prelims' &&
        publishedProfileIds.has(s.participant_id) &&
        (s.status === 'final' || s.status === 'under_evaluation')
      ) {
        s.status = 'evaluation_completed';
      }
    });
    return { publishedCount: publishedProfileIds.size };
  },

  revokeIndividualFinalist(eventId: string, participantId: string) {
    requireSandboxAdmin();
    const reg = state.registrations.find(
      (r) => r.event_id === eventId && r.profile_id === participantId,
    );
    if (reg) {
      reg.is_finalist = false;
      reg.finalist_published = false;
      reg.finalist_published_at = null;
      reg.finalist_selected_at = null;
      reg.finalist_selection_method = null;
    }
    state.submissions.forEach((s) => {
      if (
        s.event_id === eventId &&
        s.submission_round === 'prelims' &&
        s.participant_id === participantId &&
        s.status === 'evaluation_completed'
      ) {
        s.status = 'final';
      }
    });
  },

  revokeAllPublishedFinalists(eventId: string) {
    requireSandboxAdmin();
    const revokedIds = new Set<string>();
    state.registrations.forEach((r) => {
      if (r.event_id === eventId && r.finalist_published) {
        r.finalist_published = false;
        r.finalist_published_at = null;
        revokedIds.add(r.profile_id);
      }
    });
    state.submissions.forEach((s) => {
      if (
        s.event_id === eventId &&
        s.submission_round === 'prelims' &&
        revokedIds.has(s.participant_id) &&
        s.status === 'evaluation_completed'
      ) {
        s.status = 'final';
      }
    });
    return { revokedCount: revokedIds.size };
  },

  updateFinalistsBatchRange(params: {
    eventId: string;
    mode: 'add_range' | 'replace_with_range';
    rankFrom: number;
    rankTo: number;
    includeTies: boolean;
    includePartialJudges?: boolean;
  }) {
    requireSandboxAdmin();
    const rankings = this.fetchEventRankings(
      params.eventId,
      'prelims',
      Boolean(params.includePartialJudges),
    );
    const matchedIds = rankings
      .filter((r, idx) => {
        if (r.avg_weighted_score === null) return false;
        return params.includeTies
          ? r.rank_position >= params.rankFrom && r.rank_position <= params.rankTo
          : idx + 1 >= params.rankFrom && idx + 1 <= params.rankTo;
      })
      .map((r) => r.participant_id);

    if (params.mode === 'replace_with_range') {
      state.registrations.forEach((r) => {
        if (r.event_id === params.eventId) {
          r.is_finalist = false;
          r.finalist_published = false;
          r.finalist_published_at = null;
          r.finalist_selection_method = null;
        }
      });
      state.submissions.forEach((s) => {
        if (
          s.event_id === params.eventId &&
          s.submission_round === 'prelims' &&
          s.status === 'evaluation_completed'
        ) {
          s.status = 'final';
        }
      });
    }

    state.registrations.forEach((r) => {
      if (r.event_id === params.eventId && matchedIds.includes(r.profile_id)) {
        r.is_finalist = true;
        r.finalist_selection_method = 'group_range';
        r.finalist_selected_at = new Date().toISOString();
      }
    });

    return { selectedCount: matchedIds.length, selectedParticipantIds: matchedIds };
  },

  toggleIndividualFinalist(params: {
    eventId: string;
    participantId: string;
    isFinalist: boolean;
  }) {
    requireSandboxAdmin();
    const reg = state.registrations.find(
      (r) => r.event_id === params.eventId && r.profile_id === params.participantId,
    );
    if (reg) {
      reg.is_finalist = params.isFinalist;
      if (!params.isFinalist) {
        reg.finalist_published = false;
        reg.finalist_published_at = null;
        state.submissions.forEach((s) => {
          if (
            s.event_id === params.eventId &&
            s.submission_round === 'prelims' &&
            s.participant_id === params.participantId &&
            s.status === 'evaluation_completed'
          ) {
            s.status = 'final';
          }
        });
      }
      reg.finalist_selection_method = params.isFinalist ? 'individual' : null;
      reg.finalist_selected_at = params.isFinalist ? new Date().toISOString() : null;
    }
  },

  fetchEventAnalytics(eventId?: string, round: SubmissionRound = 'prelims'): EventAnalytics {
    const regs = state.registrations.filter(
      (r) => r.status === 'active' && (!eventId || r.event_id === eventId),
    );
    const subs = state.submissions.filter(
      (s) =>
        s.submission_round === round &&
        ['final', 'under_evaluation', 'evaluation_completed'].includes(s.status) &&
        (!eventId || s.event_id === eventId),
    );
    const completedEvals = subs.filter((s) =>
      state.evaluations.some((e) => e.submission_id === s.id && e.is_active),
    ).length;
    const activeEvals = state.evaluations.filter((e) =>
      subs.some((s) => s.id === e.submission_id && e.is_active),
    );
    const avg =
      activeEvals.length > 0
        ? Number(
            (
              activeEvals.reduce((a, e) => a + e.total_weighted_score, 0) / activeEvals.length
            ).toFixed(2),
          )
        : 0;

    return {
      total_registered: regs.length,
      total_submissions: subs.length,
      pending_submissions: Math.max(regs.length - subs.length, 0),
      completed_submissions: subs.length,
      pending_evaluations: Math.max(subs.length - completedEvals, 0),
      completed_evaluations: completedEvals,
      evaluation_completion_pct:
        subs.length > 0 ? Number(((completedEvals / subs.length) * 100).toFixed(1)) : 0,
      average_score: avg,
      score_distribution: [
        { range: '20–29', count: activeEvals.filter((e) => e.total_weighted_score < 30).length },
        {
          range: '30–39',
          count: activeEvals.filter(
            (e) => e.total_weighted_score >= 30 && e.total_weighted_score < 40,
          ).length,
        },
        { range: '40+', count: activeEvals.filter((e) => e.total_weighted_score >= 40).length },
      ],
      judge_progress: [
        {
          judge_id: 'prof-judge',
          judge_name: 'Dr. Reviewer Judge',
          judge_email: 'judge@kriti2027.local',
          completed_count: activeEvals.length,
          total_submissions: subs.length,
        },
      ],
    };
  },

  runParticipantImport(params: {
    mode: 'append_update' | 'synchronise';
    syncEventIds?: string[];
    rows: ParsedDelegateRow[];
  }): ImportParticipantsResponse {
    requireSandboxAdmin();
    let activated = 0;
    let removed = 0;
    const touchedEventIds = new Set<string>(params.syncEventIds ?? []);
    const desiredPairs = new Set<string>();

    for (const row of params.rows) {
      const cleanEmail = row.email.trim().toLowerCase();
      let prof = state.profiles.find((p) => p.email === cleanEmail);
      if (!prof) {
        prof = {
          id: `prof-${Date.now()}-${Math.random()}`,
          auth_user_id: null,
          email: cleanEmail,
          full_name: row.fullName,
          phone: row.phone ?? null,
          college: row.college ?? null,
          department: row.department ?? null,
          is_platform_admin: false,
          is_chronicles_team: false,
          is_active: true,
          last_login_at: null,
          created_at: new Date().toISOString(),
        };
        state.profiles.push(prof);
      } else {
        prof.full_name = row.fullName;
        if (row.phone !== undefined) prof.phone = row.phone || null;
        if (row.college !== undefined) prof.college = row.college || null;
        if (row.department !== undefined) prof.department = row.department || null;
        prof.is_active = true;
      }
      for (const evId of row.matchedEventIds) {
        touchedEventIds.add(evId);
        desiredPairs.add(`${evId}:${prof.id}`);
        const exists = state.registrations.find(
          (r) => r.event_id === evId && r.profile_id === prof!.id,
        );
        if (!exists) {
          state.registrations.push({
            id: `reg-${Date.now()}-${Math.random()}`,
            event_id: evId,
            profile_id: prof.id,
            registration_source: 'import',
            status: 'active',
            is_finalist: false,
            finalist_published: false,
            finalist_selected_at: null,
            finalist_selection_method: null,
            finalist_note: null,
            team_id: row.teamId ?? null,
            team_name: row.teamName ?? null,
            team_role: row.teamRole ?? null,
            team_members: row.teamMembers
              ? row.teamMembers.map((m) => ({
                  full_name: m.full_name,
                  email: m.email,
                  college: m.college ?? null,
                  department: m.department ?? null,
                  role: m.role ?? null,
                }))
              : row.teamName
                ? [{ full_name: row.fullName, email: cleanEmail, role: row.teamRole ?? null }]
                : null,
            events: state.events.find((e) => e.id === evId),
          });
        } else {
          exists.status = 'active';
          if (row.teamId !== undefined) exists.team_id = row.teamId || null;
          if (row.teamName !== undefined) exists.team_name = row.teamName || null;
          if (row.teamRole !== undefined) exists.team_role = row.teamRole || null;
          if (row.teamMembers !== undefined) {
            exists.team_members = row.teamMembers.map((m) => ({
              full_name: m.full_name,
              email: m.email,
              college: m.college ?? null,
              department: m.department ?? null,
              role: m.role ?? null,
            }));
          }
        }
        activated++;
      }
    }

    if (params.mode === 'synchronise' && touchedEventIds.size > 0) {
      state.registrations.forEach((reg) => {
        if (
          touchedEventIds.has(reg.event_id) &&
          reg.status === 'active' &&
          !desiredPairs.has(`${reg.event_id}:${reg.profile_id}`)
        ) {
          reg.status = 'removed';
          removed++;
        }
      });
    }

    return {
      success: true,
      mode: params.mode,
      profilesUpserted: params.rows.length,
      registrationsActivated: activated,
      registrationsRemoved: removed,
      invalidRows: [],
    };
  },

  fetchRegistrationsWithProfiles(eventId?: string) {
    return state.registrations
      .filter((r) => r.status === 'active' && (!eventId || r.event_id === eventId))
      .map((r) => ({
        ...r,
        events: state.events.find((e) => e.id === r.event_id),
        profiles: state.profiles.find((p) => p.id === r.profile_id),
      }));
  },

  updateDelegateDetails(params: {
    profileId: string;
    fullName: string;
    email: string;
    phone?: string | null;
    college?: string | null;
    department?: string | null;
    registrations: Array<{
      eventId: string;
      active: boolean;
      teamName?: string | null;
      teamRole?: string | null;
    }>;
  }): void {
    requireSandboxAdmin();
    const prof = state.profiles.find((p) => p.id === params.profileId);
    if (!prof) throw new Error('Delegate profile not found.');

    const cleanEmail = params.email.trim().toLowerCase();
    const duplicate = state.profiles.find(
      (p) => p.id !== params.profileId && p.email.toLowerCase() === cleanEmail,
    );
    if (duplicate) {
      throw new Error(`Another profile already uses "${cleanEmail}".`);
    }

    prof.full_name = params.fullName.trim();
    prof.email = cleanEmail;
    prof.phone = params.phone?.trim() || null;
    prof.college = params.college?.trim() || null;
    prof.department = params.department?.trim() || null;

    for (const patch of params.registrations) {
      const existing = state.registrations.find(
        (r) => r.profile_id === params.profileId && r.event_id === patch.eventId,
      );
      if (patch.active) {
        if (existing) {
          existing.status = 'active';
          existing.team_name = patch.teamName?.trim() || null;
          existing.team_role = patch.teamRole?.trim() || null;
        } else {
          state.registrations.push({
            id: `reg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            event_id: patch.eventId,
            profile_id: params.profileId,
            registration_source: 'manual',
            status: 'active',
            is_finalist: false,
            finalist_published: false,
            finalist_published_at: null,
            finalist_selected_at: null,
            finalist_selection_method: null,
            finalist_note: null,
            team_id: null,
            team_name: patch.teamName?.trim() || null,
            team_role: patch.teamRole?.trim() || null,
            team_members: null,
            events: state.events.find((e) => e.id === patch.eventId),
          });
        }
      } else if (existing && existing.status === 'active') {
        existing.status = 'removed';
      }
    }
  },

  getStorageOverview(): StorageOverviewResponse {
    const secretReadiness: StorageOverviewResponse['secretReadiness'] = {};
    for (const n of state.storageOverview.nodes) {
      const validFolder =
        Boolean(n.bucket_or_folder_id) && !n.bucket_or_folder_id.startsWith('CONFIGURE_');
      secretReadiness[n.id] = {
        oauthClientConfigured: true,
        refreshTokenConfigured: n.node_key === 'node_a',
        folderEnvConfigured: validFolder,
        supabaseUrlConfigured: false,
        supabaseKeyConfigured: false,
      };
    }
    return { ...state.storageOverview, secretReadiness };
  },

  updateStorageNodePriority(nodeId: string, priority: number) {
    const n = state.storageOverview.nodes.find((x) => x.id === nodeId);
    if (!n) throw new Error('Storage node not found');
    if (n.is_active) throw new Error('Deactivate storage node before editing priority.');
    n.priority = priority;
  },

  updateStorageNode(params: {
    node_id: string;
    provider_type: 'google_drive' | 'supabase';
    node_name: string;
    project_identifier: string;
    bucket_or_folder_id: string;
    capacity_limit_bytes: number;
    priority: number;
  }) {
    const n = state.storageOverview.nodes.find((x) => x.id === params.node_id);
    if (!n) throw new Error('Storage node not found');
    if (n.is_active) {
      throw new Error('Cannot edit an active storage node. Deactivate it first.');
    }
    n.provider_type = params.provider_type;
    n.node_name = params.node_name;
    n.project_identifier = params.project_identifier;
    n.bucket_or_folder_id = params.bucket_or_folder_id;
    n.capacity_limit_bytes = params.capacity_limit_bytes;
    n.priority = params.priority;
  },

  activateStorageNode(nodeId: string) {
    const n = state.storageOverview.nodes.find((x) => x.id === nodeId);
    if (n) {
      n.is_active = true;
      n.status = 'active';
    }
  },

  deactivateStorageNode(nodeId: string) {
    const n = state.storageOverview.nodes.find((x) => x.id === nodeId);
    if (n) {
      n.is_active = false;
      n.status = 'standby';
    }
  },

  registerStorageNode(node: {
    node_key: string;
    provider_type: 'google_drive' | 'supabase';
    node_name: string;
    project_identifier: string;
    bucket_or_folder_id: string;
    capacity_limit_bytes: number;
    priority: number;
  }) {
    requireSandboxAdmin();
    const cleanKey = node.node_key.trim().toLowerCase().replace(/[^a-z0-9_]/g, '_');
    const created = {
      id: `node-${Date.now()}`,
      node_key: cleanKey,
      provider_type: node.provider_type,
      node_name: node.node_name.trim(),
      project_identifier: node.project_identifier.trim(),
      bucket_or_folder_id: node.bucket_or_folder_id.trim(),
      capacity_limit_bytes: node.capacity_limit_bytes,
      used_storage_bytes: 0,
      priority: node.priority,
      status: 'standby' as const,
      is_active: false,
      last_usage_check: new Date().toISOString(),
    };
    state.storageOverview.nodes.push(created);
    state.storageOverview.logs.unshift({
      id: `log-${Date.now()}`,
      storage_node_id: created.id,
      submission_id: null,
      action: 'node_registered',
      bytes_delta: 0,
      utilization_pct: 0,
      details: { node_key: cleanKey, node_name: created.node_name },
      created_at: new Date().toISOString(),
    });
  },

  deleteStorageNode(nodeId: string) {
    requireSandboxAdmin();
    const n = state.storageOverview.nodes.find((x) => x.id === nodeId);
    if (!n) throw new Error('Storage node not found');
    if (n.is_active) {
      throw new Error('Deactivate this storage node before removing it.');
    }
    const fileCount = state.storageOverview.files.filter((f) => f.storage_node_id === nodeId).length;
    if (fileCount > 0) {
      throw new Error(
        `Cannot remove "${n.node_name}" because ${fileCount} stored submission file(s) still reference it.`,
      );
    }
    state.storageOverview.nodes = state.storageOverview.nodes.filter((x) => x.id !== nodeId);
    state.storageOverview.logs.unshift({
      id: `log-${Date.now()}`,
      storage_node_id: null,
      submission_id: null,
      action: 'node_deleted',
      bytes_delta: 0,
      utilization_pct: null,
      details: { deleted_node_id: nodeId, node_key: n.node_key, node_name: n.node_name },
      created_at: new Date().toISOString(),
    });
  },

  refreshStorageUsage() {
    requireSandboxAdmin();
    const now = new Date().toISOString();
    for (const n of state.storageOverview.nodes) {
      n.last_usage_check = now;
    }
  },

  updateStorageThresholds(thresholds: {
    info_threshold_pct: number;
    warning_threshold_pct: number;
    recommend_threshold_pct: number;
    stop_threshold_pct: number;
  }) {
    requireSandboxAdmin();
    state.storageOverview.config = {
      ...state.storageOverview.config,
      ...thresholds,
    };
  },

  acknowledgeStorageAlert(alertId: string) {
    requireSandboxAdmin();
    const alert = state.storageOverview.alerts.find((a) => a.id === alertId);
    if (alert) {
      alert.acknowledged = true;
    }
  },

  syncDriveFolderPermissions() {
    const driveNodes = state.storageOverview.nodes.filter((n) => n.provider_type === 'google_drive');
    const eventFolders = new Set(
      state.submissions.map((s) => s.drive_folder_id).filter((id): id is string => Boolean(id)),
    );
    return {
      success: true,
      rootFoldersSynced: driveNodes.length,
      eventFoldersSynced: eventFolders.size,
      grantedCount: 0,
      revokedCount: 0,
      warnings: [],
    };
  },

  syncFinalistDriveFolder(eventId: string, round: SubmissionRound = 'prelims') {
    requireSandboxAdmin();
    const ev = state.events.find((e) => e.id === eventId);
    if (!ev) throw new Error('Event not found');
    const shortlistedPids = new Set(
      state.registrations
        .filter((r) => r.event_id === eventId && r.status === 'active' && r.is_finalist)
        .map((r) => r.profile_id),
    );
    const desiredSubs = state.submissions.filter(
      (s) =>
        s.event_id === eventId &&
        s.submission_round === round &&
        ['final', 'under_evaluation', 'evaluation_completed'].includes(s.status) &&
        shortlistedPids.has(s.participant_id) &&
        Boolean(s.drive_file_id),
    );
    const key = `${eventId}:${round}`;
    const existing = state.finalistDriveFolders[key];
    const cleanName = (ev.name || ev.slug).replace(/[\/\\:*?"<>|]/g, ' ').trim();
    const folderName = `finalist-${cleanName || 'Event'}`;
    const folderId = existing?.folder_id ?? `finalist-folder-${ev.slug}-${round}`;
    const prevSet = new Set(existing?.copied_sub_ids ?? []);
    const nextIds = desiredSubs.map((s) => s.id);
    const nextSet = new Set(nextIds);
    const copiedCount = nextIds.filter((id) => !prevSet.has(id)).length;
    const skippedExistingCount = nextIds.length - copiedCount;
    const removedCount = Array.from(prevSet).filter((id) => !nextSet.has(id)).length;

    state.finalistDriveFolders[key] = {
      folder_id: folderId,
      label: folderName,
      scope: 'finalists',
      node_name: 'Google Drive Node A (Primary)',
      synced_files_count: nextIds.length,
      copied_sub_ids: nextIds,
    };

    return {
      folderId,
      folderName,
      folderUrl: `https://drive.google.com/drive/folders/${folderId}`,
      nodeName: 'Google Drive Node A (Primary)',
      copiedCount,
      skippedExistingCount,
      removedCount,
      totalShortlistedFiles: nextIds.length,
      anyoneShared: true,
    };
  },

  syncAllFinalistDriveFolders() {
    requireSandboxAdmin();
    const finalistKeys = new Set(
      state.registrations
        .filter((r) => r.status === 'active' && r.is_finalist)
        .map((r) => `${r.event_id}:${r.profile_id}`),
    );
    const targetPairs = new Map<string, { eventId: string; round: SubmissionRound }>();
    for (const s of state.submissions) {
      if (
        ['final', 'under_evaluation', 'evaluation_completed'].includes(s.status) &&
        finalistKeys.has(`${s.event_id}:${s.participant_id}`)
      ) {
        targetPairs.set(`${s.event_id}:${s.submission_round}`, {
          eventId: s.event_id,
          round: s.submission_round,
        });
      }
    }
    for (const key of Object.keys(state.finalistDriveFolders)) {
      const [eventId, roundRaw] = key.split(':');
      if (eventId) {
        targetPairs.set(key, {
          eventId,
          round: roundRaw === 'finals' ? 'finals' : 'prelims',
        });
      }
    }

    const folders: Array<{
      eventId: string;
      eventName: string;
      round: 'prelims' | 'finals';
      folderId: string;
      folderName: string;
      folderUrl: string;
      copiedCount: number;
      skippedExistingCount: number;
      removedCount: number;
      totalShortlistedFiles: number;
    }> = [];
    let totalCopiedCount = 0;
    let totalSkippedCount = 0;
    let totalRemovedCount = 0;
    let totalFilesCount = 0;

    for (const target of targetPairs.values()) {
      const ev = state.events.find((e) => e.id === target.eventId);
      const res = this.syncFinalistDriveFolder(target.eventId, target.round);
      totalCopiedCount += res.copiedCount;
      totalSkippedCount += res.skippedExistingCount;
      totalRemovedCount += res.removedCount;
      totalFilesCount += res.totalShortlistedFiles;
      folders.push({
        eventId: target.eventId,
        eventName: ev?.name ?? target.eventId,
        round: target.round,
        folderId: res.folderId,
        folderName: res.folderName,
        folderUrl: res.folderUrl,
        copiedCount: res.copiedCount,
        skippedExistingCount: res.skippedExistingCount,
        removedCount: res.removedCount,
        totalShortlistedFiles: res.totalShortlistedFiles,
      });
    }

    return {
      success: true,
      foldersSynced: folders.length,
      totalCopiedCount,
      totalSkippedCount,
      totalRemovedCount,
      totalFilesCount,
      warnings: [],
      folders,
    };
  },

  getTeamHeadDriveFolders(eventId: string, round: SubmissionRound): TeamHeadDriveFolder[] {
    requireSandboxEventRole(eventId, 'team_head');
    const seen = new Set<string>();
    const folders: TeamHeadDriveFolder[] = [];

    let primaryIndex = 0;
    for (const s of state.submissions) {
      if (s.event_id === eventId && s.submission_round === round && s.drive_folder_id && !seen.has(s.drive_folder_id)) {
        seen.add(s.drive_folder_id);
        primaryIndex += 1;
        folders.push({
          folder_id: s.drive_folder_id,
          label: primaryIndex === 1 ? 'Active Submissions' : `Active Submissions (Earlier ${primaryIndex})`,
          scope: 'event_round',
          node_name: 'Google Drive Node A (Primary)',
        });
      }
    }

    const finalistFolder = state.finalistDriveFolders[`${eventId}:${round}`];
    if (finalistFolder && !seen.has(finalistFolder.folder_id)) {
      seen.add(finalistFolder.folder_id);
      folders.push({
        folder_id: finalistFolder.folder_id,
        label: finalistFolder.label,
        scope: 'finalists',
        node_name: finalistFolder.node_name,
      });
    }

    const extraCounts = new Map<string, number>();
    for (const s of state.submissions) {
      if (s.event_id === eventId && s.submission_round === round) {
        for (const ef of s.extra_files ?? []) {
          if (ef.drive_folder_id && !seen.has(ef.drive_folder_id)) {
            seen.add(ef.drive_folder_id);
            const baseHeading = ef.heading.trim() || 'Additional File';
            const nextCount = (extraCounts.get(baseHeading.toLowerCase()) ?? 0) + 1;
            extraCounts.set(baseHeading.toLowerCase(), nextCount);
            folders.push({
              folder_id: ef.drive_folder_id,
              label: nextCount === 1 ? baseHeading : `${baseHeading} (Earlier ${nextCount})`,
              scope: 'extra',
              node_name: 'Google Drive Node A (Primary)',
            });
          }
        }
      }
    }

    if (eventId === 'ev-ug-poster' && folders.length > 0 && !seen.has('1DemoPosterArchiveFolder')) {
      seen.add('1DemoPosterArchiveFolder');
      folders.push({
        folder_id: '1DemoPosterArchiveFolder',
        label: 'Archive (Older Versions)',
        scope: 'archive',
        node_name: 'Google Drive Node A (Primary)',
      });
    }

    return folders;
  },

  listExternalSources(): ExternalSourcesListResponse {
    requireSandboxAdmin();
    const secretReadiness: Record<string, boolean> = {};
    for (const src of state.externalSources) {
      secretReadiness[src.id] =
        src.connection_mode === 'same_db_table' || Boolean(src.secret_env_key?.trim());
    }
    return {
      sources: state.externalSources.map((s) => ({ ...s })),
      secretReadiness,
    };
  },

  saveExternalSource(
    payload: Omit<ExternalDelegateSource, 'id' | 'is_active' | 'last_synced_at' | 'last_sync_summary' | 'created_at'> & {
      id?: string;
    },
  ): { success: boolean; source: ExternalDelegateSource } {
    requireSandboxAdmin();
    if (payload.id) {
      const existing = state.externalSources.find((s) => s.id === payload.id);
      if (!existing) throw new Error('Source configuration not found');
      Object.assign(existing, payload);
      return { success: true, source: { ...existing } };
    }
    const created: ExternalDelegateSource = {
      ...payload,
      id: `ext-src-${Date.now()}`,
      is_active: true,
      last_synced_at: null,
      last_sync_summary: null,
      created_at: new Date().toISOString(),
    };
    state.externalSources.unshift(created);
    return { success: true, source: { ...created } };
  },

  deleteExternalSource(sourceId: string): void {
    requireSandboxAdmin();
    state.externalSources = state.externalSources.filter((s) => s.id !== sourceId);
  },

  previewExternalSource(sourceId: string): ExternalSourcePreviewResponse {
    requireSandboxAdmin();
    const src = state.externalSources.find((s) => s.id === sourceId);
    if (!src) throw new Error('Source not found');
    const targetEvent =
      (src.default_event_id ? state.events.find((e) => e.id === src.default_event_id)?.name : null) ??
      state.events[0]?.name ??
      'KRITI 2027';
    return {
      success: true,
      rawCount: 2,
      sampleRows: [
        {
          fullName: 'Dr. Kavya Nair',
          email: 'kavya.nair@medicalcollege.edu',
          matchedEventNames: [targetEvent],
          phone: '+91 9876543210',
          college: 'AIIMS Nagpur',
          department: 'General Medicine',
          teamId: 'TM-101',
          teamName: 'Pulse Innovators',
          teamRole: 'Leader',
          teamMembersSummary: 'Dr. Kavya Nair, Rohan Deshmukh',
        },
        {
          fullName: 'Rohan Deshmukh',
          email: 'rohan.deshmukh@medicalcollege.edu',
          matchedEventNames: [targetEvent],
          college: 'KIMS Karad',
          department: 'Community Medicine',
          teamId: 'TM-101',
          teamName: 'Pulse Innovators',
          teamRole: 'Member',
          teamMembersSummary: 'Dr. Kavya Nair, Rohan Deshmukh',
        },
      ],
      unknownEventNames: [],
      invalidRows: [],
    };
  },

  syncExternalSource(sourceId: string): ExternalSourceSyncResponse {
    requireSandboxAdmin();
    const src = state.externalSources.find((s) => s.id === sourceId);
    if (!src) throw new Error('Source not found');
    const preview = this.previewExternalSource(sourceId);
    const matchedRows: ParsedDelegateRow[] = preview.sampleRows.map((r, idx) => {
      const evIds = r.matchedEventNames
        .map((n) => state.events.find((e) => e.name.toLowerCase() === n.toLowerCase())?.id)
        .filter((id): id is string => Boolean(id));
      return {
        rowNumber: idx + 1,
        fullName: r.fullName,
        email: r.email,
        rawEvents: r.matchedEventNames,
        matchedEventIds: evIds,
        matchedEventNames: r.matchedEventNames,
        phone: r.phone,
        college: r.college,
        department: r.department,
        teamId: r.teamId,
        teamName: r.teamName,
        teamRole: r.teamRole,
        teamMembers: r.teamMembersSummary
          ? r.teamMembersSummary.split(',').map((m) => ({ full_name: m.trim(), email: '' }))
          : undefined,
      };
    });
    const res = this.runParticipantImport({
      mode: src.sync_mode,
      rows: matchedRows,
    });
    src.last_synced_at = new Date().toISOString();
    src.last_sync_summary = {
      profilesUpserted: res.profilesUpserted,
      registrationsActivated: res.registrationsActivated,
      registrationsRemoved: res.registrationsRemoved,
      rawCount: preview.rawCount,
    };
    return {
      ...res,
      sourceName: src.source_name,
      rawCount: preview.rawCount,
      unknownEventNames: preview.unknownEventNames,
    };
  },

  async renderChroniclesPosterPreview(submissionId: string): Promise<
    Array<{
      pageNumber: number;
      totalPages: number;
      width: number;
      height: number;
      filename: string;
      pngBlob: Blob;
      objectUrl: string;
    }>
  > {
    requireSandboxChroniclesOrAdmin();
    const sub = state.submissions.find((s) => s.id === submissionId);
    if (!sub) throw new Error('Submission not found');
    const ev = state.events.find((e) => e.id === sub.event_id);
    const prof = state.profiles.find((p) => p.id === sub.participant_id);
    const width = 1600;
    const height = 2260;

    const isJsdom = typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent);
    if (typeof document !== 'undefined' && !isJsdom) {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.fillStyle = '#1f7e8c';
        ctx.fillRect(0, 0, width, 240);
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 48px sans-serif';
        ctx.fillText(ev?.name ?? 'Poster Competition', 72, 110);
        ctx.font = '28px sans-serif';
        ctx.fillText(
          `Kakatiya Chronicles High-Res Preview • ${sub.blind_code} (${sub.submission_round})`,
          72,
          172,
        );
        ctx.fillStyle = '#1c2e38';
        ctx.font = 'bold 54px sans-serif';
        ctx.fillText(sub.title.slice(0, 52), 72, 360);
        ctx.fillStyle = '#566873';
        ctx.font = '32px sans-serif';
        ctx.fillText(
          `${prof?.full_name ?? 'Delegate'} • ${sub.department ?? prof?.department ?? ''} • ${prof?.college ?? ''}`,
          72,
          440,
        );
        ctx.strokeStyle = '#32b8c6';
        ctx.lineWidth = 4;
        ctx.strokeRect(72, 520, width - 144, 1520);
        ctx.fillStyle = '#134252';
        ctx.font = 'bold 40px sans-serif';
        ctx.fillText(`High-Res PDF / Poster Render (${sub.original_filename})`, 120, 620);

        const pngBlob = await new Promise<Blob>((resolve) => {
          canvas.toBlob(
            (b) => resolve(b ?? new Blob(['PNG'], { type: 'image/png' })),
            'image/png',
          );
        });
        const objectUrl =
          typeof URL.createObjectURL === 'function' ? URL.createObjectURL(pngBlob) : 'about:blank';
        return [
          {
            pageNumber: 1,
            totalPages: 1,
            width,
            height,
            filename: `${sub.blind_code}_page_1.png`,
            pngBlob,
            objectUrl,
          },
        ];
      }
    }

    const fallbackBlob = new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], {
      type: 'image/png',
    });
    const objectUrl =
      typeof URL.createObjectURL === 'function' ? URL.createObjectURL(fallbackBlob) : 'about:blank';
    return [
      {
        pageNumber: 1,
        totalPages: 1,
        width,
        height,
        filename: `${sub.blind_code}_page_1.png`,
        pngBlob: fallbackBlob,
        objectUrl,
      },
    ];
  },

  async renderScreeningTextPreview(
    submissionId: string,
    slotKey = 'primary',
  ): Promise<{ bytes: Uint8Array; contentType: string }> {
    const sub = state.submissions.find((s) => s.id === submissionId);
    if (!sub) throw new Error('Submission not found');

    const lines: string[] = [sub.title];
    if (slotKey !== 'primary') {
      lines.push('', `${slotKey.toUpperCase()} — Institutional Clearance Document`);
    } else if (Array.isArray(sub.structured_content) && sub.structured_content.length > 0) {
      for (const block of sub.structured_content) {
        if (block.type === 'paragraph') {
          lines.push('', block.text);
        } else if (block.type === 'list') {
          lines.push(
            '',
            ...block.items.map((item, idx) =>
              block.listType === 'ordered' ? `${idx + 1}. ${item.text}` : `• ${item.text}`,
            ),
          );
        }
      }
    } else {
      lines.push(
        '',
        '1. Introduction',
        'Multisystem inflammatory and lymphoproliferative disorders often mimic malignancy at initial clinical presentation, leading to diagnostic delay unless histopathology and cytokine profiling are correlated early.',
        '',
        '2. Investigations & Management',
        'Excisional lymph node biopsy demonstrated regressed germinal centers with hyaline vascular follicles and hyperplastic plasma cell sheets.',
      );
    }

    return {
      bytes: new TextEncoder().encode(lines.join('\n')),
      contentType: 'text/plain; charset=utf-8',
    };
  },

  async renderScreeningFilePreview(
    submissionId: string,
    slotKey = 'primary',
  ): Promise<
    Array<{
      pageNumber: number;
      totalPages: number;
      width: number;
      height: number;
      filename: string;
      pngBlob: Blob;
      objectUrl: string;
    }>
  > {
    const sub = state.submissions.find((s) => s.id === submissionId);
    if (!sub) throw new Error('Submission not found');
    const ev = state.events.find((e) => e.id === sub.event_id);
    const width = 1600;
    const height = 2260;

    const isJsdom = typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent);
    if (typeof document !== 'undefined' && !isJsdom) {
      const renderPage = async (
        pageNumber: number,
        totalPages: number,
        sections: Array<{ heading?: string; lines: string[]; small?: boolean }>,
      ) => {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;

        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);

        ctx.fillStyle = '#134252';
        ctx.font = 'bold 28px sans-serif';
        ctx.fillText(
          `${ev?.name ?? 'Submission'} • Submission ${sub.blind_code}${slotKey !== 'primary' ? ` (${slotKey})` : ''}`,
          104,
          106,
        );
        ctx.fillStyle = '#64748b';
        ctx.font = '24px sans-serif';
        ctx.fillText(`Page ${pageNumber} of ${totalPages}`, width - 250, 106);

        ctx.strokeStyle = '#d1e5e8';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(104, 130);
        ctx.lineTo(width - 104, 130);
        ctx.stroke();

        let y = 200;
        for (const sec of sections) {
          if (sec.heading) {
            ctx.fillStyle = '#0f172a';
            ctx.font = 'bold 34px sans-serif';
            ctx.fillText(sec.heading, 104, y);
            y += 50;
          }
          ctx.fillStyle = sec.small ? '#334155' : '#1e293b';
          ctx.font = sec.small ? '26px sans-serif' : '29px sans-serif';
          const maxW = width - 208;
          for (const paragraph of sec.lines) {
            const words = paragraph.split(/\s+/);
            let current = '';
            for (const word of words) {
              const candidate = current ? `${current} ${word}` : word;
              if (ctx.measureText(candidate).width > maxW && current) {
                ctx.fillText(current, 104, y);
                y += sec.small ? 38 : 42;
                current = word;
              } else {
                current = candidate;
              }
            }
            if (current) {
              ctx.fillText(current, 104, y);
              y += sec.small ? 42 : 48;
            }
          }
          y += 28;
        }

        const pngBlob = await new Promise<Blob>((resolve) => {
          canvas.toBlob(
            (b) => resolve(b ?? new Blob(['PNG'], { type: 'image/png' })),
            'image/png',
          );
        });
        const objectUrl =
          typeof URL.createObjectURL === 'function' ? URL.createObjectURL(pngBlob) : 'about:blank';
        return {
          pageNumber,
          totalPages,
          width,
          height,
          filename: `Submission_${sub.blind_code}_page_${pageNumber}.png`,
          pngBlob,
          objectUrl,
        };
      };

      const isExtra = slotKey !== 'primary';
      const page1Sections = isExtra
        ? [
            {
              heading: `${slotKey.toUpperCase()} — Institutional Clearance Document`,
              lines: [
                `Reference Code: Submission ${sub.blind_code} (${sub.submission_round})`,
                `Department Specialty: ${sub.department ?? 'Clinical Sciences'}`,
                'This additional compliance upload verifies departmental approval and academic clearance for clinical case study presentation.',
              ],
            },
          ]
        : [
            {
              heading: 'When Clinical Presentation Masks the Underlying Syndrome',
              lines: [
                `Submission ${sub.blind_code} • Department: ${sub.department ?? 'General Medicine'}`,
              ],
            },
            {
              heading: '1. Introduction',
              lines: [
                'Multisystem inflammatory and lymphoproliferative disorders often mimic malignancy at initial clinical presentation, leading to diagnostic delay unless histopathology and cytokine profiling are correlated early.',
              ],
            },
            {
              heading: '2. Patient & Clinical Summary',
              lines: [
                'Age: 61 years • Chief Complaint: Progressive bilateral parotid and cervical swelling over 14 months with intermittent low-grade fever and unexplained weight loss.',
                'Examination revealed symmetrical firm cervical adenopathy without hepatosplenomegaly. Initial steroid therapy yielded transient partial reduction followed by prompt rebound.',
              ],
            },
            {
              heading: '3. Investigations & Management',
              lines: [
                'PET-CT demonstrated metabolically active bilateral parotid enlargement and supraclavicular lymphadenopathy mimicking nodal lymphoma. Excisional lymph node biopsy demonstrated regressed germinal centers with onion-skinning mantle zones, hyaline vascular follicles, and hyperplastic plasma cell sheets negative for granuloma or Hodgkin Reed-Sternberg cells.',
              ],
            },
          ];

      const page2Sections = isExtra
        ? []
        : [
            {
              heading: '4. Treatment Course & Follow-up',
              lines: [
                'After negative viral serology (HHV-8 / HIV), systemic inflammatory markers normalized following targeted biologic immunotherapy combined with tapered corticosteroid induction.',
                'At 6-month follow-up, repeat imaging confirmed complete metabolic resolution across all previously avid cervical and supraclavicular nodal stations.',
              ],
            },
            {
              heading: '5. Clinical Inference',
              lines: [
                'Early excisional tissue biopsy remains essential to distinguish multicentric reactive disorders from salivary gland neoplasms and nodal lymphomas before initiating cytotoxic regimens.',
              ],
            },
            {
              heading: '6. References',
              small: true,
              lines: [
                '1. Fajgenbaum DC et al. International evidence-based consensus diagnostic criteria for HHV-8-negative/idiopathic multicentric Castleman disease. Blood. 2017;129(12):1646-1657.',
                '2. Van Rhee F et al. International treatment guidelines and long-term outcomes analysis. Haematologica. 2024;109(4):1122-1135.',
              ],
            },
          ];

      const totalPages = page2Sections.length > 0 ? 2 : 1;
      const p1 = await renderPage(1, totalPages, page1Sections);
      const p2 = page2Sections.length > 0 ? await renderPage(2, totalPages, page2Sections) : null;
      const pages = [p1, p2].filter((p): p is NonNullable<typeof p> => p !== null);
      if (pages.length > 0) return pages;
    }

    const fallbackBlob = new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], {
      type: 'image/png',
    });
    const objectUrl =
      typeof URL.createObjectURL === 'function' ? URL.createObjectURL(fallbackBlob) : 'about:blank';
    return [
      {
        pageNumber: 1,
        totalPages: 1,
        width,
        height,
        filename: `Submission_${sub.blind_code}_page_1.png`,
        pngBlob: fallbackBlob,
        objectUrl,
      },
    ];
  },

  archiveOldSubmissionVersions() {
    return { success: true, archivedCount: 0, skippedCount: 0, warnings: [] };
  },

  getKritiBridgeReadiness() {
    return {
      success: true,
      secrets: {
        kriti_ingest_secret: true,
        kriti_drive_folder_id: true,
        kriti_supabase_url: false,
        kriti_supabase_key: false,
        kriti_drive_node_key: 'node_a',
      },
      events: state.events.map((ev) => {
        const evSubs = state.submissions.filter((s) => s.event_id === ev.id);
        return {
          id: ev.id,
          name: ev.name,
          slug: ev.slug,
          status: ev.status,
          round_mode: ev.round_mode,
          counts: {
            total: evSubs.length,
            prelims: evSubs.filter((s) => s.submission_round === 'prelims').length,
            finals: evSubs.filter((s) => s.submission_round === 'finals').length,
            uploading: 0,
            recoverableUploading: 0,
            kriti: 0,
          },
        };
      }),
      missing_delegate_registrations: state.registrations
        .filter((reg) => !state.submissions.some((s) => s.event_id === reg.event_id && s.participant_id === reg.profile_id))
        .map((reg) => {
          const ev = state.events.find((e) => e.id === reg.event_id);
          const p = state.profiles.find((pr) => pr.id === reg.profile_id);
          return {
            event_id: reg.event_id,
            event_name: ev?.name ?? 'Event',
            event_slug: ev?.slug ?? 'event',
            profile_id: reg.profile_id,
            full_name: p?.full_name ?? 'Delegate',
            email: p?.email ?? 'delegate@example.com',
            college: p?.college ?? null,
            registration_source: reg.registration_source ?? 'import',
            team_name: reg.team_name ?? null,
          };
        }),
      recent_logs: [],
    };
  },

  recoverMissingSubmission(params: { event_id: string; participant_email: string }) {
    return {
      success: true,
      submission_id: `sub-recovered-${Date.now()}`,
      blind_code: 'R7K2P',
      node_key: 'node_c',
      event_id: params.event_id,
      email: params.participant_email,
    };
  },

  recoverStuckSubmissions(_eventId?: string) {
    return { success: true, recovered_count: 0, skipped_empty_count: 0 };
  },

  scanKritiDriveInbox() {
    return {
      success: true,
      configured: true,
      node_key: 'node_a',
      folder_id: '1DemoDriveFolderNodeA',
      total_files: state.submissions.length,
      tracked_count: state.submissions.length,
      untracked_files: [],
    };
  },

  reconcileKritiRecords(params: { dry_run?: boolean; rows?: Array<Record<string, unknown>> }) {
    const count = Array.isArray(params.rows) ? params.rows.length : 0;
    return {
      success: true,
      dry_run: params.dry_run !== false,
      total: count,
      summary: {
        synced: count,
        missing: 0,
        partial_missing_extras: 0,
        stuck_uploading: 0,
        event_unmatched: 0,
        invalid_source_row: 0,
      },
      items: [],
      attempted: 0,
      succeeded: 0,
      failed: 0,
      results: [],
    };
  },

  seedUgPosterDemo(): void {
    state = createInitialState(true);
  },
};

