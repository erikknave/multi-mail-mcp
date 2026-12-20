import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Capability } from '../config.js';
import type { User } from '../db/repo.js';
import { capabilitiesOf, hasCapability } from '../oauth/capabilities.js';
import { providerLabel } from '../providers.js';
import { listAccounts } from '../service.js';
import { registerAccountTools } from './tools/accounts.js';
import { registerMailTools } from './tools/mail.js';
import { registerCalendarTools } from './tools/calendar.js';
import { registerChatTools } from './tools/chat.js';
import { registerDriveTools } from './tools/drive.js';
import { registerSheetsTools } from './tools/sheets.js';
import { registerDocsTools } from './tools/docs.js';
import { registerFileTools } from './tools/files.js';

/** What the connected mailboxes can do, pooled across all of them. */
function availableCapabilities(user: User): Set<Capability> {
  return new Set(listAccounts(user).flatMap(capabilitiesOf));
}

function instructionsFor(user: User, available: Set<Capability>): string {
  // Chat is the one surface two providers offer; naming whose chat is
  // connected stops the model reaching for the wrong product's habits.
  const chatProviders = [
    ...new Set(
      listAccounts(user)
        .filter((a) => hasCapability(a, 'chat'))
        .map((a) => providerLabel(a.provider)),
    ),
  ];

  const surfaces: string[] = [];
  if (available.has('gmail')) surfaces.push('mail');
  if (available.has('calendar')) surfaces.push('calendars');
  if (available.has('drive')) surfaces.push('files (Google Drive and OneDrive)');
  if (available.has('docs')) surfaces.push('Google Sheets and Docs');
  if (available.has('chat')) surfaces.push(`chat (${chatProviders.join(' and ')})`);

  if (surfaces.length === 0) {
    return (
      'Access to the signed-in user\'s mailboxes — except that none are connected yet, so ' +
      'there is nothing to work with and only the account tools are available.\n\n' +
      'Call `list_accounts` to confirm, then tell the user to open the web UI and connect a ' +
      'Google or Microsoft mailbox, or a Slack account. The rest of the tools appear once ' +
      'one exists: mail and calendar for either mailbox provider, files for Google Drive and ' +
      'OneDrive, Sheets/Docs for Google, chat for Microsoft and Slack.'
    );
  }

  return (
    `Access to one or more accounts belonging to the signed-in user: mailboxes hosted by ` +
    `Google (Gmail, Calendar, Drive) or Microsoft (Outlook mail, calendar, OneDrive, Teams ` +
    `chat), personal Microsoft accounts (OneDrive only), and Slack accounts (chat). ` +
    `Currently available: ${surfaces.join(', ')}.\n\n` +
    'Start with `list_accounts` to see which accounts exist, which provider each is on, ' +
    'what its `capabilities` are, and whether any need re-authentication. Most tools take ' +
    'an optional `account` argument naming the account address; omit it only when exactly ' +
    'one account could serve the request. When one address is connected through two ' +
    'services (a Google mailbox and a personal OneDrive, say), name the one you mean as ' +
    '`provider:address`, e.g. `microsoft_personal:erik@example.com` — results already ' +
    'give accounts in that form where it matters.\n\n' +
    'The tool list reflects the accounts connected right now — Sheets and Docs tools ' +
    'exist only while a Google mailbox is connected, chat only while a Microsoft or Slack ' +
    'one is. Connecting an account mid-session may need the client to reconnect before the ' +
    'new tools appear.\n\n' +
    'Mail and calendar work identically for both providers: the same Gmail query syntax, ' +
    'the same label names, the same RRULE recurrence strings. Microsoft mailboxes translate ' +
    'these into folders, categories and Outlook patterns behind the scenes. Where something ' +
    'genuinely has no equivalent the response says so — a `queryNotes` entry on search, a ' +
    '`notes` entry on a calendar write — rather than quietly doing something else.\n\n' +
    'A tool called against an account whose provider does not offer it answers NOT ' +
    'AVAILABLE. That is not a permission problem: no link is given because no consent ' +
    'screen would fix it. Check `capabilities` and use an account that has what you need.\n\n' +
    'Mail search returns compact summaries without bodies — call `get_message` or ' +
    '`get_thread` for the full text. The Drive tools (search_drive, read_drive_file, ' +
    'list_drive_folder, upload_to_drive …) work on Google Drive and OneDrive alike; ' +
    'search_drive searches all of them at once with plain parameters (name, text, type).\n\n' +
    'Spreadsheets and Google Docs must be edited with their own tools. Never use ' +
    'write_drive_file on one: it replaces the entire file, destroying every other tab of a ' +
    'workbook. Use write_sheet_range and the Docs tools instead, and duplicate_sheet_tab to ' +
    'copy a tab with its formatting intact.\n\n' +
    (available.has('docs')
      ? 'Google Docs: documents can have several tabs. read_doc reads all of them and ' +
        'returns a revisionId; every write takes an optional tabId and requiredRevisionId ' +
        '(pass the revisionId you read so a concurrent edit by someone else is refused ' +
        'instead of overwritten) and returns the new revisionId. To add text in the middle, ' +
        'use insert_doc_text with an anchor from the paragraph before; to remove ' +
        'paragraphs, delete_doc_text — not replace_doc_text with newlines or "". Inserted ' +
        'and appended text is Markdown-lite: one line per paragraph, # headings, - and 1. ' +
        'lists, **bold**, *italic*, ~~strike~~, [link](url); a line ending in \\ (or a ' +
        '\\v character) gives a soft line break inside the paragraph. Copy search text from ' +
        'read_doc, not from a Markdown export: list numbers are not text. format_doc_text ' +
        'marks existing text (e.g. strikethrough + colour for a correction). Images and ' +
        'drawings show in read_doc as [image: id, …] / [positioned image: …] placeholders — ' +
        'not text, never search for them; call get_doc_image to see one. Comments: ' +
        'list_doc_comments, add_doc_comment (never anchored to a text range — the API ' +
        'cannot), reply_to_doc_comment, resolve_doc_comment.\n\n'
      : '') +
    'Results that span several accounts carry an `incomplete` flag. When it is true, some ' +
    'account could not be read: say so rather than reporting the result as complete, and ' +
    'never conclude that something is absent from an account you could not reach.\n\n' +
    'If a tool reports that an account needs re-authentication it will include a URL. Give ' +
    'that URL to the user, ask them to open it and sign in, then retry.'
  );
}

