import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { User } from '../../db/repo.js';
import { ReauthRequiredError } from '../../oauth/errors.js';
import {
  calendarApi,
  resolveAccount,
  resolveAccounts,
  resolveFanoutTargets,
  ServiceError,
} from '../../service.js';
import { guard, ok, partial, type AccountProblem } from '../reply.js';

const accountArg = z
  .string()
  .optional()
  .describe('Mailbox address whose calendar to use. Omit when only one mailbox is connected.');

const calendarIdArg = z
  .string()
  .default('primary')
  .describe('Calendar id from list_calendars. "primary" is the account\'s own calendar.');

const sendUpdatesArg = z
  .enum(['all', 'externalOnly', 'none'])
  .default('all')
  .describe(
    'Whether to email attendees about this change. Google honours all three values; ' +
      'Outlook always notifies, and says so in the response when a narrower value was asked for.',
  );

/**
 * Outlook has no equivalent of Google's sendUpdates, so a caller asking for
 * silence gets told plainly that the invitations went out anyway. Saying
 * nothing would let an agent promise a quiet change it did not make.
 */
function sendUpdatesNote(provider: string, sendUpdates: string): string[] {
  if (provider !== 'microsoft' || sendUpdates === 'all') return [];
  return [
    'Outlook cannot suppress attendee notifications, so invitations or updates were sent ' +
      `despite sendUpdates:"${sendUpdates}".`,
  ];
}

const visibilityArg = z
  .enum(['default', 'public', 'private', 'confidential'])
  .optional()
  .describe(
    '"private" hides the details from anyone who can see the calendar but not the event; ' +
      'they see only busy time. "default" follows the calendar\'s sharing settings. ' +
      'Outlook stores this as sensitivity and has no "public" level.',
  );

/** Outlook has nothing above its default visibility, so "public" cannot be honoured. */
function visibilityNote(provider: string, visibility: string | undefined): string[] {
  if (provider !== 'microsoft' || visibility !== 'public') return [];
  return [
    'Outlook has no "public" visibility level, so the event was saved with normal ' +
      'sensitivity (its default).',
  ];
}

