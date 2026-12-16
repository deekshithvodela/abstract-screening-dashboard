import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Eye,
  EyeOff,
  FileText,
  Image as ImageIcon,
  ListChecks,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { useEventContext } from '../../hooks/useEventContext';
import {
  fetchActiveRubric,
  publishNewRubricVersion,
  upsertEvent,
} from '../../services/eventService';
import { triggerChroniclesEventBackfill } from '../../services/evaluationService';
import {
  ALL_EXTENDED_FILE_EXTENSIONS,
  DEFAULT_DOCUMENT_EXTENSIONS,
  DEFAULT_VIDEO_EXTENSIONS,
  FILE_TYPE_OPTIONS,
  FileTypeOption,
  isOptionChecked,
  resolveEventExtraUploadSlots,
  toggleFileTypeOption,
  VIDEO_FILE_TYPE_OPTIONS,
  VIDEO_MAX_SIZE_PRESETS_MB,
} from '../../config/fileTypes';
import {
  ChroniclesDisplayMode,
  CriterionType,
  EventRecord,
  EventRoundMode,
  EventStatus,
  ExtraUploadSlotConfig,
  JudgingCriterion,
  PreviewMode,
  SubmissionRound,
  SubmissionType,
} from '../../types/domain';
import { ConfirmModal } from '../common/ConfirmModal';
import { StatusBadge } from '../common/StatusBadge';

function FileFormatCheckboxes({
  label,
  selectedExtensions,
  onChange,
  options = FILE_TYPE_OPTIONS,
}: {
  label: string;
  selectedExtensions: string[];
  onChange: (next: string[]) => void;
  options?: FileTypeOption[];
}) {
  return (
    <div style={{ marginTop: '12px' }}>
      <label className="field-label">{label}</label>
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: '8px 14px',
          padding: '10px 12px',
          border: '1px solid var(--border)',
          borderRadius: '6px',
          background: 'var(--surface-subtle)',
          fontSize: '12.5px',
        }}
      >
        {options.map((opt) => {
          const checked = isOptionChecked(selectedExtensions, opt);
          return (
            <label
              key={opt.id}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}
            >
              <input
                type="checkbox"
                checked={checked}
                onChange={(e) => onChange(toggleFileTypeOption(selectedExtensions, opt, e.target.checked, options))}
              />
              <span>{opt.label}</span>
            </label>
          );
        })}
      </div>
    </div>
  );
}

interface DraftCriterion {
  name: string;
  description: string;
  criterion_type: CriterionType;
  min_score: number;
  max_score: number;
  weight: number;
  is_mandatory: boolean;
  comment_required: boolean;
}

const DEFAULT_CRITERIA: DraftCriterion[] = [
  {
    name: 'Relevance and significance',
    description: '',
    criterion_type: 'numeric_scale',
    min_score: 1,
    max_score: 10,
    weight: 1,
    is_mandatory: true,
    comment_required: false,
  },
  {
    name: 'Scientific content and accuracy',
    description: '',
    criterion_type: 'numeric_scale',
    min_score: 1,
    max_score: 10,
    weight: 1,
    is_mandatory: true,
    comment_required: false,
  },
];

interface EventManagerProps {
  onNavigateTab?: (tab: 'participants' | 'submissions' | 'roles') => void;
}

