/**
 * Unit tests for the pure logic — MIME assembly, token signing, payload parsing,
 * query translation and filename handling. Anything that talks to Google or
 * Microsoft is verified by hand against a live account instead, since it needs
 * real credentials.
 *
 * Run with: npm test
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';

process.env.PUBLIC_BASE_URL ??= 'https://example.test';
process.env.GOOGLE_CLIENT_ID ??= 'test-client-id';
process.env.GOOGLE_CLIENT_SECRET ??= 'test-client-secret';
process.env.ENCRYPTION_KEY ??= Buffer.alloc(32, 1).toString('base64');
process.env.URL_SIGNING_SECRET ??= Buffer.alloc(32, 2).toString('base64');
process.env.DATA_DIR ??= './data/test';

const { encrypt, decrypt, signToken, verifyToken, generateApiKey, hashApiKey, safeEqual } =
  await import('./crypto.js');
const { buildMimeMessage, parseMessage, summarize } = await import('./google/gmail.js');
const { toEventSummary } = await import('./google/calendar.js');
const { safeFilename } = await import('./service.js');

/* ------------------------------------------------------------------ *
 * Encryption
 * ------------------------------------------------------------------ */

test('encrypt round-trips and produces different ciphertext each time', () => {
  const secret = 'a-google-refresh-token-1//abcdef';
  const a = encrypt(secret);
  const b = encrypt(secret);
  assert.notEqual(a, b, 'IV must differ between encryptions');
  assert.equal(decrypt(a), secret);
  assert.equal(decrypt(b), secret);
});

test('decrypt rejects a tampered ciphertext', () => {
  const payload = encrypt('sensitive');
  const parts = payload.split('.');
  // Flip a byte in the ciphertext segment.
  const ct = Buffer.from(parts[3]!, 'base64url');
  ct[0] = ct[0]! ^ 0xff;
  const tampered = [parts[0], parts[1], parts[2], ct.toString('base64url')].join('.');
  assert.throws(() => decrypt(tampered));
});

/* ------------------------------------------------------------------ *
 * Signed tokens
 * ------------------------------------------------------------------ */

test('signed token round-trips and carries its payload', () => {
  const token = signToken({ k: 'dl', exp: Math.floor(Date.now() / 1000) + 60, mid: 'm1' });
  const parsed = verifyToken(token, 'dl');
  assert.ok(parsed);
  assert.equal(parsed.mid, 'm1');
});

test('token of the wrong kind is rejected', () => {
  const token = signToken({ k: 'dl', exp: Math.floor(Date.now() / 1000) + 60 });
  assert.equal(verifyToken(token, 'ul'), null, 'a download token must not pass as an upload token');
});

test('expired token is rejected', () => {
  const token = signToken({ k: 'dl', exp: Math.floor(Date.now() / 1000) - 1 });
  assert.equal(verifyToken(token, 'dl'), null);
});

test('token with a forged signature is rejected', () => {
  const token = signToken({ k: 'dl', exp: Math.floor(Date.now() / 1000) + 60, mid: 'm1' });
  const [body] = token.split('.');
  const forged = `${body}.${Buffer.from('not-the-real-mac').toString('base64url')}`;
  assert.equal(verifyToken(forged, 'dl'), null);
});

test('token with an edited payload is rejected', () => {
  const token = signToken({ k: 'dl', exp: Math.floor(Date.now() / 1000) + 60, mid: 'm1' });
  const [, mac] = token.split('.');
  const swapped = Buffer.from(
    JSON.stringify({ k: 'dl', exp: Math.floor(Date.now() / 1000) + 60, mid: 'SOMEONE-ELSES' }),
  ).toString('base64url');
  assert.equal(verifyToken(`${swapped}.${mac}`, 'dl'), null);
});

/* ------------------------------------------------------------------ *
 * API keys
 * ------------------------------------------------------------------ */

test('generated API keys are unique and hash consistently', () => {
  const a = generateApiKey();
  const b = generateApiKey();
  assert.notEqual(a.key, b.key);
  assert.equal(a.hash, hashApiKey(a.key));
  assert.notEqual(a.hash, b.hash);
  assert.ok(a.key.startsWith('mmcp_'));
  assert.ok(a.key.startsWith(a.prefix));
});

test('safeEqual compares without throwing on length mismatch', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('abc', 'abcd'), false);
});

/* ------------------------------------------------------------------ *
 * Filenames
 * ------------------------------------------------------------------ */

test('safeFilename strips directory traversal', () => {
  assert.equal(safeFilename('../../etc/passwd'), 'passwd');
  assert.equal(safeFilename('/absolute/path/report.pdf'), 'report.pdf');
  assert.equal(safeFilename('C:\\Windows\\evil.exe'), 'evil.exe');
  assert.equal(safeFilename('..'), 'file');
  assert.equal(safeFilename(''), 'file');
});

test('safeFilename keeps ordinary names including non-ASCII', () => {
  assert.equal(safeFilename('Årsredovisning 2026.pdf'), 'Årsredovisning 2026.pdf');
});

/* ------------------------------------------------------------------ *
 * MIME assembly
 * ------------------------------------------------------------------ */

test('plain text message has the expected headers and decodable body', () => {
  const raw = buildMimeMessage({
    from: 'erik@example.com',
    to: ['anna@example.com'],
    subject: 'Hello',
    bodyText: 'Hi there',
  });

  assert.match(raw, /^From: erik@example\.com\r\n/);
  assert.match(raw, /\r\nTo: anna@example\.com\r\n/);
  assert.match(raw, /\r\nSubject: Hello\r\n/);
  assert.match(raw, /Content-Type: text\/plain; charset="UTF-8"/);

  const body = raw.split('\r\n\r\n').pop()!;
  assert.equal(Buffer.from(body, 'base64').toString('utf8'), 'Hi there');
});

test('non-ASCII subject is RFC 2047 encoded', () => {
  const raw = buildMimeMessage({
    from: 'erik@example.com',
    to: ['anna@example.com'],
    subject: 'Årsmöte på måndag',
    bodyText: 'x',
  });
  const subject = /\r\nSubject: (.+)\r\n/.exec(raw)![1]!;
  assert.match(subject, /^=\?UTF-8\?B\?/);
  const encoded = /^=\?UTF-8\?B\?(.+)\?=$/.exec(subject)![1]!;
  assert.equal(Buffer.from(encoded, 'base64').toString('utf8'), 'Årsmöte på måndag');
});

test('cc and bcc are emitted only when present', () => {
  const withCc = buildMimeMessage({
    from: 'a@x.com',
    to: ['b@x.com'],
    cc: ['c@x.com', 'd@x.com'],
    subject: 's',
    bodyText: 'b',
  });
  assert.match(withCc, /\r\nCc: c@x\.com, d@x\.com\r\n/);
  assert.doesNotMatch(withCc, /\r\nBcc:/);
});

test('reply headers are included so clients thread correctly', () => {
  const raw = buildMimeMessage({
    from: 'a@x.com',
    to: ['b@x.com'],
    subject: 'Re: hi',
    bodyText: 'reply',
    inReplyTo: '<abc@mail.example>',
    references: '<abc@mail.example>',
  });
  assert.match(raw, /\r\nIn-Reply-To: <abc@mail\.example>\r\n/);
  assert.match(raw, /\r\nReferences: <abc@mail\.example>\r\n/);
});

test('html body produces a multipart/alternative with both parts', () => {
  const raw = buildMimeMessage({
    from: 'a@x.com',
    to: ['b@x.com'],
    subject: 's',
    bodyText: 'plain version',
    bodyHtml: '<p>html version</p>',
  });
  assert.match(raw, /Content-Type: multipart\/alternative; boundary="alt_/);
  assert.match(raw, /Content-Type: text\/plain/);
  assert.match(raw, /Content-Type: text\/html/);

  const boundary = /boundary="(alt_[^"]+)"/.exec(raw)![1]!;
  assert.ok(raw.includes(`--${boundary}--`), 'alternative part must be closed');
});

test('attachments produce a well-formed multipart/mixed', () => {
  const content = Buffer.from('%PDF-1.4 fake pdf bytes');
  const raw = buildMimeMessage({
    from: 'a@x.com',
    to: ['b@x.com'],
    subject: 's',
    bodyText: 'see attached',
    attachments: [{ filename: 'report.pdf', mimeType: 'application/pdf', content }],
  });

  const boundary = /boundary="(mixed_[^"]+)"/.exec(raw)![1]!;
  assert.match(raw, /Content-Type: multipart\/mixed/);
  assert.match(raw, /Content-Disposition: attachment; filename="report\.pdf"/);
  assert.ok(raw.endsWith(`--${boundary}--`), 'mixed part must be closed last');

  // Exactly two body parts plus the closing delimiter.
  const openings = raw.split(`--${boundary}`).length - 1;
  assert.equal(openings, 3, 'body part, attachment part, and terminator');

  const attachmentSection = raw.split(`--${boundary}`)[2]!;
  const b64 = attachmentSection.split('\r\n\r\n')[1]!.replace(/\r\n/g, '');
  assert.deepEqual(Buffer.from(b64, 'base64'), content);
});

test('long attachments are base64 folded to legal line lengths', () => {
  const raw = buildMimeMessage({
    from: 'a@x.com',
    to: ['b@x.com'],
    subject: 's',
    bodyText: 'x',
    attachments: [
      { filename: 'big.bin', mimeType: 'application/octet-stream', content: Buffer.alloc(5000, 7) },
    ],
  });
  const tooLong = raw.split('\r\n').filter((line) => line.length > 998);
  assert.equal(tooLong.length, 0, 'no line may exceed the RFC 5322 limit');
});

/* ------------------------------------------------------------------ *
 * Gmail payload parsing
 * ------------------------------------------------------------------ */

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

test('parseMessage extracts headers, plain body and attachments', () => {
  const parsed = parseMessage({
    id: 'm1',
    threadId: 't1',
    labelIds: ['INBOX', 'UNREAD'],
    snippet: 'Hi there',
    internalDate: '1735689600000',
    payload: {
      mimeType: 'multipart/mixed',
      headers: [
        { name: 'From', value: 'Anna <anna@example.com>' },
        { name: 'To', value: 'erik@example.com' },
        { name: 'Subject', value: 'Invoice' },
        { name: 'Date', value: 'Wed, 1 Jan 2026 00:00:00 +0000' },
        { name: 'Message-ID', value: '<msg1@example>' },
      ],
      parts: [
        { mimeType: 'text/plain', body: { data: b64('Hello Erik') } },
        {
          mimeType: 'application/pdf',
          filename: 'invoice.pdf',
          body: { attachmentId: 'att1', size: 1234 },
        },
      ],
    },
  });

  assert.equal(parsed.from, 'Anna <anna@example.com>');
  assert.equal(parsed.subject, 'Invoice');
  assert.equal(parsed.messageIdHeader, '<msg1@example>');
  assert.equal(parsed.bodyText, 'Hello Erik');
  assert.equal(parsed.bodyIsHtmlFallback, false);
  assert.equal(parsed.internalDate, 1735689600000);
  assert.deepEqual(parsed.attachments, [
    { attachmentId: 'att1', filename: 'invoice.pdf', mimeType: 'application/pdf', sizeBytes: 1234 },
  ]);
});

test('parseMessage falls back to HTML when there is no plain part', () => {
  const parsed = parseMessage({
    id: 'm2',
    threadId: 't2',
    payload: {
      mimeType: 'text/html',
      headers: [{ name: 'Subject', value: 'Newsletter' }],
      body: { data: b64('<html><body><p>Line one</p><p>Line two</p></body></html>') },
    },
  });

  assert.equal(parsed.bodyIsHtmlFallback, true);
  assert.equal(parsed.bodyText, 'Line one\n\nLine two');
});

test('parseMessage finds attachments nested several levels deep', () => {
  const parsed = parseMessage({
    id: 'm3',
    threadId: 't3',
    payload: {
      mimeType: 'multipart/mixed',
      parts: [
        {
          mimeType: 'multipart/related',
          parts: [
            {
              mimeType: 'multipart/alternative',
              parts: [{ mimeType: 'text/plain', body: { data: b64('deep body') } }],
            },
            { mimeType: 'image/png', filename: 'logo.png', body: { attachmentId: 'a9', size: 10 } },
          ],
        },
      ],
    },
  });

  assert.equal(parsed.bodyText, 'deep body');
  assert.equal(parsed.attachments.length, 1);
  assert.equal(parsed.attachments[0]!.filename, 'logo.png');
});

test('summarize reports unread state and carries no body or attachment claim', () => {
  const s = summarize({
    id: 'm4',
    threadId: 't4',
    labelIds: ['INBOX', 'UNREAD'],
    snippet: 'preview text',
    internalDate: '1000',
    payload: { headers: [{ name: 'Subject', value: 'Hi' }] },
  });

  assert.equal(s.isUnread, true);
  assert.equal(s.subject, 'Hi');
  assert.equal(s.snippet, 'preview text');
  assert.ok(!('bodyText' in s), 'summaries must not carry bodies');
  // Search uses Gmail's `metadata` format, which omits the MIME part tree, so a
  // hasAttachments field here could only ever be wrong. Callers filter with the
  // `has:attachment` query operator instead.
  assert.ok(!('hasAttachments' in s), 'summaries must not claim to know about attachments');
});

/* ------------------------------------------------------------------ *
 * Calendar mapping
 * ------------------------------------------------------------------ */

test('toEventSummary handles a timed event with attendees', () => {
  const e = toEventSummary({
    id: 'e1',
    status: 'confirmed',
    summary: 'Standup',
    start: { dateTime: '2026-08-03T09:00:00+02:00' },
    end: { dateTime: '2026-08-03T09:15:00+02:00' },
    organizer: { email: 'boss@example.com' },
    attendees: [
      { email: 'erik@example.com', self: true, responseStatus: 'accepted' },
      { email: 'anna@example.com', responseStatus: 'needsAction', optional: true },
    ],
  });

  assert.equal(e.allDay, false);
  assert.equal(e.start, '2026-08-03T09:00:00+02:00');
  assert.equal(e.selfResponseStatus, 'accepted');
  assert.equal(e.attendees.length, 2);
  assert.equal(e.attendees[1]!.optional, true);
});

test('toEventSummary marks all-day events', () => {
  const e = toEventSummary({
    id: 'e2',
    summary: 'Holiday',
    start: { date: '2026-12-24' },
    end: { date: '2026-12-26' },
  });

  assert.equal(e.allDay, true);
  assert.equal(e.start, '2026-12-24');
  assert.equal(e.selfResponseStatus, null);
});

test('toEventSummary supplies a placeholder title for untitled events', () => {
  const e = toEventSummary({ id: 'e3', start: { date: '2026-01-01' }, end: { date: '2026-01-02' } });
  assert.equal(e.summary, '(no title)');
});

test('a Google event reports its visibility, defaulting when unset', () => {
  const hidden = toEventSummary({ id: 'e4', visibility: 'private' });
  assert.equal(hidden.visibility, 'private');

  // Google omits the field entirely for ordinary events.
  const plain = toEventSummary({ id: 'e5' });
  assert.equal(plain.visibility, 'default');
});

/* ------------------------------------------------------------------ *
 * Token refresh window
 * ------------------------------------------------------------------ */

test('our refresh window is wider than google-auth-library\'s eager-refresh threshold', async () => {
  // The regression this guards: we used to refresh 60s before expiry while the
  // library eagerly refreshes 5 minutes before. In that band we handed over a
  // token we thought was fresh, the library decided to renew it, found no
  // refresh_token on the client, and threw "No refresh token is set." — which
  // surfaced as an empty result rather than an actionable error.
  // Read the threshold out of the installed library rather than hard-coding it,
  // so the test keeps guarding the invariant if the library ever changes it.
  const libSource = await readFile(
    new URL('../node_modules/google-auth-library/build/src/auth/authclient.js', import.meta.url),
    'utf8',
  );
  const libMatch = /DEFAULT_EAGER_REFRESH_THRESHOLD_MILLIS = ([\d *]+);/.exec(libSource);
  assert.ok(libMatch, 'could not read the library\'s eager-refresh threshold');
  const DEFAULT_EAGER_REFRESH_THRESHOLD_MILLIS = libMatch[1]!
    .split('*')
    .map((n) => Number(n.trim()))
    .reduce((a, b) => a * b, 1);

  const source = await readFile(new URL('./google/oauth.ts', import.meta.url), 'utf8');

  const declared = /const EXPIRY_SKEW = (\d+)/.exec(source);
  assert.ok(declared, 'EXPIRY_SKEW must be declared in google/oauth.ts');

  const ourSkewMs = Number(declared[1]) * 1000;
  assert.ok(
    ourSkewMs > DEFAULT_EAGER_REFRESH_THRESHOLD_MILLIS,
    `EXPIRY_SKEW (${ourSkewMs}ms) must exceed the library's eager-refresh threshold ` +
      `(${DEFAULT_EAGER_REFRESH_THRESHOLD_MILLIS}ms), or refreshes race in the gap`,
  );
});

test('the client is always given a refresh token alongside the access token', async () => {
  // Belt to the skew's braces: even if the windows ever cross again, a client
  // holding a refresh token can renew itself instead of throwing.
  const source = await readFile(new URL('./google/oauth.ts', import.meta.url), 'utf8');
  const setCredentialsCalls = source.match(/client\.setCredentials\(\{[\s\S]*?\}\);/g) ?? [];

  assert.ok(setCredentialsCalls.length >= 2, 'expected both the cached and refreshed paths');
  for (const call of setCredentialsCalls) {
    assert.match(
      call,
      /refresh_token/,
      `every setCredentials call must pass refresh_token, found one without:\n${call}`,
    );
  }
});

test('a missing-refresh-token error is classified as needing re-authentication', async () => {
  const source = await readFile(new URL('./google/oauth.ts', import.meta.url), 'utf8');
  const classifier = /const looksLikeAuthFailure =[\s\S]*?;\n/.exec(source);
  assert.ok(classifier, 'auth-failure classifier must exist');
  assert.match(
    classifier[0],
    /no refresh token is set/i,
    'the classifier must recognise the library\'s missing-refresh-token error, ' +
      'otherwise it passes through as an anonymous failure',
  );
});

/* ------------------------------------------------------------------ *
 * Partial-failure reporting
 * ------------------------------------------------------------------ */

test('a partial result leads with an unmissable incomplete flag', async () => {
  const { partial } = await import('./mcp/reply.js');

  const result = partial(
    { query: 'is:inbox', totalResults: 0, messages: [] },
    [{ account: 'a@x.com', error: 'needs_reauth', reauthUrl: 'https://example.test/reauth/x' }],
    'search results',
  );

  const payload = JSON.parse((result.content[0] as { text: string }).text);
  const keys = Object.keys(payload);

  assert.equal(payload.incomplete, true);
  assert.equal(keys[0], 'incomplete', 'the flag must come first so a skimming reader sees it');
  assert.equal(keys[1], 'warning', 'the explanation must come second');
  assert.match(payload.warning, /INCOMPLETE RESULT/);
  assert.match(payload.warning, /a@x\.com/, 'the affected mailbox must be named');
  assert.match(payload.warning, /renew access/, 'a reauth-able failure must say so');
  // The zero-result trap: totalResults 0 must never be readable as "nothing found".
  assert.equal(payload.totalResults, 0);
  assert.equal(payload.accountsWithProblems.length, 1);
});

test('a fully successful result states plainly that it is complete', async () => {
  const { partial } = await import('./mcp/reply.js');

  const result = partial({ totalResults: 3, messages: [1, 2, 3] }, [], 'search results');
  const payload = JSON.parse((result.content[0] as { text: string }).text);

  assert.equal(payload.incomplete, false);
  assert.ok(!('warning' in payload));
  assert.ok(!('accountsWithProblems' in payload));
});

/* ------------------------------------------------------------------ *
 * Drive
 * ------------------------------------------------------------------ */

