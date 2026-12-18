import type { FilePermission, FileSearch, FilesApi, FileSummary, FileType } from '../files/types.js';
import { ServiceError } from '../serviceError.js';
import type { Provider } from '../providers.js';
import type { Graph } from './graph.js';

/**
 * OneDrive through Microsoft Graph, for work and personal accounts alike.
 *
 * The two differ in a handful of places that are handled here by name:
 * restoring from the recycle bin exists only for personal accounts, and
 * personal search ids carry a "!" while work ids do not. Everything else is
 * the same driveItem API.
 */

/** Graph's driveItem, reduced to the fields this module reads. */
export interface GraphDriveItem {
  id: string;
  name?: string;
  size?: number;
  description?: string | null;
  eTag?: string | null;
  webUrl?: string | null;
  createdDateTime?: string | null;
  lastModifiedDateTime?: string | null;
  file?: { mimeType?: string | null } | null;
  folder?: { childCount?: number } | null;
  package?: { type?: string } | null;
  shared?: { owner?: { user?: { email?: string | null; displayName?: string | null } } } | null;
  createdBy?: { user?: { email?: string | null; displayName?: string | null } } | null;
  parentReference?: { id?: string | null; driveId?: string | null; path?: string | null } | null;
  /** Set on items that live in someone else's drive and were shared with this user. */
  remoteItem?: GraphDriveItem | null;
}

const ITEM_SELECT =
  'id,name,size,description,eTag,webUrl,createdDateTime,lastModifiedDateTime,file,folder,' +
  'package,shared,createdBy,parentReference,remoteItem';

/** Graph's simple upload takes up to 4 MB; anything larger needs an upload session. */
const SIMPLE_UPLOAD_LIMIT = 4 * 1024 * 1024;
/** Upload-session chunks must be multiples of 320 KiB. */
const CHUNK = 320 * 1024 * 20;

export const ONEDRIVE_FOLDER_MIME = 'application/vnd.microsoft.folder';

/**
 * An item in another drive (shared with the user) is addressed through that
 * drive. Its id is encoded as "drives/<driveId>/items/<itemId>" so every other
 * call can reach it without knowing where it came from.
 */
export function itemPath(fileId: string): string {
  if (fileId === 'root') return '/me/drive/root';
  if (fileId.startsWith('drives/')) return `/${fileId}`;
  return `/me/drive/items/${encodeURIComponent(fileId)}`;
}

/** "/drive/root:/wk%20centigo/wk_pre" → "/wk centigo/wk_pre". */
export function readablePath(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const afterRoot = raw.replace(/^\/drives?\/[^:]*root:?/, '').replace(/^\/drive\/root:?/, '');
  try {
    return decodeURIComponent(afterRoot) || '/';
  } catch {
    return afterRoot || '/';
  }
}

export function toFileSummary(item: GraphDriveItem): FileSummary {
  const remote = item.remoteItem ?? null;
  const source = remote ?? item;
  const isFolder = !!(source.folder || source.package);
  const mimeType = isFolder
    ? ONEDRIVE_FOLDER_MIME
    : (source.file?.mimeType ?? 'application/octet-stream');
  const parentPath = readablePath(item.parentReference?.path);
  const name = item.name ?? source.name ?? '(unnamed)';
  const id =
    remote && remote.parentReference?.driveId
      ? `drives/${remote.parentReference.driveId}/items/${remote.id}`
      : item.id;

  return {
    id,
    name,
    mimeType,
    kind: isFolder ? 'folder' : 'file',
    sizeBytes: typeof source.size === 'number' ? source.size : null,
    modifiedTime: item.lastModifiedDateTime ?? source.lastModifiedDateTime ?? null,
    createdTime: item.createdDateTime ?? source.createdDateTime ?? null,
    owner:
      source.shared?.owner?.user?.email ??
      source.createdBy?.user?.email ??
      source.shared?.owner?.user?.displayName ??
      source.createdBy?.user?.displayName ??
      null,
    webViewLink: item.webUrl ?? source.webUrl ?? null,
    parents: item.parentReference?.id ? [item.parentReference.id] : [],
    path: parentPath === null ? null : `${parentPath === '/' ? '' : parentPath}/${name}`,
    trashed: false,
    shared: !!source.shared,
    inSharedDrive: !!remote,
    description: item.description ?? null,
    needsExport: false,
    version: item.eTag ?? source.eTag ?? null,
  };
}

/* ------------------------------------------------------------------ *
 * Search
 * ------------------------------------------------------------------ */

