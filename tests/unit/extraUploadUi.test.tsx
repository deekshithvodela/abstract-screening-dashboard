import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { EventManager } from '../../src/components/admin/EventManager';
import { FinalSubmissionWizard } from '../../src/components/participant/FinalSubmissionWizard';
import { SubmissionReceiptCard } from '../../src/components/participant/SubmissionReceiptCard';
import { ScreeningWorkspace } from '../../src/components/screening/ScreeningWorkspace';
import { localSandbox } from '../../src/testing/localSandbox';
import { EventRecord, JudgeSubmissionItem } from '../../src/types/domain';

const { MOCK_UPSERT_EVENT, MOCK_SUBMIT_ABSTRACT, MOCK_UPLOAD_LATE_EXTRA } = vi.hoisted(() => ({
  MOCK_UPSERT_EVENT: vi.fn(async (payload: Partial<EventRecord>) => ({
    id: 'ev-new',
    ...payload,
  })),
  MOCK_SUBMIT_ABSTRACT: vi.fn(async () => ({
    submission: { id: 'sub-new' },
    blind_code: 'AB12C',
  })),
  MOCK_UPLOAD_LATE_EXTRA: vi.fn(async () => ({
    uploaded_count: 1,
    uploaded_headings: ['Ethics Form'],
  })),
}));

vi.mock('../../src/services/eventService', () => ({
  fetchActiveRubric: vi.fn(async () => null),
  publishNewRubricVersion: vi.fn(),
  upsertEvent: MOCK_UPSERT_EVENT,
}));

vi.mock('../../src/services/submissionService', () => ({
  submitFinalAbstract: MOCK_SUBMIT_ABSTRACT,
  submitDebateVideo: vi.fn(),
  uploadLateExtraFiles: MOCK_UPLOAD_LATE_EXTRA,
  fetchMySubmissions: vi.fn(async () => []),
  reopenFinalSubmission: vi.fn(),
}));

const MOCK_JUDGE_ITEMS: JudgeSubmissionItem[] = [
  {
    submission_id: 'sub-extra-1',
    event_id: 'ev-extra',
    submission_round: 'prelims',
    blind_code: 'XK91M',
    title: 'Dual Upload Clinical Poster',
    department: 'General Medicine',
    status: 'final',
    submission_type: 'document',
    preview_mode: 'drive_preview',
    drive_file_id: 'PRIMARY_FILE_ID',
    drive_preview_url: 'https://drive.google.com/file/d/PRIMARY_FILE_ID/preview',
    drive_url: 'https://drive.google.com/file/d/PRIMARY_FILE_ID/preview',
    submitted_at: new Date().toISOString(),
    structured_content: null,
    extracted_media: null,
    structured_status: 'not_applicable',
    extra_files: [
      {
        slot_key: 'slot-slides',
        heading: 'Presentation Slides',
        drive_file_id: 'EXTRA_SLIDES_ID',
        drive_preview_url: 'https://drive.google.com/file/d/EXTRA_SLIDES_ID/preview',
        original_filename: 'slides.pptx',
      },
      {
        slot_key: 'slot-poster',
        heading: 'Annotated Poster',
        drive_file_id: 'EXTRA_POSTER_ID',
        drive_preview_url: 'https://drive.google.com/file/d/EXTRA_POSTER_ID/preview',
        original_filename: 'poster.pdf',
      },
    ],
    my_evaluation_id: null,
    my_total_weighted_score: null,
    my_overall_comment: null,
    my_evaluated_at: null,
    my_scores: [],
  },
];

vi.mock('../../src/services/evaluationService', () => ({
  triggerChroniclesEventBackfill: vi.fn(async () => ({
    processedCount: 0,
    extractedCount: 0,
    remainingCount: 0,
  })),
  fetchJudgeQueue: vi.fn(async () => MOCK_JUDGE_ITEMS),
  fetchTeamHeadQueue: vi.fn(async () => []),
  fetchTeamHeadDriveFolders: vi.fn(async () => []),
  submitJudgeEvaluation: vi.fn(),
}));