test('Google-native files are recognised as needing export', async () => {
  const { toFileSummary, isGoogleNative, isFolder } = await import('./google/drive.js');

  const doc = toFileSummary({ id: 'd1', name: 'Notes', mimeType: 'application/vnd.google-apps.document' });
  assert.equal(doc.kind, 'google-doc');
  assert.equal(doc.needsExport, true, 'a Google Doc has no bytes of its own');

  const pdf = toFileSummary({ id: 'f1', name: 'a.pdf', mimeType: 'application/pdf', size: '2048' });
  assert.equal(pdf.kind, 'file');
  assert.equal(pdf.needsExport, false);
  assert.equal(pdf.sizeBytes, 2048);

  // A folder is Google-native but must never be treated as an exportable file.
  const folder = toFileSummary({ id: 'x1', name: 'Docs', mimeType: 'application/vnd.google-apps.folder' });
  assert.equal(folder.kind, 'folder');
  assert.equal(isGoogleNative(folder.mimeType), true);
  assert.equal(isFolder(folder.mimeType), true);
  assert.equal(folder.needsExport, false, 'a folder must not be offered for export');
});

test('each Google-native type has a text and a binary export target', async () => {
  const { defaultTextExport, defaultBinaryExport, extensionForExport, GOOGLE_DOC, GOOGLE_SHEET, GOOGLE_SLIDES } =
    await import('./google/drive.js');

  assert.equal(defaultTextExport(GOOGLE_DOC), 'text/markdown');
  assert.equal(defaultTextExport(GOOGLE_SHEET), 'text/csv');
  assert.equal(defaultTextExport(GOOGLE_SLIDES), 'text/plain');
  assert.equal(defaultTextExport('application/pdf'), null, 'ordinary files are not exported');

  assert.match(defaultBinaryExport(GOOGLE_DOC)!, /wordprocessingml/);
  assert.match(defaultBinaryExport(GOOGLE_SHEET)!, /spreadsheetml/);
  assert.match(defaultBinaryExport(GOOGLE_SLIDES)!, /presentationml/);

  // The extension matters: an exported Doc saved without one is unopenable.
  assert.equal(extensionForExport(defaultBinaryExport(GOOGLE_DOC)!), '.docx');
  assert.equal(extensionForExport(defaultBinaryExport(GOOGLE_SHEET)!), '.xlsx');
  assert.equal(extensionForExport('text/csv'), '.csv');
});

test('a shared-drive file is flagged as such', async () => {
  const { toFileSummary } = await import('./google/drive.js');
  const shared = toFileSummary({
    id: 's1', name: 'Team plan', mimeType: 'application/pdf', driveId: 'drv_1', shared: true,
  });
  assert.equal(shared.inSharedDrive, true);
  assert.equal(shared.shared, true);
});

test('every Drive call opts into shared drives', async () => {
  // Without supportsAllDrives/includeItemsFromAllDrives the API silently omits
  // shared-drive content, so a search returns a confident, wrong "no results".
  const source = await readFile(new URL('./google/drive.ts', import.meta.url), 'utf8');
  assert.match(source, /supportsAllDrives: true/);
  assert.match(source, /includeItemsFromAllDrives: true/);

  const listCalls = source.match(/drive\.files\.list\(\{[\s\S]*?\}\);/g) ?? [];
  assert.ok(listCalls.length >= 2, 'expected search and folder listing');
  for (const call of listCalls) {
    assert.match(call, /ALL_DRIVES/, `a files.list call omits shared drives:\n${call}`);
  }
});

test('the server can never create public link sharing', async () => {
  const source = await readFile(new URL('./google/drive.ts', import.meta.url), 'utf8');
  const createCall = /drive\.permissions\.create\(\{[\s\S]*?\}\);/.exec(source);
  assert.ok(createCall, 'permission creation must exist');
  assert.match(createCall[0], /type: 'user'/, 'permissions must be granted to named users only');
  assert.doesNotMatch(
    createCall[0],
    /type: 'anyone'|type: 'domain'/,
    'this server must not be able to make a file publicly or domain-wide accessible',
  );
});

