import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Account, User } from '../../db/repo.js';
import { defaultTextExport, GOOGLE_DOC } from '../../google/drive.js';
import { stripDataUris } from '../../google/docsModel.js';
import { ReauthRequiredError, ScopeMissingError } from '../../google/oauth.js';
import { extractableKind, extractText } from '../../files/extract.js';
import type { FileType } from '../../files/types.js';
import {
  accountName,
  buildDriveDownloadUrl,
  filesApi,
  getReadyUpload,
  resolveAccount,
  resolveFanoutTargets,
  ServiceError,
} from '../../service.js';
import { guard, ok, partial, type AccountProblem } from '../reply.js';

const accountArg = z
  .string()
  .optional()
  .describe(
    'Account whose drive to use, as given in search results. Omit when only one account ' +
      'has a drive.',
  );

const FILE_TYPES = ['folder', 'document', 'spreadsheet', 'presentation', 'pdf', 'image', 'text'] as const;

/** Text extracted from a document can be enormous; keep it bounded. */
function clamp(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return {
    text: `${text.slice(0, maxChars)}\n\n[...truncated, ${text.length - maxChars} more characters]`,
    truncated: true,
  };
}

/** One account's failure in a fan-out, in the shape partial() reports. */
function problemOf(acc: Account, err: unknown): AccountProblem {
  if (err instanceof ReauthRequiredError) {
    return { account: accountName(acc), error: 'needs_reauth', reauthUrl: err.reauthUrl };
  }
  if (err instanceof ScopeMissingError) {
    return {
      account: accountName(acc),
      error: 'drive access not granted — the account needs to approve it',
      reauthUrl: err.reauthUrl,
    };
  }
  return { account: accountName(acc), error: (err as Error).message };
}

