import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoogleDriveClient } from '../../supabase/functions/_shared/drive/GoogleDriveClient';
import { GoogleDriveStorageProvider } from '../../supabase/functions/_shared/storage/GoogleDriveStorageProvider';
import type { StorageNodeRecord } from '../../supabase/functions/_shared/storage/StorageProvider';

// KRITI videos already sit in Node A's Drive (KRITI uploads them with Node A's own token), so the ingest copies them
// inside Drive by id: nothing is downloaded and the KRITI original is never opened to anyone.

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

type Call = { method: string; url: string; body?: Record<string, unknown> };
function recorder(route: (c: Call) => Response) {
  const calls: Call[] = [];
  const fetchFn = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const c: Call = {
      method: (init?.method ?? 'GET').toUpperCase(),
      url: String(url),
      body: typeof init?.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) : undefined,
    };
    calls.push(c);
    return route(c);
  });
  return { calls, fetchFn: fetchFn as unknown as typeof fetch };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('GoogleDriveClient.copyFile', () => {
  it('copies by id into the folder, inside Drive, and returns the new file with its size and sha256', async () => {
    const { calls, fetchFn } = recorder(() =>
      jsonResp({ id: 'NEWCOPY1', name: 'B7-video.mp4', mimeType: 'video/mp4', size: '300', sha256Checksum: 'ab'.repeat(32) }),
    );
    const out = await new GoogleDriveClient('rt').copyFile('SRC_id-1', 'FOLDER_1', 'B7-video.mp4', { accessToken: 't', fetchFn });
    expect(out).toEqual({ id: 'NEWCOPY1', name: 'B7-video.mp4', mimeType: 'video/mp4', size: 300, sha256: 'ab'.repeat(32) });
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].url).toMatch(/^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/SRC_id-1\/copy\?/);
    expect(calls[0].url).toContain('supportsAllDrives=true');
    expect(calls[0].url).toContain('sha256Checksum');
    expect(calls[0].body).toEqual({ name: 'B7-video.mp4', parents: ['FOLDER_1'] });
  });

  it('refuses an unsafe id before calling Drive', async () => {
    const { calls, fetchFn } = recorder(() => jsonResp({}));
    await expect(new GoogleDriveClient('rt').copyFile('../x', 'FOLDER_1', 'v.mp4', { accessToken: 't', fetchFn })).rejects.toThrow(/Invalid/);
    expect(calls).toHaveLength(0);
  });

  it('throws when Drive refuses the copy', async () => {
    const { fetchFn } = recorder(() => jsonResp({ error: { message: 'quota' } }, 403));
    await expect(new GoogleDriveClient('rt').copyFile('SRC_id-1', 'FOLDER_1', 'v.mp4', { accessToken: 't', fetchFn })).rejects.toThrow(/403/);
  });
});

describe('GoogleDriveClient.findFileMetadata', () => {
  it('answers null for a missing file, throws on a Drive outage, and reads parents otherwise', async () => {
    const client = new GoogleDriveClient('rt');
    const missing = recorder(() => jsonResp({ error: {} }, 404));
    expect(await client.findFileMetadata('GONE12345', { accessToken: 't', fetchFn: missing.fetchFn })).toBeNull();
    const down = recorder(() => jsonResp({ error: {} }, 500));
    await expect(client.findFileMetadata('FILE12345', { accessToken: 't', fetchFn: down.fetchFn })).rejects.toThrow(/500/);
    const ok = recorder(() => jsonResp({ id: 'FILE12345', name: 'a.mp4', mimeType: 'video/mp4', size: '9', parents: ['P1'], trashed: false }));
    expect(await client.findFileMetadata('FILE12345', { accessToken: 't', fetchFn: ok.fetchFn })).toEqual({
      id: 'FILE12345',
      name: 'a.mp4',
      mimeType: 'video/mp4',
      size: 9,
      parents: ['P1'],
      trashed: false,
    });
  });
});