test('deletion is always reversible', async () => {
  const source = await readFile(new URL('./google/drive.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(
    source,
    /drive\.files\.delete\(/,
    'files.delete is permanent; this server must only ever trash',
  );
  assert.match(source, /trashed: true/, 'trashing must be implemented');
  assert.match(source, /trashed: false/, 'restoring must be implemented');
});

/* ------------------------------------------------------------------ *
 * Capability / scope drift
 * ------------------------------------------------------------------ */

test('an account is only granted a capability its stored scopes cover', async () => {
  const { hasCapability } = await import('./google/oauth.js');
  const base = {
    id: 'a', user_id: 'u', email: 'x@y.com', provider: 'google' as const, provider_sub: null,
    display_name: null,
    refresh_token_enc: null, access_token_enc: null, access_token_expires: null,
    status: 'active' as const, last_error: null, last_ok_at: null, created_at: 0, updated_at: 0,
  };

  const old = { ...base, scopes: 'https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/calendar' };
  assert.equal(hasCapability(old, 'gmail'), true);
  assert.equal(hasCapability(old, 'calendar'), true);
  assert.equal(hasCapability(old, 'drive'), false, 'an account predating Drive must not claim it');

  const current = { ...base, scopes: `${old.scopes} https://www.googleapis.com/auth/drive` };
  assert.equal(hasCapability(current, 'drive'), true);

  // A partial match must not count: drive.file is not drive.
  const narrow = { ...base, scopes: 'https://www.googleapis.com/auth/drive.file' };
  assert.equal(hasCapability(narrow, 'drive'), false, 'drive.file must not satisfy full drive');
});

test('every capability Google supports is in the requested scope set', async () => {
  const { GOOGLE_SCOPES, SCOPE_FOR } = await import('./config.js');

  for (const [capability, scope] of Object.entries(SCOPE_FOR)) {
    if (scope === null) continue;
    assert.ok(
      (GOOGLE_SCOPES as readonly string[]).includes(scope),
      `consent must request ${scope}, or no account can ever grant ${capability}`,
    );
  }
});

/* ------------------------------------------------------------------ *
 * Sheets A1 notation
 * ------------------------------------------------------------------ */

test('column letters convert to indices and back', async () => {
  const { columnToIndex, indexToColumn } = await import('./google/sheets.js');
  const cases: Array<[string, number]> = [['A', 0], ['B', 1], ['Z', 25], ['AA', 26], ['AB', 27], ['BA', 52], ['ZZ', 701], ['AAA', 702]];
  for (const [letters, index] of cases) {
    assert.equal(columnToIndex(letters), index, `${letters} should be ${index}`);
    assert.equal(indexToColumn(index), letters, `${index} should be ${letters}`);
  }
});

test('A1 ranges become the half-open zero-based indices GridRange needs', async () => {
  const { parseA1 } = await import('./google/sheets.js');

  // The classic off-by-one: B2:D10 is rows 1..10 and columns 1..4, because the
  // start is inclusive and zero-based while the end is exclusive.
  assert.deepEqual(parseA1('Sheet1!B2:D10'), {
    tabName: 'Sheet1', startRowIndex: 1, endRowIndex: 10, startColumnIndex: 1, endColumnIndex: 4,
  });

  // A single cell is a one-by-one range, not an unbounded one.
  assert.deepEqual(parseA1('B2'), {
    tabName: null, startRowIndex: 1, endRowIndex: 2, startColumnIndex: 1, endColumnIndex: 2,
  });
});

test('A1 handles quoted tab names with spaces', async () => {
  const { parseA1 } = await import('./google/sheets.js');
  assert.equal(parseA1("'Jul 2026'!A1:F1").tabName, 'Jul 2026');
  assert.equal(parseA1('Jul 2026!A1').tabName, 'Jul 2026');
  // A doubled quote inside a quoted name is an escaped single quote.
  assert.equal(parseA1("'Erik''s tab'!A1").tabName, "Erik's tab");
});

test('A1 handles whole-column, whole-row and whole-tab ranges', async () => {
  const { parseA1 } = await import('./google/sheets.js');

  // Whole columns: rows must stay unbounded, not default to 0.
  const cols = parseA1('A:C');
  assert.equal(cols.startColumnIndex, 0);
  assert.equal(cols.endColumnIndex, 3);
  assert.equal(cols.startRowIndex, undefined, 'rows must remain unbounded');
  assert.equal(cols.endRowIndex, undefined);

  const rows = parseA1('2:5');
  assert.equal(rows.startRowIndex, 1);
  assert.equal(rows.endRowIndex, 5);
  assert.equal(rows.startColumnIndex, undefined, 'columns must remain unbounded');

  // A bare unquoted string that is not a cell reference names the whole tab.
  assert.deepEqual(parseA1('Jun 2026'), { tabName: 'Jun 2026' });
  assert.deepEqual(parseA1('Log'), { tabName: 'Log' });
  // "Sheet1" is a tab name, not column SHEET row 1.
  assert.deepEqual(parseA1('Sheet1'), { tabName: 'Sheet1' });
  // ...but something that IS a valid cell reference still means that cell.
  assert.equal(parseA1('A1').tabName, null);
  assert.equal(parseA1('A1').startRowIndex, 0);

  const wholeTab = parseA1('Sheet1!');
  assert.equal(wholeTab.tabName, 'Sheet1');
  assert.equal(wholeTab.startRowIndex, undefined);
});

test('A1 rejects nonsense rather than guessing', async () => {
  const { parseA1 } = await import('./google/sheets.js');
  assert.throws(() => parseA1('Sheet1!A1:!!'), /Could not understand/);
});

test('hex colours convert to the API\'s 0..1 floats', async () => {
  const { hexToColor } = await import('./google/sheets.js');

  assert.deepEqual(hexToColor('#ffffff'), { red: 1, green: 1, blue: 1 });
  assert.deepEqual(hexToColor('000000'), { red: 0, green: 0, blue: 0 });

  const blue = hexToColor('#1a73e8');
  assert.ok(Math.abs(blue.red! - 26 / 255) < 1e-9);
  assert.ok(Math.abs(blue.green! - 115 / 255) < 1e-9);
  assert.ok(Math.abs(blue.blue! - 232 / 255) < 1e-9);

  assert.throws(() => hexToColor('#fff'), /six-digit hex/);
  assert.throws(() => hexToColor('not a colour'), /six-digit hex/);
});

test('formatting only touches the properties that were supplied', async () => {
  // An over-broad fields mask silently resets styling the caller never mentioned,
  // so the mask must be built from the supplied properties alone.
  const source = await readFile(new URL('./google/sheets.ts', import.meta.url), 'utf8');
  assert.match(source, /fields: fields\.join\(','\)/, 'the mask must be assembled, not hard-coded');
  assert.doesNotMatch(
    source,
    /fields: '\*'|fields: 'userEnteredFormat'/,
    'a wildcard mask would wipe unspecified formatting',
  );
});

test('a spreadsheet is never written through the Drive blob path', async () => {
  const source = await readFile(new URL('./google/sheets.ts', import.meta.url), 'utf8');
  // Everything structural must go through batchUpdate or values.*, never a
  // whole-file media upload, which is what destroys other tabs.
  assert.doesNotMatch(source, /files\.update|files\.create/, 'Sheets edits must not use the Drive file API');
  assert.match(source, /spreadsheets\.values\.update/);
  assert.match(source, /duplicateSheet/);
});

/* ------------------------------------------------------------------ *
 * Docs
 * ------------------------------------------------------------------ */

// A paragraph element as the Docs API returns it.
function para(start: number, text: string, extra: Record<string, unknown> = {}) {
  return {
    startIndex: start,
    endIndex: start + text.length,
    paragraph: {
      elements: [{ startIndex: start, endIndex: start + text.length, textRun: { content: text } }],
      paragraphStyle: { namedStyleType: 'NORMAL_TEXT' },
      ...extra,
    },
  };
}

/** A body of consecutive paragraphs starting at index 1, after the section break. */
function bodyOf(...texts: string[]) {
  const content: unknown[] = [{ endIndex: 1, sectionBreak: {} }];
  let at = 1;
  for (const t of texts) {
    content.push(para(at, t));
    at += t.length;
  }
  return { content } as never;
}

test('every tab is read, children nested under their parent, in document order', async () => {
  const { flattenTabs } = await import('./google/docsModel.js');
  const doc = {
    title: 'D',
    tabs: [
      {
        tabProperties: { tabId: 't.0', title: 'Ett', index: 0 },
        documentTab: { body: bodyOf('a\n') },
        childTabs: [
          {
            tabProperties: { tabId: 't.c', title: 'Barn', index: 0, parentTabId: 't.0' },
            documentTab: { body: bodyOf('b\n') },
            childTabs: [
              { tabProperties: { tabId: 't.cc', title: 'Barnbarn', index: 0 }, documentTab: {} },
            ],
          },
        ],
      },
      { tabProperties: { tabId: 't.2', title: 'Två', index: 1 }, documentTab: { body: bodyOf('c\n') } },
    ],
  };
  const tabs = flattenTabs(doc as never);
  assert.deepEqual(
    tabs.map((t) => [t.tabId, t.depth, t.parentTabId]),
    [
      ['t.0', 0, null],
      ['t.c', 1, 't.0'],
      ['t.cc', 2, 't.c'],
      ['t.2', 0, null],
    ],
  );
});

test('a document fetched without tabs content is still one readable tab', async () => {
  const { flattenTabs, tabText } = await import('./google/docsModel.js');
  const tabs = flattenTabs({ title: 'Old', body: bodyOf('hej\n') } as never);
  assert.equal(tabs.length, 1);
  assert.equal(tabText(tabs[0]!), 'hej\n');
});

test('documents are always fetched with every tab', async () => {
  // Without includeTabsContent the API silently returns only the first tab —
  // the reason read_doc used to miss everything in tab 2.
  const source = await readFile(new URL('./google/docs.ts', import.meta.url), 'utf8');
  assert.match(source, /includeTabsContent: true/);
  assert.doesNotMatch(source, /documents\.get\(\{ documentId(, fields: [^}]*)? \}\)/);
});

test('indexed text puts every character at its document index, tables and objects included', async () => {
  const { listParagraphs, indexedText, OBJECT_CHAR } = await import('./google/docsModel.js');
  const body = {
    content: [
      { endIndex: 1, sectionBreak: {} },
      {
        startIndex: 1,
        endIndex: 5,
        paragraph: {
          elements: [
            { startIndex: 1, endIndex: 3, textRun: { content: 'ab' } },
            { startIndex: 3, endIndex: 4, inlineObjectElement: {} },
            { startIndex: 4, endIndex: 5, textRun: { content: '\n' } },
          ],
        },
      },
      {
        startIndex: 5,
        endIndex: 12,
        table: {
          tableRows: [{ tableCells: [{ content: [para(7, 'cell\n')] }] }],
        },
      },
      para(12, 'efter\n'),
    ],
  };
  const paragraphs = listParagraphs({ body } as never);
  assert.deepEqual(
    paragraphs.map((p) => [p.startIndex, p.container, p.next]),
    [
      [1, 'body', 'table'],
      [7, 'cell0', null],
      [12, 'body', null],
    ],
  );
  const flat = indexedText(paragraphs);
  assert.equal(flat.slice(1, 5), `ab${OBJECT_CHAR}\n`);
  assert.equal(flat.slice(7, 12), 'cell\n');
  assert.equal(flat.slice(12), 'efter\n');
  assert.equal(flat[5], '\u0000', 'table markers hold no text');
});

test('list items know whether their list is numbered', async () => {
  const { listParagraphs } = await import('./google/docsModel.js');
  const body = {
    content: [
      para(1, 'ett\n', { bullet: { listId: 'L1' } }),
      para(5, 'två\n', { bullet: { listId: 'L2', nestingLevel: 1 } }),
    ],
  };
  const lists = {
    L1: { listProperties: { nestingLevels: [{ glyphType: 'DECIMAL' }] } },
    L2: { listProperties: { nestingLevels: [{ glyphSymbol: '●' }, { glyphSymbol: '○' }] } },
  };
  const [a, b] = listParagraphs({ body, lists } as never);
  assert.deepEqual(a!.list, { listId: 'L1', nestingLevel: 0, ordered: true });
  assert.deepEqual(b!.list, { listId: 'L2', nestingLevel: 1, ordered: false });
});

/* Images, drawings and other non-text elements */

// A tab shaped like the "Spanska åk 7" case: text around an inline image, and a
// speech bubble positioned on the dialogue line, which occupies no index at all.
function tabWithObjects() {
  const body = {
    content: [
      { endIndex: 1, sectionBreak: {} },
      {
        startIndex: 1,
        endIndex: 7,
        paragraph: {
          elements: [
            { startIndex: 1, endIndex: 3, textRun: { content: 'ab' } },
            { startIndex: 3, endIndex: 4, inlineObjectElement: { inlineObjectId: 'kix.inl' } },
            { startIndex: 4, endIndex: 7, textRun: { content: 'cd\n' } },
          ],
        },
      },
      {
        startIndex: 7,
        endIndex: 16,
        paragraph: {
          elements: [{ startIndex: 7, endIndex: 16, textRun: { content: 'D - Hola\n' } }],
          positionedObjectIds: ['kix.pos'],
        },
      },
      {
        startIndex: 16,
        endIndex: 19,
        paragraph: {
          elements: [
            { startIndex: 16, endIndex: 17, inlineObjectElement: { inlineObjectId: 'kix.drw' } },
            { startIndex: 17, endIndex: 18, pageBreak: {} },
            { startIndex: 18, endIndex: 19, textRun: { content: '\n' } },
          ],
        },
      },
    ],
  };
  const embedded = (extra: Record<string, unknown>, w: number, h: number) => ({
    ...extra,
    size: { width: { magnitude: w, unit: 'PT' }, height: { magnitude: h, unit: 'PT' } },
  });
  return {
    tabId: 't.3',
    title: 'Flik 3',
    index: 0,
    depth: 0,
    parentTabId: null,
    body,
    lists: undefined,
    inlineObjects: {
      'kix.inl': {
        objectId: 'kix.inl',
        inlineObjectProperties: {
          embeddedObject: embedded(
            { title: 'Karta', description: 'Spaniens karta', imageProperties: { contentUri: 'https://img.test/inl' } },
            72,
            36,
          ),
        },
      },
      'kix.drw': {
        objectId: 'kix.drw',
        inlineObjectProperties: { embeddedObject: embedded({ embeddedDrawingProperties: {} }, 144, 72) },
      },
    },
    positionedObjects: {
      'kix.pos': {
        objectId: 'kix.pos',
        positionedObjectProperties: {
          positioning: { layout: 'IN_FRONT_OF_TEXT' },
          embeddedObject: embedded(
            {
              imageProperties: {
                contentUri: 'https://img.test/pos',
                cropProperties: { offsetLeft: 0.05 },
              },
            },
            127.5,
            212.8,
          ),
        },
      },
    },
  } as never;
}

test('read_doc shows images, drawings and breaks as placeholders, positioned ones after their paragraph', async () => {
  const { tabDisplayText, tabText, OBJECT_CHAR } = await import('./google/docsModel.js');
  const tab = tabWithObjects();
  assert.equal(
    tabDisplayText(tab),
    'ab[image: kix.inl, "Karta — Spaniens karta", 2.5×1.3 cm]cd\n' +
      'D - Hola\n' +
      '[positioned image: kix.pos, 4.5×7.5 cm, in front of text]\n' +
      '[drawing: kix.drw, 5.1×2.5 cm][page break]\n',
  );
  // The searchable text is untouched: one U+FFFC per indexed object, nothing for positioned ones.
  assert.equal(tabText(tab), `ab${OBJECT_CHAR}cd\nD - Hola\n${OBJECT_CHAR}${OBJECT_CHAR}\n`);
});

test('anchors right next to an image still match, at the same document index', async () => {
  const { locate } = await import('./google/docs.js');
  const { indexedText, listParagraphs, noMatchHints, OBJECT_CHAR } = await import('./google/docsModel.js');
  const tab = tabWithObjects() as unknown as { body: unknown; inlineObjects: unknown; positionedObjects: unknown };
  const doc = {
    title: 'D',
    revisionId: 'r1',
    tabs: [{ tabProperties: { tabId: 't.3', title: 'Flik 3' }, documentTab: tab }],
  } as never;

  const cd = locate(doc, 'cd', {}).found[0]!;
  assert.deepEqual([cd.match.startIndex, cd.match.endIndex], [4, 6]);
  const hola = locate(doc, 'D - Hola', {}).found[0]!;
  assert.equal(hola.match.startIndex, 7);
  // A search across the image works exactly as before: through the U+FFFC.
  assert.equal(locate(doc, `b${OBJECT_CHAR}c`, {}).found[0]!.match.startIndex, 2);
  assert.equal(indexedText(listParagraphs(tab as never)).slice(1, 7), `ab${OBJECT_CHAR}cd\n`);
  // Placeholder text copied from read_doc is not in the document, and the error says why.
  assert.throws(() => locate(doc, '[image: kix.inl', {}), /placeholders/);
  assert.equal(noMatchHints('Hola').length, 0);
});

test('positioned objects are listed with their anchor paragraph, in structure and per tab', async () => {
  const { listParagraphs, tabObjects, describeObject } = await import('./google/docsModel.js');
  const tab = tabWithObjects();
  const paragraphs = listParagraphs(tab);
  assert.deepEqual(paragraphs[0]!.objects, [{ type: 'inline', objectId: 'kix.inl', index: 3 }]);
  assert.deepEqual(paragraphs[1]!.objects, [{ type: 'positioned', objectId: 'kix.pos', index: 7 }]);
  assert.deepEqual(describeObject(tab, paragraphs[1]!.objects![0]!), {
    type: 'positioned',
    objectId: 'kix.pos',
    index: 7,
    kind: 'image',
    widthPt: 127.5,
    heightPt: 212.8,
    layout: 'IN_FRONT_OF_TEXT',
  });
  assert.deepEqual(
    tabObjects(tab).map((o) => [o.type, o.objectId, o.kind, o.index]),
    [
      ['inline', 'kix.inl', 'image', 3],
      ['positioned', 'kix.pos', 'image', 7],
      ['inline', 'kix.drw', 'drawing', 16],
    ],
  );
  const { describeTabs } = await import('./google/docs.js');
  const [summary] = describeTabs([tab]);
  assert.equal(summary!.images, 2);
  assert.equal(summary!.drawings, 1);
});

test('footnotes and the table of contents are shown, not dropped', async () => {
  const { tabDisplayText } = await import('./google/docsModel.js');
  const tab = {
    body: {
      content: [
        {
          startIndex: 1,
          endIndex: 3,
          tableOfContents: { content: [para(1, 'Kapitel\n')] },
        },
        {
          startIndex: 9,
          endIndex: 14,
          paragraph: {
            elements: [
              { startIndex: 9, endIndex: 12, textRun: { content: 'Hej' } },
              { startIndex: 12, endIndex: 13, footnoteReference: { footnoteId: 'f1', footnoteNumber: '1' } },
              { startIndex: 13, endIndex: 14, textRun: { content: '\n' } },
            ],
          },
        },
      ],
    },
    footnotes: { f1: { footnoteId: 'f1', content: [para(0, ' Källa: boken\n')] } },
  } as never;
  assert.equal(
    tabDisplayText(tab),
    '[table of contents]\nKapitel\n[end of table of contents]\nHej[footnote 1: Källa: boken]\n',
  );
});

test('get_doc_image fetches with the account credentials and refuses drawings and oversize images', async () => {
  const { fetchDocImage, MAX_IMAGE_BYTES } = await import('./google/docs.js');
  const { ServiceError } = await import('./serviceError.js');
  const doc = {
    title: 'D',
    tabs: [{ tabProperties: { tabId: 't.3', title: 'Flik 3' }, documentTab: tabWithObjects() }],
  };
  const docs = { documents: { get: async () => ({ data: doc }) } } as never;
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const fetched: string[] = [];
  const auth = (size?: number) =>
    ({
      request: async ({ url }: { url: string }) => {
        fetched.push(url);
        const bytes = size ? new Uint8Array(size) : png;
        return { data: bytes.buffer, headers: { 'content-type': 'image/png' } };
      },
    }) as never;

  const img = await fetchDocImage(docs, auth(), 'doc1', 'kix.pos');
  assert.equal(img.mimeType, 'image/png');
  assert.equal(img.bytes, 4);
  assert.equal(img.data.toString('base64'), Buffer.from(png).toString('base64'));
  assert.equal(img.object.type, 'positioned');
  assert.equal(img.tabId, 't.3');
  assert.deepEqual(img.crop, { offsetLeft: 0.05 });
  assert.deepEqual(fetched, ['https://img.test/pos']);

  await assert.rejects(() => fetchDocImage(docs, auth(), 'doc1', 'kix.drw'), (err: unknown) => {
    assert.ok(err instanceof ServiceError);
    assert.match((err as Error).message, /drawing.*get_drive_download_url/s);
    return true;
  });
  await assert.rejects(() => fetchDocImage(docs, auth(), 'doc1', 'kix.nope'), /kix\.inl, kix\.pos, kix\.drw/);
  await assert.rejects(() => fetchDocImage(docs, auth(), 'doc1', 'kix.inl', 't.x'), /no tab "t\.x"/);
  await assert.rejects(
    () => fetchDocImage(docs, auth(MAX_IMAGE_BYTES + 1), 'doc1', 'kix.inl'),
    /get_drive_download_url/,
  );
});

test('get_doc_image is registered and read_doc tells agents placeholders are not text', async () => {
  const source = await readFile(new URL('./mcp/tools/docs.ts', import.meta.url), 'utf8');
  assert.match(source, /'get_doc_image'/);
  assert.match(source, /type: 'image' as const/);
  const server = await readFile(new URL('./mcp/server.ts', import.meta.url), 'utf8');
  assert.match(server, /get_doc_image/);
});

test('exact search finds every occurrence at its document index', async () => {
  const { findMatches } = await import('./google/docsModel.js');
  const m = findMatches('\u0000Hej hej\nhej', 'hej');
  assert.deepEqual(m.map((x) => x.startIndex), [5, 9]);
  assert.equal(findMatches('\u0000Hej hej', 'hej', { matchCase: false }).length, 2);
  assert.equal(findMatches('a.b', '.').length, 1, 'regex characters are literal');
});

test('loose search bridges the look-alikes Docs autocorrects', async () => {
  const { findMatches } = await import('./google/docsModel.js');
  const doc = 'Det är Eriks ’test’ och “citat” – med\u00a0nbsp, sen…slut\vrad';
  for (const needle of ["Eriks 'test'", '"citat" - med nbsp', 'sen...slut', 'slut\nrad']) {
    assert.equal(findMatches(doc, needle).length, 0, `exact should miss ${needle}`);
    const [m] = findMatches(doc, needle, { loose: true });
    assert.ok(m, `loose should find ${needle}`);
    assert.equal(doc.slice(m.startIndex, m.endIndex), m.text);
  }
  // And the other way round: the document has "...", the caller typed "…".
  assert.equal(findMatches('vänta...nu', 'vänta…nu', { loose: true })[0]?.text, 'vänta...nu');
});

test('a fruitless search explains list numbers and Markdown-export artefacts', async () => {
  const { noMatchHints } = await import('./google/docsModel.js');
  assert.match(noMatchHints('1. Första punkt').join(' '), /List numbers/);
  assert.match(noMatchHints('slut  \nnästa').join(' '), /Markdown export/);
  assert.match(noMatchHints('a\nb').join(' '), /line break/);
  assert.deepEqual(noMatchHints('vanlig text'), []);
});

test('deleting a paragraph removes its newline so no empty line is left', async () => {
  const { listParagraphs, paragraphDeleteRanges } = await import('./google/docsModel.js');
  const all = listParagraphs({ body: bodyOf('ett\n', 'två\n', 'tre\n') } as never);
  assert.deepEqual(paragraphDeleteRanges([all[1]!], all), [
    { startIndex: 5, endIndex: 9, leavesEmptyParagraph: false },
  ]);
});

test('deleting the last paragraph joins it onto the previous one', async () => {
  // Its newline is the body's last and cannot be deleted; removing the
  // previous paragraph's newline instead keeps the previous paragraph's style.
  const { listParagraphs, paragraphDeleteRanges } = await import('./google/docsModel.js');
  const all = listParagraphs({ body: bodyOf('ett\n', 'två\n', 'tre\n') } as never);
  assert.deepEqual(paragraphDeleteRanges([all[2]!], all), [
    { startIndex: 8, endIndex: 12, leavesEmptyParagraph: false },
  ]);
  // The last two together are one block, not two ranges that leave a blank.
  assert.deepEqual(paragraphDeleteRanges([all[1]!, all[2]!], all), [
    { startIndex: 4, endIndex: 12, leavesEmptyParagraph: false },
  ]);
});

test('a paragraph that cannot be removed is emptied and says so', async () => {
  const { listParagraphs, paragraphDeleteRanges } = await import('./google/docsModel.js');
  const only = listParagraphs({ body: bodyOf('ensam\n') } as never);
  assert.deepEqual(paragraphDeleteRanges(only, only), [
    { startIndex: 1, endIndex: 6, leavesEmptyParagraph: true },
  ]);
  const beforeTable = listParagraphs({
    body: {
      content: [
        para(1, 'före\n'),
        { startIndex: 6, endIndex: 14, table: { tableRows: [{ tableCells: [{ content: [para(8, 'x\n')] }] }] } },
        para(14, '\n'),
      ],
    },
  } as never);
  assert.equal(paragraphDeleteRanges([beforeTable[0]!], beforeTable)[0]!.leavesEmptyParagraph, true);
});

test('deletions are merged and applied last-first so indices stay valid', async () => {
  const { normalizeDeletes } = await import('./google/docsModel.js');
  assert.deepEqual(
    normalizeDeletes([
      { startIndex: 1, endIndex: 5 },
      { startIndex: 20, endIndex: 25 },
      { startIndex: 4, endIndex: 9 },
      { startIndex: 30, endIndex: 30 },
    ]),
    [
      { startIndex: 20, endIndex: 25 },
      { startIndex: 1, endIndex: 9 },
    ],
  );
});

test('inline markdown becomes text plus style spans', async () => {
  const { parseInline } = await import('./google/docsModel.js');
  const r = parseInline('Ett **fett** och *kursivt*, ~~struket~~ och [länk](https://x.se)');
  assert.equal(r.text, 'Ett fett och kursivt, struket och länk');
  const at = (s: { start: number; end: number }) => r.text.slice(s.start, s.end);
  assert.deepEqual(
    r.spans.map((s) => [at(s), Object.keys(s).filter((k) => k !== 'start' && k !== 'end')[0]]),
    [
      ['fett', 'bold'],
      ['kursivt', 'italic'],
      ['struket', 'strikethrough'],
      ['länk', 'link'],
    ],
  );
});

test('stray markers stay literal', async () => {
  const { parseInline } = await import('./google/docsModel.js');
  for (const s of ['5 * 3 = 15', 'snake_case_name', 'a ** b', 'pris: 10*']) {
    const r = parseInline(s);
    assert.equal(r.text, s);
    assert.deepEqual(r.spans, []);
  }
  assert.equal(parseInline('\\*inte kursiv\\*').text, '*inte kursiv*');
  const nested = parseInline('**fet *och kursiv***');
  assert.equal(nested.text, 'fet och kursiv');
  assert.equal(nested.spans.length, 2);
});

test('markdown-lite: one line per paragraph, blank lines only separate', async () => {
  const { parseMarkdownLite } = await import('./google/docsModel.js');
  const blocks = parseMarkdownLite('# Rubrik\n\nText\n- a\n  - b\n1. ett\n2) två\n\n\nSlut');
  assert.deepEqual(
    blocks.map((b) => [b.kind, b.level ?? b.nesting ?? null, b.text]),
    [
      ['heading', 1, 'Rubrik'],
      ['normal', null, 'Text'],
      ['bullet', 0, 'a'],
      ['bullet', 1, 'b'],
      ['numbered', 0, 'ett'],
      ['numbered', 0, 'två'],
      ['normal', null, 'Slut'],
    ],
  );
});

test('a trailing backslash or \\v gives a soft line break inside the paragraph', async () => {
  const { parseMarkdownLite, parsePlain } = await import('./google/docsModel.js');
  const [b] = parseMarkdownLite('rad ett\\\nrad två');
  assert.equal(b!.text, 'rad ett\vrad två');
  assert.equal(parseMarkdownLite('a\vb')[0]!.text, 'a\vb');
  assert.deepEqual(
    parsePlain('a\n\nb').map((p) => p.text),
    ['a', '', 'b'],
    'plain keeps blank lines',
  );
});

test('inserted paragraphs are reset to plain text before their own formatting', async () => {
  // The bug this prevents: inserting after a numbered-list item made every new
  // line a list item and renumbered the rest of the list.
  const { buildInsertRequests, parseMarkdownLite } = await import('./google/docsModel.js');
  const blocks = parseMarkdownLite('Vanlig **fet**\n## Rubrik');
  const { requests } = buildInsertRequests(blocks, {
    index: 10,
    prefix: '\n',
    suffix: '',
    tabId: 't.2',
  });
  const kinds = requests.map((r) => Object.keys(r)[0]);
  assert.deepEqual(kinds.slice(0, 4), [
    'insertText',
    'updateTextStyle',
    'deleteParagraphBullets',
    'updateParagraphStyle',
  ]);
  assert.equal(requests[0]!.insertText!.text, '\nVanlig fet\nRubrik');
  assert.equal(requests[0]!.insertText!.location!.tabId, 't.2');
  // New paragraphs start after the split-off newline at 10, and the range runs
  // through the newline that ends the last of them.
  assert.deepEqual(requests[2]!.deleteParagraphBullets!.range, { startIndex: 11, endIndex: 29, tabId: 't.2' });
  assert.equal(requests[3]!.updateParagraphStyle!.paragraphStyle!.namedStyleType, 'NORMAL_TEXT');
  assert.match(requests[3]!.updateParagraphStyle!.fields!, /indentStart/);
  const heading = requests.find((r) => r.updateParagraphStyle?.paragraphStyle?.namedStyleType === 'HEADING_2');
  assert.deepEqual(heading!.updateParagraphStyle!.range, { startIndex: 22, endIndex: 29, tabId: 't.2' });
  const bold = requests.find((r) => r.updateTextStyle?.textStyle?.bold);
  assert.deepEqual(bold!.updateTextStyle!.range, { startIndex: 18, endIndex: 21, tabId: 't.2' });
});

test('lists are created last, last-first, with nesting as leading tabs', async () => {
  const { buildInsertRequests, parseMarkdownLite } = await import('./google/docsModel.js');
  const blocks = parseMarkdownLite('- a\n  - b\nmitt\n1. x');
  const { requests } = buildInsertRequests(blocks, { index: 1, prefix: '', suffix: '' });
  assert.equal(requests[0]!.insertText!.text, 'a\n\tb\nmitt\nx');
  const bullets = requests.filter((r) => r.createParagraphBullets);
  assert.deepEqual(
    bullets.map((r) => [r.createParagraphBullets!.bulletPreset, r.createParagraphBullets!.range]),
    [
      ['NUMBERED_DECIMAL_ALPHA_ROMAN', { startIndex: 11, endIndex: 13 }],
      ['BULLET_DISC_CIRCLE_SQUARE', { startIndex: 1, endIndex: 6 }],
    ],
  );
  assert.equal(Object.keys(requests[requests.length - 1]!)[0], 'createParagraphBullets');
});

test('inheritStyle keeps the anchor paragraph\'s list membership', async () => {
  const { buildInsertRequests, parsePlain } = await import('./google/docsModel.js');
  const { requests } = buildInsertRequests(parsePlain('nytt listobjekt'), {
    index: 20,
    prefix: '\n',
    suffix: '',
    inheritStyle: true,
  });
  assert.deepEqual(requests.map((r) => Object.keys(r)[0]), ['insertText']);
});

test('append starts a new paragraph unless the last one is empty', async () => {
  // Inserting before the final newline of a non-empty paragraph glued the text
  // onto it — an appended heading restyled the document's last paragraph.
  const { appendPlan, listParagraphs } = await import('./google/docsModel.js');
  const full = listParagraphs({ body: bodyOf('ett\n', 'Sista\n') } as never);
  assert.deepEqual(appendPlan(full, 't.0'), { index: 10, prefix: '\n', suffix: '', tabId: 't.0' });
  const trailingBlank = listParagraphs({ body: bodyOf('ett\n', '\n') } as never);
  assert.deepEqual(appendPlan(trailingBlank), { index: 5, prefix: '', suffix: '' });
});

test('text formatting sends only the properties given, and "" clears a colour', async () => {
  const { textStyleFor } = await import('./google/docs.js');
  const a = textStyleFor({ strikethrough: true, color: '#ff0000' });
  assert.equal(a.fields, 'strikethrough,foregroundColor');
  assert.deepEqual(a.textStyle.foregroundColor, { color: { rgbColor: { red: 1, green: 0, blue: 0 } } });
  const b = textStyleFor({ highlight: '' });
  assert.equal(b.fields, 'backgroundColor');
  assert.equal(b.textStyle.backgroundColor, undefined);
});

test('base64 images in exports become a short placeholder', async () => {
  const { stripDataUris } = await import('./google/docsModel.js');
  const img = `data:image/png;base64,${'A'.repeat(4000)}==`;
  const md = `Text\n![][image1]\n\n[image1]: <${img}>\n<img src="${img}">`;
  const r = stripDataUris(md);
  assert.equal(r.removed, 2);
  assert.ok(r.text.length < 200);
  assert.match(r.text, /\[image1\]: <\[image removed: image\/png, ~3 kB\]>/);
  assert.equal(stripDataUris('no images').removed, 0);
});

test('a document write can be pinned to a revision', async () => {
  const source = await readFile(new URL('./google/docs.ts', import.meta.url), 'utf8');
  assert.match(source, /writeControl: \{ requiredRevisionId \}/);
  assert.match(source, /REVISION MISMATCH/);
});

/* ------------------------------------------------------------------ *
 * Disabled-API detection
 * ------------------------------------------------------------------ */

test('a disabled Google API is reported as a project setting, not a permission problem', async () => {
  const { apiDisabledMessage } = await import('./service.js');

  const real =
    'Google Sheets API has not been used in project 123456 before or it is disabled. ' +
    'Enable it by visiting https://console.developers.google.com/apis/api/sheets.googleapis.com/overview?project=123456 then retry.';

  const msg = apiDisabledMessage(real);
  assert.ok(msg, 'the disabled-API case must be recognised');
  assert.match(msg, /sheets API is not enabled/i);
  assert.match(msg, /no account needs to\s+sign in again/i, 'must not send the user through re-auth');
  assert.match(msg, /console\.developers\.google\.com/, 'must carry the enable link');

  assert.equal(apiDisabledMessage('Some other failure'), null, 'unrelated errors pass through');
  assert.equal(apiDisabledMessage(new Error('invalid_grant')), null);
});

/* ------------------------------------------------------------------ *
 * Calendar attendees and rooms
 * ------------------------------------------------------------------ */

test('a room is distinguishable from a person', async () => {
  const { toEventSummary } = await import('./google/calendar.js');
  const e = toEventSummary({
    id: 'e1',
    summary: 'Retro',
    start: { dateTime: '2026-08-12T13:00:00Z' },
    end: { dateTime: '2026-08-12T14:00:00Z' },
    organizer: { email: 'rikard@example.com' },
    attendees: [
      { email: 'rikard@example.com', displayName: 'Rikard', responseStatus: 'accepted', organizer: true },
      { email: 'erik@example.com', responseStatus: 'needsAction', self: true },
      {
        email: 'c_188@resource.calendar.google.com',
        displayName: 'FS-3-Reef (12) [TV]',
        responseStatus: 'accepted',
        resource: true,
      },
    ],
  });

  // Without these an agent cannot tell the opaque resource address from a person.
  const room = e.attendees.find((a) => a.isResource);
  assert.ok(room, 'the room must be flagged as a resource');
  assert.equal(room.displayName, 'FS-3-Reef (12) [TV]', 'the room must be nameable');
  assert.deepEqual(e.rooms.map((r) => r.email), ['c_188@resource.calendar.google.com']);
  assert.equal(e.attendees.filter((a) => !a.isResource).length, 2, 'people and rooms are separable');
  assert.equal(e.isOrganizer, false, 'organiser.self drives isOrganizer');
});

test('a recurring occurrence reports the series it belongs to', async () => {
  const { toEventSummary } = await import('./google/calendar.js');
  const instance = toEventSummary({
    id: 'abc_20260812T130000Z',
    recurringEventId: 'abc_R20260320T140000',
    start: { dateTime: '2026-08-12T13:00:00Z' },
    end: { dateTime: '2026-08-12T14:00:00Z' },
  });
  assert.equal(instance.isRecurringInstance, true);
  assert.equal(instance.recurringEventId, 'abc_R20260320T140000');

  const oneOff = toEventSummary({ id: 'x', start: { date: '2026-08-12' }, end: { date: '2026-08-13' } });
  assert.equal(oneOff.isRecurringInstance, false);
  assert.equal(oneOff.recurringEventId, null);
});

test('attendee changes merge instead of rewriting the guest list', async () => {
  // The regression this guards: sending `{email}` objects for everyone drops the
  // booked room and resets every RSVP. Existing attendee objects must survive.
  const source = await readFile(new URL('./google/calendar.ts', import.meta.url), 'utf8');
  const fn = /export async function changeAttendees[\s\S]*?\n}/.exec(source);
  assert.ok(fn, 'changeAttendees must exist');
  assert.match(fn[0], /events\.get\(/, 'it must read the current attendees before patching');
  assert.match(fn[0], /const kept = existing\.find/, 'surviving attendees must be carried over whole');
  assert.match(fn[0], /toLowerCase|norm\(/, 'address matching must be case-insensitive');
});

test('changeAttendees preserves a room and RSVPs when adding one person', async () => {
  const { changeAttendees } = await import('./google/calendar.js');

  const existing = [
    { email: 'rikard@example.com', responseStatus: 'accepted', organizer: true },
    { email: 'c_188@resource.calendar.google.com', displayName: 'FS-3-Reef', responseStatus: 'accepted', resource: true },
  ];
  let sent: unknown;

  const fakeCal = {
    events: {
      get: async () => ({ data: { attendees: existing } }),
      patch: async (req: { requestBody: { attendees: unknown } }) => {
        sent = req.requestBody.attendees;
        return { data: { id: 'e1', attendees: req.requestBody.attendees } };
      },
    },
  } as never;

  const result = await changeAttendees(fakeCal, 'primary', 'e1', { add: ['Anna@Example.com'] }, 'all', 'me@example.com');

  const out = sent as Array<Record<string, unknown>>;
  assert.equal(out.length, 3, 'the new person is added to the existing two');
  assert.deepEqual(out[0], existing[0], 'the accepted RSVP is untouched');
  assert.deepEqual(out[1], existing[1], 'the room keeps its resource flag and booking');
  assert.deepEqual(out[2], { email: 'anna@example.com' }, 'the new address is normalised');
  assert.deepEqual(result.added, ['anna@example.com']);
  assert.deepEqual(result.removed, []);
  assert.equal(result.unchanged, 2);
});

test('changeAttendees will not add someone twice', async () => {
  const { changeAttendees } = await import('./google/calendar.js');
  let sent: Array<Record<string, unknown>> = [];
  const fakeCal = {
    events: {
      get: async () => ({ data: { attendees: [{ email: 'anna@example.com', responseStatus: 'accepted' }] } }),
      patch: async (req: { requestBody: { attendees: Array<Record<string, unknown>> } }) => {
        sent = req.requestBody.attendees;
        return { data: { id: 'e1' } };
      },
    },
  } as never;

  const result = await changeAttendees(fakeCal, 'primary', 'e1', { add: ['ANNA@example.com'] }, 'none', 'me@example.com');
  assert.equal(sent.length, 1, 'a differently-cased duplicate must not be added again');
  assert.deepEqual(result.added, []);
  assert.equal(sent[0]!.responseStatus, 'accepted', 'and their RSVP survives');
});

test('addOptionalAttendees flips an existing guest and invites a new one as optional', async () => {
  const { changeAttendees } = await import('./google/calendar.js');

  const existing = [
    { email: 'anna@example.com', responseStatus: 'accepted' },
    { email: 'bo@example.com', responseStatus: 'accepted' },
  ];
  let sent: Array<Record<string, unknown>> = [];
  const fakeCal = {
    events: {
      get: async () => ({ data: { attendees: existing } }),
      patch: async (req: { requestBody: { attendees: Array<Record<string, unknown>> } }) => {
        sent = req.requestBody.attendees;
        return { data: { id: 'e1', attendees: req.requestBody.attendees } };
      },
    },
  } as never;

  const result = await changeAttendees(
    fakeCal, 'primary', 'e1',
    { addOptional: ['ANNA@example.com', 'cecilia@example.com'] }, 'all', 'me@example.com',
  );

  const anna = sent.find((a) => a.email === 'anna@example.com')!;
  assert.equal(anna.optional, true, 'an existing required guest is flipped');
  assert.equal(anna.responseStatus, 'accepted', 'and their RSVP survives the flip');
  const cecilia = sent.find((a) => a.email === 'cecilia@example.com')!;
  assert.deepEqual(cecilia, { email: 'cecilia@example.com', optional: true });
  assert.equal((sent.find((a) => a.email === 'bo@example.com'))!.optional, undefined, 'nobody else is touched');

  assert.deepEqual(result.madeOptional, ['anna@example.com']);
  assert.deepEqual(result.added, ['cecilia@example.com'], 'the new invite counts as added');
  assert.deepEqual(result.removed, []);

  // Already-optional is a no-op, not re-reported as a change.
  await changeAttendees(fakeCal, 'primary', 'e1', { addOptional: ['cecilia@example.com'] }, 'none', 'me@example.com');
  assert.deepEqual(
    (sent.find((a) => a.email === 'cecilia@example.com'))!,
    { email: 'cecilia@example.com', optional: true },
  );
});

test('createEvent marks optional attendees on the Google side', async () => {
  const { createEvent } = await import('./google/calendar.js');

  let sent: Array<Record<string, unknown>> = [];
  const fakeCal = {
    events: {
      insert: async (req: { requestBody: { attendees: Array<Record<string, unknown>> } }) => {
        sent = req.requestBody.attendees;
        return { data: { id: 'e1', attendees: req.requestBody.attendees } };
      },
    },
  } as never;

  await createEvent(fakeCal, 'primary', {
    summary: 'Genomgång', start: '2026-09-15T09:00:00+02:00', end: '2026-09-15T09:45:00+02:00',
    attendees: ['laura@example.com'], optionalAttendees: ['annika@example.com'],
  }, 'all', 'me@example.com');

  assert.deepEqual(sent.find((a) => a.email === 'laura@example.com'), { email: 'laura@example.com' });
  assert.deepEqual(sent.find((a) => a.email === 'annika@example.com'), { email: 'annika@example.com', optional: true });
});

test('replacing the guest list still preserves survivors', async () => {
  const { changeAttendees } = await import('./google/calendar.js');
  let sent: Array<Record<string, unknown>> = [];
  const existing = [
    { email: 'anna@example.com', responseStatus: 'accepted' },
    { email: 'bo@example.com', responseStatus: 'declined' },
  ];
  const fakeCal = {
    events: {
      get: async () => ({ data: { attendees: existing } }),
      patch: async (req: { requestBody: { attendees: Array<Record<string, unknown>> } }) => {
        sent = req.requestBody.attendees;
        return { data: { id: 'e1' } };
      },
    },
  } as never;

  const result = await changeAttendees(
    fakeCal, 'primary', 'e1', { replace: ['anna@example.com', 'cecilia@example.com'] }, 'all',
    'me@example.com',
  );

  assert.equal(sent.length, 2);
  assert.equal(sent[0]!.responseStatus, 'accepted', 'a retained guest keeps their RSVP');
  assert.deepEqual(sent[1], { email: 'cecilia@example.com' });
  assert.deepEqual(result.removed, ['bo@example.com']);
  assert.deepEqual(result.added, ['cecilia@example.com']);
});

/* ------------------------------------------------------------------ *
 * The organiser on their own guest list
 * ------------------------------------------------------------------ */

function insertRecorder() {
  const calls: Array<{ calendarId: string; requestBody: { attendees?: Array<Record<string, unknown>> } }> = [];
  const fakeCal = {
    events: {
      insert: async (req: (typeof calls)[number]) => {
        calls.push(req);
        return { data: { id: 'e1', organizer: { email: 'me@example.com', self: true }, attendees: req.requestBody.attendees } };
      },
    },
  } as never;
  return { calls, fakeCal };
}

const meeting = { summary: 'Avstämning', start: '2026-12-10T10:00:00+01:00', end: '2026-12-10T10:30:00+01:00' };
const room = 'c_188@resource.calendar.google.com';

test('creating a meeting with a person puts the organiser on the guest list as accepted', async () => {
  const { createEvent } = await import('./google/calendar.js');
  const { calls, fakeCal } = insertRecorder();

  const result = await createEvent(fakeCal, 'primary', { ...meeting, attendees: ['anna@example.com', room] }, 'all', 'me@example.com');

  assert.equal(calls.length, 1, 'added in the insert itself, never patched in afterwards');
  assert.deepEqual(calls[0]!.requestBody.attendees![0], { email: 'me@example.com', responseStatus: 'accepted' });
  assert.equal(calls[0]!.requestBody.attendees!.length, 3);
  assert.equal(result.organizer?.added, true);
  assert.match(result.organizer!.note!, /me@example\.com/);
});

test('a room-only booking and a guestless event leave the organiser off', async () => {
  const { createEvent } = await import('./google/calendar.js');
  const { calls, fakeCal } = insertRecorder();

  const roomOnly = await createEvent(fakeCal, 'primary', { ...meeting, attendees: [room] }, 'all', 'me@example.com');
  const alone = await createEvent(fakeCal, 'primary', meeting, 'all', 'me@example.com');

  assert.deepEqual(calls[0]!.requestBody.attendees, [{ email: room }]);
  assert.equal(calls[1]!.requestBody.attendees, undefined);
  assert.equal(roomOnly.organizer, undefined);
  assert.equal(alone.organizer, undefined);
});

test('includeOrganizer:false books on someone else\'s behalf without adding the account', async () => {
  const { createEvent } = await import('./google/calendar.js');
  const { calls, fakeCal } = insertRecorder();

  const result = await createEvent(
    fakeCal, 'primary', { ...meeting, attendees: ['anna@example.com'], includeOrganizer: false }, 'all', 'me@example.com',
  );

  assert.deepEqual(calls[0]!.requestBody.attendees, [{ email: 'anna@example.com' }]);
  assert.equal(result.organizer, undefined);
});

test('an organiser already named by the caller is accepted, not listed twice', async () => {
  const { createEvent } = await import('./google/calendar.js');
  const { calls, fakeCal } = insertRecorder();

  await createEvent(
    fakeCal, 'primary', { ...meeting, attendees: ['anna@example.com', 'Me@Example.com'] }, 'all', 'me@example.com',
  );

  const sent = calls[0]!.requestBody.attendees!;
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], { email: 'Me@Example.com', responseStatus: 'accepted' });
});

