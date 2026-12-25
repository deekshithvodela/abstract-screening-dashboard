export interface DriveFileResult {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  webViewLink?: string;
}

export interface DrivePermissionRecord {
  id: string;
  type: string;
  role: string;
  emailAddress?: string;
}

export interface FolderPermissionSyncResult {
  granted: string[];
  revoked: string[];
  warnings: string[];
}

function getEnvVar(key: string): string | undefined {
  const denoEnv = (
    globalThis as { Deno?: { env?: { get?: (k: string) => string | undefined } } }
  ).Deno?.env;
  return denoEnv?.get?.(key);
}

const DRIVE_ID_REGEX = /^[a-zA-Z0-9_-]{5,128}$/;
const isolateTokenCache = new Map<string, { token: string; expiresAt: number }>();

function assertSafeDriveId(id: string, label: string): string {
  const trimmed = id.trim();
  if (!DRIVE_ID_REGEX.test(trimmed)) {
    throw new Error(`Invalid Google Drive ${label}`);
  }
  return trimmed;
}

export class GoogleDriveClient {
  private refreshToken: string;

  constructor(refreshToken: string) {
    this.refreshToken = refreshToken;
  }

  async getAccessToken(): Promise<string> {
    const cached = isolateTokenCache.get(this.refreshToken);
    if (cached && Date.now() < cached.expiresAt - 60_000) {
      return cached.token;
    }

    const clientId = getEnvVar('GOOGLE_OAUTH_CLIENT_ID');
    const clientSecret = getEnvVar('GOOGLE_OAUTH_CLIENT_SECRET');
    if (!clientId || !clientSecret) {
      throw new Error('Missing Google Drive OAuth client configuration');
    }

    const body = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: this.refreshToken,
      grant_type: 'refresh_token',
    });

    const resp = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });

    if (!resp.ok) {
      console.error('[drive] OAuth refresh failed:', resp.status, await resp.text());
      throw new Error(`Google OAuth token refresh failed (${resp.status})`);
    }

    const json = await resp.json();
    const accessToken = String(json.access_token ?? '');
    if (!accessToken) {
      throw new Error('Google OAuth token refresh returned an empty access token');
    }
    isolateTokenCache.set(this.refreshToken, {
      token: accessToken,
      expiresAt: Date.now() + (Number(json.expires_in ?? 3500)) * 1000,
    });
    return accessToken;
  }

  async ensureSubfolder(
    parentId: string,
    folderName: string,
    options: { accessToken?: string; fetchFn?: typeof fetch } = {},
  ): Promise<string> {
    const safeParentId = assertSafeDriveId(parentId, 'parent folder ID');
    const token = options.accessToken ?? (await this.getAccessToken());
    const fetchFn = options.fetchFn ?? fetch;
    const safeName = folderName.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const q = encodeURIComponent(
      `'${safeParentId}' in parents and name='${safeName}' and mimeType='application/vnd.google-apps.folder' and trashed=false`,
    );

    const searchResp = await fetchFn(
      `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&pageSize=1&includeItemsFromAllDrives=true&supportsAllDrives=true`,
      { headers: { Authorization: `Bearer ${token}` } },
    );

    if (searchResp.ok) {
      const searchJson = await searchResp.json();
      if (searchJson.files && searchJson.files.length > 0) {
        return searchJson.files[0].id;
      }
    }

    const createResp = await fetchFn(
      'https://www.googleapis.com/drive/v3/files?fields=id&supportsAllDrives=true',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: folderName,
          mimeType: 'application/vnd.google-apps.folder',
          parents: [safeParentId],
        }),
      },
    );

    if (!createResp.ok) {
      console.error('[drive] ensureSubfolder failed:', createResp.status, await createResp.text());
      throw new Error(`Failed to initialize Drive folder (${createResp.status})`);
    }

    const created = await createResp.json();
    return created.id;
  }

  async uploadFile(
    parentFolderId: string,
    filename: string,
    mimeType: string,
    bytes: Uint8Array,
    targetGoogleMimeType?: string,
  ): Promise<DriveFileResult> {
    const safeParentId = assertSafeDriveId(parentFolderId, 'parent folder ID');
    const token = await this.getAccessToken();
    const boundary = `----boundary_${crypto.randomUUID().replace(/-/g, '')}`;

    const metadata = JSON.stringify({
      name: filename,
      parents: [safeParentId],
      ...(targetGoogleMimeType ? { mimeType: targetGoogleMimeType } : {}),
    });

    const enc = new TextEncoder();
    const part1 = enc.encode(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
    );
    const part3 = enc.encode(`\r\n--${boundary}--`);

    const combined = new Uint8Array(part1.length + bytes.length + part3.length);
    combined.set(part1, 0);
    combined.set(bytes, part1.length);
    combined.set(part3, part1.length + bytes.length);

    const uploadResp = await fetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,size,webViewLink',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': `multipart/related; boundary=${boundary}`,
        },
        body: combined,
      },
    );

    if (!uploadResp.ok) {
      console.error('[drive] uploadFile failed:', uploadResp.status, await uploadResp.text());
      throw new Error(`Drive upload failed (${uploadResp.status})`);
    }

    const fileJson = await uploadResp.json();
    return {
      id: fileJson.id,
      name: fileJson.name,
      mimeType: fileJson.mimeType,
      size: Number(fileJson.size ?? bytes.length),
      webViewLink: fileJson.webViewLink,
    };
  }

  async setAnyoneReaderPermission(fileId: string): Promise<void> {
    const safeId = assertSafeDriveId(fileId, 'file ID');
    const token = await this.getAccessToken();
    const resp = await fetch(
      `https://www.googleapis.com/drive/v3/files/${safeId}/permissions?sendNotificationEmail=false`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          role: 'reader',
          type: 'anyone',
          allowFileDiscovery: false,
        }),
      },
    );

    if (!resp.ok) {
      console.error('[drive] permission update failed:', resp.status, await resp.text());
      throw new Error(`Failed to set view-only permission (${resp.status})`);
    }
  }

  async listUserPermissions(
    fileId: string,
    options: { accessToken?: string; fetchFn?: typeof fetch } = {},
  ): Promise<DrivePermissionRecord[]> {
    const safeId = assertSafeDriveId(fileId, 'folder ID');
    const token = options.accessToken ?? (await this.getAccessToken());
    const fetchFn = options.fetchFn ?? fetch;

    const results: DrivePermissionRecord[] = [];
    let pageToken: string | undefined;

    do {
      const tokenParam = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
      const url = `https://www.googleapis.com/drive/v3/files/${safeId}/permissions?fields=nextPageToken,permissions(id,type,role,emailAddress)&pageSize=100&supportsAllDrives=true${tokenParam}`;
      const resp = await fetchFn(url, {
        headers: { Authorization: `Bearer ${token}` },
      });

      if (!resp.ok) {
        console.error('[drive] listUserPermissions failed:', resp.status, await resp.text());
        throw new Error(`Failed to list folder permissions (${resp.status})`);
      }

      const json = (await resp.json()) as {
        nextPageToken?: string;
        permissions?: DrivePermissionRecord[];
      };
      for (const perm of json.permissions ?? []) {
        if (perm.type === 'user') {
          results.push(perm);
        }
      }
      pageToken = json.nextPageToken;
    } while (pageToken);

    return results;
  }

  async syncUserReaderPermissions(
    folderId: string,
    desiredEmails: Set<string>,
    managedEmails: Set<string>,
    options: { accessToken?: string; fetchFn?: typeof fetch } = {},
  ): Promise<FolderPermissionSyncResult> {
    const safeId = assertSafeDriveId(folderId, 'folder ID');
    const token = options.accessToken ?? (await this.getAccessToken());
    const fetchFn = options.fetchFn ?? fetch;

    const normalizedDesired = new Set(
      Array.from(desiredEmails)
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean),
    );
    const normalizedManaged = new Set(
      Array.from(managedEmails)
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean),
    );

    const existing = await this.listUserPermissions(safeId, { accessToken: token, fetchFn });
    const existingEmails = new Set<string>();
    for (const perm of existing) {
      if (perm.emailAddress) {
        existingEmails.add(perm.emailAddress.trim().toLowerCase());
      }
    }

    const granted: string[] = [];
    const revoked: string[] = [];
    const warnings: string[] = [];

    for (const email of normalizedDesired) {
      if (existingEmails.has(email)) continue;

      try {
        const requestInit: RequestInit = {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            role: 'reader',
            type: 'user',
            emailAddress: email,
          }),
        };

        let resp = await fetchFn(
          `https://www.googleapis.com/drive/v3/files/${safeId}/permissions?sendNotificationEmail=false&supportsAllDrives=true`,
          requestInit,
        );
        if (!resp.ok && (resp.status === 400 || resp.status === 403)) {
          await resp.text();
          resp = await fetchFn(
            `https://www.googleapis.com/drive/v3/files/${safeId}/permissions?sendNotificationEmail=true&supportsAllDrives=true`,
            requestInit,
          );
        }

        if (!resp.ok) {
          const errText = await resp.text();
          console.warn(`[drive] grant reader failed for ${email} on ${safeId}:`, resp.status, errText);
          warnings.push(`Could not share Drive folder with ${email} (HTTP ${resp.status}).`);
        } else {
          granted.push(email);
        }
      } catch (err) {
        warnings.push(
          `Could not share Drive folder with ${email}: ${err instanceof Error ? err.message : 'Request failed'}.`,
        );
      }
    }

    for (const perm of existing) {
      const email = perm.emailAddress?.trim().toLowerCase();
      if (!email || perm.role !== 'reader') continue;
      if (!normalizedManaged.has(email) || normalizedDesired.has(email)) continue;

      try {
        const resp = await fetchFn(
          `https://www.googleapis.com/drive/v3/files/${safeId}/permissions/${encodeURIComponent(perm.id)}?supportsAllDrives=true`,
          {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` },
          },
        );
        if (!resp.ok && resp.status !== 404) {
          const errText = await resp.text();
          console.warn(`[drive] revoke reader failed for ${email} on ${safeId}:`, resp.status, errText);
          warnings.push(`Could not remove stale Drive folder access for ${email} (HTTP ${resp.status}).`);
        } else {
          revoked.push(email);
        }
      } catch (err) {
        warnings.push(
          `Could not remove stale Drive folder access for ${email}: ${err instanceof Error ? err.message : 'Request failed'}.`,
        );
      }
    }

    return { granted, revoked, warnings };
  }

  async deleteFile(fileId: string): Promise<void> {
    const safeId = assertSafeDriveId(fileId, 'file ID');
    const token = await this.getAccessToken();
    const resp = await fetch(`https://www.googleapis.com/drive/v3/files/${safeId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!resp.ok && resp.status !== 404) {
      console.error('[drive] deleteFile failed:', resp.status, await resp.text());
      throw new Error(`Failed to delete Drive file (${resp.status})`);
    }
  }

  async downloadFileBytes(fileId: string): Promise<Uint8Array> {
    const safeId = assertSafeDriveId(fileId, 'file ID');
    const token = await this.getAccessToken();
    const resp = await fetch(
      `https://www.googleapis.com/drive/v3/files/${safeId}?alt=media&supportsAllDrives=true`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (!resp.ok) {
      throw new Error(`Failed downloading Drive file (${resp.status})`);
    }
    return new Uint8Array(await resp.arrayBuffer());
  }

  async exportFileBytes(
    fileId: string,
    targetMimeType: string,
    options: { accessToken?: string; fetchFn?: typeof fetch } = {},
  ): Promise<Uint8Array> {
    const safeId = assertSafeDriveId(fileId, 'file ID');
    const token = options.accessToken ?? (await this.getAccessToken());
    const fetchFn = options.fetchFn ?? fetch;
    const exportMime = encodeURIComponent(targetMimeType);
    const resp = await fetchFn(
      `https://www.googleapis.com/drive/v3/files/${safeId}/export?mimeType=${exportMime}&supportsAllDrives=true`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (!resp.ok) {
      throw new Error(`Drive export failed (${resp.status}): ${await resp.text()}`);
    }
    return new Uint8Array(await resp.arrayBuffer());
  }

  async exportOfficeFileToPdfBytes(
    parentFolderId: string,
    tempName: string,
    sourceMimeType: string,
    bytes: Uint8Array,
  ): Promise<Uint8Array> {
    const lowerMime = sourceMimeType.toLowerCase();
    const isPresentation =
      lowerMime.includes('presentation') ||
      lowerMime.includes('powerpoint') ||
      tempName.toLowerCase().endsWith('.ppt') ||
      tempName.toLowerCase().endsWith('.pptx');
    const targetGoogleMime = isPresentation
      ? 'application/vnd.google-apps.presentation'
      : 'application/vnd.google-apps.document';

    const imported = await this.uploadFile(
      parentFolderId,
      `${tempName}_tmp_pdf_export`,
      sourceMimeType,
      bytes,
      targetGoogleMime,
    );

    try {
      return await this.exportFileBytes(imported.id, 'application/pdf');
    } finally {
      await this.deleteFile(imported.id).catch(() => undefined);
    }
  }

  async convertLegacyDocToDocxBytes(
    parentFolderId: string,
    tempName: string,
    docBytes: Uint8Array,
  ): Promise<Uint8Array> {
    const imported = await this.uploadFile(
      parentFolderId,
      `${tempName}_tmp_import`,
      'application/msword',
      docBytes,
      'application/vnd.google-apps.document',
    );

    try {
      const token = await this.getAccessToken();
      const exportMime = encodeURIComponent(
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      );
      const exportResp = await fetch(
        `https://www.googleapis.com/drive/v3/files/${imported.id}/export?mimeType=${exportMime}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );

      if (!exportResp.ok) {
        throw new Error(`Drive .doc -> .docx export failed (${exportResp.status}): ${await exportResp.text()}`);
      }

      return new Uint8Array(await exportResp.arrayBuffer());
    } finally {
      await this.deleteFile(imported.id).catch(() => undefined);
    }
  }

  async getAboutQuota(): Promise<{ limit: number; usage: number; usageInDrive: number }> {
    const token = await this.getAccessToken();
    const resp = await fetch('https://www.googleapis.com/drive/v3/about?fields=storageQuota', {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!resp.ok) {
      throw new Error(`Drive storageQuota lookup failed (${resp.status}): ${await resp.text()}`);
    }
    const json = await resp.json();
    const q = json.storageQuota ?? {};
    return {
      limit: Number(q.limit ?? 0),
      usage: Number(q.usage ?? 0),
      usageInDrive: Number(q.usageInDrive ?? 0),
    };
  }

  async createResumableUploadSession(
    parentFolderId: string,
    filename: string,
    mimeType: string,
    originHeader?: string | null,
  ): Promise<string> {
    const safeParentId = assertSafeDriveId(parentFolderId, 'parent folder ID');
    const token = await this.getAccessToken();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': mimeType,
    };
    if (originHeader && originHeader.trim()) {
      headers.Origin = originHeader.trim();
    }

    const resp = await fetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,mimeType,size,webViewLink',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: filename,
          mimeType,
          parents: [safeParentId],
        }),
      },
    );

    if (!resp.ok) {
      console.error('[drive] createResumableUploadSession failed:', resp.status, await resp.text());
      throw new Error(`Failed to initialize Drive resumable upload (${resp.status})`);
    }

    const location = resp.headers.get('location');
    if (!location) {
      throw new Error('Google Drive resumable upload did not return an upload session URL');
    }
    return location;
  }

  async getFileMetadata(fileId: string): Promise<{
    id: string;
    name: string;
    mimeType: string;
    size: number;
    parents: string[];
    trashed: boolean;
    modifiedTime?: string | null;
  }> {
    const safeId = assertSafeDriveId(fileId, 'file ID');
    const token = await this.getAccessToken();
    const resp = await fetch(
      `https://www.googleapis.com/drive/v3/files/${safeId}?fields=id,name,mimeType,size,parents,trashed,modifiedTime&supportsAllDrives=true`,
      { headers: { Authorization: `Bearer ${token}` } },
    );

    if (!resp.ok) {
      console.error('[drive] getFileMetadata failed:', resp.status, await resp.text());
      throw new Error(`Failed to verify uploaded Drive file (${resp.status})`);
    }

    const json = await resp.json();
    return {
      id: String(json.id ?? safeId),
      name: String(json.name ?? ''),
      mimeType: String(json.mimeType ?? ''),
      size: Number(json.size ?? 0),
      parents: Array.isArray(json.parents) ? json.parents.map(String) : [],
      trashed: Boolean(json.trashed),
      ...(json.modifiedTime ? { modifiedTime: String(json.modifiedTime) } : {}),
    };
  }

  /** Like getFileMetadata, but a missing file is null (a 404 is final; any other failure throws and is retried). */
  async findFileMetadata(
    fileId: string,
    options: { accessToken?: string; fetchFn?: typeof fetch } = {},
  ): Promise<{
    id: string;
    name: string;
    mimeType: string;
    size: number;
    parents: string[];
    trashed: boolean;
    modifiedTime?: string | null;
  } | null> {
    const safeId = assertSafeDriveId(fileId, 'file ID');
    const token = options.accessToken ?? (await this.getAccessToken());
    const fetchFn = options.fetchFn ?? fetch;
    const resp = await fetchFn(
      `https://www.googleapis.com/drive/v3/files/${safeId}?fields=id,name,mimeType,size,parents,trashed,modifiedTime&supportsAllDrives=true`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (resp.status === 404) return null;
    if (!resp.ok) {
      console.error('[drive] findFileMetadata failed:', resp.status, await resp.text());
      throw new Error(`Failed to read Drive file metadata (${resp.status})`);
    }
    const json = await resp.json();
    return {
      id: String(json.id ?? safeId),
      name: String(json.name ?? ''),
      mimeType: String(json.mimeType ?? ''),
      size: Number(json.size ?? 0),
      parents: Array.isArray(json.parents) ? json.parents.map(String) : [],
      trashed: Boolean(json.trashed),
      ...(json.modifiedTime ? { modifiedTime: String(json.modifiedTime) } : {}),
    };
  }

  /**
   * Copy a file into a folder inside the same Drive account (files.copy): Google copies the bytes on its side, so
   * nothing is downloaded and the source keeps its own permissions. Returns the new file with Drive's sha256.
   */
  async copyFile(
    sourceFileId: string,
    parentFolderId: string,
    name: string,
    options: { accessToken?: string; fetchFn?: typeof fetch } = {},
  ): Promise<{ id: string; name: string; mimeType: string; size: number; sha256: string | null }> {
    const safeSource = assertSafeDriveId(sourceFileId, 'file ID');
    const safeParent = assertSafeDriveId(parentFolderId, 'parent folder ID');
    const token = options.accessToken ?? (await this.getAccessToken());
    const fetchFn = options.fetchFn ?? fetch;
    const resp = await fetchFn(
      `https://www.googleapis.com/drive/v3/files/${safeSource}/copy?fields=id,name,mimeType,size,sha256Checksum&supportsAllDrives=true`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, parents: [safeParent] }),
      },
    );
    if (!resp.ok) {
      console.error('[drive] copyFile failed:', resp.status, await resp.text());
      throw new Error(`Failed to copy Drive file (${resp.status})`);
    }
    const json = await resp.json();
    return {
      id: String(json.id ?? ''),
      name: String(json.name ?? name),
      mimeType: String(json.mimeType ?? ''),
      size: Number(json.size ?? 0),
      sha256: json.sha256Checksum ? String(json.sha256Checksum).toLowerCase() : null,
    };
  }

  async moveFileToFolder(
    fileId: string,
    targetFolderId: string,
    removeParentIds?: string[],
    options: { accessToken?: string; fetchFn?: typeof fetch } = {},
  ): Promise<{ id: string; parents: string[] }> {
    const safeFile = assertSafeDriveId(fileId, 'file ID');
    const safeTarget = assertSafeDriveId(targetFolderId, 'target folder ID');
    const token = options.accessToken ?? (await this.getAccessToken());
    const fetchFn = options.fetchFn ?? fetch;

    let parentsToRemove = (removeParentIds ?? []).map((p) => p.trim()).filter(Boolean);
    if (parentsToRemove.length === 0) {
      const meta = await this.findFileMetadata(safeFile, { accessToken: token, fetchFn });
      parentsToRemove = meta?.parents ?? [];
    }

    const sanitizedRemove = parentsToRemove
      .filter((p) => p !== safeTarget)
      .map((p) => assertSafeDriveId(p, 'parent folder ID'));

    if (sanitizedRemove.length === 0 && parentsToRemove.includes(safeTarget)) {
      return { id: safeFile, parents: [safeTarget] };
    }

    const query = new URLSearchParams({
      addParents: safeTarget,
      supportsAllDrives: 'true',
      fields: 'id,parents',
    });
    if (sanitizedRemove.length > 0) {
      query.set('removeParents', sanitizedRemove.join(','));
    }

    const resp = await fetchFn(
      `https://www.googleapis.com/drive/v3/files/${safeFile}?${query.toString()}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      },
    );

    if (!resp.ok) {
      console.error('[drive] moveFileToFolder failed:', resp.status, await resp.text());
      throw new Error(`Failed to move Drive file to archive (${resp.status})`);
    }

    const json = await resp.json();
    return {
      id: String(json.id ?? safeFile),
      parents: Array.isArray(json.parents) ? json.parents.map(String) : [safeTarget],
    };
  }

  async getAncestorFolderIds(
    initialParents: string[],
    maxDepth = 4,
    options: { accessToken?: string; fetchFn?: typeof fetch } = {},
  ): Promise<string[]> {
    const visited = new Set<string>();
    const ordered: string[] = [];
    let frontier = initialParents.filter(Boolean);

    for (let depth = 0; depth < maxDepth && frontier.length > 0; depth++) {
      const nextFrontier: string[] = [];
      for (const folderId of frontier) {
        if (visited.has(folderId)) continue;
        visited.add(folderId);
        ordered.push(folderId);
        const meta = await this.findFileMetadata(folderId, options);
        for (const p of meta?.parents ?? []) {
          if (!visited.has(p)) nextFrontier.push(p);
        }
      }
      frontier = nextFrontier;
    }
    return ordered;
  }

  async listFolderTree(
    rootFolderId: string,
    maxDepth = 3,
    options: { accessToken?: string; fetchFn?: typeof fetch } = {},
  ): Promise<
    Array<{
      id: string;
      name: string;
      mimeType: string;
      size: number;
      folderPath: string;
      parents: string[];
      createdTime: string | null;
      previewUrl: string;
    }>
  > {
    const safeRoot = assertSafeDriveId(rootFolderId, 'root folder ID');
    const token = options.accessToken ?? (await this.getAccessToken());
    const fetchFn = options.fetchFn ?? fetch;

    const files: Array<{
      id: string;
      name: string;
      mimeType: string;
      size: number;
      folderPath: string;
      parents: string[];
      createdTime: string | null;
      previewUrl: string;
    }> = [];

    const visitedFolders = new Set<string>();
    let queue: Array<{ id: string; path: string; depth: number }> = [
      { id: safeRoot, path: '', depth: 0 },
    ];

    while (queue.length > 0) {
      const current = queue.shift()!;
      if (visitedFolders.has(current.id)) continue;
      visitedFolders.add(current.id);

      let pageToken = '';
      do {
        const q = `'${current.id}' in parents and trashed = false`;
        const params = new URLSearchParams({
          q,
          fields: 'nextPageToken,files(id,name,mimeType,size,parents,createdTime)',
          pageSize: '200',
          includeItemsFromAllDrives: 'true',
          supportsAllDrives: 'true',
        });
        if (pageToken) params.set('pageToken', pageToken);

        const resp = await fetchFn(
          `https://www.googleapis.com/drive/v3/files?${params.toString()}`,
          { headers: { Authorization: `Bearer ${token}` } },
        );
        if (!resp.ok) {
          throw new Error(`Failed to scan Drive folder (${resp.status})`);
        }
        const json = await resp.json();
        const entries = Array.isArray(json.files) ? json.files : [];
        for (const raw of entries) {
          const item = raw as Record<string, unknown>;
          const id = String(item.id ?? '');
          const name = String(item.name ?? '');
          const mimeType = String(item.mimeType ?? '');
          if (!id) continue;

          if (mimeType === 'application/vnd.google-apps.folder') {
            if (current.depth < maxDepth) {
              queue.push({
                id,
                path: current.path ? `${current.path}/${name}` : name,
                depth: current.depth + 1,
              });
            }
          } else {
            files.push({
              id,
              name,
              mimeType,
              size: Number(item.size ?? 0),
              folderPath: current.path || '/',
              parents: Array.isArray(item.parents) ? item.parents.map(String) : [current.id],
              createdTime: item.createdTime ? String(item.createdTime) : null,
              previewUrl: `https://drive.google.com/file/d/${id}/preview`,
            });
          }
        }
        pageToken = typeof json.nextPageToken === 'string' ? json.nextPageToken : '';
      } while (pageToken);
    }

    return files;
  }
}