const MOCK_EVENT_MULTI_EXTRA: EventRecord = {
  id: 'ev-extra',
  slug: 'poster-symposium',
  name: 'Poster Symposium 2027',
  description: 'Abstract + Slides + Ethics Declaration',
  round_mode: 'single_round',
  submission_type: 'document',
  preview_mode: 'drive_preview',
  expose_in_chronicles: false,
  requires_abstract_title: true,
  requires_department: true,
  accepted_extensions: ['.doc', '.docx', '.pdf'],
  max_file_size_bytes: 5 * 1024 * 1024,
  submission_deadline: new Date(Date.now() + 86_400_000).toISOString(),
  finals_submission_open: false,
  finals_submission_type: 'document',
  finals_accepted_extensions: ['.doc', '.docx'],
  finals_max_file_size_bytes: 5 * 1024 * 1024,
  finals_deadline: null,
  extra_upload_slots: [
    {
      id: 'slot-slides',
      heading: 'Presentation Slides',
      description: 'Upload your final blind PPTX or PDF slide deck.',
      required: true,
      judges_can_view: true,
      accepted_extensions: ['.ppt', '.pptx', '.pdf'],
      max_file_size_bytes: 10 * 1024 * 1024,
    },
    {
      id: 'slot-consent',
      heading: 'Ethics Form',
      description: 'Optional ethics approval form (hidden from judges).',
      required: false,
      judges_can_view: false,
      accepted_extensions: ['.pdf', '.jpg', '.jpeg', '.png'],
      max_file_size_bytes: 5 * 1024 * 1024,
    },
  ],
  status: 'active',
  allow_reevaluation: true,
  allow_cross_judge_scores: false,
  created_at: new Date().toISOString(),
};

vi.mock('../../src/hooks/useAuth', () => ({
  useAuth: () => ({
    profile: {
      id: 'prof-1',
      full_name: 'Dr. Evaluator',
      email: 'judge@kriti2027.local',
      is_platform_admin: false,
      is_active: true,
    },
    hasRoleForEvent: (_evId: string, role: string) => role === 'judge',
    registrations: [],
    eventRoles: [],
    signOut: vi.fn(),
  }),
}));

vi.mock('../../src/hooks/useEventContext', () => ({
  useEventContext: () => ({
    events: [MOCK_EVENT_MULTI_EXTRA],
    selectedEventId: MOCK_EVENT_MULTI_EXTRA.id,
    selectedEvent: MOCK_EVENT_MULTI_EXTRA,
    selectedRound: 'prelims' as const,
    setSelectedEventId: vi.fn(),
    setSelectedRound: vi.fn(),
    refreshEvents: vi.fn(async () => undefined),
  }),
}));

describe('EventManager Multi-Slot Additional Uploads & Judge Visibility Toggle', () => {
  it('supports adding multiple upload slots and toggling per-slot Judges Can View visibility', async () => {
    MOCK_UPSERT_EVENT.mockClear();
    const { container } = render(<EventManager />);

    fireEvent.click(screen.getByRole('button', { name: /Create New Event/i }));

    const nameInput = container.querySelector('form input.input') as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: 'Poster Contest' } });

    const deadlineInput = container.querySelector('input[type="datetime-local"]') as HTMLInputElement;
    fireEvent.change(deadlineInput, { target: { value: '2027-03-01T10:00' } });

    // Select PDF and PNG formats on primary event formats
    fireEvent.click(screen.getAllByLabelText(/PDF Document \(\.pdf\)/i)[0]);
    fireEvent.click(screen.getAllByLabelText(/PNG Image \(\.png\)/i)[0]);

    // Add 1st additional upload slot
    fireEvent.click(screen.getByRole('button', { name: /Add Additional File Upload/i }));
    fireEvent.change(screen.getByLabelText(/Heading #1/i), {
      target: { value: 'Presentation Slides' },
    });
    fireEvent.change(screen.getByLabelText(/Description \/ Instructions \(#1\)/i), {
      target: { value: 'Attach blind slides without author names.' },
    });

    // Button changes to "Add Another File Upload" -> add 2nd slot and toggle Judge visibility OFF
    fireEvent.click(screen.getByRole('button', { name: /Add Another File Upload/i }));
    fireEvent.change(screen.getByLabelText(/Heading #2/i), {
      target: { value: 'Ethics Clearance' },
    });
    const judgeToggleBtns = screen.getAllByRole('button', { name: /Judges Can View:/i });
    expect(judgeToggleBtns).toHaveLength(2);
    expect(judgeToggleBtns[1]).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(judgeToggleBtns[1]);
    expect(judgeToggleBtns[1]).toHaveAttribute('aria-pressed', 'false');

    fireEvent.submit(container.querySelector('form')!);

    await waitFor(() => expect(MOCK_UPSERT_EVENT).toHaveBeenCalledTimes(1));
    const payload = MOCK_UPSERT_EVENT.mock.calls[0][0];
    expect(payload.accepted_extensions).toContain('.pdf');
    expect(payload.accepted_extensions).toContain('.png');
    expect(payload.extra_upload_slots).toHaveLength(2);
    expect(payload.extra_upload_slots?.[0]).toMatchObject({
      heading: 'Presentation Slides',
      judges_can_view: true,
    });
    expect(payload.extra_upload_slots?.[1]).toMatchObject({
      heading: 'Ethics Clearance',
      judges_can_view: false,
    });
  });

  it('rejects duplicate headings so Drive subfolders never collide', async () => {
    MOCK_UPSERT_EVENT.mockClear();
    const { container } = render(<EventManager />);

    fireEvent.click(screen.getByRole('button', { name: /Create New Event/i }));

    const nameInput = container.querySelector('form input.input') as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: 'Dup Test' } });
    const deadlineInput = container.querySelector('input[type="datetime-local"]') as HTMLInputElement;
    fireEvent.change(deadlineInput, { target: { value: '2027-03-01T10:00' } });

    fireEvent.click(screen.getByRole('button', { name: /Add Additional File Upload/i }));
    fireEvent.change(screen.getByLabelText(/Heading #1/i), { target: { value: 'Slides' } });
    fireEvent.click(screen.getByRole('button', { name: /Add Another File Upload/i }));
    fireEvent.change(screen.getByLabelText(/Heading #2/i), { target: { value: 'slides' } });

    fireEvent.submit(container.querySelector('form')!);
    expect(await screen.findByText(/Duplicate Additional Upload Heading/i)).toBeInTheDocument();
    expect(MOCK_UPSERT_EVENT).not.toHaveBeenCalled();
  });
});