test('a calendar other than the account\'s own does not get the account as guest', async () => {
  const { createEvent, planOrganizer } = await import('./google/calendar.js');
  const { calls, fakeCal } = insertRecorder();

  const result = await createEvent(
    fakeCal, 'team@group.calendar.google.com', { ...meeting, attendees: ['anna@example.com'] }, 'all', 'me@example.com',
  );

  assert.deepEqual(calls[0]!.requestBody.attendees, [{ email: 'anna@example.com' }]);
  assert.equal(result.organizer?.added, false);
  assert.match(result.organizer!.note!, /not the account's own/);
  assert.equal(planOrganizer({ attendees: ['anna@example.com'] }, 'ME@example.com', 'me@example.com').added, true);
});

test('an organised event without its organiser among the guests is flagged', async () => {
  const { toEventSummary } = await import('./google/calendar.js');
  const base = { id: 'e1', start: { dateTime: '2026-12-08T10:00:00Z' }, end: { dateTime: '2026-12-08T11:00:00Z' } };

  const missing = toEventSummary({
    ...base, organizer: { email: 'me@example.com', self: true },
    attendees: [{ email: 'rikard@example.com' }, { email: room, resource: true }],
  });
  const present = toEventSummary({
    ...base, organizer: { email: 'me@example.com', self: true },
    attendees: [{ email: 'me@example.com', self: true, responseStatus: 'accepted' }, { email: 'rikard@example.com' }],
  });
  const roomOnly = toEventSummary({
    ...base, organizer: { email: 'me@example.com', self: true }, attendees: [{ email: room, resource: true }],
  });
  const invited = toEventSummary({
    ...base, organizer: { email: 'rikard@example.com' }, attendees: [{ email: 'anna@example.com' }],
  });

  assert.equal(missing.organizerMissingFromGuests, true);
  assert.equal('organizerMissingFromGuests' in present, false);
  assert.equal('organizerMissingFromGuests' in roomOnly, false);
  assert.equal('organizerMissingFromGuests' in invited, false);
});

test('includeOrganizer on an existing event adds the organiser and keeps everyone else', async () => {
  const { changeAttendees } = await import('./google/calendar.js');
  let sent: Array<Record<string, unknown>> = [];
  const existing = [
    { email: 'rikard@example.com', responseStatus: 'accepted' },
    { email: room, resource: true, responseStatus: 'accepted' },
  ];
  const fakeCal = {
    events: {
      get: async () => ({ data: { organizer: { email: 'me@example.com', self: true }, attendees: existing } }),
      patch: async (req: { sendUpdates: string; requestBody: { attendees: Array<Record<string, unknown>> } }) => {
        sent = req.requestBody.attendees;
        return { data: { id: 'e1', attendees: sent } };
      },
    },
  } as never;

  const result = await changeAttendees(fakeCal, 'primary', 'e1', { includeOrganizer: true }, 'none', 'me@example.com');

  assert.deepEqual(sent, [{ email: 'me@example.com', responseStatus: 'accepted' }, ...existing]);
  assert.equal(result.organizer?.added, true);
  assert.deepEqual(result.added, []);
  assert.equal(result.unchanged, 2);
});

test('includeOrganizer on an event someone else organises changes and sends nothing', async () => {
  const { changeAttendees } = await import('./google/calendar.js');
  let patched = false;
  const fakeCal = {
    events: {
      get: async () => ({ data: { id: 'e1', organizer: { email: 'rikard@example.com' }, attendees: [{ email: 'anna@example.com' }] } }),
      patch: async () => {
        patched = true;
        return { data: { id: 'e1' } };
      },
    },
  } as never;

  const result = await changeAttendees(fakeCal, 'primary', 'e1', { includeOrganizer: true }, 'all', 'me@example.com');
  assert.equal(result.organizer?.added, false);
  assert.match(result.organizer!.note!, /does not organise/);
  assert.equal(patched, false, 'an unchanged list is not written, so nobody gets an update');
  assert.equal(result.event.id, 'e1');
});

/* ------------------------------------------------------------------ *
 * Google API field masks
 * ------------------------------------------------------------------ */

test('no field mask mixes dot notation with sub-selection parentheses', async () => {
  // "sheets.properties(sheetId,title)" is rejected by Google as an invalid
  // argument — sub-selection must nest, as "sheets(properties(sheetId,title))".
  // The request fails wholesale, so one bad mask takes out an entire tool while
  // its neighbours keep working, which makes it look like a permissions problem.
  const files = [
    './google/sheets.ts',
    './google/drive.ts',
    './google/docs.ts',
    './google/comments.ts',
    './google/calendar.ts',
  ];
  const offenders: string[] = [];

  for (const file of files) {
    const source = await readFile(new URL(file, import.meta.url), 'utf8');

    // Collect the string literals belonging to a `fields:` assignment, which may
    // continue over several concatenated lines.
    const lines = source.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!/\bfields:/.test(lines[i]!)) continue;

      let mask = '';
      for (let j = i; j < Math.min(i + 6, lines.length); j++) {
        const line = lines[j]!;
        if (line.trimStart().startsWith('//')) continue;
        for (const m of line.matchAll(/'([^']*)'/g)) mask += m[1];
        if (/[,)]\s*$/.test(line.trim()) && j > i) break;
        if (j > i && !/\+\s*$/.test(line.trim())) break;
      }

      if (/[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*\(/.test(mask)) {
        offenders.push(`${file}: ${mask}`);
      }
    }
  }

  assert.deepEqual(offenders, [], `invalid field mask(s):\n${offenders.join('\n')}`);
});

