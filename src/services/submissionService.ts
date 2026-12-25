import { isLocalSandboxActive, localSandbox } from '../testing/localSandbox';
import { SubmissionRound } from '../types/domain';
import { getSupabaseClient, invokeEdgeFunction } from './supabaseClient';

export interface ParticipantSubmissionView {
  id: string;
  event_id: string;
  submission_round: SubmissionRound;
  title: string;
  department: string | null;
  /** Never fetched or shown to participants; kept optional only for legacy test fixtures. */
  blind_code?: string | null;
  status: string;
  submission_version: number;
  is_locked: boolean;
  drive_file_id: string | null;
  drive_url: string | null;
  submitted_at: string | null;
  reopen_reason: string | null;
  submission_files?: Array<{
    id: string;
    file_slot?: 'primary' | 'extra';
    file_slot_key?: string;
    slot_heading?: string | null;
    original_filename: string;
    file_size_bytes: number;
    drive_preview_url: string | null;
    uploaded_at: string;
    is_current: boolean;
  }>;
}

export interface ExtraFileUploadInput {
  slotKey: string;
  file: File;
}

export async function fetchMySubmissions(): Promise<ParticipantSubmissionView[]> {
  if (isLocalSandboxActive()) return localSandbox.fetchMySubmissions();
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from('submissions')
    .select(
      'id, event_id, submission_round, title, department, status, submission_version, is_locked, drive_file_id, drive_url, submitted_at, reopen_reason, submission_files(id, file_slot, file_slot_key, slot_heading, original_filename, file_size_bytes, drive_preview_url, uploaded_at, is_current)',
    )
    .order('created_at', { ascending: false });

  if (error) throw new Error(error.message);
  return (data ?? []) as ParticipantSubmissionView[];
}

function appendExtraFilesToFormData(
  formData: FormData,
  extraFile?: File | null,
  extraFiles?: ExtraFileUploadInput[],
): void {
  const normalized =
    extraFiles && extraFiles.length > 0
      ? extraFiles
      : extraFile
        ? [{ slotKey: 'slot-1', file: extraFile }]
        : [];

  if (normalized.length === 0) return;

  const meta = normalized.map((entry, idx) => {
    const fieldName = `extra_file_${idx}`;
    formData.append(fieldName, entry.file);
    return { slot_key: entry.slotKey, field_name: fieldName };
  });
  formData.append('extra_files_meta', JSON.stringify(meta));
}

export async function submitFinalAbstract(params: {
  eventId: string;
  submissionRound: SubmissionRound;
  abstractTitle: string;
  department: string | null;
  file: File;
  extraFile?: File | null;
  extraFiles?: ExtraFileUploadInput[];
  acknowledged: boolean;
}): Promise<{ submission: ParticipantSubmissionView }> {
  if (isLocalSandboxActive()) return localSandbox.submitFinalAbstract(params);
  const formData = new FormData();
  formData.append('event_id', params.eventId);
  formData.append('submission_round', params.submissionRound);
  formData.append('abstract_title', params.abstractTitle.trim());
  if (params.department) {
    formData.append('department', params.department);
  }
  formData.append('acknowledged', String(params.acknowledged));
  formData.append('file', params.file);
  appendExtraFilesToFormData(formData, params.extraFile, params.extraFiles);

  return await invokeEdgeFunction<{
    success: boolean;
    submission: ParticipantSubmissionView;
  }>('submit-abstract', formData);
}

export async function submitDebateVideo(params: {
  eventId: string;
  submissionRound: SubmissionRound;
  abstractTitle: string;
  department: string | null;
  driveUrl: string;
  extraFile?: File | null;
  extraFiles?: ExtraFileUploadInput[];
  acknowledged: boolean;
}): Promise<{ submission: ParticipantSubmissionView }> {
  if (isLocalSandboxActive()) return localSandbox.submitDebateVideo(params);
  const hasMultiExtra = Boolean(params.extraFiles && params.extraFiles.length > 0);
  if (hasMultiExtra || params.extraFile) {
    const formData = new FormData();
    formData.append('event_id', params.eventId);
    formData.append('submission_round', params.submissionRound);
    formData.append('abstract_title', params.abstractTitle.trim());
    if (params.department) {
      formData.append('department', params.department);
    }
    formData.append('drive_url', params.driveUrl.trim());
    formData.append('acknowledged', String(params.acknowledged));
    appendExtraFilesToFormData(formData, params.extraFile, params.extraFiles);
    return await invokeEdgeFunction<{
      success: boolean;
      submission: ParticipantSubmissionView;
    }>('submit-debate-video', formData);
  }

  return await invokeEdgeFunction<{
    success: boolean;
    submission: ParticipantSubmissionView;
  }>('submit-debate-video', {
    event_id: params.eventId,
    submission_round: params.submissionRound,
    abstract_title: params.abstractTitle.trim(),
    department: params.department,
    drive_url: params.driveUrl.trim(),
    acknowledged: params.acknowledged,
  });
}