/**
 * One McpServer per request, bound to the authenticated user. Tools close over
 * that user, so a tool can never reach another user's mailboxes regardless of
 * what arguments the model passes.
 *
 * Only the tools the user's mailboxes can actually use are registered. A tool
 * that could only ever answer "not available for this account" is not worth the
 * context it costs to describe, and a shorter list is one the model chooses
 * from more accurately. Since the endpoint is stateless, the list is recomputed
 * on every request and follows the connected mailboxes without any cache to
 * invalidate.
 */
export function buildMcpServer(user: User): McpServer {
  const available = availableCapabilities(user);

  const server = new McpServer(
    { name: 'multi-mail-mcp', title: 'Multi-mail MCP', version: '0.1.0' },
    { instructions: instructionsFor(user, available) },
  );

  // Always registered: these are how an agent finds out what exists and what to
  // do about a mailbox that needs attention — including when none is connected.
  registerAccountTools(server, user);

  if (available.has('gmail')) registerMailTools(server, user);
  // Staged uploads feed outgoing mail attachments and upload_to_drive.
  if (available.has('gmail') || available.has('drive')) registerFileTools(server, user);
  if (available.has('calendar')) registerCalendarTools(server, user);
  if (available.has('drive')) registerDriveTools(server, user);
  if (available.has('docs')) {
    registerSheetsTools(server, user);
    registerDocsTools(server, user);
  }
  if (available.has('chat')) registerChatTools(server, user);

  return server;
}
