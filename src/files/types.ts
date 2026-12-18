import type { Provider } from '../providers.js';

/**
 * One file or folder, the same shape whichever service holds it.
 *
 * Google Drive and OneDrive disagree on almost everything underneath — Drive
 * has parents and native formats that must be exported, OneDrive has paths and
 * eTags — so the parts an agent acts on are normalised here and the rest is
 * left out rather than faked.
 */
export interface FileSummary {
  id: string;
  name: string;
  mimeType: string;
  kind: 'folder' | 'google-doc' | 'google-sheet' | 'google-slides' | 'file';
  sizeBytes: number | null;
  modifiedTime: string | null;
  createdTime: string | null;
  owner: string | null;
  webViewLink: string | null;
  parents: string[];
  /** Folder path from the top of the drive, where the service reports one (OneDrive). */
  path?: string | null;
  trashed: boolean;
  shared: boolean;
  inSharedDrive: boolean;
  description: string | null;
  /** True when the file must be exported rather than downloaded directly (Google-native formats). */
  needsExport: boolean;
  /**
   * Changes whenever the content or metadata changes. Pass it back as
   * requiredVersion to refuse a write if someone else changed the file since.
   */
  version: string | null;
}

/** The kinds of file an agent asks for in plain words, translated per service. */
export type FileType =
  | 'folder'
  | 'document'
  | 'spreadsheet'
  | 'presentation'
  | 'pdf'
  | 'image'
  | 'text';

export interface FileSearch {
  /** Words in the file or folder name. */
  name?: string;
  /** Words anywhere: name, and the content where the service indexes it. */
  text?: string;
  type?: FileType;
  /** ISO date or datetime; only files modified after it. */
  modifiedAfter?: string;
  /** Only direct children of this folder (Google) or anything below it (OneDrive). */
  folderId?: string;
  /** Google Drive query syntax, passed through untouched. Not understood by OneDrive. */
  rawQuery?: string;
  limit: number;
  includeTrashed: boolean;
  orderBy?: string;
}

export interface FilePermission {
  id: string;
  type: string;
  role: string;
  emailAddress: string | null;
  domain: string | null;
  /** True for "anyone with the link" — reachable outside the organisation. */
  isPublic: boolean;
}

/** Everything the Drive tools need, with the service hidden behind it. */
export interface FilesApi {
  readonly provider: Provider;
  readonly accountEmail: string;
  /** "Google Drive" or "OneDrive", for messages. */
  readonly productName: string;
  /** The id that means the top of the drive in list_drive_folder. */
  readonly rootId: string;

  search(params: FileSearch): Promise<{ files: FileSummary[]; notes: string[] }>;
  get(fileId: string): Promise<FileSummary>;
  /**
   * The bytes of a file, exporting Google-native formats on the way. Returns
   * the effective content type, which may differ from the file's own.
   */
  getBytes(
    file: FileSummary,
    exportMimeType?: string,
  ): Promise<{ data: Buffer; contentType: string; exported: boolean }>;
  listFolder(folderId: string, limit: number): Promise<FileSummary[]>;

  upload(params: {
    name: string;
    mimeType: string;
    content: Buffer;
    parentFolderId?: string;
    description?: string;
    convertToGoogleDoc?: boolean;
  }): Promise<FileSummary>;
  createFolder(name: string, parentFolderId?: string): Promise<FileSummary>;
  update(
    fileId: string,
    changes: { name?: string; description?: string; moveToFolderId?: string },
  ): Promise<FileSummary>;
  replaceContent(fileId: string, mimeType: string, content: Buffer): Promise<FileSummary>;
  copy(fileId: string, newName?: string, parentFolderId?: string): Promise<FileSummary>;
  /** To the bin, never a permanent delete. */
  trash(fileId: string): Promise<FileSummary | null>;
  restore(fileId: string): Promise<FileSummary>;

  listPermissions(fileId: string): Promise<FilePermission[]>;
  shareWithUser(
    fileId: string,
    emailAddress: string,
    role: 'reader' | 'commenter' | 'writer',
    options: { notify: boolean; message?: string },
  ): Promise<FilePermission>;
  revokePermission(fileId: string, permissionId: string): Promise<void>;

  quota(): Promise<{ limitBytes: number | null; usageBytes: number; usageInDriveBytes: number }>;
}