test('the spreadsheet mask nests its sub-selection', async () => {
  const source = await readFile(new URL('./google/sheets.ts', import.meta.url), 'utf8');
  assert.match(source, /sheets\(properties\(/, 'sub-selection must nest');
  assert.doesNotMatch(
    source,
    /'sheets\.properties\(/,
    'sheets.properties(...) is the invalid form that broke list_sheet_tabs',
  );
});

/* ------------------------------------------------------------------ *
 * Microsoft: query translation
 *
 * The tools promise one query language across both providers, so these check
 * that a Gmail-shaped query keeps its meaning rather than quietly losing terms.
 * ------------------------------------------------------------------ */

test('a Gmail query becomes KQL when it needs full-text matching', async () => {
  const { translateQuery } = await import('./microsoft/query.js');

  const t = translateQuery('from:anna@example.com after:2026/01/01 has:attachment');
  assert.equal(t.mode, 'search');
  assert.match(t.kql!, /from:anna@example\.com/);
  assert.match(t.kql!, /received>=2026-01-01/);
  assert.match(t.kql!, /hasAttachments:true/);
  assert.equal(t.unsupported.length, 0);
});

test('a query of only filterable terms is filtered, so results stay date-ordered', async () => {
  const { translateQuery } = await import('./microsoft/query.js');

  const t = translateQuery('is:unread has:attachment');
  assert.equal(t.mode, 'filter', '$search would forbid $orderby and scramble the order');
  assert.match(t.odataFilter!, /hasAttachments eq true/);
  assert.match(t.odataFilter!, /isRead eq false/);
  // Already in the query; applying it again afterwards would be misleading.
  assert.equal(t.requireUnread, null);
});

test('read state survives a query that has to use search', async () => {
  const { translateQuery } = await import('./microsoft/query.js');

  const t = translateQuery('is:unread from:anna');
  assert.equal(t.mode, 'search');
  assert.match(t.kql!, /from:anna/);
  assert.equal(t.requireUnread, true, 'KQL cannot express unread, so it must be applied after');
});

test('folder words map to Outlook folders, and labels to categories', async () => {
  const { translateQuery } = await import('./microsoft/query.js');

  assert.equal(translateQuery('in:trash').folder, 'deleteditems');
  assert.equal(translateQuery('in:spam').folder, 'junkemail');
  assert.equal(translateQuery('in:sent').folder, 'sentitems');

  const label = translateQuery('label:Kunder');
  assert.match(label.kql!, /category:Kunder/);
});

test('an operator Outlook cannot honour is reported, not silently dropped', async () => {
  const { translateQuery } = await import('./microsoft/query.js');

  const t = translateQuery('bcc:anna@example.com subject:invoice');
  assert.equal(t.unsupported.length, 1);
  assert.match(t.unsupported[0]!, /bcc/);
  assert.doesNotMatch(t.kql!, /bcc/, 'the term must not leak into the query as free text');
});

test('negation is carried through both query forms', async () => {
  const { translateQuery } = await import('./microsoft/query.js');

  assert.match(translateQuery('-from:noreply@example.com other').kql!, /NOT from:noreply@example\.com/);
  assert.match(translateQuery('-has:attachment').odataFilter!, /not \(hasAttachments eq true\)/);
});

test('relative dates are resolved against a fixed reference', async () => {
  const { translateQuery } = await import('./microsoft/query.js');

  const t = translateQuery('newer_than:7d', new Date('2026-08-18T12:00:00Z'));
  assert.match(t.odataFilter!, /receivedDateTime ge 2026-08-11T00:00:00Z/);
});

test('an empty query lists recent mail rather than searching for nothing', async () => {
  const { translateQuery } = await import('./microsoft/query.js');

  const t = translateQuery('');
  assert.equal(t.mode, 'filter');
  assert.equal(t.odataFilter, null);
  assert.equal(t.kql, null);
});

test('a quoted phrase stays one term', async () => {
  const { translateQuery } = await import('./microsoft/query.js');

  const t = translateQuery('subject:"quarterly report"');
  assert.match(t.kql!, /subject:"quarterly report"/);
});

/* ------------------------------------------------------------------ *
 * Microsoft: capabilities
 * ------------------------------------------------------------------ */

const microsoftAccount = (scopes: string) => ({
  id: 'm', user_id: 'u', email: 'x@corp.com', provider: 'microsoft' as const, provider_sub: null,
  display_name: null, refresh_token_enc: null, access_token_enc: null, access_token_expires: null,
  status: 'active' as const, last_error: null, last_ok_at: null, created_at: 0, updated_at: 0,
  scopes,
});

test('Graph scopes are recognised however Microsoft qualifies them', async () => {
  const { hasCapability } = await import('./oauth/capabilities.js');

  // Microsoft echoes scopes back fully qualified and not always in the casing
  // they were requested in.
  const account = microsoftAccount(
    'https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/calendars.readwrite',
  );
  assert.equal(hasCapability(account, 'gmail'), true);
  assert.equal(hasCapability(account, 'calendar'), true);
});

test('a Google scope never satisfies a Microsoft account, or the reverse', async () => {
  const { hasCapability } = await import('./oauth/capabilities.js');

  const confused = microsoftAccount('https://www.googleapis.com/auth/gmail.modify');
  assert.equal(hasCapability(confused, 'gmail'), false);
});

test('Google Docs against a Microsoft mailbox is unsupported, not a missing permission', async () => {
  const { requireCapability } = await import('./oauth/capabilities.js');
  const { ScopeMissingError, UnsupportedForProviderError } = await import('./oauth/errors.js');

  const account = microsoftAccount('https://graph.microsoft.com/Files.ReadWrite.All');

  assert.throws(
    () => requireCapability(account, 'docs'),
    (err: unknown) => {
      // The distinction matters: a ScopeMissingError sends the user off to
      // re-consent, which could never make Google Docs appear for OneDrive.
      assert.ok(err instanceof UnsupportedForProviderError);
      assert.ok(!(err instanceof ScopeMissingError));
      return true;
    },
  );
});

test('a Microsoft mailbox connected before OneDrive is asked to extend its grant', async () => {
  const { requireCapability } = await import('./oauth/capabilities.js');
  const { ScopeMissingError } = await import('./oauth/errors.js');

  assert.throws(
    () => requireCapability(microsoftAccount('https://graph.microsoft.com/Mail.ReadWrite'), 'drive'),
    (err: unknown) => err instanceof ScopeMissingError,
  );
});

test('every capability Microsoft supports is in the requested scope set', async () => {
  const { GRAPH_SCOPES, GRAPH_SCOPE_FOR } = await import('./config.js');

  for (const [capability, scope] of Object.entries(GRAPH_SCOPE_FOR)) {
    if (scope === null) continue;
    assert.ok(
      (GRAPH_SCOPES as readonly string[]).includes(scope),
      `consent must request ${scope}, or no account can ever grant ${capability}`,
    );
  }
  assert.ok(
    (GRAPH_SCOPES as readonly string[]).includes('offline_access'),
    'without offline_access there is no refresh token and every grant dies within the hour',
  );
});

/* ------------------------------------------------------------------ *
 * Microsoft: recurrence
 * ------------------------------------------------------------------ */

test('a weekly RRULE becomes an Outlook weekly pattern', async () => {
  const { rruleToGraph } = await import('./microsoft/recurrence.js');

  const r = rruleToGraph(['RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH;COUNT=10'], '2026-08-18');
  assert.equal(r.pattern.type, 'weekly');
  assert.equal(r.pattern.interval, 2);
  assert.deepEqual(r.pattern.daysOfWeek, ['tuesday', 'thursday']);
  assert.equal(r.range.type, 'numbered');
  assert.equal(r.range.numberOfOccurrences, 10);
});

test('a weekly rule without BYDAY repeats on the start date\'s weekday', async () => {
  const { rruleToGraph } = await import('./microsoft/recurrence.js');

  // 2026-08-18 is a Tuesday; leaving daysOfWeek empty would be rejected by Graph.
  const r = rruleToGraph(['RRULE:FREQ=WEEKLY'], '2026-08-18');
  assert.deepEqual(r.pattern.daysOfWeek, ['tuesday']);
});

test('an ordinal monthly rule becomes a relative pattern', async () => {
  const { rruleToGraph } = await import('./microsoft/recurrence.js');

  const r = rruleToGraph(['RRULE:FREQ=MONTHLY;BYDAY=2TU'], '2026-08-11');
  assert.equal(r.pattern.type, 'relativeMonthly');
  assert.equal(r.pattern.index, 'second');
  assert.deepEqual(r.pattern.daysOfWeek, ['tuesday']);

  const last = rruleToGraph(['RRULE:FREQ=MONTHLY;BYDAY=-1FR'], '2026-08-28');
  assert.equal(last.pattern.index, 'last');
});

test('UNTIL becomes an end date', async () => {
  const { rruleToGraph } = await import('./microsoft/recurrence.js');

  const r = rruleToGraph(['RRULE:FREQ=DAILY;UNTIL=20260901T000000Z'], '2026-08-18');
  assert.equal(r.range.type, 'endDate');
  assert.equal(r.range.endDate, '2026-09-01');
});

test('a rule Outlook cannot express is refused by name', async () => {
  const { rruleToGraph } = await import('./microsoft/recurrence.js');

  assert.throws(
    () => rruleToGraph(['RRULE:FREQ=HOURLY'], '2026-08-18'),
    /FREQ=HOURLY/,
    'silently dropping the rule would create a single event where a series was asked for',
  );
  assert.throws(() => rruleToGraph(['RRULE:FREQ=DAILY', 'RRULE:FREQ=WEEKLY'], '2026-08-18'), /single/);
});

test('an Outlook pattern reads back as the RRULE that produced it', async () => {
  const { rruleToGraph, graphToRrule } = await import('./microsoft/recurrence.js');

  const original = 'RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH;COUNT=10';
  const back = graphToRrule(rruleToGraph([original], '2026-08-18'));
  assert.deepEqual(back, [original]);
});

/* ------------------------------------------------------------------ *
 * Microsoft: event mapping
 * ------------------------------------------------------------------ */

test('an Outlook event maps onto the same shape a Google one does', async () => {
  const { toEventSummary } = await import('./microsoft/calendar.js');

  const event = toEventSummary(
    {
      id: 'AAMk',
      subject: 'Sprint planning',
      start: { dateTime: '2026-08-18T09:00:00.0000000', timeZone: 'UTC' },
      end: { dateTime: '2026-08-18T10:00:00.0000000', timeZone: 'UTC' },
      isAllDay: false,
      isOrganizer: true,
      organizer: { emailAddress: { address: 'me@corp.com', name: 'Me' } },
      onlineMeeting: { joinUrl: 'https://teams.microsoft.com/l/x' },
      responseStatus: { response: 'organizer' },
      attendees: [
        {
          type: 'required',
          status: { response: 'tentativelyAccepted' },
          emailAddress: { address: 'anna@corp.com', name: 'Anna' },
        },
        {
          type: 'resource',
          status: { response: 'accepted' },
          emailAddress: { address: 'room-reef@corp.com', name: 'Reef (12)' },
        },
      ],
    },
    'me@corp.com',
  );

  assert.equal(event.start, '2026-08-18T09:00:00.000Z');
  assert.equal(event.hangoutLink, 'https://teams.microsoft.com/l/x');
  // Outlook's words translated into the ones every tool description promises.
  assert.equal(event.attendees[0]!.responseStatus, 'tentative');
  assert.equal(event.selfResponseStatus, 'accepted');
  assert.equal(event.rooms.length, 1, 'a room must stay distinguishable from a person');
  assert.equal(event.rooms[0]!.email, 'room-reef@corp.com');
  assert.equal(event.attendees[1]!.isResource, true);
});

test('an all-day event keeps its date whatever zone it is read in', async () => {
  const { toEventSummary } = await import('./microsoft/calendar.js');

  // Stockholm midnight on the 18th is 22:00 UTC on the 17th; taking the UTC
  // date directly would report the event a day early.
  const stockholm = toEventSummary(
    {
      id: '1',
      isAllDay: true,
      start: { dateTime: '2026-08-17T22:00:00.0000000', timeZone: 'UTC' },
      end: { dateTime: '2026-08-18T22:00:00.0000000', timeZone: 'UTC' },
    },
    'me@corp.com',
  );
  assert.equal(stockholm.allDay, true);
  assert.equal(stockholm.start, '2026-08-18');
  assert.equal(stockholm.end, '2026-08-19');

  // And the same holds for a zone behind UTC.
  const losAngeles = toEventSummary(
    {
      id: '2',
      isAllDay: true,
      start: { dateTime: '2026-08-18T07:00:00.0000000', timeZone: 'UTC' },
      end: { dateTime: '2026-08-19T07:00:00.0000000', timeZone: 'UTC' },
    },
    'me@corp.com',
  );
  assert.equal(losAngeles.start, '2026-08-18');
});

test('an occurrence reports the series it belongs to', async () => {
  const { toEventSummary } = await import('./microsoft/calendar.js');

  const occurrence = toEventSummary(
    { id: 'occ', type: 'occurrence', seriesMasterId: 'master' },
    'me@corp.com',
  );
  assert.equal(occurrence.isRecurringInstance, true);
  assert.equal(occurrence.recurringEventId, 'master');

  const single = toEventSummary({ id: 'one', type: 'singleInstance' }, 'me@corp.com');
  assert.equal(single.isRecurringInstance, false);
});

test('Outlook sensitivity is reported in the shared visibility vocabulary', async () => {
  const { toEventSummary } = await import('./microsoft/calendar.js');

  assert.equal(toEventSummary({ id: 'a', sensitivity: 'normal' }, 'me@corp.com').visibility, 'default');
  assert.equal(toEventSummary({ id: 'b', sensitivity: 'private' }, 'me@corp.com').visibility, 'private');
  // "personal" has no Google word; relabelling it would misreport, so it passes through.
  assert.equal(toEventSummary({ id: 'c', sensitivity: 'personal' }, 'me@corp.com').visibility, 'personal');
  assert.equal(toEventSummary({ id: 'd' }, 'me@corp.com').visibility, 'default');
});

test('a Microsoft consent URL is distinct from a Google one and cannot be replayed at it', async () => {
  process.env.MICROSOFT_CLIENT_ID = 'ms-client';
  process.env.MICROSOFT_CLIENT_SECRET = 'ms-secret';

  const { signToken, verifyToken } = await import('./crypto.js');

  // The two callbacks use different state kinds, so a token minted for one is
  // rejected by the other rather than exchanged against the wrong credentials.
  const googleState = signToken({ k: 'oauth_state', exp: Math.floor(Date.now() / 1000) + 60, uid: 'u' });
  assert.equal(verifyToken(googleState, 'ms_oauth_state'), null);
});

/* ------------------------------------------------------------------ *
 * Teams chat: which mailboxes can use it
 * ------------------------------------------------------------------ */

const googleAccount = (scopes: string) => ({
  id: 'g', user_id: 'u', email: 'erik@dibbla.com', provider: 'google' as const, provider_sub: null,
  display_name: null, refresh_token_enc: null, access_token_enc: null, access_token_expires: null,
  status: 'active' as const, last_error: null, last_ok_at: null, created_at: 0, updated_at: 0,
  scopes,
});

const ALL_GOOGLE_SCOPES =
  'https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/calendar ' +
  'https://www.googleapis.com/auth/drive';

test('chat against a Google mailbox is unsupported, and names Teams rather than Google Chat', async () => {
  const { requireCapability } = await import('./oauth/capabilities.js');
  const { ScopeMissingError, UnsupportedForProviderError } = await import('./oauth/errors.js');

  assert.throws(
    () => requireCapability(googleAccount(ALL_GOOGLE_SCOPES), 'chat'),
    (err: unknown) => {
      assert.ok(err instanceof UnsupportedForProviderError);
      // A ScopeMissingError would hand the user a renewal link, and no amount of
      // Google consent will ever put chat behind these tools.
      assert.ok(!(err instanceof ScopeMissingError));
      assert.match((err as Error).message, /Teams chat/);
      // The alternative names no single provider now that two offer chat.
      assert.match((err as Error).message, /supports chat instead/);
      return true;
    },
  );
});

test('a Microsoft mailbox connected before chat existed is told to extend, not that it is impossible', async () => {
  const { requireCapability } = await import('./oauth/capabilities.js');
  const { ScopeMissingError } = await import('./oauth/errors.js');

  // Mail and calendar only: the grant is alive but predates Chat.ReadWrite.
  const older = microsoftAccount(
    'https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Calendars.ReadWrite',
  );
  assert.throws(() => requireCapability(older, 'chat'), ScopeMissingError);

  const current = microsoftAccount(
    'https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Chat.ReadWrite',
  );
  assert.doesNotThrow(() => requireCapability(current, 'chat'));
});

test('each account reports only the capabilities it really has', async () => {
  const { capabilitiesOf } = await import('./oauth/capabilities.js');

  assert.deepEqual(capabilitiesOf(googleAccount(ALL_GOOGLE_SCOPES)), [
    'gmail',
    'calendar',
    'drive',
    'docs',
  ]);

  assert.deepEqual(
    capabilitiesOf(
      microsoftAccount(
        'https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Calendars.ReadWrite ' +
          'https://graph.microsoft.com/Chat.ReadWrite',
      ),
    ),
    ['gmail', 'calendar', 'chat'],
    'a Microsoft account connected before OneDrive must not claim drive',
  );

  assert.deepEqual(
    capabilitiesOf(
      microsoftAccount(
        'https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Files.ReadWrite.All',
      ),
    ),
    ['gmail', 'drive'],
    'OneDrive is drive; Google Docs and Sheets never apply to Microsoft',
  );

  // A personal account is files only, whatever else the grant happens to list.
  assert.deepEqual(
    capabilitiesOf({
      ...microsoftAccount('Files.ReadWrite.All Mail.ReadWrite User.Read'),
      provider: 'microsoft_personal' as const,
    }),
    ['drive'],
  );
});

test('a mixed set of mailboxes splits into the ones that can chat and the ones that cannot', async () => {
  const { splitByCapability } = await import('./service.js');

  const google = googleAccount(ALL_GOOGLE_SCOPES);
  const chatty = { ...microsoftAccount('https://graph.microsoft.com/Chat.ReadWrite'), email: 'a@corp.com' };
  const stale = { ...microsoftAccount('https://graph.microsoft.com/Mail.ReadWrite'), email: 'b@corp.com' };

  const { capable, skipped } = splitByCapability([google, chatty, stale], 'chat');

  assert.deepEqual(capable.map((a) => a.email), ['a@corp.com']);
  assert.equal(skipped.length, 2);

  // The two reasons must read differently: one is permanent, the other is a
  // click away, and an agent that conflates them gives the wrong advice.
  const forGoogle = skipped.find((s) => s.account === 'erik@dibbla.com')!;
  const forStale = skipped.find((s) => s.account === 'b@corp.com')!;
  assert.match(forGoogle.reason, /do not have this capability/);
  assert.match(forStale.reason, /needs its permission extending/);
  assert.match(forStale.reason, /reauth/);
});

/* ------------------------------------------------------------------ *
 * Teams chat: mapping, driven through a stubbed Graph
 * ------------------------------------------------------------------ */

/** A Graph that answers from fixtures, so the mapping can be tested offline. */
function stubGraph(routes: Record<string, unknown>) {
  const find = (path: string) => {
    const key = Object.keys(routes).find((k) => path.startsWith(k));
    if (key === undefined) throw new Error(`stub Graph has no fixture for ${path}`);
    return routes[key];
  };
  return {
    account: {} as never,
    get: async (path: string) => find(path),
    getAll: async (path: string) => (find(path) as { value: unknown[] }).value,
    post: async (path: string) => find(path),
    postNoContent: async () => undefined,
    patch: async (path: string) => find(path),
    del: async () => undefined,
    getBinary: async () => Buffer.alloc(0),
    putRange: async () => new Response(null, { status: 201 }),
  } as never;
}

const AAD = '#microsoft.graph.aadUserConversationMember';

test('a participant from another tenant is flagged external, one from ours is not', async () => {
  const { microsoftChatApi } = await import('./microsoft/chat.js');

  const api = microsoftChatApi(
    stubGraph({
      '/me/chats': {
        value: [
          {
            id: 'chat-external',
            chatType: 'group',
            topic: 'Leverans Q3',
            lastUpdatedDateTime: '2026-08-18T10:00:00Z',
            members: [
              { '@odata.type': AAD, displayName: 'Erik', email: 'erik@corp.com', tenantId: 'T1' },
              { '@odata.type': AAD, displayName: 'Kund', email: 'anna@kund.se', tenantId: 'T2' },
            ],
          },
          {
            id: 'chat-internal',
            chatType: 'oneOnOne',
            lastUpdatedDateTime: '2026-08-17T10:00:00Z',
            members: [
              { '@odata.type': AAD, displayName: 'Erik', email: 'erik@corp.com', tenantId: 'T1' },
              { '@odata.type': AAD, displayName: 'Jon', email: 'jon@corp.com', tenantId: 'T1' },
            ],
          },
        ],
      },
    }),
    'erik@corp.com',
  );

  const [external, internal] = await api.listChats(10);

  assert.equal(external!.id, 'chat-external', 'chats must come back most recent first');
  assert.equal(external!.isExternal, true);
  assert.deepEqual(external!.externalParticipants, ['Kund <anna@kund.se>']);

  assert.equal(internal!.isExternal, false);
  assert.deepEqual(internal!.externalParticipants, []);
  assert.equal(internal!.participants.find((p) => p.isSelf)?.email, 'erik@corp.com');
});

test('a participant whose tenant is unknown counts as external', async () => {
  const { microsoftChatApi } = await import('./microsoft/chat.js');

  const api = microsoftChatApi(
    stubGraph({
      '/me/chats': {
        value: [
          {
            id: 'c',
            chatType: 'meeting',
            members: [
              { '@odata.type': AAD, displayName: 'Erik', email: 'erik@corp.com', tenantId: 'T1' },
              // A federated contact with no tenant reported, and a bot.
              { '@odata.type': AAD, displayName: 'Okänd', email: 'x@elsewhere.com', tenantId: null },
              { '@odata.type': '#microsoft.graph.appConversationMember', displayName: 'Polly' },
            ],
          },
        ],
      },
    }),
    'erik@corp.com',
  );

  const [chat] = await api.listChats(10);
  assert.equal(chat!.isExternal, true);
  assert.deepEqual(chat!.externalParticipants, ['Okänd <x@elsewhere.com>', 'Polly']);
});

test('chat messages are converted to text and returned in reading order', async () => {
  const { microsoftChatApi } = await import('./microsoft/chat.js');

  const api = microsoftChatApi(
    stubGraph({
      '/chats/c/messages': {
        // Graph hands these back newest-first.
        value: [
          {
            id: 'm2',
            messageType: 'message',
            createdDateTime: '2026-08-18T10:05:00Z',
            from: { user: { displayName: 'Anna' } },
            body: { contentType: 'html', content: '<div>Ja, det <b>funkar</b>.</div>' },
            mentions: [{ mentionText: 'Erik' }],
          },
          {
            id: 'm1',
            messageType: 'message',
            createdDateTime: '2026-08-18T10:00:00Z',
            from: { user: { displayName: 'Erik' } },
            body: { contentType: 'html', content: '<div>Hinner du titta p&aring; det?</div>' },
            attachments: [
              { name: 'offert.pdf', contentType: 'application/pdf', contentUrl: 'https://sp/offert.pdf' },
            ],
          },
          {
            id: 'sys',
            messageType: 'systemEventMessage',
            createdDateTime: '2026-08-18T09:59:00Z',
            body: { contentType: 'html', content: '<systemEventMessage/>' },
          },
        ],
      },
    }),
    'erik@corp.com',
  );

  const messages = await api.listMessages('c', 10);

  assert.deepEqual(messages.map((m) => m.id), ['sys', 'm1', 'm2']);
  assert.equal(messages[1]!.bodyText, 'Hinner du titta på det?');
  assert.equal(messages[1]!.bodyIsHtmlFallback, true);
  assert.equal(messages[2]!.bodyText, 'Ja, det funkar.');
  assert.deepEqual(messages[2]!.mentions, ['Erik']);
  // The file is a link, not something the server can fetch.
  assert.equal(messages[1]!.attachments[0]!.url, 'https://sp/offert.pdf');
  assert.equal(messages[0]!.isSystemEvent, true, 'a system event must be distinguishable from speech');
});

test('an empty chat message is refused rather than posted', async () => {
  const { microsoftChatApi } = await import('./microsoft/chat.js');

  const api = microsoftChatApi(stubGraph({}), 'erik@corp.com');
  await assert.rejects(() => api.sendMessage('c', { body: '   ' }), /empty chat message/);
});

test('a Teams chat refuses file uploads instead of dropping them', async () => {
  const { microsoftChatApi } = await import('./microsoft/chat.js');

  const api = microsoftChatApi(stubGraph({}), 'erik@corp.com');
  await assert.rejects(
    () =>
      api.sendMessage('c', {
        body: 'här är filen',
        attachments: [{ filename: 'a.png', mimeType: 'image/png', content: Buffer.from('x') }],
      }),
    /OneDrive/,
  );
});

test('a Slack file send goes through the external upload flow as one message', async () => {
  const { slackChatApi } = await import('./slack/chat.js');

  const posted: Array<{ method: string; params: Record<string, unknown> }> = [];
  let bytesUploaded: number | null = null;

  const web = {
    account: {} as never,
    async get(method: string, params?: Record<string, string | number | boolean>) {
      assert.equal(method, 'files.getUploadURLExternal');
      assert.equal(params?.filename, 'kvitto.png');
      return { ok: true, upload_url: 'https://files.example/up/1', file_id: 'F123' } as never;
    },
    async getAll() {
      throw new Error('not expected in this test');
    },
    async post(method: string, params: Record<string, unknown>) {
      posted.push({ method, params });
      return {
        ok: true,
        files: [{ id: 'F123', shares: { public: { C1: [{ ts: '1760000000.000100' }] } } }],
      } as never;
    },
  };

  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: { body?: Uint8Array }) => {
    assert.equal(url, 'https://files.example/up/1');
    bytesUploaded = init?.body?.length ?? null;
    return new Response('OK', { status: 200 });
  }) as typeof fetch;

  try {
    const api = slackChatApi(web, 'erik@corp.com');
    // An empty body is fine when a file carries the message.
    const sent = await api.sendMessage('C1', {
      body: '',
      attachments: [{ filename: 'kvitto.png', mimeType: 'image/png', content: Buffer.from('png-bytes') }],
    });

    assert.equal(bytesUploaded, 9, 'the raw bytes must be POSTed to the presigned URL');
    assert.equal(posted.length, 1);
    assert.equal(posted[0]!.method, 'files.completeUploadExternal');
    assert.equal(posted[0]!.params.channel_id, 'C1');
    assert.equal(
      'initial_comment' in posted[0]!.params,
      false,
      'an empty body must not become an empty comment',
    );
    assert.deepEqual(posted[0]!.params.files, [{ id: 'F123', title: 'kvitto.png' }]);
    assert.equal(sent.id, '1760000000.000100');

    // With no file there is still nothing to send.
    await assert.rejects(() => api.sendMessage('C1', { body: '  ' }), /empty chat message/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('HTML entities decode, including the ones Swedish mail is full of', async () => {
  const { htmlToText } = await import('./html.js');

  assert.equal(htmlToText('<p>Hinner du titta p&aring; det?</p>'), 'Hinner du titta på det?');
  assert.equal(htmlToText('<div>&#229;&#228;&#246; &#xE5;</div>'), 'åäö å');
  assert.equal(htmlToText('<p>caf&eacute; &mdash; 5&nbsp;kr</p>'), 'café — 5 kr');

  // Decoding in one pass: a literal, escaped entity must survive as written
  // rather than being decoded a second time into a character nobody sent.
  assert.equal(htmlToText('<p>&amp;#229;</p>'), '&#229;');
  assert.equal(htmlToText('<p>&amp;lt;</p>'), '&lt;');

  // An unknown name is more likely to be text than a missed entity.
  assert.equal(htmlToText('<p>R&D;Q</p>'), 'R&D;Q');
});

/* ------------------------------------------------------------------ *
 * Microsoft: folder resolution
 *
 * Regression cover for a bug that took every mail call down: `wellKnownName`
 * exists on mailFolder in the Graph beta endpoint but not in v1.0, and naming
 * an unknown property in $select fails the whole request rather than returning
 * null for it.
 * ------------------------------------------------------------------ */

/**
 * A stub Graph that refuses beta-only properties exactly as v1.0 does, so a
 * request naming one fails the test instead of only failing in production.
 */
function v1OnlyGraph(routes: Record<string, unknown>) {
  const BETA_ONLY = ['wellKnownName', 'isHidden'];

  const answer = (path: string) => {
    for (const property of BETA_ONLY) {
      if (path.includes(property)) {
        throw new Error(
          `Parsing OData Select and Expand failed: Could not find a property named ` +
            `'${property}' on type 'microsoft.graph.mailFolder'`,
        );
      }
    }
    const key = Object.keys(routes).find((k) => path.startsWith(k));
    if (key === undefined) throw new Error(`stub Graph has no fixture for ${path}`);
    return routes[key];
  };

  return {
    account: {} as never,
    get: async (path: string) => answer(path),
    getAll: async (path: string) => (answer(path) as { value: unknown[] }).value,
    post: async (path: string) => answer(path),
    postNoContent: async () => undefined,
    patch: async (path: string) => answer(path),
    del: async () => undefined,
    getBinary: async () => Buffer.alloc(0),
    putRange: async () => new Response(null, { status: 201 }),
  } as never;
}

/** The six well-known folders, as a $batch response with Archive missing. */
const BATCH_FOLDERS = {
  responses: [
    { id: '0', status: 200, body: { id: 'f-inbox' } },
    { id: '1', status: 200, body: { id: 'f-sent' } },
    { id: '2', status: 200, body: { id: 'f-drafts' } },
    { id: '3', status: 200, body: { id: 'f-deleted' } },
    { id: '4', status: 200, body: { id: 'f-junk' } },
    // No Archive folder in this mailbox.
    { id: '5', status: 404, body: {} },
  ],
};

test('listing labels never asks Graph v1.0 for a beta-only property', async () => {
  const { microsoftMailApi } = await import('./microsoft/mail.js');

  const api = microsoftMailApi(
    v1OnlyGraph({
      '/$batch': BATCH_FOLDERS,
      '/me/mailFolders/f-projekt/childFolders': {
        value: [{ id: 'f-2026', displayName: '2026', childFolderCount: 0 }],
      },
      '/me/mailFolders': {
        value: [
          { id: 'f-inbox', displayName: 'Inbox', childFolderCount: 0 },
          { id: 'f-projekt', displayName: 'Projekt', childFolderCount: 1 },
        ],
      },
      '/me/outlook/masterCategories': { value: [{ displayName: 'Kunder' }] },
    }),
    'erik@corp.com',
  );

  const labels = await api.listLabels();
  const byId = new Map(labels.map((l) => [l.id, l]));

  // The Gmail vocabulary is offered whether or not the folder exists, so a
  // caller can always say "archive this" and get a clear answer if it cannot.
  assert.equal(byId.get('INBOX')?.type, 'system');
  assert.equal(byId.get('ARCHIVE')?.type, 'system');

  // A nested folder must be reachable, or it cannot be used as a move target.
  assert.equal(byId.get('f-2026')?.name, '2026');
  assert.equal(byId.get('Kunder')?.type, 'user');

  // Inbox is already listed as INBOX; offering its raw id too would give a
  // caller two ways to name one folder.
  assert.equal(byId.has('f-inbox'), false);
});

test('a KQL search sifts out Junk and Deleted Items itself', async () => {
  const { microsoftMailApi } = await import('./microsoft/mail.js');

  // $search cannot be combined with $filter, so this is the one path that still
  // has to exclude folders after fetching. It over-fetches to compensate.
  const messages = {
    value: [
      { id: 'm1', subject: 'Riktigt', parentFolderId: 'f-inbox', receivedDateTime: '2026-08-18T10:00:00Z', isRead: true },
      { id: 'm2', subject: 'Skräp', parentFolderId: 'f-junk', receivedDateTime: '2026-08-18T11:00:00Z', isRead: true },
      { id: 'm3', subject: 'Raderat', parentFolderId: 'f-deleted', receivedDateTime: '2026-08-18T12:00:00Z', isRead: true },
    ],
  };

  const api = microsoftMailApi(
    v1OnlyGraph({ '/$batch': BATCH_FOLDERS, '/me/messages': messages }),
    'erik@corp.com',
  );

  const clean = await api.searchMessages('faktura', 10, false);
  assert.deepEqual(clean.map((m) => m.subject), ['Riktigt']);

  const everything = await api.searchMessages('faktura', 10, true);
  assert.deepEqual(
    everything.map((m) => m.subject),
    ['Raderat', 'Skräp', 'Riktigt'],
    'includeSpamTrash must keep them, newest first',
  );
});

test('a message carries the Gmail-style labels for where it is and how it is marked', async () => {
  const { microsoftMailApi } = await import('./microsoft/mail.js');

  const api = microsoftMailApi(
    v1OnlyGraph({
      '/$batch': BATCH_FOLDERS,
      '/me/messages': {
        value: [
          {
            id: 'm1',
            subject: 'Hej',
            parentFolderId: 'f-inbox',
            receivedDateTime: '2026-08-18T10:00:00Z',
            isRead: false,
            flag: { flagStatus: 'flagged' },
            categories: ['Kunder'],
          },
        ],
      },
    }),
    'erik@corp.com',
  );

  const [message] = await api.searchMessages('', 10, false);
  assert.deepEqual(message!.labelIds, ['INBOX', 'UNREAD', 'STARRED', 'Kunder']);
  assert.equal(message!.isUnread, true);
});

test('a filtered search always leads with the property it sorts by', async () => {
  const { translateQuery } = await import('./microsoft/query.js');

  // Exchange rejects $orderby=receivedDateTime unless the filter starts with
  // receivedDateTime — verified against a live mailbox, where "is:starred" and
  // "is:unread has:attachment" both failed with "The restriction or sort order
  // is too complex for this operation" until the prefix was added.
  for (const query of ['is:unread has:attachment', 'is:starred', 'has:attachment', 'newer_than:7d']) {
    const t = translateQuery(query);
    assert.equal(t.mode, 'filter', `${query} should not need full-text search`);
    assert.ok(
      t.odataFilter!.startsWith('receivedDateTime ge '),
      `${query} produced a filter Exchange would refuse to sort: ${t.odataFilter}`,
    );
  }

  // An empty query filters on nothing at all, and $orderby alone is accepted;
  // adding a prefix there would be a pointless clause on every listing.
  assert.equal(translateQuery('').odataFilter, null);
});

test('an over-wide calendar range is refused with the limit named', async () => {
  const { microsoftCalendarApi } = await import('./microsoft/calendar.js');

  const api = microsoftCalendarApi(stubGraph({ '/me/calendar/calendarView': { value: [] } }), 'me@corp.com');

  // Graph's own words are "The range between the start and end dates is greater
  // than the allowed range", which reads like a quota rather than an input to fix.
  await assert.rejects(
    () =>
      api.listEvents({
        calendarId: 'primary',
        timeMin: '2020-01-01T00:00:00Z',
        timeMax: '2030-01-01T00:00:00Z',
        maxResults: 10,
      }),
    /1825 days .*five years.*Narrow the range/s,
  );

  // Just inside the limit still goes through to Graph.
  await assert.doesNotReject(() =>
    api.listEvents({
      calendarId: 'primary',
      timeMin: '2026-01-01T00:00:00Z',
      timeMax: '2030-12-01T00:00:00Z',
      maxResults: 10,
    }),
  );
});

test('Microsoft changeAttendees flips a guest to optional with their RSVP intact', async () => {
  const { microsoftCalendarApi } = await import('./microsoft/calendar.js');

  const existing = [
    {
      emailAddress: { address: 'anna@corp.com', name: 'Anna' },
      type: 'required',
      status: { response: 'accepted' },
    },
    { emailAddress: { address: 'bo@corp.com' }, type: 'required' },
  ];
  let sent: Array<Record<string, unknown>> = [];
  const api = microsoftCalendarApi({
    get: async () => ({ id: 'e1', attendees: existing }),
    patch: async (_path: string, body: { attendees: Array<Record<string, unknown>> }) => {
      sent = body.attendees;
      return { id: 'e1', attendees: body.attendees };
    },
  } as never, 'me@corp.com');

  const result = await api.changeAttendees(
    'primary', 'e1',
    { addOptional: ['Anna@Corp.com', 'cecilia@corp.com'] },
    'all',
  );

  const anna = sent.find((a) => (a.emailAddress as { address: string }).address === 'anna@corp.com')!;
  assert.equal(anna.type, 'optional', 'an existing required guest is flipped');
  assert.deepEqual(anna.status, { response: 'accepted' }, 'and their RSVP survives the flip');
  const cecilia = sent.find((a) => (a.emailAddress as { address: string }).address === 'cecilia@corp.com')!;
  assert.deepEqual(cecilia, { emailAddress: { address: 'cecilia@corp.com' }, type: 'optional' });
  assert.equal(
    (sent.find((a) => (a.emailAddress as { address: string }).address === 'bo@corp.com'))!.type,
    'required',
    'nobody else is touched',
  );

  assert.deepEqual(result.madeOptional, ['anna@corp.com']);
  assert.deepEqual(result.added, ['cecilia@corp.com']);
  assert.deepEqual(result.removed, []);

  const readBack = result.event.attendees.find((a) => a.email === 'anna@corp.com')!;
  assert.equal(readBack.optional, true, 'the read mapping agrees with what was written');
});

test('a write response in a named zone is converted, not stamped with Z', async () => {
  const { toEventSummary } = await import('./microsoft/calendar.js');

  // Reads ask for UTC and get it. A create or patch response comes back in the
  // zone it was submitted in, ignoring the Prefer header — verified live, where
  // a 09:00 Stockholm meeting was reported as 09:00Z, two hours out.
  const written = toEventSummary(
    {
      id: 'e',
      start: { dateTime: '2026-08-19T09:00:00.0000000', timeZone: 'Europe/Stockholm' },
      end: { dateTime: '2026-08-19T09:15:00.0000000', timeZone: 'Europe/Stockholm' },
    },
    'me@corp.com',
  );
  assert.equal(written.start, '2026-08-19T07:00:00.000Z');
  assert.equal(written.end, '2026-08-19T07:15:00.000Z');

  // Winter, when Stockholm is one hour ahead rather than two.
  const winter = toEventSummary(
    { id: 'e', start: { dateTime: '2026-01-15T09:00:00.0000000', timeZone: 'Europe/Stockholm' } },
    'me@corp.com',
  );
  assert.equal(winter.start, '2026-01-15T08:00:00.000Z');

  // The Windows names some tenants still report.
  const windows = toEventSummary(
    { id: 'e', start: { dateTime: '2026-08-19T09:00:00.0000000', timeZone: 'W. Europe Standard Time' } },
    'me@corp.com',
  );
  assert.equal(windows.start, '2026-08-19T07:00:00.000Z');

  // Already UTC, and the ordinary read path, must be untouched.
  const read = toEventSummary(
    { id: 'e', start: { dateTime: '2026-08-19T07:00:00.0000000', timeZone: 'UTC' } },
    'me@corp.com',
  );
  assert.equal(read.start, '2026-08-19T07:00:00.000Z');

  // An unrecognised zone cannot be converted; falling back to the wall clock is
  // no worse than before and never throws.
  const unknown = toEventSummary(
    { id: 'e', start: { dateTime: '2026-08-19T09:00:00.0000000', timeZone: 'Mars/Olympus' } },
    'me@corp.com',
  );
  assert.equal(unknown.start, '2026-08-19T09:00:00.000Z');
});

/* ------------------------------------------------------------------ *
 * Teams chat: starting one
 * ------------------------------------------------------------------ */

test('starting a chat adds you and refuses the shapes Teams rejects', async () => {
  const { microsoftChatApi } = await import('./microsoft/chat.js');

  const posted: unknown[] = [];
  const graph = {
    account: {} as never,
    get: async () => ({
      id: 'new-chat',
      chatType: 'oneOnOne',
      members: [
        { '@odata.type': AAD, displayName: 'Erik', email: 'erik@corp.com', tenantId: 'T1' },
        { '@odata.type': AAD, displayName: 'Jon', email: 'jon@corp.com', tenantId: 'T1' },
      ],
    }),
    getAll: async () => [],
    post: async (_path: string, body: unknown) => {
      posted.push(body);
      return { id: 'new-chat' };
    },
    postNoContent: async () => undefined,
    patch: async () => ({}),
    del: async () => undefined,
    getBinary: async () => Buffer.alloc(0),
    putRange: async () => new Response(null, { status: 201 }),
  } as never;

  const api = microsoftChatApi(graph, 'erik@corp.com');

  const { chat } = await api.createChat(['jon@corp.com']);
  assert.equal(chat.id, 'new-chat');

  const body = posted[0] as { chatType: string; members: Array<Record<string, string>> };
  assert.equal(body.chatType, 'oneOnOne');
  // A chat the account is not a member of is one it could never read again.
  assert.equal(body.members.length, 2);
  assert.ok(body.members.some((m) => m['user@odata.bind']?.includes('erik@corp.com')));

  // Listing yourself must not add you twice, which Graph rejects outright.
  posted.length = 0;
  await api.createChat(['jon@corp.com', 'ERIK@corp.com', 'jon@corp.com']);
  assert.equal((posted[0] as { members: unknown[] }).members.length, 2);

  await assert.rejects(() => api.createChat([]), /at least one other person/);
  await assert.rejects(() => api.createChat(['a@x.com'], 'Projekt'), /cannot be given a topic/);
});

test('several participants make a named group chat', async () => {
  const { microsoftChatApi } = await import('./microsoft/chat.js');

  const posted: unknown[] = [];
  const graph = {
    account: {} as never,
    get: async () => ({ id: 'g', chatType: 'group', topic: 'Projekt', members: [] }),
    getAll: async () => [],
    post: async (_path: string, body: unknown) => {
      posted.push(body);
      return { id: 'g' };
    },
    postNoContent: async () => undefined,
    patch: async () => ({}),
    del: async () => undefined,
    getBinary: async () => Buffer.alloc(0),
    putRange: async () => new Response(null, { status: 201 }),
  } as never;

  const api = microsoftChatApi(graph, 'erik@corp.com');
  const { chat, alreadyExisted } = await api.createChat(['a@x.com', 'b@x.com'], 'Projekt');

  const body = posted[0] as { chatType: string; topic: string; members: unknown[] };
  assert.equal(body.chatType, 'group');
  assert.equal(body.topic, 'Projekt');
  assert.equal(body.members.length, 3);
  assert.equal(chat.topic, 'Projekt');
  // Group chats are never deduplicated by Teams, so this can only ever be false.
  assert.equal(alreadyExisted, false);
});

test('Chat.Create is requested, and chat still only needs Chat.ReadWrite to be usable', async () => {
  const { GRAPH_SCOPES, GRAPH_SCOPE_FOR } = await import('./config.js');
  const { hasCapability } = await import('./oauth/capabilities.js');

  assert.ok((GRAPH_SCOPES as readonly string[]).includes('Chat.Create'));

  // Chat.ReadWrite authorises POST /chats on its own, so an account connected
  // before Chat.Create was requested must not be told it has lost the chat
  // capability.
  assert.equal(GRAPH_SCOPE_FOR.chat, 'Chat.ReadWrite');
  assert.equal(
    hasCapability(microsoftAccount('https://graph.microsoft.com/Chat.ReadWrite'), 'chat'),
    true,
  );
});

test('excluded folders are filtered by the server, not out of the results', async () => {
  const { excludeFolders, translateQuery } = await import('./microsoft/query.js');

  // Dropping them after $top=N lets deleted mail eat the result slots: verified
  // live, where a one-result search returned nothing because the newest message
  // in the mailbox happened to sit in the bin.
  const empty = excludeFolders(translateQuery('').odataFilter, ['f-junk', 'f-trash']);
  assert.equal(
    empty,
    "receivedDateTime ge 1970-01-01T00:00:00Z and parentFolderId ne 'f-junk' " +
      "and parentFolderId ne 'f-trash'",
  );

  // The sort property has to stay at the front whatever else is added.
  const withTerms = excludeFolders(translateQuery('is:unread').odataFilter, ['f-junk']);
  assert.ok(withTerms!.startsWith('receivedDateTime ge '));
  assert.match(withTerms!, /parentFolderId ne 'f-junk'/);
  assert.match(withTerms!, /isRead eq false/);
  // The prefix must appear once, not once per layer that added it.
  assert.equal(withTerms!.split('receivedDateTime ge ').length - 1, 1);

  // Nothing to exclude leaves the filter exactly as translated.
  assert.equal(excludeFolders(null, []), null);
  assert.equal(excludeFolders("isRead eq false", []), 'isRead eq false');

  // A quote in a folder id cannot break out of the literal.
  assert.match(excludeFolders(null, ["a'b"])!, /parentFolderId ne 'a''b'/);
});

test('a search returns real hits even when the newest mail is in the bin', async () => {
  const { microsoftMailApi } = await import('./microsoft/mail.js');

  // The stub answers whatever the server was asked for, so a request that
  // failed to exclude the bin server-side would show up as a binned message.
  const requested: string[] = [];
  const graph = {
    account: {} as never,
    get: async (path: string) => {
      if (path.startsWith('/$batch')) return BATCH_FOLDERS;
      return { value: [] };
    },
    getAll: async (path: string) => {
      requested.push(path);
      return [{ id: 'm1', subject: 'Kvar i inkorgen', parentFolderId: 'f-inbox', receivedDateTime: '2026-08-18T09:00:00Z' }];
    },
    post: async (path: string) => (path === '/$batch' ? BATCH_FOLDERS : {}),
    postNoContent: async () => undefined,
    patch: async () => ({}),
    del: async () => undefined,
    getBinary: async () => Buffer.alloc(0),
    putRange: async () => new Response(null, { status: 201 }),
  } as never;

  const api = microsoftMailApi(graph, 'erik@corp.com');
  const hits = await api.searchMessages('', 1, false);

  assert.equal(hits.length, 1, 'one result asked for, one real result returned');
  assert.match(decodeURIComponent(requested[0]!), /parentFolderId ne 'f-junk'/);
  assert.match(decodeURIComponent(requested[0]!), /parentFolderId ne 'f-deleted'/);

  // includeSpamTrash means no exclusion clause at all.
  requested.length = 0;
  await api.searchMessages('', 1, true);
  assert.doesNotMatch(decodeURIComponent(requested[0]!), /parentFolderId ne/);
});

/* ------------------------------------------------------------------ *
 * Slack: capabilities and scope set
 * ------------------------------------------------------------------ */

const slackAccount = (scopes: string) => ({
  id: 's', user_id: 'u', email: 'erik@corp.com', provider: 'slack' as const,
  provider_sub: 'T0/U1', display_name: null, refresh_token_enc: 'enc',
  access_token_enc: null, access_token_expires: null, status: 'active' as const,
  last_error: null, last_ok_at: null, created_at: 0, updated_at: 0, scopes,
});

const ALL_SLACK_SCOPES = [
  'channels:read', 'groups:read', 'im:read', 'mpim:read',
  'channels:history', 'groups:history', 'im:history', 'mpim:history',
  'chat:write', 'im:write', 'mpim:write', 'users:read', 'users:read.email',
].join(' ');

test('a Slack account is chat-only, and mail against it is unsupported rather than unpermitted', async () => {
  const { requireCapability, capabilitiesOf, scopeFor } = await import('./oauth/capabilities.js');
  const { capabilityLabel } = await import('./providers.js');
  const { ScopeMissingError, UnsupportedForProviderError } = await import('./oauth/errors.js');

  assert.equal(scopeFor('slack', 'gmail'), null);
  assert.equal(scopeFor('slack', 'calendar'), null);
  assert.equal(scopeFor('slack', 'drive'), null);
  assert.equal(capabilityLabel('slack', 'chat'), 'Slack');

  assert.throws(
    () => requireCapability(slackAccount(ALL_SLACK_SCOPES), 'gmail'),
    (err: unknown) => {
      assert.ok(err instanceof UnsupportedForProviderError);
      assert.ok(!(err instanceof ScopeMissingError));
      return true;
    },
  );

  assert.doesNotThrow(() => requireCapability(slackAccount(ALL_SLACK_SCOPES), 'chat'));
  assert.deepEqual(capabilitiesOf(slackAccount(ALL_SLACK_SCOPES)), ['chat']);
});

test('Slack scopes parse from a comma or a space separator', async () => {
  const { hasCapability } = await import('./oauth/capabilities.js');

  // oauth.v2.access returns authed_user.scope comma-separated; the docs are not
  // explicit, so both separators have to work.
  assert.equal(hasCapability(slackAccount('channels:read,chat:write'), 'chat'), true);
  assert.equal(hasCapability(slackAccount('channels:read,im:read'), 'chat'), false);
});

test('every capability Slack supports is in the requested scope set', async () => {
  const { SLACK_SCOPES, SLACK_SCOPE_FOR } = await import('./config.js');

  for (const [capability, scope] of Object.entries(SLACK_SCOPE_FOR)) {
    if (scope === null) continue;
    assert.ok(
      (SLACK_SCOPES as readonly string[]).includes(scope),
      `consent must request ${scope}, or no account can ever grant ${capability}`,
    );
  }

  // The reads are per conversation type — all four must be requested or that
  // kind of conversation silently vanishes from list_chats.
  for (const scope of ['channels:history', 'groups:history', 'im:history', 'mpim:history']) {
    assert.ok((SLACK_SCOPES as readonly string[]).includes(scope), `${scope} must be requested`);
  }
  assert.ok((SLACK_SCOPES as readonly string[]).includes('users:read.email'));
});

test('the Slack endpoints are the real ones, dot-separated method included', async () => {
  const { SLACK_TOKEN_ENDPOINT, SLACK_API_BASE_URL } = await import('./config.js');

  // Written after a slash in the method name produced a bare 404 from Slack
  // on the very first real connect: the failure looked like a gateway error.
  assert.equal(SLACK_TOKEN_ENDPOINT, 'https://slack.com/api/oauth.v2.access');
  assert.equal(SLACK_API_BASE_URL, 'https://slack.com/api');
});

test('a Slack account connected without chat:write is skipped with extend-permission wording', async () => {
  const { splitByCapability } = await import('./service.js');

  const stale = slackAccount('channels:read im:read');
  const { capable, skipped } = splitByCapability([stale], 'chat');

  assert.equal(capable.length, 0);
  assert.equal(skipped.length, 1);
  assert.match(skipped[0]!.reason, /needs its permission extending/);
});

test('the accounts table keys an address per provider', async () => {
  const schema = await readFile('src/db/schema.sql', 'utf8');
  assert.match(schema, /UNIQUE\(user_id, provider, email\)/);
});

test('sign-in resolution prefers the Google row when a Slack account shares its email', async () => {
  const { users, accounts } = await import('./db/repo.js');

  const email = `sign-in-${process.pid}@test.example`;
  const owner = users.create(email, null, false);
  try {
    accounts.upsert({
      userId: owner.id, email, provider: 'slack', providerSub: 'T0/U1',
      displayName: null, refreshTokenEnc: 'enc', accessTokenEnc: null,
      accessTokenExpires: null, scopes: ALL_SLACK_SCOPES,
    });
    const other = users.create(`mailbox-${process.pid}@test.example`, null, false);
    try {
      accounts.upsert({
        userId: other.id, email, provider: 'google', providerSub: 'g-sub',
        displayName: null, refreshTokenEnc: 'enc', accessTokenEnc: null,
        accessTokenExpires: null, scopes: 'gmail',
      });

      // Sign-in is Google-only, so a Google sign-in must land on the Google row.
      assert.equal(accounts.byEmailAnyUser(email)!.provider, 'google');

      // And the same address can exist under both providers for one user.
      accounts.upsert({
        userId: owner.id, email, provider: 'google', providerSub: 'g-sub',
        displayName: null, refreshTokenEnc: 'enc', accessTokenEnc: null,
        accessTokenExpires: null, scopes: 'gmail',
      });
      assert.equal(accounts.forUser(owner.id).length, 2);

      // A chat tool naming the shared address must get the Slack row, not the
      // mailbox that happens to share it — found live, where an agent naming
      // the account explicitly was answered NOT AVAILABLE.
      const { resolveAccount } = await import('./service.js');
      assert.equal(resolveAccount(owner, email, { capability: 'chat' }).provider, 'slack');

      // Without a hint, the first row carrying the address wins — insertion
      // order, not intent. That ambiguity is exactly what the hint resolves.
      assert.ok(['google', 'slack'].includes(resolveAccount(owner, email).provider));
    } finally {
      users.delete(other.id);
    }
  } finally {
    users.delete(owner.id);
  }
});

/* ------------------------------------------------------------------ *
 * Slack: mapping, driven through a stubbed Slack web client
 * ------------------------------------------------------------------ */

/**
 * A SlackWeb that answers from fixtures, so the mapping can be tested offline.
 * A route value may be a function of the request params, for methods whose
 * answer depends on the channel or user asked about.
 */
function stubSlackWeb(routes: Record<string, unknown>, calls?: Array<{ method: string; params: unknown }>) {
  const find = (method: string, params?: unknown) => {
    const route = routes[method];
    if (route === undefined) throw new Error(`stub Slack has no fixture for ${method}`);
    return typeof route === 'function' ? (route as (p: unknown) => unknown)(params) : route;
  };
  const record = (method: string, params?: unknown) => calls?.push({ method, params });
  return {
    account: {} as never,
    get: async (method: string, params?: unknown) => {
      record(method, params);
      return find(method, params);
    },
    getAll: async (method: string, params: unknown, _limit: number, listKey: string) => {
      record(method, params);
      const page = find(method, params) as Record<string, unknown[] | undefined>;
      return page[listKey] ?? [];
    },
    post: async (method: string, params: unknown) => {
      record(method, params);
      return find(method, params);
    },
  } as never;
}

const SLACK_TS = (seconds: number) => String(seconds);

test('channels map to unnamed-participant chats, ims resolve their counterpart, Slack Connect flags external', async () => {
  const { slackChatApi } = await import('./slack/chat.js');

  const api = slackChatApi(
    stubSlackWeb({
      'conversations.list': {
        channels: [
          { id: 'C1', name: 'projekt', is_channel: true, updated: 1755000000 },
          { id: 'C9', name: 'shared', is_channel: true, is_ext_shared: true, updated: 1754900000 },
          { id: 'D1', is_im: true, user: 'U2', created: 1755001000 },
        ],
      },
      // The probe fetches one message per conversation to sort by true recency.
      'conversations.history': (p: { channel: string }) => {
        const latest: Record<string, { ts: string; text: string }> = {
          C1: { ts: SLACK_TS(1755000200), text: 'hej\nigen' },
          C9: { ts: SLACK_TS(1754900100), text: 'shared update' },
          D1: { ts: SLACK_TS(1755001100), text: 'din tur' },
        };
        return { messages: [latest[p.channel]] };
      },
      'users.info': (p: { user: string }) =>
        p.user === 'U2'
          ? { ok: true, user: { id: 'U2', real_name: 'Anna', profile: { email: 'anna@corp.com' } } }
          : { ok: false, error: 'users_not_found' },
    }),
    'erik@corp.com',
  );

  const chats = await api.listChats(10);

  assert.deepEqual(chats.map((c) => c.id), ['D1', 'C1', 'C9'], 'sorted by most recent activity');

  const [im, channel, shared] = chats;
  assert.equal(im!.chatType, 'oneOnOne');
  assert.equal(im!.topic, null);
  assert.equal(im!.participants[0]!.displayName, 'Anna');
  assert.equal(im!.participants[0]!.email, 'anna@corp.com');
  assert.equal(im!.isExternal, false);

  assert.equal(channel!.chatType, 'channel');
  assert.equal(channel!.topic, 'projekt');
  assert.deepEqual(channel!.participants, [], 'a channel is identified by name, not members');
  assert.equal(channel!.lastMessagePreview, 'hej');

  assert.equal(shared!.isExternal, true, 'a Slack Connect conversation is flagged');
});

test('messages come back oldest first, with thread replies flattened in after their parent', async () => {
  const { slackChatApi } = await import('./slack/chat.js');

  const parent = { ts: '200.0001', thread_ts: '200.0001', reply_count: 2, text: 'fråga' };
  const api = slackChatApi(
    stubSlackWeb({
      // Slack returns newest-first.
      'conversations.history': {
        messages: [{ ts: '300.0001', text: 'svar i kanalen' }, parent, { ts: '100.0001', text: 'först' }],
      },
      'conversations.replies': {
        messages: [parent, { ts: '201.0001', thread_ts: '200.0001', text: 'svar ett' }, { ts: '202.0001', thread_ts: '200.0001', text: 'svar två' }],
      },
    }),
    'erik@corp.com',
  );

  const messages = await api.listMessages('C1', 30);

  assert.deepEqual(
    messages.map((m) => m.bodyText),
    ['först', 'fråga', 'svar ett', 'svar två', 'svar i kanalen'],
  );

  const [, parentSummary, replyOne] = messages;
  assert.equal(parentSummary!.replyCount, 2);
  assert.equal(parentSummary!.threadTruncated, undefined);
  assert.equal(replyOne!.inThreadOf, '200.0001');
  assert.equal(replyOne!.replyCount, undefined);
});

test('a thread with more replies than the fetch cap says so on the parent', async () => {
  const { slackChatApi } = await import('./slack/chat.js');
  const { REPLY_CAP } = { REPLY_CAP: 20 } as const;

  const parent = { ts: '200.0001', thread_ts: '200.0001', reply_count: 50, text: 'fråga' };
  const capped = Array.from({ length: REPLY_CAP }, (_, i) => ({
    ts: `${201 + i}.0001`,
    thread_ts: '200.0001',
    text: `svar ${i}`,
  }));
  const api = slackChatApi(
    stubSlackWeb({
      'conversations.history': { messages: [parent] },
      'conversations.replies': { messages: [parent, ...capped] },
    }),
    'erik@corp.com',
  );

  const messages = await api.listMessages('C1', 10);

  assert.equal(messages.length, REPLY_CAP + 1);
  assert.equal(messages[0]!.replyCount, 50);
  assert.equal(messages[0]!.threadTruncated, true, '47 replies exist that were not fetched');
});

test('subtypes are flagged as system events, file shares are not and carry a permalink', async () => {
  const { slackChatApi } = await import('./slack/chat.js');

  const api = slackChatApi(
    stubSlackWeb({
      'conversations.history': {
        messages: [
          { ts: '3.0001', subtype: 'channel_join', text: '<@U1> joined', user: 'U2' },
          { ts: '2.0001', text: 'dokument', user: 'U2', files: [{ name: 'report.pdf', mimetype: 'application/pdf', permalink: 'https://slack.com/files/p1' }] },
          { ts: '1.0001', bot_id: 'B1', username: 'Hubot', text: 'jag är en bot' },
        ],
      },
      'users.info': { ok: true, user: { id: 'U2', real_name: 'Anna', profile: {} } },
    }),
    'erik@corp.com',
  );

  // Newest-first from Slack, presented oldest-first.
  const [bot, share, join] = await api.listMessages('C1', 10);

  assert.equal(join!.isSystemEvent, true);
  assert.equal(share!.isSystemEvent, false);
  assert.deepEqual(share!.attachments, [
    { name: 'report.pdf', contentType: 'application/pdf', url: 'https://slack.com/files/p1' },
  ]);
  assert.equal(bot!.from, 'Hubot (app)');
  assert.equal(bot!.isSystemEvent, false);
  assert.equal(share!.from, 'Anna', 'senders resolve through users.info');
});

test('start_chat looks addresses up and opens a conversation without the self', async () => {
  const { slackChatApi } = await import('./slack/chat.js');
  const { ServiceError } = await import('./serviceError.js');

  const calls: Array<{ method: string; params: unknown }> = [];
  const api = slackChatApi(
    stubSlackWeb(
      {
        'users.lookupByEmail': (p: { email: string }) =>
          p.email === 'anna@corp.com'
            ? { ok: true, user: { id: 'U2' } }
            : { ok: false, error: 'users_not_found' },
        'conversations.open': { ok: true, no_op: true, already_open: true, channel: { id: 'D9', is_im: true, user: 'U2' } },
        'conversations.history': { messages: [{ ts: '5.0001', text: 'gammalt' }] },
        'users.info': { ok: true, user: { id: 'U2', real_name: 'Anna', profile: { email: 'anna@corp.com' } } },
      },
      calls,
    ),
    'erik@corp.com',
  );

  const { chat, alreadyExisted } = await api.createChat(['erik@corp.com', 'ANNA@corp.com']);

  assert.equal(alreadyExisted, true);
  assert.equal(chat.id, 'D9');
  assert.equal(chat.participants[0]!.displayName, 'Anna');

  const open = calls.find((c) => c.method === 'conversations.open')!;
  assert.deepEqual(open.params, { users: 'U2', return_im: true });

  // A refusal per rule: the things Slack cannot do are said, not dropped.
  await assert.rejects(() => api.createChat(['anna@corp.com'], 'Ämne'), ServiceError);
  await assert.rejects(() => api.createChat(['saknas@corp.com']), (err: unknown) => {
    assert.ok(err instanceof ServiceError);
    assert.match((err as Error).message, /saknas@corp\.com/);
    return true;
  });
  await assert.rejects(
    () => api.createChat(['1@x.com', '2@x.com', '3@x.com', '4@x.com', '5@x.com', '6@x.com', '7@x.com', '8@x.com']),
    /caps a group DM/,
  );
});

test('send_chat_message refuses HTML and empty bodies, and posts text as-is', async () => {
  const { slackChatApi } = await import('./slack/chat.js');
  const { ServiceError } = await import('./serviceError.js');

  const calls: Array<{ method: string; params: unknown }> = [];
  const api = slackChatApi(
    stubSlackWeb(
      {
        'chat.postMessage': { ok: true, ts: '1755000000.000400' },
      },
      calls,
    ),
    'erik@corp.com',
  );

  await assert.rejects(() => api.sendMessage('C1', { body: '   ' }), ServiceError);
  // Converting HTML would silently drop link targets — a narrowing of a write.
  await assert.rejects(() => api.sendMessage('C1', { body: '<b>hej</b>', isHtml: true }), /mrkdwn/);

  const sent = await api.sendMessage('C1', { body: '*viktigt*' });
  assert.equal(sent.id, '1755000000.000400');
  assert.equal(sent.createdAt, new Date(1755000000000).toISOString());

  const posted = calls.find((c) => c.method === 'chat.postMessage')!;
  assert.deepEqual(posted.params, { channel: 'C1', text: '*viktigt*' });

  const threaded = await api.sendMessage('C1', { body: 'i tråden', threadParentId: '200.0001' });
  assert.ok(threaded.id);
  assert.deepEqual(
    calls[calls.length - 1]!.params,
    { channel: 'C1', text: 'i tråden', thread_ts: '200.0001' },
  );
});

test('a Slack failure is reported as a Slack API call, not a Google one', async () => {
  const { SlackApiError } = await import('./slack/web.js');
  const { guard } = await import('./mcp/reply.js');

  const result = await guard(async () => {
    throw new SlackApiError(500, 'internal_error', 'Slack conversations.list failed: internal_error');
  });
  assert.match(result.content[0]!.type === 'text' ? result.content[0]!.text : '', /Slack API call failed/);
});

/* ------------------------------------------------------------------ *
 * Files: Google Drive and OneDrive behind one interface
 * ------------------------------------------------------------------ */

test('plain search parameters become a Drive query, escaped', async () => {
  const { buildDriveQuery } = await import('./google/drive.js');

  assert.equal(
    buildDriveQuery({ name: "Erik's avtal", type: 'pdf', modifiedAfter: '2024-01-01' }),
    "name contains 'Erik\\'s avtal' and mimeType = 'application/pdf' and " +
      "modifiedTime > '2024-01-01T00:00:00'",
  );
  assert.equal(
    buildDriveQuery({ rawQuery: "'me' in owners", text: 'centigo', folderId: 'abc' }),
    "('me' in owners) and fullText contains 'centigo' and 'abc' in parents",
  );
  assert.equal(buildDriveQuery({}), '');
});

test('a OneDrive item becomes a summary with a readable path and a version', async () => {
  const { toFileSummary } = await import('./microsoft/files.js');

  const f = toFileSummary({
    id: '7A3!123',
    name: '191206 Analys Centigo rapporter',
    folder: { childCount: 3 },
    eTag: '"{ABC},4"',
    lastModifiedDateTime: '2022-09-28T10:00:00Z',
    parentReference: { id: '7A3!9', driveId: '7a3', path: '/drive/root:/wk%20centigo/wk_pre%20202008' },
  });
  assert.equal(f.kind, 'folder');
  assert.equal(f.path, '/wk centigo/wk_pre 202008/191206 Analys Centigo rapporter');
  assert.equal(f.version, '"{ABC},4"');
  assert.deepEqual(f.parents, ['7A3!9']);

  const top = toFileSummary({ id: 'x', name: 'MoE', folder: {}, parentReference: { path: '/drive/root:' } });
  assert.equal(top.path, '/MoE');

  const docx = toFileSummary({
    id: 'y',
    name: 'Avtal.docx',
    size: 1234,
    file: { mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  });
  assert.equal(docx.kind, 'file');
  assert.equal(docx.sizeBytes, 1234);
  assert.equal(docx.path, null, 'search results without a parent path say so rather than guess');
});

test('a file shared from another drive is addressed through that drive', async () => {
  const { toFileSummary, itemPath } = await import('./microsoft/files.js');

  const f = toFileSummary({
    id: 'local',
    name: 'Shared plan.xlsx',
    remoteItem: { id: 'REMOTE!7', parentReference: { driveId: 'b!xyz' }, file: { mimeType: 'text/csv' } },
  });
  assert.equal(f.id, 'drives/b!xyz/items/REMOTE!7');
  assert.equal(f.inSharedDrive, true);
  assert.equal(itemPath(f.id), '/drives/b!xyz/items/REMOTE!7');
  assert.equal(itemPath('root'), '/me/drive/root');
  assert.equal(itemPath('7A3!123'), '/me/drive/items/7A3!123');
});

test('OneDrive results are filtered on name, type and date after Graph searches', async () => {
  const { toFileSummary, filterResults } = await import('./microsoft/files.js');
  const item = (name: string, modified: string, folder = false) =>
    toFileSummary({ id: name, name, lastModifiedDateTime: modified, ...(folder ? { folder: {} } : { file: { mimeType: 'application/octet-stream' } }) });

  const files = [
    item('131207 Anställningsavtal Centigo', '2013-12-07T00:00:00Z', true),
    item('Centigo offert Lantmännen.pptx', '2017-10-05T00:00:00Z'),
    item('Lucia QA review.pptx', '2017-11-21T00:00:00Z'),
    item('Avtal.pdf', '2022-09-28T00:00:00Z'),
  ];

  const names = (r: typeof files) => r.map((f) => f.name);
  assert.deepEqual(
    names(filterResults(files, { name: 'centigo', limit: 10, includeTrashed: false })),
    ['131207 Anställningsavtal Centigo', 'Centigo offert Lantmännen.pptx'],
    'name means the name: the QA review only mentions the word inside',
  );
  assert.deepEqual(
    names(filterResults(files, { name: 'anstallningsavtal', limit: 10, includeTrashed: false })),
    ['131207 Anställningsavtal Centigo'],
    'diacritics fold, so an agent typing without å/ä/ö still finds it',
  );
  assert.deepEqual(
    names(filterResults(files, { type: 'presentation', limit: 10, includeTrashed: false })),
    ['Centigo offert Lantmännen.pptx', 'Lucia QA review.pptx'],
  );
  assert.deepEqual(
    names(filterResults(files, { type: 'folder', modifiedAfter: '2010-01-01', limit: 10, includeTrashed: false })),
    ['131207 Anställningsavtal Centigo'],
  );
  assert.deepEqual(
    names(filterResults(files, { modifiedAfter: '2020-01-01', limit: 10, includeTrashed: false })),
    ['Avtal.pdf'],
  );
  assert.deepEqual(
    names(filterResults([files[3]!, files[3]!], { limit: 10, includeTrashed: false })),
    ['Avtal.pdf'],
    'Graph can return one item twice; it is listed once',
  );
});

test('a OneDrive search term is quoted for the OData function', async () => {
  const { searchSegment } = await import('./microsoft/files.js');
  assert.equal(searchSegment("Erik's"), "search(q='Erik''s')");
  assert.equal(searchSegment('wk centigo'), "search(q='wk%20centigo')");
});

test('an OneDrive permission maps onto the Drive vocabulary', async () => {
  const { toPermission } = await import('./microsoft/files.js');
  assert.deepEqual(
    toPermission({ id: 'p1', roles: ['write'], grantedToV2: { user: { email: 'anna@x.se' } } }),
    { id: 'p1', type: 'user', role: 'writer', emailAddress: 'anna@x.se', domain: null, isPublic: false },
  );
  assert.equal(toPermission({ id: 'p2', roles: ['read'], link: { scope: 'anonymous' } }).isPublic, true);
});

test('provider:address names one row; a bare address stays a bare address', async () => {
  const { splitAccountName } = await import('./service.js');
  assert.deepEqual(splitAccountName('microsoft_personal:erik@knave.se'), {
    provider: 'microsoft_personal',
    address: 'erik@knave.se',
  });
  assert.deepEqual(splitAccountName('erik@knave.se'), { provider: null, address: 'erik@knave.se' });
  assert.deepEqual(splitAccountName('nonsense:erik@knave.se'), {
    provider: null,
    address: 'nonsense:erik@knave.se',
  });
});

test('a refresh asks only for what the account was granted', async () => {
  const { refreshScopes } = await import('./microsoft/oauth.js');
  // An account connected before Files.ReadWrite.All existed must not have it
  // requested on refresh: Microsoft may answer with a consent error.
  assert.equal(
    refreshScopes({ scopes: 'https://graph.microsoft.com/Mail.ReadWrite Calendars.ReadWrite' }),
    'offline_access Mail.ReadWrite Calendars.ReadWrite',
  );
});

test('every Microsoft app requests what its capabilities need, and offline_access', async () => {
  const { GRAPH_PERSONAL_SCOPES, GRAPH_PERSONAL_SCOPE_FOR } = await import('./config.js');
  for (const scope of Object.values(GRAPH_PERSONAL_SCOPE_FOR)) {
    if (scope) assert.ok((GRAPH_PERSONAL_SCOPES as readonly string[]).includes(scope));
  }
  assert.ok((GRAPH_PERSONAL_SCOPES as readonly string[]).includes('offline_access'));
});

test('an Excel workbook reads as CSV per sheet, shared strings resolved', async () => {
  const { default: JSZip } = await import('jszip');
  const { xlsxToCsv } = await import('./files/extract.js');

  const zip = new JSZip();
  zip.file(
    'xl/workbook.xml',
    '<workbook><sheets><sheet name="Budget &amp; utfall" sheetId="1" r:id="rId1"/></sheets></workbook>',
  );
  zip.file(
    'xl/_rels/workbook.xml.rels',
    '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
  );
  zip.file('xl/sharedStrings.xml', '<sst><si><t>Kund</t></si><si><t>Lantmännen, QA</t></si></sst>');
  zip.file(
    'xl/worksheets/sheet1.xml',
    '<worksheet><sheetData>' +
      '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1"><v>2017</v></c></row>' +
      '<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2" t="inlineStr"><is><t>ok</t></is></c></row>' +
      '</sheetData></worksheet>',
  );
  const csv = await xlsxToCsv(await zip.generateAsync({ type: 'nodebuffer' }));
  assert.equal(csv, '=== Sheet: Budget & utfall ===\nKund,,2017\n"Lantmännen, QA",ok');
});

test('a PowerPoint reads slide by slide, in number order, with notes', async () => {
  const { default: JSZip } = await import('jszip');
  const { pptxToText } = await import('./files/extract.js');

  const slide = (text: string) => `<p:sld><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:sld>`;
  const zip = new JSZip();
  zip.file('ppt/slides/slide1.xml', slide('Lucia QA'));
  zip.file('ppt/slides/slide2.xml', slide('Scope &amp; plan'));
  zip.file('ppt/slides/slide10.xml', slide('Tack'));
  zip.file('ppt/notesSlides/notesSlide2.xml', '<p:notes><a:p><a:r><a:t>Säg detta</a:t></a:r></a:p><a:p><a:r><a:t>2</a:t></a:r></a:p></p:notes>');
  const text = await pptxToText(await zip.generateAsync({ type: 'nodebuffer' }));
  assert.equal(
    text,
    '--- Slide 1 ---\nLucia QA\n\n--- Slide 2 ---\nScope & plan\n[notes] Säg detta\n\n--- Slide 3 ---\nTack',
  );
});

test('office files and PDFs are recognised by type or by name', async () => {
  const { extractableKind } = await import('./files/extract.js');
  assert.equal(extractableKind('application/octet-stream', 'Avtal.DOCX'), 'docx');
  assert.equal(extractableKind('application/pdf', 'x'), 'pdf');
  assert.equal(extractableKind('image/png', 'bild.png'), null);
});

/* ------------------------------------------------------------------ *
 * OAuth for MCP clients (claude.ai, ChatGPT)
 * ------------------------------------------------------------------ */

const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

/** A response body as loosely typed JSON, for asserting on its fields. */
const json = async (res: Response | Promise<Response>): Promise<any> => (await res).json();

async function oauthApp() {
  const { Hono } = await import('hono');
  const { mcpOAuthRoutes } = await import('./web/mcpOAuthRoutes.js');
  const { mcpRoutes } = await import('./web/mcpRoutes.js');
  const app = new Hono();
  app.route('/', mcpRoutes);
  app.route('/', mcpOAuthRoutes);
  return app;
}

async function signedInUser(tag: string) {
  const { users, sessions } = await import('./db/repo.js');
  const user = users.create(`oauth-${tag}-${process.pid}-${Date.now()}@test.example`, null, false);
  const session = sessions.create(user.id);
  return { user, cookie: `mmcp_session=${session.id}` };
}

test('only Claude, ChatGPT and loopback callbacks may register', async () => {
  const { allowedRedirect, redirectMatches } = await import('./oauth/mcpAuth.js');
  assert.ok(allowedRedirect(CLAUDE_CALLBACK));
  assert.ok(allowedRedirect('https://chatgpt.com/connector_platform_oauth_redirect'));
  assert.ok(allowedRedirect('https://chatgpt.com/connector/oauth/abc_123'));
  assert.ok(allowedRedirect('http://localhost:33418/callback'));
  assert.ok(allowedRedirect('http://127.0.0.1/callback'));
  for (const bad of [
    'https://claude.ai.evil.example/api/mcp/auth_callback',
    'https://evil.example/api/mcp/auth_callback',
    'https://claude.ai/somewhere-else',
    'https://claude.ai:8443/api/mcp/auth_callback',
    'http://claude.ai/api/mcp/auth_callback',
    'https://claude.ai/api/mcp/auth_callback#x',
    'javascript:alert(1)',
  ]) {
    assert.equal(allowedRedirect(bad), false, bad);
  }
  // A native app picks a new port each time; the registered path still has to match.
  assert.ok(redirectMatches(['http://127.0.0.1/callback'], 'http://127.0.0.1:51234/callback'));
  assert.equal(redirectMatches(['http://127.0.0.1/callback'], 'http://127.0.0.1:51234/other'), false);
  assert.equal(redirectMatches([CLAUDE_CALLBACK], 'https://claude.ai/api/mcp/auth_callback/x'), false);
});

test('discovery documents point Claude and ChatGPT at the right places', async () => {
  const app = await oauthApp();
  const prm = await json(app.request('/.well-known/oauth-protected-resource/mcp'));
  assert.equal(prm.resource, 'https://example.test/mcp');
  assert.deepEqual(prm.authorization_servers, ['https://example.test']);
  const as = await json(app.request('/.well-known/oauth-authorization-server'));
  assert.equal(as.issuer, 'https://example.test');
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  assert.ok(as.token_endpoint_auth_methods_supported.includes('none'));
  assert.equal(as.client_id_metadata_document_supported, true);
  assert.equal(as.authorization_response_iss_parameter_supported, true);
  assert.equal((await app.request('/.well-known/openid-configuration')).status, 200);
});

test('/mcp without credentials answers 401 with where to sign in', async () => {
  const app = await oauthApp();
  const res = await app.request('/mcp', { method: 'POST', body: '{}' });
  assert.equal(res.status, 401);
  assert.match(
    res.headers.get('www-authenticate') ?? '',
    /resource_metadata="https:\/\/example\.test\/\.well-known\/oauth-protected-resource\/mcp"/,
  );
});

test('the whole OAuth flow: register, sign in, allow, exchange, use, refresh, disconnect', async () => {
  const { pkceChallenge } = await import('./oauth/mcpAuth.js');
  const { oauthGrants } = await import('./db/repo.js');
  const app = await oauthApp();
  const { user, cookie } = await signedInUser('flow');

  const bad = await app.request('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Phish', redirect_uris: ['https://evil.example/cb'] }),
  });
  assert.equal(bad.status, 400);

  const reg = await app.request('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CLAUDE_CALLBACK] }),
  });
  assert.equal(reg.status, 201);
  const { client_id } = await json(reg);

  const verifier = 'v'.repeat(64);
  const query = new URLSearchParams({
    response_type: 'code',
    client_id,
    redirect_uri: CLAUDE_CALLBACK,
    code_challenge: pkceChallenge(verifier),
    code_challenge_method: 'S256',
    state: 'st-1',
    resource: 'https://example.test/mcp',
  });

  // Not signed in: off to sign-in, with the way back.
  const anon = await app.request(`/oauth/authorize?${query}`);
  assert.equal(anon.status, 302);
  assert.match(anon.headers.get('location')!, /^\/login\?returnTo=%2Foauth%2Fauthorize%3F/);

  // Signed in: the consent page names the app, where it returns and who you are.
  const page = await app.request(`/oauth/authorize?${query}`, { headers: { cookie } });
  const html = await page.text();
  assert.match(html, /Allow Claude\?/);
  assert.match(html, /claude\.ai/);
  assert.ok(html.includes(user.email));
  const token = /name="token" value="([^"]+)"/.exec(html)![1]!;

  // A forged consent from someone else's session is refused.
  const { cookie: otherCookie } = await signedInUser('other');
  const forged = await app.request('/oauth/authorize', {
    method: 'POST',
    headers: { cookie: otherCookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token, decision: 'allow' }).toString(),
  });
  assert.equal(forged.status, 400);

  const allowed = await app.request('/oauth/authorize', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token, decision: 'allow' }).toString(),
  });
  assert.equal(allowed.status, 302);
  const back = new URL(allowed.headers.get('location')!);
  assert.equal(back.origin + back.pathname, CLAUDE_CALLBACK);
  assert.equal(back.searchParams.get('state'), 'st-1');
  assert.equal(back.searchParams.get('iss'), 'https://example.test');
  const code = back.searchParams.get('code')!;

  const exchange = (v: string) =>
    app.request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code, client_id, redirect_uri: CLAUDE_CALLBACK,
        code_verifier: v, resource: 'https://example.test/mcp',
      }).toString(),
    });

  // A wrong verifier burns the code: it is single-use whatever happens.
  const wrong = await exchange('w'.repeat(64));
  assert.equal(wrong.status, 400);
  assert.equal((await json(wrong)).error, 'invalid_grant');
  assert.equal((await exchange(verifier)).status, 400, 'a code never works twice');

  // So run the flow again and exchange properly.
  const page2 = await (await app.request(`/oauth/authorize?${query}`, { headers: { cookie } })).text();
  const token2 = /name="token" value="([^"]+)"/.exec(page2)![1]!;
  const allowed2 = await app.request('/oauth/authorize', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: token2, decision: 'allow' }).toString(),
  });
  const code2 = new URL(allowed2.headers.get('location')!).searchParams.get('code')!;
  const tokRes = await app.request('/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code: code2, client_id, redirect_uri: CLAUDE_CALLBACK, code_verifier: verifier,
    }).toString(),
  });
  assert.equal(tokRes.status, 200);
  const tokens = await json(tokRes);
  assert.equal(tokens.token_type, 'Bearer');
  assert.ok(tokens.access_token.startsWith('mmo_') && tokens.refresh_token.startsWith('mmr_'));

  const mcp = (access: string) =>
    app.request('/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${access}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
  const listed = await mcp(tokens.access_token);
  assert.equal(listed.status, 200);
  assert.ok(((await json(listed)).result.tools as Array<{ name: string }>).some((t) => t.name === 'list_accounts'));

  // Refresh rotates: a new pair, and the old refresh token is dead.
  const refresh = (r: string) =>
    app.request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: r, client_id }).toString(),
    });
  const rotated = await refresh(tokens.refresh_token);
  assert.equal(rotated.status, 200);
  const next = await json(rotated);
  assert.notEqual(next.refresh_token, tokens.refresh_token);
  assert.equal((await refresh(tokens.refresh_token)).status, 400);

  // The connection shows on the dashboard; disconnecting kills every token.
  const grants = oauthGrants.forUser(user.id);
  assert.equal(grants.length, 1);
  assert.equal(grants[0]!.client_name, 'Claude');
  oauthGrants.delete(grants[0]!.id, user.id);
  const after = await mcp(next.access_token);
  assert.equal(after.status, 401);
  assert.match(after.headers.get('www-authenticate') ?? '', /invalid_token/);
});