describe('GoogleDriveStorageProvider: KRITI Drive videos', () => {
  const node = { node_key: 'node_a', bucket_or_folder_id: 'NODE_A_ROOT' } as StorageNodeRecord;
  const env: Record<string, string> = {
    STORAGE_NODE_A_DRIVE_REFRESH_TOKEN: 'rt-provider-test',
    GOOGLE_OAUTH_CLIENT_ID: 'cid',
    GOOGLE_OAUTH_CLIENT_SECRET: 'cs',
  };
  const stubDeno = () => vi.stubGlobal('Deno', { env: { get: (k: string) => env[k] } });

  it('copyBlindDocumentFromDrive copies into Prelims/<event> under the node root and gives the same preview access as an upload', async () => {
    stubDeno();
    const { calls, fetchFn } = recorder((c) => {
      if (c.url.startsWith('https://oauth2.googleapis.com/token')) return jsonResp({ access_token: 'at', expires_in: 3600 });
      if (c.method === 'GET' && c.url.includes('/files?q=')) {
        return jsonResp({ files: [{ id: decodeURIComponent(c.url).includes("name='Prelims'") ? 'ROUND_FOLDER' : 'EVENT_FOLDER' }] });
      }
      if (c.url.includes('/copy?')) return jsonResp({ id: 'NEWCOPY1', name: 'B7-video.mp4', mimeType: 'video/mp4', size: '300', sha256Checksum: 'cd'.repeat(32) });
      if (c.url.includes('/permissions')) return jsonResp({ id: 'perm' });
      return jsonResp({ error: 'unexpected' }, 500);
    });
    vi.stubGlobal('fetch', fetchFn);

    const out = await new GoogleDriveStorageProvider(node).copyBlindDocumentFromDrive({
      eventSlug: 'debate',
      eventFolderName: 'debate',
      submissionRound: 'prelims',
      blindFilename: 'B7-video.mp4',
      sourceFileId: 'SRC_id-1',
    });

    expect(out).toEqual({
      objectPathOrFileId: 'NEWCOPY1',
      bucketOrFolderId: 'EVENT_FOLDER',
      previewUrl: 'https://drive.google.com/file/d/NEWCOPY1/preview',
      sizeBytes: 300,
      mimeType: 'video/mp4',
      sha256: 'cd'.repeat(32),
    });
    const copy = calls.find((c) => c.url.includes('/copy?'));
    expect(copy?.url).toContain('/files/SRC_id-1/copy?');
    expect(copy?.body).toEqual({ name: 'B7-video.mp4', parents: ['EVENT_FOLDER'] });
    const perms = calls.filter((c) => c.url.includes('/permissions'));
    expect(perms.map((c) => c.url.split('?')[0])).toEqual(['https://www.googleapis.com/drive/v3/files/NEWCOPY1/permissions']);
    expect(calls.some((c) => c.url.includes('/files/SRC_id-1/permissions'))).toBe(false);
    expect(calls.some((c) => c.url.includes('alt=media') || c.url.includes('export=download'))).toBe(false);
  });

  it('inspectDriveSource reads the file and its folder\'s parents; a missing file is null', async () => {
    stubDeno();
    const { fetchFn } = recorder((c) => {
      if (c.url.startsWith('https://oauth2.googleapis.com/token')) return jsonResp({ access_token: 'at', expires_in: 3600 });
      if (c.url.includes('/files/VID12345?')) {
        return jsonResp({ id: 'VID12345', name: 'c.mp4', mimeType: 'video/mp4', size: '5', parents: ['KRITI_EVENT_FOLDER'], trashed: false });
      }
      if (c.url.includes('/files/KRITI_EVENT_FOLDER?')) return jsonResp({ id: 'KRITI_EVENT_FOLDER', parents: ['KRITI_ROOT'] });
      return jsonResp({ error: {} }, 404);
    });
    vi.stubGlobal('fetch', fetchFn);
    const provider = new GoogleDriveStorageProvider(node);
    expect(await provider.inspectDriveSource('VID12345')).toEqual({
      meta: { id: 'VID12345', name: 'c.mp4', mimeType: 'video/mp4', size: 5, parents: ['KRITI_EVENT_FOLDER'], trashed: false },
      parentParents: ['KRITI_ROOT'],
    });
    expect(await provider.inspectDriveSource('GONE12345')).toBeNull();
  });
});
