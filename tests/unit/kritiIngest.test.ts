import { describe, expect, it } from 'vitest';
import {
  canReplaceSubmission,
  checkKritiDriveSource,
  exportStatusFor,
  KritiHttpError,
  parseIngestPayload,
  structuredContentFor,
  titleFor,
  usesKritiDrive,
} from '../../supabase/functions/_shared/kritiIngest';

const base = {
  external_ref: 'SUB-AB12CD',
  external_source: 'kriti',
  event_key: 'ug-poster-infographics',
  round: 'prelims',
  action: 'submitted',
  submitted_at: '2026-12-10T09:30:00.000Z',
  title: 'A rare case',
  participant: { name: 'Asha Rao', email: 'asha@example.invalid', college: 'GMC X' },
  texts: [{ key: 'abstract', label: 'Abstract', text: 'First paragraph.\n\nSecond paragraph.' }],
  files: [{ item_key: 'poster', filename: 'poster.pdf', mime: 'application/pdf', bytes: 1200, sha256: 'a'.repeat(64), url: 'https://example.invalid/x.pdf' }],
};

describe('parseIngestPayload', () => {
  it('accepts a full payload and keeps only the contract fields', () => {
    const p = parseIngestPayload(base);
    expect(p.external_ref).toBe('SUB-AB12CD');
    expect(p.files).toHaveLength(1);
    expect(p.texts[0].key).toBe('abstract');
  });

  it('defaults external_source to kriti and round to prelims', () => {
    const { external_source, round, ...rest } = base;
    const p = parseIngestPayload({ ...rest, action: 'submitted' });
    expect(p.external_source).toBe('kriti');
    expect(p.round).toBe('prelims');
  });

  it('refuses missing required fields, a bad email, a bad round or action', () => {
    const cases = [
      { external_ref: '' },
      { event_key: '' },
      { participant: { name: 'A', email: 'not-an-email' } },
      { round: 'semifinal' },
      { action: 'deleted' },
      { submitted_at: 'yesterday' },
    ];
    for (const patch of cases) {
      expect(() => parseIngestPayload({ ...base, ...patch })).toThrow(KritiHttpError);
    }
  });

  it('drops files that are not https links', () => {
    const p = parseIngestPayload({ ...base, files: [...base.files, { ...base.files[0], url: 'http://insecure.invalid/x.pdf' }] });
    expect(p.files).toHaveLength(1);
  });
});

describe('parseIngestPayload: Drive videos sent by file id', () => {
  const video = { item_key: 'video', filename: 'video.mp4', mime: 'video/mp4', bytes: 300_000_000, drive_file_id: '1AbC_d-Ef9' };

  it('keeps a file sent by drive_file_id with no url', () => {
    const p = parseIngestPayload({ ...base, files: [...base.files, video] });
    expect(p.files).toHaveLength(2);
    expect(p.files[1]).toMatchObject({ item_key: 'video', drive_file_id: '1AbC_d-Ef9' });
    expect(p.files[1].url).toBeUndefined();
    expect(usesKritiDrive(p)).toBe(true);
    expect(usesKritiDrive(parseIngestPayload(base))).toBe(false);
  });

  it('drops a drive_file_id that is not a Drive id, and a file with neither a link nor an id', () => {
    const p = parseIngestPayload({
      ...base,
      files: [
        { ...video, drive_file_id: "x' or name contains '" },
        { ...video, drive_file_id: '../etc' },
        { item_key: 'video', filename: 'video.mp4', mime: 'video/mp4', bytes: 10 },
      ],
    });
    expect(p.files).toHaveLength(0);
  });
});