test('declining sends the app back with access_denied and nothing else', async () => {
  const { pkceChallenge, registerClient } = await import('./oauth/mcpAuth.js');
  const app = await oauthApp();
  const { cookie } = await signedInUser('deny');
  const client = registerClient({ client_name: 'Claude', redirect_uris: [CLAUDE_CALLBACK] });
  const q = new URLSearchParams({
    response_type: 'code', client_id: client.id, redirect_uri: CLAUDE_CALLBACK,
    code_challenge: pkceChallenge('x'.repeat(50)), code_challenge_method: 'S256', state: 's',
  });
  const html = await (await app.request(`/oauth/authorize?${q}`, { headers: { cookie } })).text();
  const token = /name="token" value="([^"]+)"/.exec(html)![1]!;
  const res = await app.request('/oauth/authorize', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token, decision: 'deny' }).toString(),
  });
  const loc = new URL(res.headers.get('location')!);
  assert.equal(loc.searchParams.get('error'), 'access_denied');
  assert.equal(loc.searchParams.get('code'), null);
});

test('an unknown client or a foreign redirect is refused on our own page, not redirected', async () => {
  const { pkceChallenge, registerClient } = await import('./oauth/mcpAuth.js');
  const app = await oauthApp();
  const { cookie } = await signedInUser('fatal');
  const client = registerClient({ client_name: 'Claude', redirect_uris: [CLAUDE_CALLBACK] });
  for (const [clientId, redirect] of [
    ['mmc_nope', CLAUDE_CALLBACK],
    [client.id, 'https://evil.example/cb'],
  ]) {
    const q = new URLSearchParams({
      response_type: 'code', client_id: clientId!, redirect_uri: redirect!,
      code_challenge: pkceChallenge('y'.repeat(50)), code_challenge_method: 'S256',
    });
    const res = await app.request(`/oauth/authorize?${q}`, { headers: { cookie } });
    assert.equal(res.status, 400);
    assert.equal(res.headers.get('location'), null);
  }
  // Without PKCE the request is answered at the (registered) redirect instead.
  const noPkce = new URLSearchParams({ response_type: 'code', client_id: client.id, redirect_uri: CLAUDE_CALLBACK });
  const res = await app.request(`/oauth/authorize?${noPkce}`, { headers: { cookie } });
  assert.equal(new URL(res.headers.get('location')!).searchParams.get('error'), 'invalid_request');
});

