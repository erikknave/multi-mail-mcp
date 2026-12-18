import { createWriteStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { docs_v1, drive_v3, sheets_v4 } from 'googleapis';
import { config } from './config.js';
import { ServiceError } from './serviceError.js';
import { randomId, signToken, verifyToken } from './crypto.js';
import { now } from './db/index.js';
import { accounts, uploads, type Account, type Upload, type User } from './db/repo.js';
import { calendarFor } from './google/calendar.js';
import { docsFor } from './google/docs.js';
import { driveFor, googleFilesApi } from './google/drive.js';
import { sheetsFor } from './google/sheets.js';
import { googleMailApi, gmailFor } from './google/gmail.js';
import { googleCalendarApi } from './google/calendar.js';
import { graphFor } from './microsoft/graph.js';
import { microsoftCalendarApi } from './microsoft/calendar.js';
import { microsoftChatApi } from './microsoft/chat.js';
import { microsoftFilesApi } from './microsoft/files.js';
import { microsoftMailApi } from './microsoft/mail.js';
import { slackChatApi } from './slack/chat.js';
import { slackWebFor } from './slack/web.js';
import type { MailApi } from './mail/types.js';
import type { CalendarApi } from './calendar/types.js';
import type { ChatApi } from './chat/types.js';
import type { FilesApi } from './files/types.js';
import { hasCapability, providerSupports } from './oauth/capabilities.js';
import type { Capability } from './config.js';
import { isMicrosoft, isProvider, providerLabel, type Provider } from './providers.js';
import {
  buildReauthUrl,
  getAuthorizedClient,
  ReauthRequiredError,
  requireCapability,
  rethrowAsReauthIfNeeded,
} from './google/oauth.js';

export { ServiceError } from './serviceError.js';

/* ------------------------------------------------------------------ *
 * Account resolution
 * ------------------------------------------------------------------ */

export function listAccounts(user: User): Account[] {
  return accounts.forUser(user.id);
}

/**
 * Finds one of the user's mailboxes by address.
 *
 * When `email` is omitted and the user has exactly one mailbox we use it, so
 * single-account callers never have to name it. With several mailboxes we
 * refuse rather than guess — sending mail from the wrong address is not an
 * error worth being clever about.
 *
 * `capability` settles address collisions: a Slack account shares its email
 * with a mailbox, so "erik@…" names two rows. A chat tool asking with the
 * hint gets the Slack row, a mail tool the mailbox — the address means
 * whichever one can actually do what was asked.
 */
export function resolveAccount(
  user: User,
  email?: string,
  opts?: { capability?: Capability },
): Account {
  const all = accounts.forUser(user.id);

  if (all.length === 0) {
    throw new ServiceError(
      `No mailboxes are connected yet. Open ${config.publicBaseUrl}/ and connect one first.`,
    );
  }

  if (!email) {
    if (all.length === 1) return all[0]!;
    throw new ServiceError(
      `Several mailboxes are connected (${all.map((a) => a.email).join(', ')}). ` +
        `Specify which one to use with the "account" argument.`,
    );
  }

  // "microsoft_personal:erik@…" names one provider's row outright, for an
  // address connected through two services that both have the capability.
  const { provider, address } = splitAccountName(email);
  const normalized = address.toLowerCase().trim();
  const matching = all.filter(
    (a) => a.email === normalized && (!provider || a.provider === provider),
  );
  let found = matching[0];

  if (found && opts?.capability && matching.length > 1) {
    const capable = matching.filter((a) => hasCapability(a, opts.capability!));
    // Exactly one row with the capability: that is the one that was meant.
    // Zero: leave the first match, whose downstream errors are precise.
    if (capable.length === 1) found = capable[0];
    if (capable.length > 1) {
      throw new ServiceError(
        `"${email}" is connected through ${capable.map((a) => providerLabel(a.provider)).join(' and ')}, ` +
          `and both can do this. Name one: ${capable.map(accountName).join(' or ')}.`,
      );
    }
  }

  if (!found) {
    throw new ServiceError(
      `"${email}" is not a connected mailbox. Available: ${all.map(accountName).join(', ')}.`,
    );
  }
  return found;
}

/** "provider:address" when given that way, otherwise just the address. */
export function splitAccountName(name: string): { provider: Provider | null; address: string } {
  const colon = name.indexOf(':');
  if (colon > 0) {
    const prefix = name.slice(0, colon).trim().toLowerCase();
    if (isProvider(prefix)) return { provider: prefix, address: name.slice(colon + 1) };
  }
  return { provider: null, address: name };
}

/**
 * How to name an account so it cannot be mistaken for another: the bare
 * address, unless the same address is also connected through another service.
 */
export function accountName(account: Account): string {
  const twins = accounts
    .forUser(account.user_id)
    .filter((a) => a.email === account.email && a.provider !== account.provider);
  return twins.length ? `${account.provider}:${account.email}` : account.email;
}

/** Resolves several mailboxes at once; omitted `emails` means "all of them". */
export function resolveAccounts(
  user: User,
  emails?: string[],
  opts?: { capability?: Capability },
): Account[] {
  const all = accounts.forUser(user.id);
  if (all.length === 0) {
    throw new ServiceError(
      `No mailboxes are connected yet. Open ${config.publicBaseUrl}/ and connect one first.`,
    );
  }
  if (!emails || emails.length === 0) return all;

  return emails.map((email) => resolveAccount(user, email, opts));
}

/**
 * Targets for a fan-out tool. Named accounts are resolved as-is — asking for
 * Teams chat in a named Gmail account is a mistake worth an error, and the
 * capability hint has already settled the address a Slack account shares with
 * a mailbox. An omitted list means "everything I have", where a chat-only
 * account would fail every mail search with a capability error — so it is
 * narrowed to what can actually do the thing, and the rest is reported as
 * skipped rather than silently dropped.
 */
export function resolveFanoutTargets(
  user: User,
  emails: string[] | undefined,
  capability: Capability,
): {
  targets: Account[];
  skipped: ReturnType<typeof splitByCapability>['skipped'];
} {
  const requested = resolveAccounts(user, emails, { capability });
  if (emails?.length) return { targets: requested, skipped: [] };
  const { capable, skipped } = splitByCapability(requested, capability);
  return { targets: capable, skipped };
}

/**
 * The mail interface for an account, whichever service hosts it.
 *
 * Tools work through this rather than a provider's own client, so a mailbox
 * moving from one column of the dashboard to the other changes nothing about
 * how they are written.
 */
export async function mailApi(account: Account): Promise<MailApi> {
  requireCapability(account, 'gmail');

  if (account.provider === 'microsoft') {
    return microsoftMailApi(await graphFor(account), account.email);
  }
  return googleMailApi(gmailFor(await getAuthorizedClient(account)), account.email);
}

/** The calendar interface for an account, whichever service hosts it. */
export async function calendarApi(account: Account): Promise<CalendarApi> {
  requireCapability(account, 'calendar');

  if (account.provider === 'microsoft') {
    return microsoftCalendarApi(await graphFor(account), account.email);
  }
  return googleCalendarApi(calendarFor(await getAuthorizedClient(account)), account.email);
}

/**
 * The chat interface for an account, whichever service hosts it — Teams for a
 * Microsoft mailbox, Slack for a Slack account. requireCapability is what turns
 * any other account into a precise "chat is not available for this address"
 * rather than a call that fails somewhere further down.
 */
export async function chatApi(account: Account): Promise<ChatApi> {
  requireCapability(account, 'chat');

  if (account.provider === 'slack') {
    return slackChatApi(await slackWebFor(account), account.email);
  }
  return microsoftChatApi(await graphFor(account), account.email);
}

/**
 * The files interface for an account: Google Drive, or OneDrive for a work or
 * personal Microsoft account.
 */
export async function filesApi(account: Account): Promise<FilesApi> {
  requireCapability(account, 'drive');

  if (isMicrosoft(account.provider)) {
    return microsoftFilesApi(await graphFor(account), account.email, account.provider);
  }
  return googleFilesApi(driveFor(await getAuthorizedClient(account)), account.email);
}

/**
 * One real call against whatever the account can actually do, for health
 * checks. A chat-only account has no mail profile to ask for, so probing
 * everything through mailApi would report a perfectly healthy Slack account
 * as unusable.
 */
export async function probeAccount(account: Account): Promise<{
  probed: string;
  stats?: Record<string, number>;
  mailboxAddress?: string;
}> {
  if (hasCapability(account, 'gmail')) {
    const profile = await (await mailApi(account)).getProfile();
    return { probed: 'mail profile', stats: profile.stats, mailboxAddress: profile.emailAddress };
  }
  if (hasCapability(account, 'chat')) {
    await (await chatApi(account)).listChats(1);
    return { probed: 'chat list' };
  }
  if (hasCapability(account, 'drive')) {
    await (await filesApi(account)).quota();
    return { probed: 'drive quota' };
  }
  throw new ServiceError(`${account.email} has no capability this server can probe.`);
}

/**
 * Splits the user's mailboxes into the ones that can do something and the ones
 * that cannot.
 *
 * This exists for tools that span every account, where a capability only some
 * providers have would otherwise produce a wall of identical failures. Naming
 * accounts explicitly is handled elsewhere and still errors: asking for Teams
 * chat in a named Gmail account is a mistake worth reporting, while "check my
 * chats" across a mixed set of mailboxes is not.
 *
 * The skipped accounts are returned rather than dropped, so a tool can say what
 * it did not look at instead of quietly narrowing the question.
 */
export function splitByCapability(
  accounts: Account[],
  capability: Capability,
): { capable: Account[]; skipped: Array<{ account: string; provider: Provider; reason: string }> } {
  const capable: Account[] = [];
  const skipped: Array<{ account: string; provider: Provider; reason: string }> = [];

  for (const account of accounts) {
    if (hasCapability(account, capability)) {
      capable.push(account);
    } else if (!providerSupports(account.provider, capability)) {
      skipped.push({
        account: account.email,
        provider: account.provider,
        reason: `${providerLabel(account.provider)} accounts do not have this capability`,
      });
    } else {
      skipped.push({
        account: account.email,
        provider: account.provider,
        reason:
          'connected before this capability existed — it needs its permission extending ' +
          `via ${buildReauthUrl(account)}`,
      });
    }
  }

  return { capable, skipped };
}

/**
 * Refuses an operation that only one provider offers, by name.
 *
 * Used by the Drive, Sheets and Docs tools: a Microsoft mailbox is not a
 * broken Google one, and saying so plainly stops an agent from sending the user
 * off to re-authenticate something that would not help.
 */
export function requireProvider(account: Account, provider: Provider, what: string): void {
  if (account.provider !== provider) {
    throw new ServiceError(
      `${what} works only with ${providerLabel(provider)} accounts, and ${account.email} is a ` +
        `${providerLabel(account.provider)} account. Use a connected ${providerLabel(provider)} ` +
        `mailbox instead.`,
    );
  }
}

/**
 * The raw Google Drive client, for the Sheets and Docs tools that work with a
 * Google file's own id. Gated on `docs`, which only Google offers, so a
 * OneDrive account gets "not available" rather than a Google error.
 */
export async function driveClient(account: Account): Promise<drive_v3.Drive> {
  requireCapability(account, 'docs');
  return driveFor(await getAuthorizedClient(account));
}

// Sheets and Docs are separate APIs but are authorised by the same Drive scope,
// so no additional consent is involved — only the project-level enablement that
// apiDisabledMessage explains when it is missing.
export async function sheetsClient(account: Account): Promise<sheets_v4.Sheets> {
  requireCapability(account, 'docs');
  return sheetsFor(await getAuthorizedClient(account));
}

export async function docsClient(account: Account): Promise<docs_v1.Docs> {
  requireCapability(account, 'docs');
  return docsFor(await getAuthorizedClient(account));
}

/** The Docs client plus its credentials, for fetching an image's contentUri as the account. */
export async function docsClientWithAuth(account: Account) {
  requireCapability(account, 'docs');
  const auth = await getAuthorizedClient(account);
  return { docs: docsFor(auth), auth };
}

/**
 * Google answers a call to an API that is switched off in the Cloud project
 * with a 403 whose text buries the fix in a wall of prose. Recognise it and
 * return the one action that resolves it, or the agent reports a permission
 * problem the user cannot act on.
 */
export function apiDisabledMessage(err: unknown): string | null {
  const message = (err as { message?: string })?.message ?? String(err);
  if (!/has not been used in project|is disabled|SERVICE_DISABLED/i.test(message)) return null;

  const api = /\b([a-z]+)\.googleapis\.com/i.exec(message)?.[1] ?? 'the required';
  const url = /https:\/\/console\.[^\s]+/.exec(message)?.[0]?.replace(/[.,]$/, '');

  return (
    `The Google ${api} API is not enabled in the Cloud project, so this cannot work yet. ` +
    `This is a one-off project setting, not a permission problem — no account needs to ` +
    `sign in again.\n\n` +
    `Ask the user to open ${url ?? 'the Google Cloud console'} and click Enable, then wait ` +
    `a minute and retry.`
  );
}

/**
 * Runs a Google call with uniform auth-failure handling, so any expired grant
 * surfaces as a ReauthRequiredError carrying a clickable link rather than an
 * opaque 401 from deep inside googleapis.
 */
export async function withAccount<T>(
  account: Account,
  fn: (auth: Awaited<ReturnType<typeof getAuthorizedClient>>) => Promise<T>,
): Promise<T> {
  const auth = await getAuthorizedClient(account);
  try {
    return await fn(auth);
  } catch (err) {
    if (err instanceof ReauthRequiredError) throw err;
    rethrowAsReauthIfNeeded(err, account);
  }
}

/** Per-account status, including a re-auth link for any mailbox that needs one. */
export function accountStatus(account: Account): {
  /** What to pass as `account`: the address, or provider:address when it is ambiguous. */
  account: string;
  email: string;
  provider: Provider;
  displayName: string | null;
  status: string;
  lastError: string | null;
  lastOkAt: string | null;
  reauthUrl?: string;
} {
  return {
    account: accountName(account),
    email: account.email,
    provider: account.provider,
    displayName: account.display_name,
    status: account.status,
    lastError: account.last_error,
    lastOkAt: account.last_ok_at ? new Date(account.last_ok_at * 1000).toISOString() : null,
    ...(account.status === 'needs_reauth' ? { reauthUrl: buildReauthUrl(account) } : {}),
  };
}

/* ------------------------------------------------------------------ *
 * Signed attachment download URLs
 * ------------------------------------------------------------------ */

interface DownloadPayload extends Record<string, unknown> {
  k: 'dl';
  exp: number;
  uid: string;
  aid: string;
  mid: string;
  att: string;
  fn: string;
  mt: string;
}

export function buildDownloadUrl(params: {
  user: User;
  account: Account;
  messageId: string;
  attachmentId: string;
  filename: string;
  mimeType: string;
}): { url: string; expiresAt: string } {
  const exp = now() + config.downloadUrlTtl;
  const token = signToken({
    k: 'dl',
    exp,
    uid: params.user.id,
    aid: params.account.id,
    mid: params.messageId,
    att: params.attachmentId,
    fn: params.filename,
    mt: params.mimeType,
  } satisfies DownloadPayload);

  return {
    url: `${config.publicBaseUrl}/files/attachment/${token}`,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

export function parseDownloadToken(token: string): DownloadPayload | null {
  return verifyToken<DownloadPayload>(token, 'dl');
}

/* ------------------------------------------------------------------ *
 * Signed Drive download URLs
 * ------------------------------------------------------------------ */

interface DriveDownloadPayload extends Record<string, unknown> {
  k: 'dd';
  exp: number;
  uid: string;
  aid: string;
  fid: string;
  fn: string;
  /** Export target for Google-native files; empty for ordinary binaries. */
  ex: string;
}

export function buildDriveDownloadUrl(params: {
  user: User;
  account: Account;
  fileId: string;
  filename: string;
  exportMimeType?: string;
}): { url: string; expiresAt: string } {
  const exp = now() + config.downloadUrlTtl;
  const token = signToken({
    k: 'dd',
    exp,
    uid: params.user.id,
    aid: params.account.id,
    fid: params.fileId,
    fn: params.filename,
    ex: params.exportMimeType ?? '',
  } satisfies DriveDownloadPayload);

  return {
    url: `${config.publicBaseUrl}/files/drive/${token}`,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

export function parseDriveDownloadToken(token: string): DriveDownloadPayload | null {
  return verifyToken<DriveDownloadPayload>(token, 'dd');
}

/* ------------------------------------------------------------------ *
 * Signed upload URLs
 * ------------------------------------------------------------------ */

interface UploadPayload extends Record<string, unknown> {
  k: 'ul';
  exp: number;
  uid: string;
  up: string;
}

/** Strips any directory component so a hostile filename can't escape the store. */
export function safeFilename(name: string): string {
  const base = name.split(/[/\\]/).pop() ?? 'file';
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? 'file' : cleaned.slice(0, 200);
}

export function createUploadSlot(
  user: User,
  filename: string,
  mimeType: string,
): { upload: Upload; url: string; expiresAt: string } {
  const exp = now() + config.uploadUrlTtl;
  const clean = safeFilename(filename);
  // Storage name is random; the display name lives in the database only, so a
  // crafted filename can never influence the path we write to.
  const storagePath = join(config.dataDir, 'uploads', `${randomId(24)}.bin`);

  const upload = uploads.create({
    userId: user.id,
    filename: clean,
    mimeType: mimeType || 'application/octet-stream',
    path: storagePath,
    expiresAt: exp,
  });

  const token = signToken({ k: 'ul', exp, uid: user.id, up: upload.id } satisfies UploadPayload);

  return {
    upload,
    url: `${config.publicBaseUrl}/files/upload/${token}`,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

export function parseUploadToken(token: string): UploadPayload | null {
  return verifyToken<UploadPayload>(token, 'ul');
}

/** Streams a request body to the upload's storage path, enforcing the size cap. */
export async function storeUpload(upload: Upload, body: ReadableStream<Uint8Array>): Promise<number> {
  let written = 0;
  const limiter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      written += chunk.byteLength;
      if (written > config.maxUploadBytes) {
        controller.error(
          new ServiceError(
            `Upload exceeds the ${Math.floor(config.maxUploadBytes / 1024 / 1024)} MB limit.`,
          ),
        );
        return;
      }
      controller.enqueue(chunk);
    },
  });

  try {
    await pipeline(
      Readable.fromWeb(body.pipeThrough(limiter) as Parameters<typeof Readable.fromWeb>[0]),
      createWriteStream(upload.path),
    );
  } catch (err) {
    await unlink(upload.path).catch(() => {});
    throw err;
  }

  uploads.markUploaded(upload.id, written);
  return written;
}

export function listUploads(user: User): Upload[] {
  return uploads.forUser(user.id).filter((u) => u.expires_at > now());
}

export function getReadyUpload(user: User, uploadId: string): Upload {
  const upload = uploads.byId(uploadId);
  if (!upload || upload.user_id !== user.id) {
    throw new ServiceError(`Unknown upload id "${uploadId}".`);
  }
  if (upload.uploaded_at === null) {
    throw new ServiceError(
      `Upload "${uploadId}" was reserved but no file has been PUT to its URL yet.`,
    );
  }
  if (upload.expires_at < now()) {
    throw new ServiceError(`Upload "${uploadId}" has expired. Create a new upload URL.`);
  }
  return upload;
}

/** Deletes expired staged files from disk and their rows. Runs on a timer. */
export async function purgeExpiredUploads(): Promise<number> {
  const stale = uploads.expired();
  for (const upload of stale) {
    await unlink(upload.path).catch(() => {});
    uploads.delete(upload.id);
  }
  return stale.length;
}