export function EventManager({ onNavigateTab }: EventManagerProps) {
  const { events, selectedEventId, refreshEvents } = useEventContext();
  const formRef = useRef<HTMLFormElement>(null);
  const rubricRef = useRef<HTMLDivElement>(null);
  const [eventPanelOpen, setEventPanelOpen] = useState(false);
  const [rubricPanelOpen, setRubricPanelOpen] = useState(false);
  const [archiveTarget, setArchiveTarget] = useState<EventRecord | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [description, setDescription] = useState('');
  const [roundMode, setRoundMode] = useState<EventRoundMode>('single_round');
  const [submissionType, setSubmissionType] = useState<SubmissionType>('document');
  const [previewMode, setPreviewMode] = useState<PreviewMode>('drive_preview');
  const [exposeInChronicles, setExposeInChronicles] = useState(false);
  const [chroniclesDisplayMode, setChroniclesDisplayMode] =
    useState<ChroniclesDisplayMode>('structured_text');
  const [chroniclesRound, setChroniclesRound] = useState<SubmissionRound>('prelims');
  const [requiresTitle, setRequiresTitle] = useState(true);
  const [requiresDepartment, setRequiresDepartment] = useState(false);
  const [maxMb, setMaxMb] = useState(5);
  const [videoMaxMb, setVideoMaxMb] = useState(100);
  const [acceptedExtensions, setAcceptedExtensions] = useState<string[]>(DEFAULT_DOCUMENT_EXTENSIONS);
  const [deadline, setDeadline] = useState('');
  const [finalsSubmissionType, setFinalsSubmissionType] = useState<SubmissionType>('document');
  const [finalsVideoMaxMb, setFinalsVideoMaxMb] = useState(100);
  const [finalsAcceptedExtensions, setFinalsAcceptedExtensions] = useState<string[]>(
    DEFAULT_DOCUMENT_EXTENSIONS,
  );
  const [finalsDeadline, setFinalsDeadline] = useState('');
  const [finalsOpen, setFinalsOpen] = useState(false);
  const [extraSlots, setExtraSlots] = useState<ExtraUploadSlotConfig[]>([]);
  const [status, setStatus] = useState<EventStatus>('active');
  const [allowReeval, setAllowReeval] = useState(true);
  const [allowCrossJudge, setAllowCrossJudge] = useState(false);

  // Rubric management
  const [rubricEventId, setRubricEventId] = useState<string>('');
  const [rubricRound, setRubricRound] = useState<SubmissionRound>('prelims');
  const [rubricTitle, setRubricTitle] = useState('Evaluation Rubric');
  const [criteria, setCriteria] = useState<DraftCriterion[]>(DEFAULT_CRITERIA);
  const [msg, setMsg] = useState<{ text: string; type: 'success' | 'error' } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!rubricEventId && events.length > 0) {
      setRubricEventId(selectedEventId || events[0].id);
    }
  }, [events, rubricEventId, selectedEventId]);

  const rubricEventObj = events.find((ev) => ev.id === rubricEventId) ?? null;
  useEffect(() => {
    if (rubricEventObj && rubricEventObj.round_mode !== 'prelims_and_finals' && rubricRound === 'finals') {
      setRubricRound('prelims');
    }
  }, [rubricEventObj, rubricRound]);

  const totalCriteriaWeight = useMemo(
    () =>
      criteria.reduce(
        (sum, c) => sum + (Number.isFinite(Number(c.weight)) ? Number(c.weight) : 0),
        0,
      ),
    [criteria],
  );

  useEffect(() => {
    if (!rubricEventId) return;
    fetchActiveRubric(rubricEventId, rubricRound)
      .then((rv) => {
        if (rv) {
          setRubricTitle(rv.title);
          setCriteria(
            (rv.judging_criteria ?? []).map((c: JudgingCriterion) => ({
              name: c.name,
              description: c.description ?? '',
              criterion_type: c.criterion_type,
              min_score: Number(c.min_score),
              max_score: Number(c.max_score),
              weight: Number(c.weight),
              is_mandatory: c.is_mandatory,
              comment_required: c.comment_required,
            })),
          );
        } else {
          setRubricTitle(`Rubric (${rubricRound})`);
          setCriteria(DEFAULT_CRITERIA);
        }
      })
      .catch(() => undefined);
  }, [rubricEventId, rubricRound]);

  const loadEventForEdit = (ev: EventRecord) => {
    setEditingId(ev.id);
    setName(ev.name);
    setSlug(ev.slug);
    setDescription(ev.description ?? '');
    setRoundMode(ev.round_mode);
    setSubmissionType(ev.submission_type);
    setPreviewMode(ev.preview_mode);
    setExposeInChronicles(Boolean(ev.expose_in_chronicles));
    setChroniclesDisplayMode(ev.chronicles_display_mode ?? 'structured_text');
    setChroniclesRound(ev.chronicles_round ?? 'prelims');
    setRequiresTitle(ev.requires_abstract_title);
    setRequiresDepartment(ev.requires_department !== false);
    setMaxMb(Math.round((ev.max_file_size_bytes / (1024 * 1024)) * 100) / 100);
    setVideoMaxMb(
      Math.round(((ev.video_max_file_size_bytes ?? 100 * 1024 * 1024) / (1024 * 1024)) * 100) / 100,
    );
    setAcceptedExtensions(
      ev.accepted_extensions?.length
        ? ev.accepted_extensions
        : ev.submission_type === 'video_file'
          ? DEFAULT_VIDEO_EXTENSIONS
          : DEFAULT_DOCUMENT_EXTENSIONS,
    );
    setDeadline(ev.submission_deadline.slice(0, 16));
    setFinalsSubmissionType(ev.finals_submission_type);
    setFinalsVideoMaxMb(
      Math.round(((ev.finals_video_max_file_size_bytes ?? 100 * 1024 * 1024) / (1024 * 1024)) * 100) /
        100,
    );
    setFinalsAcceptedExtensions(
      ev.finals_accepted_extensions?.length
        ? ev.finals_accepted_extensions
        : ev.finals_submission_type === 'video_file'
          ? DEFAULT_VIDEO_EXTENSIONS
          : DEFAULT_DOCUMENT_EXTENSIONS,
    );
    setFinalsDeadline(ev.finals_deadline ? ev.finals_deadline.slice(0, 16) : '');
    setFinalsOpen(ev.finals_submission_open);
    setExtraSlots(resolveEventExtraUploadSlots(ev));
    setStatus(ev.status);
    setAllowReeval(ev.allow_reevaluation);
    setAllowCrossJudge(ev.allow_cross_judge_scores);
    setEventPanelOpen(true);
    window.setTimeout(() => {
      formRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    }, 30);
  };

  const handleConfirmArchive = async () => {
    if (!archiveTarget) return;
    setSaving(true);
    try {
      await upsertEvent({ id: archiveTarget.id, status: 'archived' });
      setMsg({ text: `Archived event "${archiveTarget.name}".`, type: 'success' });
      setArchiveTarget(null);
      await refreshEvents();
    } catch (err) {
      setMsg({ text: err instanceof Error ? err.message : 'Failed archiving event', type: 'error' });
    } finally {
      setSaving(false);
    }
  };

  const resetForm = () => {
    setEditingId(null);
    setEventPanelOpen(false);
    setName('');
    setSlug('');
    setDescription('');
    setRoundMode('single_round');
    setSubmissionType('document');
    setPreviewMode('drive_preview');
    setExposeInChronicles(false);
    setChroniclesDisplayMode('structured_text');
    setChroniclesRound('prelims');
    setRequiresTitle(true);
    setRequiresDepartment(false);
    setMaxMb(5);
    setVideoMaxMb(100);
    setAcceptedExtensions(DEFAULT_DOCUMENT_EXTENSIONS);
    setDeadline('');
    setFinalsSubmissionType('document');
    setFinalsVideoMaxMb(100);
    setFinalsAcceptedExtensions(DEFAULT_DOCUMENT_EXTENSIONS);
    setFinalsDeadline('');
    setFinalsOpen(false);
    setExtraSlots([]);
    setStatus('active');
    setAllowReeval(true);
    setAllowCrossJudge(false);
  };

  const runEventChroniclesBackfill = async (
    eventId: string,
  ): Promise<{ extractedTotal: number; error: string | null }> => {
    let extractedTotal = 0;
    try {
      let remaining = 1;
      let pass = 0;
      while (remaining > 0 && pass < 10) {
        const batchRes = await triggerChroniclesEventBackfill(eventId);
        extractedTotal += batchRes.extractedCount;
        remaining = batchRes.remainingCount;
        pass++;
        if (batchRes.processedCount === 0) break;
      }
      return { extractedTotal, error: null };
    } catch (err) {
      return {
        extractedTotal,
        error: err instanceof Error ? err.message : 'Automatic extraction failed',
      };
    }
  };

  const addExtraUploadSlot = () => {
    setExtraSlots((prev) => [
      ...prev,
      {
        id: `slot-${Date.now()}-${prev.length + 1}`,
        heading: '',
        description: null,
        required: false,
        judges_can_view: true,
        include_in_prelims: true,
        include_in_finals: true,
        accepted_extensions: ALL_EXTENDED_FILE_EXTENSIONS,
        max_file_size_bytes: 10 * 1024 * 1024,
      },
    ]);
  };

  const updateExtraUploadSlot = (
    idx: number,
    patch: Partial<ExtraUploadSlotConfig>,
  ) => {
    setExtraSlots((prev) =>
      prev.map((slot, i) => (i === idx ? { ...slot, ...patch } : slot)),
    );
  };

  const removeExtraUploadSlot = (idx: number) => {
    setExtraSlots((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleSaveEvent = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setMsg(null);
    try {
      if (submissionType === 'document' && acceptedExtensions.length === 0) {
        throw new Error('Select at least one accepted file format for Prelims / Main submissions.');
      }
      if (
        roundMode === 'prelims_and_finals' &&
        finalsSubmissionType === 'document' &&
        finalsAcceptedExtensions.length === 0
      ) {
        throw new Error('Select at least one accepted file format for Finals submissions.');
      }

      const seenSlotHeadings = new Set<string>();
      const normalizedExtraSlots: ExtraUploadSlotConfig[] = extraSlots.map((slot, idx) => {
        const heading = slot.heading.trim();
        if (heading.length < 2) {
          throw new Error(
            `Additional Upload #${idx + 1} requires a Heading (at least 2 characters)—it also names the Drive subfolder.`,
          );
        }
        const normalizedKey = heading.toLowerCase();
        if (seenSlotHeadings.has(normalizedKey)) {
          throw new Error(
            `Duplicate Additional Upload Heading "${heading}". Give each upload option a distinct heading so Drive subfolders do not collide.`,
          );
        }
        seenSlotHeadings.add(normalizedKey);
        if (!slot.accepted_extensions || slot.accepted_extensions.length === 0) {
          throw new Error(`Select at least one accepted file format for "${heading}".`);
        }
        const includeInPrelims = slot.include_in_prelims !== false;
        const includeInFinals = slot.include_in_finals !== false;
        if (roundMode === 'prelims_and_finals' && !includeInPrelims && !includeInFinals) {
          throw new Error(`Select Prelims, Finals, or both for "${heading}".`);
        }
        if (roundMode === 'single_round' && !includeInPrelims) {
          throw new Error(`Additional upload "${heading}" must be enabled for the Prelims / Main round.`);
        }
        return {
          ...slot,
          id: slot.id?.trim() || `slot-${idx + 1}`,
          heading,
          description: slot.description?.trim() || null,
          include_in_prelims: includeInPrelims,
          include_in_finals: includeInFinals,
          max_file_size_bytes: Math.max(1024 * 1024, Math.round(slot.max_file_size_bytes || 10 * 1024 * 1024)),
        };
      });
      const firstSlot = normalizedExtraSlots[0] ?? null;

      const generatedSlug =
        slug.trim() ||
        name
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '');

      const savedEvent = await upsertEvent({
        ...(editingId ? { id: editingId } : {}),
        name: name.trim(),
        slug: generatedSlug,
        description: description.trim() || null,
        round_mode: roundMode,
        submission_type: submissionType,
        preview_mode: previewMode,
        expose_in_chronicles: exposeInChronicles,
        chronicles_display_mode: chroniclesDisplayMode,
        chronicles_round: roundMode === 'prelims_and_finals' ? chroniclesRound : 'prelims',
        requires_abstract_title: requiresTitle,
        requires_department: requiresDepartment,
        accepted_extensions: submissionType === 'video_link' ? [] : acceptedExtensions,
        max_file_size_bytes: Math.round(maxMb * 1024 * 1024),
        video_max_file_size_bytes: Math.round(videoMaxMb * 1024 * 1024),
        submission_deadline: new Date(deadline).toISOString(),
        finals_submission_type: finalsSubmissionType,
        finals_accepted_extensions:
          finalsSubmissionType === 'video_link' ? [] : finalsAcceptedExtensions,
        finals_video_max_file_size_bytes: Math.round(finalsVideoMaxMb * 1024 * 1024),
        finals_deadline: finalsDeadline ? new Date(finalsDeadline).toISOString() : null,
        finals_submission_open: finalsOpen,
        extra_upload_slots: normalizedExtraSlots,
        extra_upload_enabled: normalizedExtraSlots.length > 0,
        extra_upload_required: firstSlot?.required ?? false,
        extra_upload_heading: firstSlot?.heading ?? null,
        extra_upload_description: firstSlot?.description ?? null,
        extra_upload_accepted_extensions:
          firstSlot?.accepted_extensions ?? ALL_EXTENDED_FILE_EXTENSIONS,
        extra_upload_max_file_size_bytes:
          firstSlot?.max_file_size_bytes ?? 10 * 1024 * 1024,
        status,
        allow_reevaluation: allowReeval,
        allow_cross_judge_scores: allowCrossJudge,
      });

      const backfill =
        (exposeInChronicles && chroniclesDisplayMode !== 'image') || previewMode === 'structured_copy'
          ? await runEventChroniclesBackfill(savedEvent.id)
          : { extractedTotal: 0, error: null };

      await refreshEvents();
      const baseMsg = editingId ? 'Event updated.' : 'Event created.';
      if (backfill.error) {
        setMsg({
          text: `${baseMsg} Automatic extraction note: ${backfill.error}`,
          type: 'success',
        });
      } else if (backfill.extractedTotal > 0) {
        setMsg({
          text: `${baseMsg} Automatically extracted ${backfill.extractedTotal} existing submission(s) for structured reader & Chronicles.`,
          type: 'success',
        });
      } else {
        setMsg({ text: baseMsg, type: 'success' });
      }
      resetForm();
    } catch (err) {
      setMsg({ text: err instanceof Error ? err.message : 'Failed saving event', type: 'error' });
    } finally {
      setSaving(false);
    }
  };

  const moveCriterion = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= criteria.length) return;
    const copy = [...criteria];
    const [item] = copy.splice(idx, 1);
    copy.splice(target, 0, item);
    setCriteria(copy);
  };

  const handlePublishRubric = async () => {
    if (!rubricEventId) return;
    setSaving(true);
    setMsg(null);
    try {
      await publishNewRubricVersion({
        eventId: rubricEventId,
        submissionRound: rubricRound,
        title: rubricTitle.trim() || 'Rubric',
        criteria: criteria.map((c, idx) => ({ ...c, sort_order: idx })),
      });
      setMsg({
        text: 'Published new active rubric version (historical evaluations remain safely linked to previous versions).',
        type: 'success',
      });
    } catch (err) {
      setMsg({ text: err instanceof Error ? err.message : 'Failed publishing rubric', type: 'error' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      {msg && <div className={`alert ${msg.type}`}>{msg.text}</div>}

      {/* Events List */}
      <div className="card">
        <div className="section-header">
          <div>
            <h2 style={{ fontSize: '17px' }}>Configured Events ({events.length})</h2>
            <p style={{ fontSize: '12px', color: 'var(--text-muted)', fontWeight: 400 }}>
              Click <strong>+ Create New Event</strong>, or choose <strong>Edit</strong> /{' '}
              <strong>Rubric</strong> on any event row to configure settings and judging criteria.
            </p>
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => {
                if (eventPanelOpen && !editingId) {
                  setEventPanelOpen(false);
                } else {
                  resetForm();
                  setEventPanelOpen(true);
                  window.setTimeout(() => {
                    formRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
                  }, 30);
                }
              }}
            >
              {eventPanelOpen && !editingId ? (
                <>
                  <X size={14} aria-hidden="true" /> Close Form
                </>
              ) : (
                <>
                  <Plus size={14} aria-hidden="true" /> Create New Event
                </>
              )}
            </button>
            <button
              type="button"
              className={`btn btn-sm ${rubricPanelOpen ? 'btn-primary' : ''}`}
              onClick={() => {
                setRubricPanelOpen((v) => {
                  const next = !v;
                  if (next) {
                    window.setTimeout(() => {
                      rubricRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
                    }, 30);
                  }
                  return next;
                });
              }}
            >
              <ListChecks size={14} aria-hidden="true" />{' '}
              {rubricPanelOpen ? 'Close Rubric Builder' : 'Rubric Builder'}
            </button>
            {onNavigateTab && (
              <>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => onNavigateTab('participants')}
                >
                  Import Delegates →
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => onNavigateTab('roles')}
                >
                  Assign Judges →
                </button>
              </>
            )}
          </div>
        </div>
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Event</th>
                <th>Rounds</th>
                <th>Type &amp; Preview</th>
                <th>Kakatiya Chronicles</th>
                <th>Deadline</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {events.map((ev) => {
                const subTypeLabel =
                  ev.submission_type === 'video_file'
                    ? 'Video File Upload'
                    : ev.submission_type === 'video_link'
                      ? 'Drive Video Link'
                      : 'Document Upload';
                const previewLabel =
                  ev.preview_mode === 'structured_copy' ? 'Chronicles Reader' : 'Drive Preview';
                return (
                  <tr key={ev.id}>
                    <td>
                      <strong>{ev.name}</strong>
                      <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{ev.slug}</div>
                    </td>
                    <td>
                      {ev.round_mode === 'prelims_and_finals' ? 'Prelims + Finals' : 'Single Round'}
                    </td>
                    <td>
                      <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                        <span className="status-badge info">{subTypeLabel}</span>
                        <span className="status-badge neutral">{previewLabel}</span>
                      </div>
                    </td>
                    <td>
                      {ev.submission_type === 'document' ||
                      (ev.round_mode === 'prelims_and_finals' &&
                        ev.finals_submission_type === 'document') ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', alignItems: 'flex-start' }}>
                          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                            <button
                              type="button"
                              aria-label={
                                ev.expose_in_chronicles
                                  ? 'Enabled (Click to Hide)'
                                  : 'Hidden (Click to Show)'
                              }
                              title={
                                ev.expose_in_chronicles
                                  ? 'Enabled in Chronicles (Click to Hide)'
                                  : 'Hidden from Chronicles (Click to Show)'
                              }
                              className={`btn btn-sm ${ev.expose_in_chronicles ? 'btn-primary' : ''}`}
                              onClick={async () => {
                                const enabling = !ev.expose_in_chronicles;
                                await upsertEvent({
                                  id: ev.id,
                                  expose_in_chronicles: enabling,
                                });
                                if (enabling && ev.chronicles_display_mode !== 'image') {
                                  const backfill = await runEventChroniclesBackfill(ev.id);
                                  if (backfill.extractedTotal > 0) {
                                    setMsg({
                                      text: `Enabled Chronicles for "${ev.name}" and extracted ${backfill.extractedTotal} existing submission(s).`,
                                      type: 'success',
                                    });
                                  } else if (backfill.error) {
                                    setMsg({
                                      text: `Enabled Chronicles for "${ev.name}". Note: ${backfill.error}`,
                                      type: 'success',
                                    });
                                  }
                                }
                                await refreshEvents();
                              }}
                            >
                              {ev.expose_in_chronicles ? 'Enabled' : 'Hidden'}
                            </button>
                            <button
                              type="button"
                              aria-label={`Chronicles display mode for ${ev.name}`}
                              aria-pressed={ev.chronicles_display_mode === 'image'}
                              title={
                                ev.chronicles_display_mode === 'image'
                                  ? 'Displaying PDFs / submissions as high-res copy-paste images in Kakatiya Chronicles (Click for Text + Media)'
                                  : 'Displaying extracted paragraphs & lists in Kakatiya Chronicles (Click to switch to High-Res Image Mode)'
                              }
                              className={`btn btn-sm ${ev.chronicles_display_mode === 'image' ? 'btn-primary' : ''}`}
                              onClick={async () => {
                                const nextMode: ChroniclesDisplayMode =
                                  ev.chronicles_display_mode === 'image' ? 'structured_text' : 'image';
                                await upsertEvent({
                                  id: ev.id,
                                  chronicles_display_mode: nextMode,
                                });
                                setMsg({
                                  text: `Kakatiya Chronicles display for "${ev.name}" set to ${
                                    nextMode === 'image'
                                      ? 'High-Res Copy-Paste Images'
                                      : 'Structured Text & Figures'
                                  }.`,
                                  type: 'success',
                                });
                                await refreshEvents();
                              }}
                            >
                              {ev.chronicles_display_mode === 'image' ? (
                                <>
                                  <ImageIcon size={13} aria-hidden="true" /> Mode: Image
                                </>
                              ) : (
                                <>
                                  <FileText size={13} aria-hidden="true" /> Mode: Text
                                </>
                              )}
                            </button>
                          </div>
                          {ev.round_mode === 'prelims_and_finals' && (
                            <div
                              className="plasma-subtabs"
                              role="group"
                              aria-label={`Chronicles round for ${ev.name}`}
                            >
                              <button
                                type="button"
                                className={`plasma-subtab ${
                                  (ev.chronicles_round ?? 'prelims') === 'prelims' ? 'active' : ''
                                }`}
                                aria-pressed={(ev.chronicles_round ?? 'prelims') === 'prelims'}
                                onClick={async () => {
                                  if ((ev.chronicles_round ?? 'prelims') === 'prelims') return;
                                  await upsertEvent({ id: ev.id, chronicles_round: 'prelims' });
                                  setMsg({
                                    text: `Kakatiya Chronicles for "${ev.name}" now displays Prelims submissions.`,
                                    type: 'success',
                                  });
                                  await refreshEvents();
                                }}
                              >
                                Prelims
                              </button>
                              <button
                                type="button"
                                className={`plasma-subtab ${
                                  ev.chronicles_round === 'finals' ? 'active' : ''
                                }`}
                                aria-pressed={ev.chronicles_round === 'finals'}
                                onClick={async () => {
                                  if (ev.chronicles_round === 'finals') return;
                                  await upsertEvent({ id: ev.id, chronicles_round: 'finals' });
                                  setMsg({
                                    text: `Kakatiya Chronicles for "${ev.name}" now displays Finals submissions.`,
                                    type: 'success',
                                  });
                                  await refreshEvents();
                                }}
                              >
                                Finals
                              </button>
                            </div>
                          )}
                        </div>
                      ) : (
                        <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                          N/A (Video)
                        </span>
                      )}
                    </td>
                    <td style={{ whiteSpace: 'nowrap', fontSize: '12px' }}>
                      {new Date(ev.submission_deadline).toLocaleString()}
                    </td>
                    <td>
                      <StatusBadge status={ev.status} />
                    </td>
                    <td>
                      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => loadEventForEdit(ev)}
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => {
                            setRubricEventId(ev.id);
                            setRubricRound('prelims');
                            setRubricPanelOpen(true);
                            window.setTimeout(() => {
                              rubricRef.current?.scrollIntoView?.({
                                behavior: 'smooth',
                                block: 'start',
                              });
                            }, 30);
                          }}
                        >
                          Rubric
                        </button>
                        {ev.status !== 'archived' && (
                          <button
                            type="button"
                            className="btn btn-sm btn-secondary"
                            onClick={() => setArchiveTarget(ev)}
                          >
                            Archive
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Create / Edit Event Form (opened via "+ Create New Event" or row "Edit") */}
      {eventPanelOpen && (
        <form className="card" ref={formRef} onSubmit={handleSaveEvent}>
          <div className="section-header">
            <h2 style={{ fontSize: '17px' }}>{editingId ? `Edit Event: ${name}` : 'Create New Event'}</h2>
            <button type="button" className="btn btn-sm" onClick={resetForm}>
              <X size={14} aria-hidden="true" /> {editingId ? 'Cancel Edit' : 'Close'}
            </button>
          </div>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))',
            gap: '14px',
          }}
        >
          <div>
            <label className="field-label">Event Name *</label>
            <input className="input" required value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div>
            <label className="field-label">URL Slug (auto if blank)</label>
            <input className="input" value={slug} onChange={(e) => setSlug(e.target.value)} />
          </div>
          <div>
            <label className="field-label" htmlFor="event-round-mode">
              Round Mode
            </label>
            <select
              id="event-round-mode"
              className="select"
              value={roundMode}
              onChange={(e) => setRoundMode(e.target.value as EventRoundMode)}
            >
              <option value="single_round">Single Round</option>
              <option value="prelims_and_finals">Prelims + Finals (Shortlisted Finalists)</option>
            </select>
          </div>
          <div>
            <label className="field-label">Submission Type</label>
            <select
              className="select"
              value={submissionType}
              onChange={(e) => {
                const next = e.target.value as SubmissionType;
                setSubmissionType(next);
                if (next === 'video_file') {
                  setAcceptedExtensions(DEFAULT_VIDEO_EXTENSIONS);
                } else if (next === 'document' && submissionType !== 'document') {
                  setAcceptedExtensions(DEFAULT_DOCUMENT_EXTENSIONS);
                }
              }}
            >
              <option value="document">File Upload (DOC/DOCX, PPT/PPTX, PDF, Image)</option>
              <option value="video_link">Google Drive Video Link (Debate)</option>
              <option value="video_file">Video File Upload (MP4, MOV, WebM, MKV, AVI, M4V)</option>
            </select>
          </div>
          <div>
            <label className="field-label">Preview Interface Mode</label>
            <select
              className="select"
              value={previewMode}
              onChange={(e) => setPreviewMode(e.target.value as PreviewMode)}
            >
              <option value="drive_preview">Standard Drive Preview Embed</option>
              <option value="structured_copy">
                Kakatiya Chronicles (Clean Copy-Paste + Original Preview Link)
              </option>
            </select>
          </div>
          {submissionType === 'document' && (
            <div>
              <label className="field-label">Max File Size (MB)</label>
              <input
                type="number"
                min={1}
                max={50}
                step="0.5"
                className="input"
                value={maxMb}
                onChange={(e) => setMaxMb(Number(e.target.value))}
              />
            </div>
          )}
          {submissionType === 'video_file' && (
            <div>
              <label className="field-label">Max Video File Size (Prelims / Main)</label>
              <select
                className="select"
                value={videoMaxMb}
                onChange={(e) => setVideoMaxMb(Number(e.target.value))}
              >
                {VIDEO_MAX_SIZE_PRESETS_MB.map((mb) => (
                  <option key={mb} value={mb}>
                    {mb} MB
                  </option>
                ))}
              </select>
            </div>
          )}
          <div>
            <label className="field-label">Prelims / Main Deadline *</label>
            <input
              type="datetime-local"
              required
              className="input"
              value={deadline}
              onChange={(e) => setDeadline(e.target.value)}
            />
          </div>
          <div>
            <label className="field-label">Event Status</label>
            <select
              className="select"
              value={status}
              onChange={(e) => setStatus(e.target.value as EventStatus)}
            >
              <option value="draft">Draft</option>
              <option value="active">Active</option>
              <option value="closed">Closed</option>
              <option value="archived">Archived</option>
            </select>
          </div>

          {roundMode === 'prelims_and_finals' && (
            <>
              <div>
                <label className="field-label">Finals Submission Type</label>
                <select
                  className="select"
                  value={finalsSubmissionType}
                  onChange={(e) => {
                    const next = e.target.value as SubmissionType;
                    setFinalsSubmissionType(next);
                    if (next === 'video_file') {
                      setFinalsAcceptedExtensions(DEFAULT_VIDEO_EXTENSIONS);
                    } else if (next === 'document' && finalsSubmissionType !== 'document') {
                      setFinalsAcceptedExtensions(DEFAULT_DOCUMENT_EXTENSIONS);
                    }
                  }}
                >
                  <option value="document">File Upload (DOC/DOCX, PPT/PPTX, PDF, Image)</option>
                  <option value="video_link">Google Drive Video Link</option>
                  <option value="video_file">Video File Upload (MP4, MOV, WebM, MKV, AVI, M4V)</option>
                </select>
              </div>
              {finalsSubmissionType === 'video_file' && (
                <div>
                  <label className="field-label">Max Video File Size (Finals)</label>
                  <select
                    className="select"
                    value={finalsVideoMaxMb}
                    onChange={(e) => setFinalsVideoMaxMb(Number(e.target.value))}
                  >
                    {VIDEO_MAX_SIZE_PRESETS_MB.map((mb) => (
                      <option key={mb} value={mb}>
                        {mb} MB
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <div>
                <label className="field-label">Finals Deadline</label>
                <input
                  type="datetime-local"
                  className="input"
                  value={finalsDeadline}
                  onChange={(e) => setFinalsDeadline(e.target.value)}
                />
              </div>
            </>
          )}
        </div>

        {submissionType === 'document' && (
          <FileFormatCheckboxes
            label="Accepted File Formats (Prelims / Main Round) *"
            selectedExtensions={acceptedExtensions}
            onChange={setAcceptedExtensions}
          />
        )}

        {submissionType === 'video_file' && (
          <FileFormatCheckboxes
            label="Accepted Video Formats (Prelims / Main Round) *"
            selectedExtensions={acceptedExtensions}
            onChange={setAcceptedExtensions}
            options={VIDEO_FILE_TYPE_OPTIONS}
          />
        )}

        {roundMode === 'prelims_and_finals' && finalsSubmissionType === 'document' && (
          <FileFormatCheckboxes
            label="Accepted File Formats (Finals Round) *"
            selectedExtensions={finalsAcceptedExtensions}
            onChange={setFinalsAcceptedExtensions}
          />
        )}

        {roundMode === 'prelims_and_finals' && finalsSubmissionType === 'video_file' && (
          <FileFormatCheckboxes
            label="Accepted Video Formats (Finals Round) *"
            selectedExtensions={finalsAcceptedExtensions}
            onChange={setFinalsAcceptedExtensions}
            options={VIDEO_FILE_TYPE_OPTIONS}
          />
        )}

        <div
          style={{
            marginTop: '14px',
            padding: '12px 14px',
            borderRadius: '6px',
            border: '1px solid var(--border)',
            background: 'var(--surface-subtle)',
          }}
        >
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '8px',
            }}
          >
            <div>
              <strong style={{ fontSize: '13.5px' }}>
                Additional File Uploads ({extraSlots.length})
              </strong>
              <p style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '2px' }}>
                Add extra upload fields on the delegate submission form. Each entry uploads into its own Heading-named subfolder inside the event Drive folder and can be toggled visible or hidden for Judges.
              </p>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              onClick={addExtraUploadSlot}
            >
              <Plus size={14} aria-hidden="true" />
              {extraSlots.length === 0 ? 'Add Additional File Upload' : 'Add Another File Upload'}
            </button>
          </div>

          {extraSlots.length > 0 && (
            <div style={{ marginTop: '12px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
              {extraSlots.map((slot, idx) => {
                const slotMaxMb = Math.round(((slot.max_file_size_bytes || 10 * 1024 * 1024) / (1024 * 1024)) * 100) / 100;
                return (
                  <div
                    key={slot.id}
                    style={{
                      padding: '12px',
                      borderRadius: '6px',
                      border: '1px solid var(--border)',
                      background: 'var(--surface)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '10px',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        flexWrap: 'wrap',
                        gap: '8px',
                      }}
                    >
                      <strong style={{ fontSize: '13px', color: 'var(--text)' }}>
                        Additional File #{idx + 1}
                      </strong>
                      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                        <button
                          type="button"
                          className={`btn btn-sm ${slot.judges_can_view ? 'btn-primary' : ''}`}
                          aria-pressed={slot.judges_can_view}
                          onClick={() =>
                            updateExtraUploadSlot(idx, { judges_can_view: !slot.judges_can_view })
                          }
                        >
                          {slot.judges_can_view ? (
                            <>
                              <Eye size={13} aria-hidden="true" /> Judges Can View: On
                            </>
                          ) : (
                            <>
                              <EyeOff size={13} aria-hidden="true" /> Judges Can View: Off
                            </>
                          )}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          aria-label={`Remove Additional File #${idx + 1}`}
                          onClick={() => removeExtraUploadSlot(idx)}
                        >
                          <Trash2 size={13} aria-hidden="true" /> Remove
                        </button>
                      </div>
                    </div>

                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 210px), 1fr))',
                        gap: '12px',
                        alignItems: 'end',
                      }}
                    >
                      <div>
                        <label className="field-label" htmlFor={`extra-upload-heading-${slot.id}`}>
                          Heading #{idx + 1} (Also Drive Subfolder Name) *
                        </label>
                        <input
                          id={`extra-upload-heading-${slot.id}`}
                          className="input"
                          required
                          maxLength={120}
                          placeholder="e.g. Presentation Slides, Supporting Poster, Signed Consent"
                          value={slot.heading}
                          onChange={(e) => updateExtraUploadSlot(idx, { heading: e.target.value })}
                        />
                      </div>
                      <div>
                        <label className="field-label" htmlFor={`extra-upload-max-mb-${slot.id}`}>
                          Max File Size (MB)
                        </label>
                        <input
                          id={`extra-upload-max-mb-${slot.id}`}
                          type="number"
                          min={1}
                          max={50}
                          step="0.5"
                          className="input"
                          value={slotMaxMb}
                          onChange={(e) =>
                            updateExtraUploadSlot(idx, {
                              max_file_size_bytes: Math.round(Number(e.target.value) * 1024 * 1024),
                            })
                          }
                        />
                      </div>
                      <label
                        style={{
                          display: 'flex',
                          gap: '6px',
                          alignItems: 'center',
                          fontSize: '13px',
                          minHeight: '38px',
                          cursor: 'pointer',
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={slot.required}
                          onChange={(e) => updateExtraUploadSlot(idx, { required: e.target.checked })}
                        />
                        Required for submission (unchecked = Optional)
                      </label>
                    </div>

                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '14px',
                        flexWrap: 'wrap',
                        padding: '8px 10px',
                        borderRadius: '6px',
                        border: '1px solid var(--border)',
                        background: 'var(--surface-subtle)',
                        fontSize: '12.5px',
                      }}
                    >
                      <strong style={{ color: 'var(--text)' }}>Include in Rounds (#{idx + 1}):</strong>
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={slot.include_in_prelims !== false}
                          onChange={(e) =>
                            updateExtraUploadSlot(idx, { include_in_prelims: e.target.checked })
                          }
                        />
                        <span>{roundMode === 'prelims_and_finals' ? 'Prelims' : 'Prelims / Main'}</span>
                      </label>
                      <label
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '6px',
                          cursor: roundMode === 'prelims_and_finals' ? 'pointer' : 'not-allowed',
                          opacity: roundMode === 'prelims_and_finals' ? 1 : 0.6,
                        }}
                        title={
                          roundMode === 'prelims_and_finals'
                            ? 'Include this additional upload option in the Finals submission form'
                            : 'Switch Round Mode to Prelims + Finals to enable Finals-specific slots'
                        }
                      >
                        <input
                          type="checkbox"
                          checked={slot.include_in_finals !== false}
                          disabled={roundMode !== 'prelims_and_finals'}
                          onChange={(e) =>
                            updateExtraUploadSlot(idx, { include_in_finals: e.target.checked })
                          }
                        />
                        <span>Finals</span>
                      </label>
                    </div>

                    <div>
                      <label className="field-label" htmlFor={`extra-upload-description-${slot.id}`}>
                        Description / Instructions (#{idx + 1})
                      </label>
                      <textarea
                        id={`extra-upload-description-${slot.id}`}
                        className="textarea"
                        rows={2}
                        placeholder="Describe what file delegates should attach under this heading..."
                        value={slot.description ?? ''}
                        onChange={(e) =>
                          updateExtraUploadSlot(idx, { description: e.target.value })
                        }
                      />
                    </div>

                    <FileFormatCheckboxes
                      label={`Accepted File Formats (${slot.heading.trim() || `Additional File #${idx + 1}`}) *`}
                      selectedExtensions={slot.accepted_extensions}
                      onChange={(exts) => updateExtraUploadSlot(idx, { accepted_extensions: exts })}
                    />
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div style={{ marginTop: '12px' }}>
          <label className="field-label">Description / Guidelines</label>
          <textarea
            className="textarea"
            rows={2}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>

        <div style={{ display: 'flex', gap: '18px', flexWrap: 'wrap', marginTop: '12px', fontSize: '13px' }}>
          <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
            <input
              type="checkbox"
              checked={exposeInChronicles}
              onChange={(e) => setExposeInChronicles(e.target.checked)}
            />
            Display Submissions in Kakatiya Chronicles
          </label>
          <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
            <input
              type="checkbox"
              checked={chroniclesDisplayMode === 'image'}
              onChange={(e) =>
                setChroniclesDisplayMode(e.target.checked ? 'image' : 'structured_text')
              }
            />
            Display Submissions as High-Res Images in Kakatiya Chronicles
          </label>
          {roundMode === 'prelims_and_finals' && (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
              <span style={{ fontWeight: 600 }}>Chronicles Round:</span>
              <div className="plasma-subtabs" role="group" aria-label="Default Kakatiya Chronicles Round">
                <button
                  type="button"
                  className={`plasma-subtab ${chroniclesRound === 'prelims' ? 'active' : ''}`}
                  aria-pressed={chroniclesRound === 'prelims'}
                  onClick={() => setChroniclesRound('prelims')}
                >
                  Prelims
                </button>
                <button
                  type="button"
                  className={`plasma-subtab ${chroniclesRound === 'finals' ? 'active' : ''}`}
                  aria-pressed={chroniclesRound === 'finals'}
                  onClick={() => setChroniclesRound('finals')}
                >
                  Finals
                </button>
              </div>
            </div>
          )}
          <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
            <input
              type="checkbox"
              checked={requiresTitle}
              onChange={(e) => setRequiresTitle(e.target.checked)}
            />
            Require Abstract Title Field
          </label>
          <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
            <input
              type="checkbox"
              checked={requiresDepartment}
              onChange={(e) => setRequiresDepartment(e.target.checked)}
            />
            Require Canonical Department Dropdown
          </label>
          <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
            <input
              type="checkbox"
              checked={allowReeval}
              onChange={(e) => setAllowReeval(e.target.checked)}
            />
            Allow Judge Re-evaluation
          </label>
          <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
            <input
              type="checkbox"
              checked={allowCrossJudge}
              onChange={(e) => setAllowCrossJudge(e.target.checked)}
            />
            Allow Cross-Judge Score Visibility
          </label>
          {roundMode === 'prelims_and_finals' && (
            <label style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
              <input
                type="checkbox"
                checked={finalsOpen}
                onChange={(e) => setFinalsOpen(e.target.checked)}
              />
              Finals Submission Window Open
            </label>
          )}
        </div>

        <div style={{ marginTop: '16px', display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? 'Saving...' : editingId ? 'Update Event' : 'Create Event'}
          </button>
          <button type="button" className="btn" onClick={resetForm} disabled={saving}>
            Cancel
          </button>
        </div>
        </form>
      )}

      {/* Configurable Rubric Builder (opened via "Rubric Builder" or row "Rubric") */}
      {rubricPanelOpen && (
        <div className="card" ref={rubricRef}>
          <div className="section-header">
            <div>
              <h2 style={{ fontSize: '17px' }}>Event Rubric Configuration</h2>
              <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                Criteria: <strong>{criteria.length}</strong> • Combined Weight:{' '}
                <strong>{totalCriteriaWeight.toFixed(1)}</strong>
              </div>
            </div>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
              <select
                aria-label="Select event for rubric configuration"
                className="select"
                style={{ width: 'auto' }}
                value={rubricEventId}
                onChange={(e) => setRubricEventId(e.target.value)}
              >
                {events.map((ev) => (
                  <option key={ev.id} value={ev.id}>
                    {ev.name}
                  </option>
                ))}
              </select>
              {rubricEventObj?.round_mode === 'prelims_and_finals' && (
                <select
                  aria-label="Select round for rubric configuration"
                  className="select"
                  style={{ width: 'auto' }}
                  value={rubricRound}
                  onChange={(e) => setRubricRound(e.target.value as SubmissionRound)}
                >
                  <option value="prelims">Prelims Rubric</option>
                  <option value="finals">Finals Rubric</option>
                </select>
              )}
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setRubricPanelOpen(false)}
              >
                <X size={14} aria-hidden="true" /> Close
              </button>
            </div>
          </div>

          <div style={{ marginBottom: '14px' }}>
            <label className="field-label">Rubric Title</label>
            <input
              className="input"
              style={{ maxWidth: '380px' }}
              value={rubricTitle}
              onChange={(e) => setRubricTitle(e.target.value)}
            />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginBottom: '14px' }}>
            {criteria.map((c, idx) => (
              <div
                key={idx}
                style={{
                  border: '1px solid var(--border)',
                  borderRadius: '6px',
                  padding: '12px',
                  background: 'var(--surface-subtle)',
                  display: 'grid',
                  gridTemplateColumns:
                    'minmax(170px, 2fr) minmax(130px, 1.1fr) minmax(150px, 1.1fr) minmax(76px, 0.55fr) auto auto',
                  gap: '10px',
                  alignItems: 'end',
                }}
              >
                <div>
                  <label className="field-label">Criterion Name</label>
                  <input
                    className="input"
                    value={c.name}
                    onChange={(e) => {
                      const next = [...criteria];
                      next[idx].name = e.target.value;
                      setCriteria(next);
                    }}
                  />
                </div>
                <div>
                  <label className="field-label">Type</label>
                  <select
                    className="select"
                    value={c.criterion_type}
                    onChange={(e) => {
                      const next = [...criteria];
                      next[idx].criterion_type = e.target.value as CriterionType;
                      setCriteria(next);
                    }}
                  >
                    <option value="numeric_scale">Numeric Scale</option>
                    <option value="binary_decision">Accept / Reject</option>
                  </select>
                </div>
                <div>
                  <label className="field-label">Scale Range</label>
                  {c.criterion_type === 'numeric_scale' ? (
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px' }}>
                      <input
                        type="number"
                        aria-label={`Criterion ${idx + 1} Min`}
                        placeholder="Min"
                        className="input"
                        value={c.min_score}
                        onChange={(e) => {
                          const next = [...criteria];
                          next[idx].min_score = Number(e.target.value);
                          setCriteria(next);
                        }}
                      />
                      <input
                        type="number"
                        aria-label={`Criterion ${idx + 1} Max`}
                        placeholder="Max"
                        className="input"
                        value={c.max_score}
                        onChange={(e) => {
                          const next = [...criteria];
                          next[idx].max_score = Number(e.target.value);
                          setCriteria(next);
                        }}
                      />
                    </div>
                  ) : (
                    <div
                      style={{
                        minHeight: '36px',
                        display: 'flex',
                        alignItems: 'center',
                        padding: '0 10px',
                        borderRadius: 'var(--radius-md)',
                        border: '1px solid var(--border)',
                        background: 'var(--surface)',
                        fontSize: '12px',
                        color: 'var(--text-muted)',
                      }}
                    >
                      Accept / Reject
                    </div>
                  )}
                </div>
                <div>
                  <label className="field-label">Weight</label>
                  <input
                    type="number"
                    step="0.1"
                    min={0}
                    className="input"
                    value={c.weight}
                    onChange={(e) => {
                      const next = [...criteria];
                      next[idx].weight = Number(e.target.value);
                      setCriteria(next);
                    }}
                  />
                </div>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', paddingBottom: '6px' }}>
                  <label style={{ fontSize: '12px', display: 'flex', gap: '4px', alignItems: 'center', whiteSpace: 'nowrap' }}>
                    <input
                      type="checkbox"
                      checked={c.is_mandatory}
                      onChange={(e) => {
                        const next = [...criteria];
                        next[idx].is_mandatory = e.target.checked;
                        setCriteria(next);
                      }}
                    />
                    Mandatory
                  </label>
                  <label style={{ fontSize: '12px', display: 'flex', gap: '4px', alignItems: 'center', whiteSpace: 'nowrap' }}>
                    <input
                      type="checkbox"
                      checked={c.comment_required}
                      onChange={(e) => {
                        const next = [...criteria];
                        next[idx].comment_required = e.target.checked;
                        setCriteria(next);
                      }}
                    />
                    Req. Note
                  </label>
                </div>
                <div style={{ display: 'flex', gap: '4px' }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={idx === 0}
                    onClick={() => moveCriterion(idx, -1)}
                  >
                    <ArrowUp size={13} />
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={idx === criteria.length - 1}
                    onClick={() => moveCriterion(idx, 1)}
                  >
                    <ArrowDown size={13} />
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    onClick={() => setCriteria(criteria.filter((_, i) => i !== idx))}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>

          <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn"
              onClick={() =>
                setCriteria([
                  ...criteria,
                  {
                    name: 'New Criterion',
                    description: '',
                    criterion_type: 'numeric_scale',
                    min_score: 1,
                    max_score: 10,
                    weight: 1,
                    is_mandatory: true,
                    comment_required: false,
                  },
                ])
              }
            >
              <Plus size={15} /> Add Criterion
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={saving || criteria.length === 0}
              onClick={handlePublishRubric}
            >
              Publish Active Rubric Version
            </button>
          </div>
        </div>
      )}

      <ConfirmModal
        open={archiveTarget !== null}
        title="Archive Event"
        description={`Archive "${archiveTarget?.name}"? Participants will no longer be able to submit to this event, while existing scores and submissions remain preserved in read-only history.`}
        confirmLabel="Archive Event"
        variant="warning"
        busy={saving}
        onCancel={() => setArchiveTarget(null)}
        onConfirm={handleConfirmArchive}
      />
    </div>
  );
}