describe('checkKritiDriveSource', () => {
  const MB = 1024 * 1024;
  const ok = {
    file: { filename: 'video.mp4', mime: 'video/mp4', bytes: 300 * MB },
    meta: { id: 'VID12345', name: 'clip.mp4', mimeType: 'video/mp4', size: 300 * MB, parents: ['KRITI_EVENT_FOLDER'], trashed: false },
    parentParents: ['KRITI_ROOT'],
    kritiRootFolderId: 'KRITI_ROOT',
    acceptedExtensions: ['.mp4', '.mov'],
    maxBytes: 500 * MB,
  };
  const codeOf = (patch: Record<string, unknown>) => {
    try {
      checkKritiDriveSource({ ...ok, ...patch } as typeof ok);
      return 'accepted';
    } catch (err) {
      return err instanceof KritiHttpError ? `${err.status} ${err.code}` : String(err);
    }
  };

  it('accepts a video that sits in a KRITI upload folder and gives its canonical mime', () => {
    expect(checkKritiDriveSource(ok)).toEqual({ mimeType: 'video/mp4' });
  });

  it('refuses everything while the KRITI Drive folder is not configured (fail closed, retryable)', () => {
    expect(codeOf({ kritiRootFolderId: '' })).toBe('503 DRIVE_NOT_CONFIGURED');
  });

  it('refuses a file outside the KRITI upload folders, such as a stored submission', () => {
    expect(codeOf({ parentParents: ['SOME_ROUND_FOLDER'] })).toBe('400 DRIVE_SOURCE_REFUSED');
    expect(codeOf({ parentParents: [] })).toBe('400 DRIVE_SOURCE_REFUSED');
    expect(codeOf({ meta: { ...ok.meta, parents: ['KRITI_ROOT'] }, parentParents: ['ABOVE_ROOT'] })).toBe('400 DRIVE_SOURCE_REFUSED');
  });

  it('refuses a trashed file, a file over the video limit, and one whose size changed since it was sent', () => {
    expect(codeOf({ meta: { ...ok.meta, trashed: true } })).toBe('400 FILE_UNAVAILABLE');
    expect(codeOf({ maxBytes: 100 * MB })).toBe('400 FILE_TOO_LARGE');
    expect(codeOf({ meta: { ...ok.meta, size: 299 * MB } })).toBe('400 CHECKSUM_MISMATCH');
  });

  it('refuses a format the event does not accept, or a file Drive does not see as a video', () => {
    expect(codeOf({ acceptedExtensions: ['.mov'] })).toBe('400 FILE_TYPE_REFUSED');
    expect(codeOf({ meta: { ...ok.meta, mimeType: 'text/html' } })).toBe('400 FILE_TYPE_REFUSED');
  });
});

describe('structuredContentFor', () => {
  it('turns a text answer into paragraph blocks the reader understands', () => {
    const c = structuredContentFor([{ key: 'abstract', label: 'Abstract', text: 'One.\n\nTwo.' }]);
    expect(c.blocks).toEqual([
      { type: 'paragraph', index: 0, text: 'Abstract' },
      { type: 'paragraph', index: 1, text: 'One.' },
      { type: 'paragraph', index: 2, text: 'Two.' },
    ]);
  });

  it('is empty for no texts', () => {
    expect(structuredContentFor([])).toEqual({ blocks: [] });
  });
});

describe('titleFor', () => {
  it('uses the given title, else the blind code', () => {
    expect(titleFor({ title: 'A rare case' })).toBe('A rare case');
    expect(titleFor({ title: '   ' }, 'K7Q2M')).toBe('Submission K7Q2M');
  });
});

describe('canReplaceSubmission', () => {
  it('allows a resend only for a final or archived row, never while judging', () => {
    expect(canReplaceSubmission('final')).toBe(true);
    expect(canReplaceSubmission('archived')).toBe(true);
    for (const s of ['under_evaluation', 'evaluation_completed', 'uploading', 'draft', 'administratively_reopened']) {
      expect(canReplaceSubmission(s)).toBe(false);
    }
  });
});

describe('exportStatusFor', () => {
  it('maps the shortlist truth, never evaluation_completed alone', () => {
    expect(exportStatusFor({ isFinalist: true, publishedAt: '2026-12-20T00:00:00Z', submissionStatus: 'final', round: 'prelims' })).toBe('shortlisted');
    expect(exportStatusFor({ isFinalist: false, publishedAt: '2026-12-20T00:00:00Z', submissionStatus: 'final', round: 'prelims' })).toBe('not_selected');
    expect(exportStatusFor({ isFinalist: false, publishedAt: null, submissionStatus: 'evaluation_completed', round: 'prelims' })).toBe('under_review');
    expect(exportStatusFor({ isFinalist: true, publishedAt: null, submissionStatus: 'final', round: 'finals' })).toBe('under_review');
  });
});