test('a Client ID Metadata Document client is fetched, checked and kept', async () => {
  const { resolveMetadataClient, isMetadataClientId } = await import('./oauth/mcpAuth.js');
  const id = `https://claude.ai/oauth/mcp-client-${process.pid}.json`;
  assert.ok(isMetadataClientId(id));
  assert.equal(isMetadataClientId('https://evil.example/client.json'), false, 'never fetched from other hosts');
  assert.equal(isMetadataClientId('mmc_abc'), false);

  const fake = (doc: unknown) => (async () => new Response(JSON.stringify(doc), { status: 200 })) as unknown as typeof fetch;
  await assert.rejects(
    resolveMetadataClient(id, fake({ client_id: 'https://claude.ai/other.json', redirect_uris: [CLAUDE_CALLBACK] })),
    /different client_id/,
  );
  await assert.rejects(
    resolveMetadataClient(id, fake({ client_id: id, redirect_uris: ['https://evil.example/cb'] })),
    /not allowed/,
  );
  const client = await resolveMetadataClient(id, fake({ client_id: id, client_name: 'Claude', redirect_uris: [CLAUDE_CALLBACK] }));
  assert.equal(client.id, id);
  assert.equal(client.name, 'Claude');
});

test('sign-in only ever returns to a path on this site', async () => {
  const { safeReturnTo } = await import('./web/routes.js');
  assert.equal(safeReturnTo('/oauth/authorize?x=1'), '/oauth/authorize?x=1');
  assert.equal(safeReturnTo('https://evil.example/'), '/');
  assert.equal(safeReturnTo('//evil.example/'), '/');
  assert.equal(safeReturnTo('/\\evil.example'), '/');
});