describe('FinalSubmissionWizard Multi-Slot Enforcement', () => {
  it('renders multiple upload slots without (Optional) text and enforces required vs optional slots cleanly', () => {
    render(
      <FinalSubmissionWizard
        event={{ ...MOCK_EVENT_MULTI_EXTRA, requires_department: false }}
        submissionRound="prelims"
        onSuccess={vi.fn()}
      />,
    );

    expect(screen.getByText('Presentation Slides')).toBeInTheDocument();
    expect(screen.getByText('Ethics Form')).toBeInTheDocument();
    expect(screen.queryByText(/\(Optional\)/i)).toBeNull();

    const submitBtn = screen.getByRole('button', { name: /Submit Final Abstract/i });
    fireEvent.change(screen.getByLabelText(/Abstract Title/i), {
      target: { value: 'Clinical Outcome Study' },
    });
    fireEvent.change(screen.getByLabelText(/Upload Final Document/i), {
      target: {
        files: [new File(['%PDF-1.4'], 'abstract.pdf', { type: 'application/pdf' })],
      },
    });
    fireEvent.click(screen.getByRole('checkbox'));

    // Disabled until required Presentation Slides is attached (Ethics Form remains non-blocking)
    expect(submitBtn).toBeDisabled();

    fireEvent.change(screen.getByLabelText(/Presentation Slides/i), {
      target: {
        files: [
          new File(['pptx'], 'slides.pptx', {
            type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          }),
        ],
      },
    });
    expect(submitBtn).toBeEnabled();
  });

  it('keeps unsubmitted extra slots open inside SubmissionReceiptCard after primary submission', async () => {
    MOCK_UPLOAD_LATE_EXTRA.mockClear();
    const onUploaded = vi.fn();

    render(
      <SubmissionReceiptCard
        event={MOCK_EVENT_MULTI_EXTRA}
        submission={{
          id: 'sub-locked-1',
          event_id: MOCK_EVENT_MULTI_EXTRA.id,
          submission_round: 'prelims',
          title: 'Locked Primary Study',
          department: 'General Medicine',
          blind_code: 'ZK11Q',
          status: 'final',
          submission_version: 1,
          is_locked: true,
          drive_file_id: 'PRIMARY_FILE',
          drive_url: 'https://drive.google.com/file/d/PRIMARY_FILE/preview',
          submitted_at: new Date().toISOString(),
          reopen_reason: null,
          submission_files: [
            {
              id: 'sf-primary',
              file_slot: 'primary',
              file_slot_key: 'primary',
              slot_heading: null,
              original_filename: 'abstract.pdf',
              file_size_bytes: 1200,
              drive_preview_url: 'https://drive.google.com/file/d/PRIMARY_FILE/preview',
              uploaded_at: new Date().toISOString(),
              is_current: true,
            },
            {
              id: 'sf-slides',
              file_slot: 'extra',
              file_slot_key: 'slot-slides',
              slot_heading: 'Presentation Slides',
              original_filename: 'slides.pptx',
              file_size_bytes: 3400,
              drive_preview_url: 'https://drive.google.com/file/d/SLIDES/preview',
              uploaded_at: new Date().toISOString(),
              is_current: true,
            },
          ],
        }}
        onOpenViewer={vi.fn()}
        onUploaded={onUploaded}
      />,
    );

    // Submitted slot shows Read-Only View button; unsubmitted Ethics Form remains open to upload without "(Optional)" text
    expect(screen.getByRole('button', { name: /View Presentation Slides/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Upload Presentation Slides/i })).toBeNull();
    expect(screen.queryByText(/\(Optional\)/i)).toBeNull();

    const lateUploadBtn = screen.getByRole('button', { name: /Upload Ethics Form/i });
    expect(lateUploadBtn).toBeDisabled();

    const lateFile = new File(['%PDF-1.4'], 'ethics.pdf', { type: 'application/pdf' });
    fireEvent.change(screen.getByLabelText(/Ethics Form/i), { target: { files: [lateFile] } });
    expect(lateUploadBtn).toBeEnabled();

    fireEvent.click(lateUploadBtn);
    await waitFor(() => expect(MOCK_UPLOAD_LATE_EXTRA).toHaveBeenCalledTimes(1));
    expect(MOCK_UPLOAD_LATE_EXTRA).toHaveBeenCalledWith({
      submissionId: 'sub-locked-1',
      extraFiles: [{ slotKey: 'slot-consent', file: lateFile }],
    });
    expect(onUploaded).toHaveBeenCalledTimes(1);
  });
});

