import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { FinalSubmissionWizard } from '../../src/components/participant/FinalSubmissionWizard';
import { RubricPanel } from '../../src/components/screening/RubricPanel';
import { StructuredCopyReader } from '../../src/components/screening/StructuredCopyReader';
import { EventRecord } from '../../src/types/domain';

const MOCK_EVENT: EventRecord = {
  id: 'ev-1',
  slug: 'kriti-2027',
  name: 'KRITI 2027',
  description: 'Annual Medical Conference',
  round_mode: 'prelims_and_finals',
  submission_type: 'document',
  preview_mode: 'drive_preview',
  expose_in_chronicles: false,
  requires_abstract_title: true,
  requires_department: true,
  accepted_extensions: ['.doc', '.docx'],
  max_file_size_bytes: 5 * 1024 * 1024,
  submission_deadline: new Date(Date.now() + 86_400_000).toISOString(),
  finals_submission_open: false,
  finals_submission_type: 'document',
  finals_accepted_extensions: ['.doc', '.docx'],
  finals_max_file_size_bytes: 5 * 1024 * 1024,
  finals_deadline: null,
  status: 'active',
  allow_reevaluation: true,
  allow_cross_judge_scores: false,
  created_at: new Date().toISOString(),
};

describe('FinalSubmissionWizard', () => {
  it('keeps Submit Final Abstract disabled until title, canonical department, valid file, and acknowledgement are provided', () => {
    render(
      <FinalSubmissionWizard
        event={MOCK_EVENT}
        submissionRound="prelims"
        onSuccess={vi.fn()}
      />,
    );

    const submitBtn = screen.getByRole('button', { name: /Submit Final Abstract/i });
    expect(submitBtn).toBeDisabled();

    fireEvent.change(screen.getByLabelText(/Abstract Title/i), {
      target: { value: 'Body-Mind Responses in Students' },
    });
    expect(submitBtn).toBeDisabled();

    const fileInput = screen.getByLabelText(/Upload Final Document/i);
    const validFile = new File(['dummy docx'], 'abstract.docx', {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
    fireEvent.change(fileInput, { target: { files: [validFile] } });
    expect(submitBtn).toBeDisabled();

    const checkbox = screen.getByRole('checkbox');
    fireEvent.click(checkbox);
    expect(submitBtn).toBeDisabled();

    fireEvent.change(screen.getByLabelText(/Medical College \/ Hospital Department/i), {
      target: { value: 'General Medicine' },
    });
    expect(submitBtn).toBeEnabled();
  });
});

describe('StructuredCopyReader (Kakatiya Chronicles)', () => {
  it('renders paragraph copy buttons, isolated image cards, QR code with Copy QR Image, and Open GDrive Preview link', async () => {
    render(
      <StructuredCopyReader
        status="ready"
        driveFileId="1234567890ABCDEF"
        previewUrl="https://drive.google.com/file/d/1234567890ABCDEF/preview"
        blocks={[
          { type: 'paragraph', index: 0, text: 'First clean paragraph without breaks.' },
          {
            type: 'image',
            index: 1,
            filename: 'figure1.png',
            mimeType: 'image/png',
            width: 800,
            height: 600,
            driveFileId: 'IMG123',
            viewUrl: 'https://drive.google.com/uc?export=view&id=IMG123',
          },
        ]}
      />,
    );

    expect(screen.getByText('First clean paragraph without breaks.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Copy Image/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open GDrive Preview/i })).toHaveAttribute(
      'href',
      'https://drive.google.com/file/d/1234567890ABCDEF/preview',
    );
    await waitFor(() => {
      expect(screen.getByAltText('Drive Preview QR Code')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Copy QR Image/i })).toBeInTheDocument();
    });
  });
});

describe('RubricPanel Re-evaluate modal reset', () => {
  it('closes the Re-evaluate confirmation dialog when switching submissions/events', () => {
    const { rerender } = render(
      <RubricPanel
        submissionId="sub-1"
        rubricTitle="Rubric"
        criteria={[]}
        allowReevaluation={true}
        existingEvaluationId="eval-1"
        existingScores={[]}
        existingOverallComment={null}
        progressLabel="Document 1 of 2"
        onSubmitEvaluation={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Re-evaluate/i }));
    expect(screen.getByText(/Confirm Re-evaluation/i)).toBeInTheDocument();

    rerender(
      <RubricPanel
        submissionId="sub-2"
        rubricTitle="Rubric"
        criteria={[]}
        allowReevaluation={true}
        existingEvaluationId="eval-2"
        existingScores={[]}
        existingOverallComment={null}
        progressLabel="Document 1 of 1"
        onSubmitEvaluation={vi.fn()}
      />,
    );

    expect(screen.queryByText(/Confirm Re-evaluation/i)).not.toBeInTheDocument();
  });
});