export function registerDriveTools(server: McpServer, user: User): void {
  /** The one account a single-file tool acts on. */
  async function open(account: string | undefined) {
    const acc = resolveAccount(user, account, { capability: 'drive' });
    return { acc, files: await filesApi(acc), name: accountName(acc) };
  }

  /* ---------------------------------------------------------------- *
   * Search and read
   * ---------------------------------------------------------------- */

  server.registerTool(
    'search_drive',
    {
      title: 'Search Google Drive and OneDrive',
      description:
        'Searches files and folders across every connected Google Drive and OneDrive (or the ' +
        'accounts named). Use the plain parameters, which work the same everywhere:\n' +
        '  name: words in the file or folder name\n' +
        '  text: words anywhere, including inside documents\n' +
        '  type, modifiedAfter, folderId\n' +
        'For Google Drive only, `query` takes raw Drive query syntax (e.g. ' +
        "\"mimeType = 'application/pdf' and 'me' in owners\"); OneDrive ignores it and says " +
        'so in queryNotes. Returns metadata only — read_drive_file for contents, ' +
        'get_drive_download_url for the bytes. Pass each result\'s `account` back as-is.',
      inputSchema: {
        name: z.string().optional().describe('Words that must all appear in the name.'),
        text: z
          .string()
          .optional()
          .describe('Words to find in the name or the content.'),
        type: z.enum(FILE_TYPES).optional().describe('Only this kind of file.'),
        modifiedAfter: z
          .string()
          .optional()
          .describe('Only files changed after this date, e.g. 2024-01-01.'),
        folderId: z.string().optional().describe('Only inside this folder.'),
        query: z
          .string()
          .optional()
          .describe('Raw Google Drive query, ANDed with the rest. Google only.'),
        accounts: z
          .array(z.string())
          .optional()
          .describe('Accounts to search. Omit to search every account with a drive.'),
        limit: z.number().int().min(1).max(100).default(25).describe('Max results per account.'),
        includeTrashed: z
          .boolean()
          .default(false)
          .describe('Include files in the bin (Google Drive only).'),
        orderBy: z
          .string()
          .optional()
          .describe("'modifiedTime desc' (default) or 'name'. Google takes any Drive orderBy."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ name, text, type, modifiedAfter, folderId, query, accounts, limit, includeTrashed, orderBy }) =>
      guard(async () => {
        if (folderId && (!accounts || accounts.length !== 1)) {
          throw new ServiceError('folderId belongs to one drive: name that account in `accounts`.');
        }
        const { targets, skipped } = resolveFanoutTargets(user, accounts, 'drive');

        const perAccount = await Promise.all(
          targets.map(async (acc) => {
            try {
              const files = await filesApi(acc);
              const result = await files.search({
                name,
                text,
                type: type as FileType | undefined,
                modifiedAfter,
                folderId,
                rawQuery: query,
                limit,
                includeTrashed,
                orderBy,
              });
              return { acc, product: files.productName, ...result, problem: null };
            } catch (err) {
              return { acc, product: '', files: [], notes: [], problem: problemOf(acc, err) };
            }
          }),
        );

        const merged = perAccount.flatMap((r) =>
          r.files.map((f) => ({ account: accountName(r.acc), drive: r.product, ...f })),
        );
        const queryNotes = perAccount.flatMap((r) =>
          r.notes.map((n) => `${accountName(r.acc)} (${r.product}): ${n}`),
        );
        const problems = perAccount.flatMap((r) => (r.problem ? [r.problem] : []));

        return partial(
          {
            drivesSearched: targets.length - problems.length,
            drivesRequested: targets.length,
            totalResults: merged.length,
            ...(queryNotes.length ? { queryNotes } : {}),
            ...(skipped.length ? { skippedAccounts: skipped } : {}),
            files: merged,
          },
          problems,
          'Drive files',
        );
      }),
  );

  server.registerTool(
    'read_drive_file',
    {
      title: 'Read a Drive or OneDrive file as text',
      description:
        'Returns the text content of a file. Google Docs, Sheets and Slides are exported ' +
        '(Docs to Markdown, all tabs, images replaced by a placeholder; Sheets to CSV; Slides ' +
        'to plain text). Word, Excel, PowerPoint and PDF files are converted to text on the ' +
        'server, in either drive: Excel as CSV per sheet, PowerPoint per slide with notes, PDF ' +
        'per page. Images and other binaries cannot be read — use get_drive_download_url.',
      inputSchema: {
        fileId: z.string().describe('File id, from search_drive or list_drive_folder.'),
        account: accountArg,
        maxChars: z
          .number()
          .int()
          .min(500)
          .max(500000)
          .default(50000)
          .describe('Truncate the content beyond this many characters.'),
        exportAs: z
          .string()
          .optional()
          .describe(
            "Override the export format for Google-native files, e.g. 'text/csv', " +
              "'text/plain', 'text/html'.",
          ),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ fileId, account, maxChars, exportAs }) =>
      guard(async () => {
        const { files, name } = await open(account);
        const meta = await files.get(fileId);

        if (meta.kind === 'folder') {
          throw new ServiceError(
            `"${meta.name}" is a folder. Use list_drive_folder to see what is inside it.`,
          );
        }

        const target = exportAs ?? (meta.needsExport ? defaultTextExport(meta.mimeType) : null);
        if (meta.needsExport && !target) {
          throw new ServiceError(
            `"${meta.name}" (${meta.mimeType}) has no sensible text form. ` +
              'Use get_drive_download_url instead.',
          );
        }

        const fetched = await files.getBytes(meta, target ?? undefined);
        let contentType = fetched.contentType;
        let body: string;
        let note: string | undefined;

        const kind = extractableKind(contentType, meta.name);
        const readable =
          contentType.startsWith('text/') ||
          contentType === 'application/json' ||
          contentType === 'application/xml';

        if (readable) {
          body = fetched.data.toString('utf8');
        } else if (kind) {
          const extracted = await extractText(kind, fetched.data);
          body = extracted.text;
          contentType = extracted.contentType;
          note = extracted.note;
        } else {
          // Reading arbitrary bytes as UTF-8 produces mojibake, not an error, so
          // refuse rather than hand back convincing nonsense.
          throw new ServiceError(
            `"${meta.name}" is ${contentType}, which is not text. ` +
              'Use get_drive_download_url to give the user a download link instead.',
          );
        }

        // Docs exported to Markdown or HTML inline every image as base64; one
        // screenshot was 62k characters and pushed the text past maxChars.
        const stripped = stripDataUris(body);
        const { text, truncated } = clamp(stripped.text, maxChars);
        return ok({
          account: name,
          file: meta,
          contentType,
          exported: fetched.exported,
          ...(kind && !readable ? { convertedFrom: kind } : {}),
          ...(stripped.removed
            ? {
                imagesRemoved: stripped.removed,
                imageCharactersRemoved: stripped.removedChars,
              }
            : {}),
          ...(meta.mimeType === GOOGLE_DOC
            ? { note: 'For a Google Doc, read_doc gives the exact text per tab plus a revisionId for edits.' }
            : note
              ? { note }
              : {}),
          contentTruncated: truncated,
          content: text,
        });
      }),
  );

  server.registerTool(
    'list_drive_folder',
    {
      title: 'List a Drive or OneDrive folder',
      description:
        'Lists the direct contents of a folder, folders first. Use the id "root" for the top ' +
        'level of the drive.',
      inputSchema: {
        folderId: z.string().default('root').describe('Folder id, or "root" for the top level.'),
        account: accountArg,
        limit: z.number().int().min(1).max(200).default(100).describe('Max entries.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ folderId, account, limit }) =>
      guard(async () => {
        const { files, name } = await open(account);
        const entries = await files.listFolder(folderId, limit);
        return ok({ account: name, drive: files.productName, folderId, entryCount: entries.length, entries });
      }),
  );

  server.registerTool(
    'get_drive_download_url',
    {
      title: 'Get a download link for a file',
      description:
        'Produces a time-limited direct download URL for a file, suitable for handing to the ' +
        'user. Google Docs, Sheets and Slides are converted on download (to .docx, .xlsx and ' +
        '.pptx by default); a OneDrive Office file can be converted to PDF with exportAs ' +
        '"application/pdf". The file streams on demand; nothing is stored on the server.',
      inputSchema: {
        fileId: z.string().describe('File id, from search_drive.'),
        account: accountArg,
        exportAs: z
          .string()
          .optional()
          .describe("Conversion target, e.g. 'application/pdf', 'text/csv'."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ fileId, account, exportAs }) =>
      guard(async () => {
        const { acc, files, name } = await open(account);
        const meta = await files.get(fileId);

        if (meta.kind === 'folder') {
          throw new ServiceError(`"${meta.name}" is a folder and cannot be downloaded.`);
        }

        const { url, expiresAt } = buildDriveDownloadUrl({
          user,
          account: acc,
          fileId,
          filename: meta.name,
          exportMimeType: exportAs,
        });

        return ok({
          account: name,
          file: meta.name,
          willBeConverted: meta.needsExport || (!!exportAs && exportAs !== meta.mimeType),
          downloadUrl: url,
          expiresAt,
        });
      }),
  );

  /* ---------------------------------------------------------------- *
   * Write
   * ---------------------------------------------------------------- */

  server.registerTool(
    'upload_to_drive',
    {
      title: 'Upload a file to Drive or OneDrive',
      description:
        'Uploads a staged file. First call create_upload_url and have the file PUT to that ' +
        'URL, then pass the uploadId here. A name already taken in the folder is never ' +
        'overwritten. convertToGoogleDoc is for Google Drive only.',
      inputSchema: {
        uploadId: z.string().describe('Id from create_upload_url, after the file was uploaded.'),
        name: z.string().optional().describe('File name. Defaults to the uploaded filename.'),
        parentFolderId: z
          .string()
          .optional()
          .describe('Destination folder id. Defaults to the top of the drive.'),
        description: z.string().optional().describe('File description.'),
        convertToGoogleDoc: z
          .boolean()
          .default(false)
          .describe('Google Drive: convert an uploaded document into an editable Google Doc.'),
        account: accountArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ uploadId, name, parentFolderId, description, convertToGoogleDoc, account }) =>
      guard(async () => {
        const { files, name: accName } = await open(account);
        const upload = getReadyUpload(user, uploadId);

        const file = await files.upload({
          name: name ?? upload.filename,
          mimeType: upload.mime_type,
          content: await readFile(upload.path),
          parentFolderId,
          description,
          convertToGoogleDoc,
        });

        return ok({ uploaded: true, account: accName, file });
      }),
  );

  server.registerTool(
    'write_drive_file',
    {
      title: 'Create or overwrite a text file',
      description:
        'Writes text straight to Google Drive or OneDrive without staging an upload — the ' +
        'quick path for notes, reports and generated documents. Give fileId to overwrite an ' +
        'existing file, or name to create a new one. Overwriting replaces the entire content; ' +
        'pass requiredVersion (the file\'s `version` from when you read it) to refuse if ' +
        'someone changed it since. asGoogleDoc is for Google Drive only.',
      inputSchema: {
        content: z.string().describe('The text to write.'),
        fileId: z
          .string()
          .optional()
          .describe('Existing file to overwrite. Omit to create a new file.'),
        name: z.string().optional().describe('Name for a new file. Required unless fileId is given.'),
        mimeType: z
          .string()
          .default('text/plain')
          .describe("Content type, e.g. 'text/plain', 'text/markdown', 'text/csv'."),
        parentFolderId: z.string().optional().describe('Destination folder for a new file.'),
        requiredVersion: z
          .string()
          .optional()
          .describe('Only overwrite if the file still has this version.'),
        asGoogleDoc: z
          .boolean()
          .default(false)
          .describe('Google Drive: create as an editable Google Doc instead of a plain file.'),
        account: accountArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async ({ content, fileId, name, mimeType, parentFolderId, requiredVersion, asGoogleDoc, account }) =>
      guard(async () => {
        const { files, name: accName } = await open(account);
        const bytes = Buffer.from(content, 'utf8');

        if (fileId) {
          const existing = await files.get(fileId);
          if (requiredVersion && existing.version !== requiredVersion) {
            throw new ServiceError(
              `VERSION MISMATCH: "${existing.name}" has changed since version ${requiredVersion} ` +
                `(now ${existing.version}). Read it again before overwriting.`,
            );
          }
          const file = await files.replaceContent(fileId, mimeType, bytes);
          return ok({
            overwritten: true,
            account: accName,
            previousSizeBytes: existing.sizeBytes,
            file,
          });
        }

        if (!name) {
          throw new ServiceError('Give either fileId (to overwrite) or name (to create).');
        }

        const file = await files.upload({
          name,
          mimeType,
          content: bytes,
          parentFolderId,
          convertToGoogleDoc: asGoogleDoc,
        });
        return ok({ created: true, account: accName, file });
      }),
  );

  server.registerTool(
    'create_drive_folder',
    {
      title: 'Create a folder',
      description: 'Creates a folder in Google Drive or OneDrive, optionally inside another folder.',
      inputSchema: {
        name: z.string().describe('Folder name.'),
        parentFolderId: z.string().optional().describe('Parent folder id. Defaults to the top level.'),
        account: accountArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ name, parentFolderId, account }) =>
      guard(async () => {
        const { files, name: accName } = await open(account);
        return ok({
          created: true,
          account: accName,
          folder: await files.createFolder(name, parentFolderId),
        });
      }),
  );

  server.registerTool(
    'update_drive_file',
    {
      title: 'Rename, describe or move a file',
      description:
        'Changes a file or folder\'s name, description or location. Only the fields you give ' +
        'are touched. Does not change the content — use write_drive_file for that.',
      inputSchema: {
        fileId: z.string().describe('File or folder id.'),
        name: z.string().optional().describe('New name.'),
        description: z.string().optional().describe('New description.'),
        moveToFolderId: z.string().optional().describe('Folder to move it into ("root" for the top).'),
        account: accountArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ fileId, name, description, moveToFolderId, account }) =>
      guard(async () => {
        if (name === undefined && description === undefined && moveToFolderId === undefined) {
          throw new ServiceError('Nothing to change: give name, description or moveToFolderId.');
        }
        const { files, name: accName } = await open(account);
        return ok({
          updated: true,
          account: accName,
          file: await files.update(fileId, { name, description, moveToFolderId }),
        });
      }),
  );

  server.registerTool(
    'copy_drive_file',
    {
      title: 'Copy a file',
      description:
        'Duplicates a file, optionally with a new name and into a different folder. ' +
        'Useful for working from a template without disturbing the original.',
      inputSchema: {
        fileId: z.string().describe('File to copy.'),
        newName: z.string().optional().describe('Name for the copy.'),
        parentFolderId: z.string().optional().describe('Folder to put the copy in.'),
        account: accountArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ fileId, newName, parentFolderId, account }) =>
      guard(async () => {
        const { files, name } = await open(account);
        return ok({
          copied: true,
          account: name,
          file: await files.copy(fileId, newName, parentFolderId),
        });
      }),
  );

  server.registerTool(
    'trash_drive_file',
    {
      title: 'Move a file to the bin',
      description:
        'Moves a file or folder to the bin (Google Drive) or recycle bin (OneDrive), where it ' +
        'is kept for about 30 days. This server never deletes permanently. Confirm with the ' +
        'user before trashing anything they did not explicitly name.',
      inputSchema: {
        fileId: z.string().describe('File or folder id.'),
        account: accountArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async ({ fileId, account }) =>
      guard(async () => {
        const { files, name } = await open(account);
        const file = await files.trash(fileId);
        return ok({
          trashed: true,
          account: name,
          file,
          note: 'Recoverable from the bin for about 30 days, with restore_drive_file or on the web.',
        });
      }),
  );

  server.registerTool(
    'restore_drive_file',
    {
      title: 'Restore a file from the bin',
      description:
        'Takes a file back out of the bin. Works for Google Drive and personal OneDrive; ' +
        'OneDrive for work only allows it on the web.',
      inputSchema: {
        fileId: z.string().describe('File or folder id.'),
        account: accountArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ fileId, account }) =>
      guard(async () => {
        const { files, name } = await open(account);
        return ok({ restored: true, account: name, file: await files.restore(fileId) });
      }),
  );

  /* ---------------------------------------------------------------- *
   * Sharing
   * ---------------------------------------------------------------- */

  server.registerTool(
    'get_drive_permissions',
    {
      title: 'See who can access a file',
      description:
        'Lists everyone with access to a file, and flags whether it is reachable by anyone ' +
        'with the link. Worth checking before sharing anything sensitive further.',
      inputSchema: {
        fileId: z.string().describe('File or folder id.'),
        account: accountArg,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ fileId, account }) =>
      guard(async () => {
        const { files, name } = await open(account);
        const permissions = await files.listPermissions(fileId);
        const publicly = permissions.filter((p) => p.isPublic);

        return ok({
          account: name,
          fileId,
          permissions,
          publiclyAccessible: publicly.length > 0,
          ...(publicly.length
            ? {
                warning:
                  'This file is reachable by anyone with the link. Take that into account ' +
                  'before sharing the link further or storing anything sensitive in it.',
              }
            : {}),
        });
      }),
  );

  server.registerTool(
    'share_drive_file',
    {
      title: 'Share a file with a person',
      description:
        'Grants a named person access to a file. Only individual people can be granted ' +
        'access through this server — it cannot create "anyone with the link" sharing, ' +
        'because a mistakenly public file is hard to notice afterwards. If the user really ' +
        'wants a public link, they must do it themselves. OneDrive has no commenter role.',
      inputSchema: {
        fileId: z.string().describe('File or folder id.'),
        emailAddress: z.string().describe('The person to share with.'),
        role: z
          .enum(['reader', 'commenter', 'writer'])
          .default('reader')
          .describe('What they may do. Prefer reader unless editing is genuinely needed.'),
        notify: z.boolean().default(true).describe('Send them a notification email.'),
        message: z.string().optional().describe('Note to include in the notification.'),
        account: accountArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ fileId, emailAddress, role, notify, message, account }) =>
      guard(async () => {
        if (!emailAddress.includes('@')) {
          throw new ServiceError(
            `"${emailAddress}" is not an email address. This tool shares with named people ` +
              'only; public link sharing is not available here.',
          );
        }

        const { files, name } = await open(account);
        const permission = await files.shareWithUser(fileId, emailAddress, role, {
          notify,
          message,
        });

        return ok({ shared: true, account: name, fileId, permission });
      }),
  );

  server.registerTool(
    'unshare_drive_file',
    {
      title: "Remove someone's access to a file",
      description:
        'Revokes a permission. Get the permissionId from get_drive_permissions. Can also ' +
        'remove a public-link permission, which is the one way this server can reduce ' +
        'public exposure.',
      inputSchema: {
        fileId: z.string().describe('File or folder id.'),
        permissionId: z.string().describe('Permission id, from get_drive_permissions.'),
        account: accountArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async ({ fileId, permissionId, account }) =>
      guard(async () => {
        const { files, name } = await open(account);
        await files.revokePermission(fileId, permissionId);
        return ok({ revoked: true, account: name, fileId, permissionId });
      }),
  );

  /* ---------------------------------------------------------------- *
   * Housekeeping
   * ---------------------------------------------------------------- */

  server.registerTool(
    'get_drive_usage',
    {
      title: 'Check storage usage',
      description: 'Reports how much Google Drive or OneDrive storage each account uses, and its quota.',
      inputSchema: {
        accounts: z
          .array(z.string())
          .optional()
          .describe('Account addresses. Omit for every account with a drive.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ accounts }) =>
      guard(async () => {
        const { targets } = resolveFanoutTargets(user, accounts, 'drive');
        const results = await Promise.all(
          targets.map(async (acc) => {
            try {
              const files = await filesApi(acc);
              const q = await files.quota();
              const gb = (n: number) => Math.round((n / 1024 ** 3) * 100) / 100;
              return {
                account: accountName(acc),
                drive: files.productName,
                usedGb: gb(q.usageBytes),
                driveGb: gb(q.usageInDriveBytes),
                limitGb: q.limitBytes ? gb(q.limitBytes) : null,
                percentUsed: q.limitBytes
                  ? Math.round((q.usageBytes / q.limitBytes) * 1000) / 10
                  : null,
              };
            } catch (err) {
              return problemOf(acc, err);
            }
          }),
        );

        const problems = results.filter((r): r is AccountProblem => 'error' in r);
        return partial(
          { accounts: results.filter((r) => !('error' in r)) },
          problems,
          'storage figures',
        );
      }),
  );
}