describe('ScreeningWorkspace & Sandbox Judge Visibility Isolation', () => {
  it('switches across Primary Submission and multiple heading tabs cleanly', async () => {
    render(
      <MemoryRouter>
        <ScreeningWorkspace />
      </MemoryRouter>,
    );

    const primaryTab = await screen.findByRole('tab', { name: /Primary Submission/i });
    const slidesTab = screen.getByRole('tab', { name: /Presentation Slides/i });
    const posterTab = screen.getByRole('tab', { name: /Annotated Poster/i });
    expect(primaryTab).toHaveAttribute('aria-selected', 'true');

    fireEvent.click(slidesTab);
    await waitFor(() => {
      const iframe = document.querySelector('.preview-frame-stage iframe') as HTMLIFrameElement | null;
      expect(iframe?.src).toContain('EXTRA_SLIDES_ID');
    });

    fireEvent.click(posterTab);
    await waitFor(() => {
      const iframe = document.querySelector('.preview-frame-stage iframe') as HTMLIFrameElement | null;
      expect(iframe?.src).toContain('EXTRA_POSTER_ID');
    });
  });

  it('hides extra files with judges_can_view=false from localSandbox.fetchJudgeQueue while preserving them in fetchTeamHeadQueue', () => {
    const created = localSandbox.upsertEvent({
      name: 'Dual Slot Sandbox Event',
      submission_type: 'document',
      accepted_extensions: ['.pdf'],
      extra_upload_slots: [
        {
          id: 'slot-visible',
          heading: 'Visible Slides',
          description: null,
          required: false,
          judges_can_view: true,
          accepted_extensions: ['.pdf'],
          max_file_size_bytes: 5 * 1024 * 1024,
        },
        {
          id: 'slot-secret',
          heading: 'Confidential Ethics',
          description: null,
          required: false,
          judges_can_view: false,
          accepted_extensions: ['.pdf'],
          max_file_size_bytes: 5 * 1024 * 1024,
        },
      ],
    });

    // Assign current admin as both judge & team_head on the sandbox event and upload dual extra files
    localSandbox.assignEventRoleByEmail({
      eventId: created.id,
      email: 'admin@kriti2027.local',
      fullName: 'Dr. Admin Coordinator',
      role: 'judge',
    });
    localSandbox.assignEventRoleByEmail({
      eventId: created.id,
      email: 'admin@kriti2027.local',
      fullName: 'Dr. Admin Coordinator',
      role: 'team_head',
    });

    localSandbox.submitFinalAbstract({
      eventId: created.id,
      submissionRound: 'prelims',
      abstractTitle: 'Visibility Isolation Study',
      department: 'General Medicine',
      file: new File(['%PDF-1.4'], 'main.pdf', { type: 'application/pdf' }),
      extraFiles: [
        { slotKey: 'slot-visible', file: new File(['%PDF-1.4'], 'slides.pdf') },
        { slotKey: 'slot-secret', file: new File(['%PDF-1.4'], 'ethics.pdf') },
      ],
    });

    const judgeQueue = localSandbox.fetchJudgeQueue(created.id, 'prelims');
    expect(judgeQueue).toHaveLength(1);
    expect(judgeQueue[0].extra_files?.map((f) => f.heading)).toEqual(['Visible Slides']);

    const teamHeadQueue = localSandbox.fetchTeamHeadQueue(created.id, 'prelims');
    expect(teamHeadQueue).toHaveLength(1);
    expect(teamHeadQueue[0].extra_files?.map((f) => f.heading)).toEqual([
      'Visible Slides',
      'Confidential Ethics',
    ]);
  });
});