const EXTENSIONS: Record<Exclude<FileType, 'folder'>, string[]> = {
  document: ['.docx', '.doc', '.odt', '.rtf', '.pages'],
  spreadsheet: ['.xlsx', '.xls', '.xlsm', '.csv', '.ods', '.numbers'],
  presentation: ['.pptx', '.ppt', '.odp', '.key'],
  pdf: ['.pdf'],
  image: ['.jpg', '.jpeg', '.png', '.gif', '.heic', '.webp', '.bmp', '.tif', '.tiff'],
  text: ['.txt', '.md', '.csv', '.json', '.xml', '.html', '.log'],
};

/** Case and diacritics folded, so "Anställning" matches "anstallning" and vice versa. */
function fold(value: string): string {
  return value.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
}

export function matchesType(file: FileSummary, type: FileType): boolean {
  if (type === 'folder') return file.kind === 'folder';
  if (file.kind === 'folder') return false;
  const lower = file.name.toLowerCase();
  if (EXTENSIONS[type].some((ext) => lower.endsWith(ext))) return true;
  if (type === 'image') return file.mimeType.startsWith('image/');
  if (type === 'text') return file.mimeType.startsWith('text/');
  if (type === 'pdf') return file.mimeType === 'application/pdf';
  return false;
}

/**
 * The filters Graph cannot apply itself. Its search matches name, metadata and
 * content in one go, so "only the name" is a filter on what comes back.
 */
export function filterResults(files: FileSummary[], params: FileSearch): FileSummary[] {
  const nameWords = fold(params.name ?? '').split(/\s+/).filter(Boolean);
  const after = params.modifiedAfter ? Date.parse(params.modifiedAfter) : NaN;
  // Graph search can return the same item twice (seen with a top-level folder
  // in a personal OneDrive); one entry per id.
  const seen = new Set<string>();
  return files.filter((f) => {
    if (seen.has(f.id)) return false;
    seen.add(f.id);
    if (nameWords.length && !nameWords.every((w) => fold(f.name).includes(w))) return false;
    if (params.type && !matchesType(f, params.type)) return false;
    if (!Number.isNaN(after) && (!f.modifiedTime || Date.parse(f.modifiedTime) <= after)) {
      return false;
    }
    return true;
  });
}

export function sortResults(files: FileSummary[], orderBy: string | undefined): FileSummary[] {
  // Name ascending, or newest first for everything else (Drive's default).
  const byName = (orderBy ?? '').trim().toLowerCase().startsWith('name');
  return [...files].sort((a, b) =>
    byName
      ? a.name.localeCompare(b.name, 'sv')
      : (b.modifiedTime ?? '').localeCompare(a.modifiedTime ?? ''),
  );
}

/** Graph's search function takes its query as an OData string literal. */
export function searchSegment(q: string): string {
  return `search(q='${encodeURIComponent(q.replace(/'/g, "''"))}')`;
}

/* ------------------------------------------------------------------ *
 * Adapter
 * ------------------------------------------------------------------ */