function putBlobWithProgress(
  uploadUrl: string,
  file: File,
  mimeType: string,
  onProgress?: (pct: number) => void,
): Promise<{ id: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', uploadUrl, true);
    xhr.setRequestHeader('Content-Type', mimeType);

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable && evt.total > 0) {
        onProgress?.(Math.min(99, Math.round((evt.loaded / evt.total) * 100)));
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const parsed = JSON.parse(xhr.responseText || '{}') as { id?: string };
          if (!parsed.id) {
            reject(new Error('Google Drive upload completed without returning a file ID.'));
            return;
          }
          onProgress?.(100);
          resolve({ id: parsed.id });
        } catch {
          reject(new Error('Failed to parse Google Drive upload response.'));
        }
      } else {
        reject(new Error(`Google Drive video upload failed (${xhr.status}).`));
      }
    };

    xhr.onerror = () => reject(new Error('Network error while uploading video directly to Google Drive.'));
    xhr.onabort = () => reject(new Error('Video upload was cancelled.'));
    xhr.send(file);
  });
}

export async function submitDirectVideoFile(params: {
  eventId: string;
  submissionRound: SubmissionRound;
  abstractTitle: string;
  department: string | null;
  file: File;
  extraFiles?: ExtraFileUploadInput[];
  acknowledged: boolean;
  onProgress?: (pct: number) => void;
}): Promise<{ submission: ParticipantSubmissionView }> {
  if (isLocalSandboxActive()) return localSandbox.submitDirectVideoFile(params);

  const extraTotalBytes = (params.extraFiles ?? []).reduce((sum, e) => sum + e.file.size, 0);
  const initRes = await invokeEdgeFunction<{
    success: boolean;
    submission_id: string;
    upload_url: string;
    folder_id: string;
    node_id: string;
    mime_type: string;
  }>('submit-video-file', {
    action: 'init',
    event_id: params.eventId,
    submission_round: params.submissionRound,
    abstract_title: params.abstractTitle.trim(),
    department: params.department,
    acknowledged: params.acknowledged,
    filename: params.file.name,
    mime_type: params.file.type || 'video/mp4',
    file_size_bytes: params.file.size,
    extra_total_bytes: extraTotalBytes,
  });

  let uploadedDriveFileId: string | undefined;
  try {
    const driveRes = await putBlobWithProgress(
      initRes.upload_url,
      params.file,
      initRes.mime_type,
      params.onProgress,
    );
    uploadedDriveFileId = driveRes.id;

    if (params.extraFiles && params.extraFiles.length > 0) {
      const formData = new FormData();
      formData.append('action', 'complete');
      formData.append('submission_id', initRes.submission_id);
      formData.append('drive_file_id', uploadedDriveFileId);
      formData.append('node_id', initRes.node_id);
      formData.append('folder_id', initRes.folder_id);
      formData.append('original_filename', params.file.name);
      appendExtraFilesToFormData(formData, null, params.extraFiles);

      return await invokeEdgeFunction<{
        success: boolean;
        submission: ParticipantSubmissionView;
      }>('submit-video-file', formData);
    }

    return await invokeEdgeFunction<{
      success: boolean;
      submission: ParticipantSubmissionView;
    }>('submit-video-file', {
      action: 'complete',
      submission_id: initRes.submission_id,
      drive_file_id: uploadedDriveFileId,
      node_id: initRes.node_id,
      folder_id: initRes.folder_id,
      original_filename: params.file.name,
    });
  } catch (err) {
    await invokeEdgeFunction('submit-video-file', {
      action: 'abort',
      submission_id: initRes.submission_id,
      drive_file_id: uploadedDriveFileId,
      node_id: initRes.node_id,
    }).catch(() => undefined);
    throw err;
  }
}

export async function uploadLateExtraFiles(params: {
  submissionId: string;
  extraFiles: ExtraFileUploadInput[];
}): Promise<{ uploaded_count: number; uploaded_headings: string[] }> {
  if (isLocalSandboxActive()) return localSandbox.uploadLateExtraFiles(params);
  if (params.extraFiles.length === 0) {
    throw new Error('Select at least one additional file to upload.');
  }
  const formData = new FormData();
  formData.append('submission_id', params.submissionId);
  appendExtraFilesToFormData(formData, null, params.extraFiles);

  return await invokeEdgeFunction<{
    success: boolean;
    uploaded_count: number;
    uploaded_headings: string[];
  }>('upload-extra-file', formData);
}

export async function reopenFinalSubmission(submissionId: string, reason: string): Promise<void> {
  if (isLocalSandboxActive()) {
    localSandbox.reopenFinalSubmission(submissionId, reason.trim());
    return;
  }
  await invokeEdgeFunction('reopen-submission', {
    submission_id: submissionId,
    reason: reason.trim(),
  });
}

export async function archiveSubmissionFromScreening(
  submissionId: string,
  reason?: string,
): Promise<{ moved_files: number; warnings: string[] }> {
  if (isLocalSandboxActive()) {
    return localSandbox.archiveSubmission(submissionId, reason?.trim());
  }
  return await invokeEdgeFunction<{
    success: boolean;
    moved_files: number;
    warnings: string[];
  }>('archive-submission', {
    action: 'archive',
    submission_id: submissionId,
    ...(reason?.trim() ? { reason: reason.trim() } : {}),
  });
}

export async function reinstateArchivedSubmission(
  submissionId: string,
): Promise<{ restored_status: string; moved_files: number; warnings: string[] }> {
  if (isLocalSandboxActive()) {
    return localSandbox.reinstateSubmission(submissionId);
  }
  return await invokeEdgeFunction<{
    success: boolean;
    restored_status: string;
    moved_files: number;
    warnings: string[];
  }>('archive-submission', {
    action: 'reinstate',
    submission_id: submissionId,
  });
}