export function registerCalendarTools(server: McpServer, user: User): void {
  server.registerTool(
    'list_calendars',
    {
      title: 'List calendars',
      description:
        'Lists the calendars visible from one or more accounts, with their ids and access ' +
        'roles. Needed before working with anything other than the primary calendar.',
      inputSchema: {
        accounts: z
          .array(z.string())
          .optional()
          .describe('Mailbox addresses. Omit for all connected mailboxes.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ accounts }) =>
      guard(async () => {
        const { targets, skipped } = resolveFanoutTargets(user, accounts, 'calendar');
        const results = await Promise.all(
          targets.map(async (acc) => {
            try {
              const cal = await calendarApi(acc);
              return { account: acc.email, calendars: await cal.listCalendars() };
            } catch (err) {
              if (err instanceof ReauthRequiredError) {
                return {
                  account: acc.email,
                  error: 'needs_reauth',
                  reauthUrl: err.reauthUrl,
                  calendars: [],
                };
              }
              return { account: acc.email, error: (err as Error).message, calendars: [] };
            }
          }),
        );
        const problems: AccountProblem[] = results
          .filter((r) => 'error' in r && r.error)
          .map((r) => ({
            account: r.account,
            error: (r as { error: string }).error,
            ...('reauthUrl' in r && r.reauthUrl ? { reauthUrl: r.reauthUrl as string } : {}),
          }));

        return partial(
          { ...(skipped.length ? { skippedAccounts: skipped } : {}), accounts: results },
          problems,
          'calendars',
        );
      }),
  );

  server.registerTool(
    'list_events',
    {
      title: 'List calendar events',
      description:
        'Lists events in a time range, across one or more accounts. Recurring events are ' +
        'expanded into individual occurrences and results are ordered by start time. ' +
        'Times are ISO 8601; pass an explicit offset or Z to avoid timezone ambiguity.',
      inputSchema: {
        timeMin: z
          .string()
          .describe('Start of the range, ISO 8601 (e.g. 2026-08-01T00:00:00+02:00).'),
        timeMax: z.string().describe('End of the range, ISO 8601.'),
        accounts: z
          .array(z.string())
          .optional()
          .describe('Mailbox addresses. Omit for all connected mailboxes.'),
        calendarId: calendarIdArg,
        query: z.string().optional().describe('Free-text filter on event fields.'),
        limit: z.number().int().min(1).max(250).default(50).describe('Max events per calendar.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ timeMin, timeMax, accounts, calendarId, query, limit }) =>
      guard(async () => {
        const { targets, skipped } = resolveFanoutTargets(user, accounts, 'calendar');

        const perAccount = await Promise.all(
          targets.map(async (acc) => {
            try {
              const cal = await calendarApi(acc);
              const events = await cal.listEvents({
                calendarId,
                timeMin,
                timeMax,
                query,
                maxResults: limit,
              });
              return { account: acc.email, ok: true as const, events };
            } catch (err) {
              if (err instanceof ReauthRequiredError) {
                return {
                  account: acc.email,
                  ok: false as const,
                  error: 'needs_reauth',
                  reauthUrl: err.reauthUrl,
                  events: [],
                };
              }
              return {
                account: acc.email,
                ok: false as const,
                error: (err as Error).message,
                events: [],
              };
            }
          }),
        );

        const merged = perAccount
          .flatMap((r) => r.events.map((e) => ({ account: r.account, calendarId, ...e })))
          .sort((a, b) => (a.start ?? '').localeCompare(b.start ?? ''));

        const problems: AccountProblem[] = perAccount
          .filter((r) => !r.ok)
          .map((f) => ({
            account: f.account,
            error: f.error ?? 'unknown error',
            ...('reauthUrl' in f && f.reauthUrl ? { reauthUrl: f.reauthUrl } : {}),
          }));

        return partial(
          {
            timeMin,
            timeMax,
            ...(skipped.length ? { skippedAccounts: skipped } : {}),
            calendarsRead: targets.length - problems.length,
            calendarsRequested: targets.length,
            eventCount: merged.length,
            events: merged,
          },
          problems,
          'events',
        );
      }),
  );

  server.registerTool(
    'get_event',
    {
      title: 'Read one calendar event',
      description: 'Fetches a single event with its full details, attendees and response statuses.',
      inputSchema: {
        eventId: z.string().describe('Event id, from list_events.'),
        calendarId: calendarIdArg,
        account: accountArg,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ eventId, calendarId, account }) =>
      guard(async () => {
        const acc = resolveAccount(user, account);
        const cal = await calendarApi(acc);
        return ok({
          account: acc.email,
          calendarId,
          event: await cal.getEvent(calendarId, eventId),
        });
      }),
  );

  server.registerTool(
    'create_event',
    {
      title: 'Create a calendar event',
      description:
        'Creates an event. Use ISO 8601 datetimes for timed events, or YYYY-MM-DD for all-day ' +
        'events. Adding attendees emails them an invitation unless sendUpdates is "none".\n\n' +
        'When a person is invited, the account itself is put on the guest list as accepted, as ' +
        'calendar apps do for whoever calls a meeting (organizerAdded in the response). Pass ' +
        'includeOrganizer:false when booking on someone else\'s behalf. Room-only bookings are ' +
        'left alone.\n\n' +
        'Recurrence takes RRULE strings for both providers. Outlook supports a single rule with ' +
        'FREQ=DAILY/WEEKLY/MONTHLY/YEARLY plus INTERVAL, BYDAY, BYMONTHDAY, BYMONTH, COUNT and ' +
        'UNTIL; anything outside that is refused by name rather than silently dropped.',
      inputSchema: {
        summary: z.string().describe('Event title.'),
        start: z.string().describe('Start: ISO 8601 datetime, or YYYY-MM-DD for all-day.'),
        end: z
          .string()
          .describe('End: ISO 8601 datetime, or YYYY-MM-DD (exclusive) for all-day.'),
        description: z.string().optional().describe('Event body text.'),
        location: z.string().optional().describe('Location.'),
        timeZone: z
          .string()
          .optional()
          .describe('IANA timezone, e.g. Europe/Stockholm. Recommended for timed events.'),
        attendees: z.array(z.string()).optional().describe('Attendee email addresses.'),
        optionalAttendees: z
          .array(z.string())
          .optional()
          .describe(
            'Attendee email addresses to invite as optional — invited, but marked optional ' +
              'in the calendar client.',
          ),
        addConference: z
          .boolean()
          .default(false)
          .describe('Attach a video meeting link — Google Meet, or Teams on a Microsoft account.'),
        recurrence: z
          .array(z.string())
          .optional()
          .describe('RRULE strings, e.g. ["RRULE:FREQ=WEEKLY;COUNT=10"].'),
        visibility: visibilityArg,
        includeOrganizer: z
          .boolean()
          .default(true)
          .describe('Put this account on the guest list as accepted. false = do not add me.'),
        calendarId: calendarIdArg,
        sendUpdates: sendUpdatesArg,
        account: accountArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args) =>
      guard(async () => {
        const acc = resolveAccount(user, args.account);
        const cal = await calendarApi(acc);
        const { event, organizer } = await cal.createEvent(
          args.calendarId,
          {
            summary: args.summary,
            description: args.description,
            location: args.location,
            start: args.start,
            end: args.end,
            timeZone: args.timeZone,
            attendees: args.attendees,
            optionalAttendees: args.optionalAttendees,
            addConference: args.addConference,
            recurrence: args.recurrence,
            visibility: args.visibility,
            includeOrganizer: args.includeOrganizer,
          },
          args.sendUpdates,
        );
        const notes = [
          ...sendUpdatesNote(acc.provider, args.sendUpdates),
          ...visibilityNote(acc.provider, args.visibility),
          ...(organizer?.note ? [organizer.note] : []),
        ];
        return ok({
          created: true,
          account: acc.email,
          calendarId: args.calendarId,
          organizerAdded: organizer?.added ?? false,
          ...(notes.length ? { notes } : {}),
          event,
        });
      }),
  );

  server.registerTool(
    'update_event',
    {
      title: 'Update a calendar event',
      description:
        'Changes an existing event. Only the fields you provide are modified.\n\n' +
        'addAttendees and removeAttendees merge against the current guest list, so everyone ' +
        'else keeps their RSVP and any booked room stays booked; setAttendees replaces the ' +
        'whole list. addOptionalAttendees invites as optional, or flips an existing required ' +
        'guest to optional without touching their RSVP. A room is an attendee, not the location field — book or release it by ' +
        'its resource address (find_rooms lists yours). location is free text and books ' +
        'nothing.\n\n' +
        'includeOrganizer:true puts this account back on the guest list as accepted, for an ' +
        'event it organises that reports organizerMissingFromGuests; with sendUpdates:"none" ' +
        'the guests are not emailed.\n\n' +
        'For a repeating event this changes one occurrence unless you pass applyTo:"series".',
      inputSchema: {
        eventId: z.string().describe('Event id, from list_events.'),
        summary: z.string().optional().describe('New title.'),
        start: z.string().optional().describe('New start.'),
        end: z.string().optional().describe('New end.'),
        description: z.string().optional().describe('New description.'),
        location: z
          .string()
          .optional()
          .describe('Free-text location. Does NOT book a room — use addAttendees for that.'),
        timeZone: z.string().optional().describe('IANA timezone for new start/end.'),
        addAttendees: z
          .array(z.string())
          .optional()
          .describe('Addresses to invite, added to the existing guests. Rooms go here too.'),
        addOptionalAttendees: z
          .array(z.string())
          .optional()
          .describe(
            'Addresses to invite as optional. An address already on the event as required is ' +
              'flipped to optional — its RSVP survives.',
          ),
        removeAttendees: z
          .array(z.string())
          .optional()
          .describe('Addresses to uninvite. Removing a room releases the booking.'),
        setAttendees: z
          .array(z.string())
          .optional()
          .describe(
            'Replace the entire guest list. Anyone omitted is uninvited, including rooms. ' +
              'Prefer addAttendees/removeAttendees unless a full replacement is intended.',
          ),
        recurrence: z.array(z.string()).optional().describe('Replacement RRULE list.'),
        visibility: visibilityArg,
        includeOrganizer: z
          .boolean()
          .optional()
          .describe('true = add this account as an accepted guest if it organises the event.'),
        applyTo: z
          .enum(['instance', 'series'])
          .default('instance')
          .describe(
            'For a repeating event: change just this occurrence, or every occurrence in the series.',
          ),
        calendarId: calendarIdArg,
        sendUpdates: sendUpdatesArg,
        account: accountArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args) =>
      guard(async () => {
        const attendeeArgsGiven =
          (args.addAttendees?.length ?? 0) +
          (args.addOptionalAttendees?.length ?? 0) +
          (args.removeAttendees?.length ?? 0) +
          (args.setAttendees ? 1 : 0) +
          (args.includeOrganizer ? 1 : 0);

        if (
          args.setAttendees &&
          (args.addAttendees?.length || args.addOptionalAttendees?.length || args.removeAttendees?.length)
        ) {
          throw new ServiceError(
            'Use either setAttendees (full replacement) or addAttendees/addOptionalAttendees/' +
              'removeAttendees (incremental), not both.',
          );
        }

        const fieldArgsGiven =
          args.summary !== undefined ||
          args.start !== undefined ||
          args.end !== undefined ||
          args.description !== undefined ||
          args.location !== undefined ||
          args.recurrence !== undefined ||
          args.visibility !== undefined;

        if (!fieldArgsGiven && attendeeArgsGiven === 0) {
          throw new ServiceError('Nothing to change: no fields or attendee changes were given.');
        }

        const acc = resolveAccount(user, args.account);
        const cal = await calendarApi(acc);

        // Resolve which object to patch: the single occurrence, or the series
        // it belongs to. Patching an instance id only ever changes that day.
        let targetId = args.eventId;
        let scope: 'instance' | 'series' | 'single' = 'single';
        const before = await cal.getEvent(args.calendarId, args.eventId);

        if (before.isRecurringInstance) {
          if (args.applyTo === 'series' && before.recurringEventId) {
            targetId = before.recurringEventId;
            scope = 'series';
          } else {
            scope = 'instance';
          }
        }

        let event = before;
        const notes: string[] = [
          ...sendUpdatesNote(acc.provider, args.sendUpdates),
          ...visibilityNote(acc.provider, args.visibility),
        ];

        if (fieldArgsGiven) {
          event = await cal.updateEvent(
            args.calendarId,
            targetId,
            {
              summary: args.summary,
              description: args.description,
              location: args.location,
              start: args.start,
              end: args.end,
              timeZone: args.timeZone,
              recurrence: args.recurrence,
              visibility: args.visibility,
            },
            args.sendUpdates,
          );
        }

        let attendeeResult:
          | {
              added: string[];
              removed: string[];
              madeOptional?: string[];
              unchanged: number;
              organizerAdded?: boolean;
            }
          | undefined;

        if (attendeeArgsGiven > 0) {
          const result = await cal.changeAttendees(
            args.calendarId,
            targetId,
            {
              ...(args.setAttendees
                ? { replace: args.setAttendees }
                : {
                    add: args.addAttendees,
                    addOptional: args.addOptionalAttendees,
                    remove: args.removeAttendees,
                  }),
              includeOrganizer: args.includeOrganizer,
            },
            args.sendUpdates,
          );
          event = result.event;
          attendeeResult = {
            added: result.added,
            removed: result.removed,
            ...(result.madeOptional.length ? { madeOptional: result.madeOptional } : {}),
            unchanged: result.unchanged,
            ...(result.organizer ? { organizerAdded: result.organizer.added } : {}),
          };
          if (result.organizer?.note) notes.push(result.organizer.note);

          const droppedRooms = before.rooms.filter(
            (r) => !event.rooms.some((k) => k.email === r.email),
          );
          if (droppedRooms.length) {
            notes.push(
              `Released room booking: ${droppedRooms.map((r) => r.displayName ?? r.email).join(', ')}.`,
            );
          }
          const newRooms = event.rooms.filter(
            (r) => !before.rooms.some((k) => k.email === r.email),
          );
          if (newRooms.length) {
            notes.push(`Booked room: ${newRooms.map((r) => r.displayName ?? r.email).join(', ')}.`);
          }
        }

        if (scope === 'instance') {
          notes.push(
            'This is one occurrence of a repeating event; only that occurrence changed. ' +
              'Pass applyTo:"series" to change every occurrence.',
          );
        }

        return ok({
          updated: true,
          account: acc.email,
          calendarId: args.calendarId,
          appliedTo: scope,
          ...(attendeeResult ? { attendeeChanges: attendeeResult } : {}),
          ...(notes.length ? { notes } : {}),
          event,
        });
      }),
  );

  server.registerTool(
    'delete_event',
    {
      title: 'Delete a calendar event',
      description:
        'Removes an event from the calendar. Attendees are notified unless sendUpdates is "none". ' +
        'This cannot be undone — confirm with the user before calling it.',
      inputSchema: {
        eventId: z.string().describe('Event id, from list_events.'),
        calendarId: calendarIdArg,
        sendUpdates: sendUpdatesArg,
        account: accountArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async ({ eventId, calendarId, sendUpdates, account }) =>
      guard(async () => {
        const acc = resolveAccount(user, account);
        const cal = await calendarApi(acc);
        await cal.deleteEvent(calendarId, eventId, sendUpdates);
        const notes = sendUpdatesNote(acc.provider, sendUpdates);
        return ok({
          deleted: true,
          account: acc.email,
          calendarId,
          eventId,
          ...(notes.length ? { notes } : {}),
        });
      }),
  );

  server.registerTool(
    'respond_to_event',
    {
      title: 'Accept or decline an invitation',
      description:
        'Sets your own response status on an event you were invited to. The organiser is notified.',
      inputSchema: {
        eventId: z.string().describe('Event id, from list_events.'),
        response: z.enum(['accepted', 'declined', 'tentative']).describe('Your answer.'),
        comment: z.string().optional().describe('Optional note to the organiser.'),
        calendarId: calendarIdArg,
        account: accountArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ eventId, response, comment, calendarId, account }) =>
      guard(async () => {
        const acc = resolveAccount(user, account);
        const cal = await calendarApi(acc);
        const event = await cal.respondToEvent(calendarId, eventId, response, comment);
        return ok({ responded: response, account: acc.email, event });
      }),
  );

  server.registerTool(
    'find_free_time',
    {
      title: 'Find free/busy time',
      description:
        'Returns busy intervals across the given calendars in a time range, so you can work ' +
        'out when everyone is free. Covers multiple accounts at once, which is the usual case ' +
        'when someone has both a work and a personal calendar.\n\n' +
        'For a Microsoft account the entries in calendarIds must be mailbox addresses rather ' +
        'than calendar ids — "primary" means the account\'s own address, and any colleague or ' +
        'room address can be added to see when they are free.',
      inputSchema: {
        timeMin: z.string().describe('Start of the range, ISO 8601.'),
        timeMax: z.string().describe('End of the range, ISO 8601.'),
        accounts: z
          .array(z.string())
          .optional()
          .describe('Mailbox addresses. Omit for all connected mailboxes.'),
        calendarIds: z
          .array(z.string())
          .optional()
          .describe('Calendar ids to inspect per account. Defaults to ["primary"].'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ timeMin, timeMax, accounts, calendarIds }) =>
      guard(async () => {
        const { targets, skipped } = resolveFanoutTargets(user, accounts, 'calendar');
        const ids = calendarIds?.length ? calendarIds : ['primary'];

        const results = await Promise.all(
          targets.map(async (acc) => {
            try {
              const cal = await calendarApi(acc);
              return { account: acc.email, busy: await cal.freeBusy(ids, timeMin, timeMax) };
            } catch (err) {
              if (err instanceof ReauthRequiredError) {
                return { account: acc.email, error: 'needs_reauth', reauthUrl: err.reauthUrl };
              }
              return { account: acc.email, error: (err as Error).message };
            }
          }),
        );

        const problems: AccountProblem[] = results
          .filter((r) => 'error' in r && r.error)
          .map((r) => ({
            account: r.account,
            error: (r as { error: string }).error,
            ...('reauthUrl' in r && r.reauthUrl ? { reauthUrl: r.reauthUrl as string } : {}),
          }));

        return partial(
          {
            timeMin,
            timeMax,
            calendars: ids,
            ...(skipped.length ? { skippedAccounts: skipped } : {}),
            accounts: results,
          },
          problems,
          'busy intervals',
        );
      }),
  );

  server.registerTool(
    'find_rooms',
    {
      title: 'Find meeting rooms you can book',
      description:
        'Lists the meeting rooms that appear in your own calendar history, most frequently ' +
        'used first, with the resource address needed to book one.\n\n' +
        'A room is booked by adding its resource address as an attendee — see create_event ' +
        'or update_event\'s addAttendees. Setting the location field does not book anything.\n\n' +
        'This finds rooms you have actually had meetings in. Listing every room in an ' +
        'organisation requires Workspace or Exchange admin rights, which this server does not ' +
        'have — so this works the same way for Google and Microsoft accounts.',
      inputSchema: {
        accounts: z
          .array(z.string())
          .optional()
          .describe('Accounts to look through. Omit for all connected accounts.'),
        daysBack: z
          .number()
          .int()
          .min(1)
          .max(365)
          .default(120)
          .describe('How far back to look for rooms you have used.'),
        nameContains: z
          .string()
          .optional()
          .describe('Filter to rooms whose name contains this text, e.g. "Farm".'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ accounts, daysBack, nameContains }) =>
      guard(async () => {
        const { targets, skipped } = resolveFanoutTargets(user, accounts, 'calendar');
        const needle = nameContains?.toLowerCase();

        const results = await Promise.all(
          targets.map(async (acc) => {
            try {
              const cal = await calendarApi(acc);
              const rooms = await cal.findRoomsInHistory(daysBack, 60);
              return {
                account: acc.email,
                rooms: needle
                  ? rooms.filter((r) => r.name.toLowerCase().includes(needle))
                  : rooms,
              };
            } catch (err) {
              if (err instanceof ReauthRequiredError) {
                return { account: acc.email, error: 'needs_reauth', reauthUrl: err.reauthUrl, rooms: [] };
              }
              return { account: acc.email, error: (err as Error).message, rooms: [] };
            }
          }),
        );

        const problems: AccountProblem[] = results
          .filter((r) => 'error' in r && r.error)
          .map((r) => ({
            account: r.account,
            error: (r as { error: string }).error,
            ...('reauthUrl' in r && r.reauthUrl ? { reauthUrl: r.reauthUrl as string } : {}),
          }));

        const total = results.reduce((n, r) => n + r.rooms.length, 0);

        return partial(
          {
            roomCount: total,
            ...(skipped.length ? { skippedAccounts: skipped } : {}),
            accounts: results,
            howToBook:
              'Add the room\'s email to addAttendees on update_event, or to attendees on ' +
              'create_event. Check it is free first with find_free_time.',
          },
          problems,
          'rooms',
        );
      }),
  );
}