export function microsoftFilesApi(graph: Graph, accountEmail: string, provider: Provider): FilesApi {
  const personal = provider === 'microsoft_personal';

  async function get(fileId: string): Promise<FileSummary> {
    return toFileSummary(
      await graph.get<GraphDriveItem>(`${itemPath(fileId)}?$select=${ITEM_SELECT}`),
    );
  }

  async function listFolder(folderId: string, limit: number): Promise<FileSummary[]> {
    const items = await graph.getAll<GraphDriveItem>(
      `${itemPath(folderId)}/children?$top=${Math.min(limit, 200)}&$select=${ITEM_SELECT}`,
      limit,
    );
    return items
      .map(toFileSummary)
      .sort((a, b) =>
        a.kind === b.kind
          ? a.name.localeCompare(b.name, 'sv')
          : a.kind === 'folder'
            ? -1
            : 1,
      );
  }

  /**
   * Simple PUT under 4 MB, an upload session above it. `target` addresses an
   * existing item (replace its content) or "parent:/name:" (a new file, whose
   * name gets a numbered suffix if taken, as OneDrive's own upload does).
   */
  async function putContent(
    target: string,
    mimeType: string,
    content: Buffer,
    conflict: 'replace' | 'rename',
  ): Promise<GraphDriveItem> {
    if (content.byteLength <= SIMPLE_UPLOAD_LIMIT) {
      return graph.put<GraphDriveItem>(
        `${target}/content?@microsoft.graph.conflictBehavior=${conflict}`,
        { rawBody: { content, contentType: mimeType } },
      );
    }
    const session = await graph.post<{ uploadUrl: string }>(`${target}/createUploadSession`, {
      item: { '@microsoft.graph.conflictBehavior': conflict },
    });
    let last: Response | null = null;
    for (let start = 0; start < content.byteLength; start += CHUNK) {
      const end = Math.min(start + CHUNK, content.byteLength) - 1;
      last = await graph.putRange(
        session.uploadUrl,
        content.subarray(start, end + 1),
        start,
        end,
        content.byteLength,
      );
      if (!last.ok && last.status !== 202) {
        throw new ServiceError(`OneDrive refused part of the upload (HTTP ${last.status}).`);
      }
    }
    return (await last!.json()) as GraphDriveItem;
  }

  return {
    provider,
    accountEmail,
    productName: 'OneDrive',
    rootId: 'root',

    async search(params) {
      const notes: string[] = [];
      if (params.rawQuery?.trim()) {
        notes.push(
          'The Drive query syntax in `query` is Google-only and was not applied to OneDrive; ' +
            'use name, text, type, modifiedAfter and folderId instead.',
        );
      }
      if (params.includeTrashed) {
        notes.push('OneDrive search never includes the recycle bin.');
      }

      const words = (params.text ?? '').trim() || (params.name ?? '').trim();
      if (!words) {
        // Graph has no search without words; a folder listing is the honest
        // answer to "what is in here" and still honours the other filters.
        const listed = await listFolder(params.folderId ?? 'root', 200);
        notes.push(
          'OneDrive search needs words (name or text); listed ' +
            (params.folderId ? 'that folder' : 'the top level') +
            ' instead and filtered it.',
        );
        return {
          files: sortResults(filterResults(listed, params), params.orderBy).slice(0, params.limit),
          notes,
        };
      }

      // Name-only, type and date filters are applied to what Graph returns,
      // so ask for more than the limit to leave something after filtering.
      const filtering = !!(params.name || params.type || params.modifiedAfter);
      const fetchCount = filtering ? Math.min(params.limit * 5, 500) : params.limit;
      const base = params.folderId ? itemPath(params.folderId) : '/me/drive/root';
      const items = await graph.getAll<GraphDriveItem>(
        `${base}/${searchSegment(words)}?$top=${Math.min(fetchCount, 200)}&$select=${ITEM_SELECT}`,
        fetchCount,
      );
      const files = sortResults(filterResults(items.map(toFileSummary), params), params.orderBy);
      return { files: files.slice(0, params.limit), notes };
    },

    get,

    async getBytes(file, exportMimeType) {
      if (file.kind === 'folder') {
        throw new ServiceError(`"${file.name}" is a folder, not a file. Use list_drive_folder instead.`);
      }
      if (exportMimeType === 'application/pdf' && file.mimeType !== 'application/pdf') {
        const data = await graph.getBinary(`${itemPath(file.id)}/content?format=pdf`);
        return { data, contentType: 'application/pdf', exported: true };
      }
      if (exportMimeType && exportMimeType !== file.mimeType) {
        throw new ServiceError(
          `OneDrive can convert files to PDF only (exportAs "application/pdf"), not to ${exportMimeType}.`,
        );
      }
      const data = await graph.getBinary(`${itemPath(file.id)}/content`);
      return { data, contentType: file.mimeType, exported: false };
    },

    listFolder,

    async upload(params) {
      if (params.convertToGoogleDoc) {
        throw new ServiceError('convertToGoogleDoc is for Google Drive; OneDrive keeps the file as it is.');
      }
      const parent = itemPath(params.parentFolderId ?? 'root');
      // New names never overwrite an existing file.
      let item = await putContent(
        `${parent}:/${encodeURIComponent(params.name)}:`,
        params.mimeType,
        params.content,
        'rename',
      );
      if (params.description) {
        item = await graph.patch<GraphDriveItem>(itemPath(item.id), {
          description: params.description,
        });
      }
      return get(item.id);
    },

    async createFolder(name, parentFolderId) {
      const item = await graph.post<GraphDriveItem>(`${itemPath(parentFolderId ?? 'root')}/children`, {
        name,
        folder: {},
        '@microsoft.graph.conflictBehavior': 'rename',
      });
      return toFileSummary(item);
    },

    async update(fileId, changes) {
      const item = await graph.patch<GraphDriveItem>(itemPath(fileId), {
        ...(changes.name !== undefined ? { name: changes.name } : {}),
        ...(changes.description !== undefined ? { description: changes.description } : {}),
        ...(changes.moveToFolderId
          ? {
              parentReference:
                changes.moveToFolderId === 'root'
                  ? { path: '/drive/root' }
                  : { id: changes.moveToFolderId },
            }
          : {}),
      });
      return toFileSummary(item);
    },

    async replaceContent(fileId, mimeType, content) {
      await putContent(itemPath(fileId), mimeType, content, 'replace');
      return get(fileId);
    },

    async copy(fileId, newName, parentFolderId) {
      const source = await graph.get<GraphDriveItem>(`${itemPath(fileId)}?$select=id,name,parentReference`);
      const driveId = source.parentReference?.driveId;
      const monitor = await graph.postForLocation(`${itemPath(fileId)}/copy`, {
        ...(newName ? { name: newName } : {}),
        ...(parentFolderId
          ? { parentReference: { ...(driveId ? { driveId } : {}), id: parentFolderId } }
          : {}),
      });
      if (!monitor) throw new ServiceError('OneDrive accepted the copy but gave no way to follow it.');

      // Copying is asynchronous: poll the monitor (pre-authorised, no token)
      // until it names the new item. Small files finish within a second or two.
      for (let attempt = 0; attempt < 30; attempt++) {
        const res = await fetch(monitor);
        const status = (await res.json().catch(() => ({}))) as {
          status?: string;
          resourceId?: string;
          error?: { message?: string };
        };
        if (status.resourceId && (status.status === 'completed' || !status.status)) {
          return get(status.resourceId);
        }
        if (status.status === 'failed') {
          throw new ServiceError(`OneDrive could not copy the file: ${status.error?.message ?? 'failed'}`);
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
      throw new ServiceError(
        'The copy is still running in OneDrive. It will appear in the folder when done; ' +
          'search for it in a minute.',
      );
    },

    async trash(fileId) {
      const before = await get(fileId);
      // DELETE on a driveItem moves it to the recycle bin; permanent deletion
      // is a separate endpoint this server never calls.
      await graph.del(itemPath(fileId));
      return { ...before, trashed: true };
    },

    async restore(fileId) {
      if (!personal) {
        throw new ServiceError(
          'OneDrive for work does not let apps restore from the recycle bin. Restore it from ' +
            'the recycle bin in OneDrive on the web.',
        );
      }
      return toFileSummary(await graph.post<GraphDriveItem>(`${itemPath(fileId)}/restore`, {}));
    },

    async listPermissions(fileId) {
      const res = await graph.get<{ value?: GraphPermission[] }>(`${itemPath(fileId)}/permissions`);
      return (res.value ?? []).map(toPermission);
    },

    async shareWithUser(fileId, emailAddress, role, options) {
      if (role === 'commenter') {
        throw new ServiceError('OneDrive has no commenter role; share as reader or writer.');
      }
      const res = await graph.post<{ value?: GraphPermission[] }>(`${itemPath(fileId)}/invite`, {
        recipients: [{ email: emailAddress }],
        roles: [role === 'writer' ? 'write' : 'read'],
        requireSignIn: true,
        sendInvitation: options.notify,
        ...(options.notify && options.message ? { message: options.message } : {}),
      });
      const created = res.value?.[0];
      return created
        ? toPermission(created)
        : { id: '', type: 'user', role, emailAddress, domain: null, isPublic: false };
    },

    async revokePermission(fileId, permissionId) {
      await graph.del(`${itemPath(fileId)}/permissions/${encodeURIComponent(permissionId)}`);
    },

    async quota() {
      const drive = await graph.get<{ quota?: { total?: number; used?: number } }>(
        '/me/drive?$select=quota',
      );
      return {
        limitBytes: drive.quota?.total ?? null,
        usageBytes: drive.quota?.used ?? 0,
        usageInDriveBytes: drive.quota?.used ?? 0,
      };
    },
  };
}

interface GraphPermission {
  id?: string;
  roles?: string[];
  link?: { scope?: string; type?: string } | null;
  grantedToV2?: { user?: { email?: string | null; displayName?: string | null } } | null;
  grantedTo?: { user?: { email?: string | null; displayName?: string | null } } | null;
  invitation?: { email?: string | null } | null;
}

const ROLE: Record<string, string> = { read: 'reader', write: 'writer', owner: 'owner' };

export function toPermission(p: GraphPermission): FilePermission {
  const user = p.grantedToV2?.user ?? p.grantedTo?.user ?? null;
  return {
    id: p.id ?? '',
    type: p.link ? 'link' : 'user',
    role: ROLE[p.roles?.[0] ?? ''] ?? p.roles?.[0] ?? '',
    emailAddress: user?.email ?? p.invitation?.email ?? null,
    domain: null,
    isPublic: p.link?.scope === 'anonymous',
  };
}
