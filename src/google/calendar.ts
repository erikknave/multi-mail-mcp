import { google, type calendar_v3 } from 'googleapis';
import type { OAuth2Client } from 'google-auth-library';
import type {
  AttendeeChange,
  AttendeeInfo,
  CalendarApi,
  CalendarSummary,
  EventInput,
  EventSummary,
  FreeBusySlot,
  ListEventsParams,
  OrganizerOutcome,
  RoomUsage,
  SendUpdates,
} from '../calendar/types.js';

export type {
  AttendeeChange,
  AttendeeInfo,
  CalendarSummary,
  EventInput,
  EventSummary,
  FreeBusySlot,
};

export function calendarFor(auth: OAuth2Client): calendar_v3.Calendar {
  return google.calendar({ version: 'v3', auth });
}

function whenOf(d: calendar_v3.Schema$EventDateTime | undefined): {
  value: string | null;
  allDay: boolean;
} {
  if (!d) return { value: null, allDay: false };
  if (d.dateTime) return { value: d.dateTime, allDay: false };
  if (d.date) return { value: d.date, allDay: true };
  return { value: null, allDay: false };
}

export function toEventSummary(e: calendar_v3.Schema$Event): EventSummary {
  const start = whenOf(e.start);
  const end = whenOf(e.end);
  const attendees: AttendeeInfo[] = (e.attendees ?? []).map((a) => ({
    email: a.email ?? '',
    displayName: a.displayName ?? null,
    responseStatus: a.responseStatus ?? 'needsAction',
    optional: a.optional ?? false,
    isResource: a.resource ?? false,
    isOrganizer: a.organizer ?? false,
    isSelf: a.self ?? false,
  }));
  const self = (e.attendees ?? []).find((a) => a.self);
  const organizerMissing =
    (e.organizer?.self ?? false) &&
    !self &&
    attendees.some((a) => !a.isResource && !a.isSelf);

  return {
    id: e.id ?? '',
    status: e.status ?? 'confirmed',
    summary: e.summary ?? '(no title)',
    description: e.description ?? null,
    location: e.location ?? null,
    start: start.value,
    end: end.value,
    allDay: start.allDay,
    organizer: e.organizer?.email ?? null,
    attendees,
    rooms: attendees.filter((a) => a.isResource),
    hangoutLink: e.hangoutLink ?? null,
    htmlLink: e.htmlLink ?? null,
    recurrence: e.recurrence ?? null,
    selfResponseStatus: self?.responseStatus ?? null,
    isOrganizer: e.organizer?.self ?? false,
    guestsCanModify: e.guestsCanModify ?? false,
    recurringEventId: e.recurringEventId ?? null,
    isRecurringInstance: !!e.recurringEventId,
    visibility: e.visibility ?? 'default',
    ...(organizerMissing ? { organizerMissingFromGuests: true as const } : {}),
  };
}

export async function listCalendars(cal: calendar_v3.Calendar): Promise<CalendarSummary[]> {
  const res = await cal.calendarList.list({ maxResults: 250 });
  return (res.data.items ?? []).map((c) => ({
    id: c.id ?? '',
    summary: c.summary ?? '',
    description: c.description ?? null,
    timeZone: c.timeZone ?? null,
    primary: c.primary ?? false,
    accessRole: c.accessRole ?? 'reader',
  }));
}

export async function listEvents(
  cal: calendar_v3.Calendar,
  params: ListEventsParams,
): Promise<EventSummary[]> {
  const res = await cal.events.list({
    calendarId: params.calendarId,
    timeMin: params.timeMin,
    timeMax: params.timeMax,
    q: params.query,
    maxResults: params.maxResults,
    // Expands recurring events into individual occurrences, which is almost
    // always what a caller asking "what's on Tuesday" actually wants.
    singleEvents: true,
    orderBy: 'startTime',
  });
  return (res.data.items ?? []).map(toEventSummary);
}

export async function getEvent(
  cal: calendar_v3.Calendar,
  calendarId: string,
  eventId: string,
): Promise<EventSummary> {
  const res = await cal.events.get({ calendarId, eventId });
  return toEventSummary(res.data);
}

function toEventDateTime(
  value: string,
  timeZone: string | undefined,
): calendar_v3.Schema$EventDateTime {
  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  if (isDateOnly) return { date: value };
  return { dateTime: value, ...(timeZone ? { timeZone } : {}) };
}

const norm = (e: string) => e.trim().toLowerCase();

function isRoomAddress(email: string): boolean {
  return /@resource\.calendar\.google\.com$/i.test(email.trim());
}

/**
 * Whether to put the account on the guest list of an event it is creating.
 *
 * Google's own UI adds the creator as an accepted guest; the API saves exactly
 * the list it is given, so guests got an invitation without the person who
 * called the meeting. This mirrors the UI: only when someone other than a room
 * is invited, and only in the account's own calendar — in a shared calendar the
 * calendar is the organiser, and adding the account would invite it.
 */
export function planOrganizer(
  input: Pick<EventInput, 'attendees' | 'optionalAttendees' | 'includeOrganizer'>,
  calendarId: string,
  accountEmail: string,
): OrganizerOutcome {
  if (input.includeOrganizer === false) return { added: false };
  const guests = [...(input.attendees ?? []), ...(input.optionalAttendees ?? [])];
  const self = norm(accountEmail);
  if (!guests.some((g) => norm(g) !== self && !isRoomAddress(g))) return { added: false };
  if (calendarId !== 'primary' && norm(calendarId) !== self) {
    return {
      added: false,
      note:
        `Not added ${accountEmail} as a guest: this calendar is not the account's own, ` +
        'so the calendar itself is the organiser.',
    };
  }
  return {
    added: true,
    note: `Added ${accountEmail} as a guest (accepted), as Google Calendar does for the organiser.`,
  };
}

function toRequestBody(input: EventInput, organizerEmail?: string): calendar_v3.Schema$Event {
  const self = organizerEmail ? norm(organizerEmail) : null;
  const attendees: calendar_v3.Schema$EventAttendee[] = [
    ...(input.attendees ?? []).map((email) => ({ email })),
    ...(input.optionalAttendees ?? []).map((email) => ({ email, optional: true })),
  ];
  if (self) {
    const mine = attendees.filter((a) => norm(a.email ?? '') === self);
    if (mine.length) {
      // Named by the caller already: keep one entry, now accepted.
      const kept = { ...(mine.find((a) => !a.optional) ?? mine[0]!), responseStatus: 'accepted' };
      attendees.splice(0, attendees.length, kept, ...attendees.filter((a) => norm(a.email ?? '') !== self));
    } else {
      attendees.unshift({ email: organizerEmail!, responseStatus: 'accepted' });
    }
  }
  return {
    summary: input.summary,
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.location !== undefined ? { location: input.location } : {}),
    start: toEventDateTime(input.start, input.timeZone),
    end: toEventDateTime(input.end, input.timeZone),
    ...(attendees.length ? { attendees } : {}),
    ...(input.recurrence?.length ? { recurrence: input.recurrence } : {}),
    ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
    ...(input.addConference
      ? {
          conferenceData: {
            createRequest: {
              requestId: `mmcp-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
              conferenceSolutionKey: { type: 'hangoutsMeet' },
            },
          },
        }
      : {}),
  };
}

export async function createEvent(
  cal: calendar_v3.Calendar,
  calendarId: string,
  input: EventInput,
  sendUpdates: SendUpdates,
  accountEmail: string,
): Promise<{ event: EventSummary; organizer?: OrganizerOutcome }> {
  const organizer = planOrganizer(input, calendarId, accountEmail);
  // Added in the insert itself, not patched in afterwards, so the first
  // invitation already shows the organiser and nobody is emailed twice.
  const res = await cal.events.insert({
    calendarId,
    sendUpdates,
    conferenceDataVersion: input.addConference ? 1 : 0,
    requestBody: toRequestBody(input, organizer.added ? accountEmail : undefined),
  });
  return {
    event: toEventSummary(res.data),
    ...(organizer.added || organizer.note ? { organizer } : {}),
  };
}

type AttendeeChangeResult = Awaited<ReturnType<CalendarApi['changeAttendees']>>;

/**
 * Applies attendee changes by merging against the event's current list.
 *
 * The Calendar API only accepts a whole attendee array, so a naive "change the
 * attendees" rewrites everyone as `{email}` — which silently drops the booked
 * room, discards every RSVP, and re-invites people who had already accepted.
 * Merging keeps each existing attendee object untouched, so only the people you
 * named actually change.
 */
export async function changeAttendees(
  cal: calendar_v3.Calendar,
  calendarId: string,
  eventId: string,
  change: AttendeeChange,
  sendUpdates: SendUpdates,
  accountEmail: string,
): Promise<AttendeeChangeResult> {
  const current = await cal.events.get({ calendarId, eventId });
  const existing = current.data.attendees ?? [];

  let next: calendar_v3.Schema$EventAttendee[];
  const added: string[] = [];
  const removed: string[] = [];
  const madeOptional: string[] = [];

  if (change.replace) {
    const wanted = change.replace.map(norm);
    // Carry over the full object for anyone who survives the replacement, so
    // their response status and resource flag are preserved.
    next = wanted.map((email) => {
      const kept = existing.find((a) => norm(a.email ?? '') === email);
      if (kept) return kept;
      added.push(email);
      return { email };
    });
    for (const a of existing) {
      if (!wanted.includes(norm(a.email ?? ''))) removed.push(a.email ?? '');
    }
  } else {
    const toRemove = new Set((change.remove ?? []).map(norm));
    next = existing.filter((a) => {
      const drop = toRemove.has(norm(a.email ?? ''));
      if (drop) removed.push(a.email ?? '');
      return !drop;
    });
    for (const email of change.add ?? []) {
      const normalized = norm(email);
      if (next.some((a) => norm(a.email ?? '') === normalized)) continue;
      next.push({ email: normalized });
      added.push(normalized);
    }
  }

  // Optional is applied last so it composes with add and replace alike:
  // someone just added becomes optional in the same request, and someone
  // already on the event is flipped rather than invited a second time.
  for (const email of change.addOptional ?? []) {
    const normalized = norm(email);
    const index = next.findIndex((a) => norm(a.email ?? '') === normalized);
    if (index === -1) {
      next.push({ email: normalized, optional: true });
      added.push(normalized);
    } else if (!next[index]!.optional) {
      // The existing object is kept whole — its RSVP survives the flip.
      next[index] = { ...next[index]!, optional: true };
      madeOptional.push(normalized);
    }
  }

  let organizer: OrganizerOutcome | undefined;
  if (change.includeOrganizer) {
    const isMe = (a: calendar_v3.Schema$EventAttendee) =>
      !!a.self || norm(a.email ?? '') === norm(accountEmail);
    if (!current.data.organizer?.self) {
      organizer = { added: false, note: `Not added: ${accountEmail} does not organise this event.` };
    } else if (next.some(isMe)) {
      organizer = { added: false, note: `${accountEmail} is already on the guest list.` };
    } else {
      // A replacement that dropped the organiser gets its old entry back, RSVP and all.
      const previous = existing.find(isMe);
      if (previous) removed.splice(removed.indexOf(previous.email ?? ''), 1);
      next.unshift(previous ?? { email: accountEmail, responseStatus: 'accepted' });
      organizer = { added: true, note: `Added ${accountEmail} as a guest (accepted).` };
    }
  }

  // A repair that turns out to have nothing to repair is not written: with
  // sendUpdates "all" Google would email every guest about no change at all.
  const unchangedList =
    !!organizer && !organizer.added &&
    !change.replace && !added.length && !removed.length && !madeOptional.length;
  const res = unchangedList
    ? current
    : await cal.events.patch({
        calendarId,
        eventId,
        sendUpdates,
        requestBody: { attendees: next },
      });

  return {
    event: toEventSummary(res.data),
    added,
    removed,
    madeOptional,
    unchanged: next.length - added.length - (organizer?.added ? 1 : 0),
    ...(organizer ? { organizer } : {}),
  };
}

/**
 * Meeting rooms seen in the user's own calendar history.
 *
 * Listing an organisation's rooms properly needs the Admin SDK and admin
 * rights, which an ordinary user does not have. Rooms the person has actually
 * booked before are both obtainable without any extra permission and, in
 * practice, the ones they want again.
 */
export async function findRoomsInHistory(
  cal: calendar_v3.Calendar,
  daysBack: number,
  daysForward: number,
): Promise<RoomUsage[]> {
  const res = await cal.events.list({
    calendarId: 'primary',
    timeMin: new Date(Date.now() - daysBack * 86400000).toISOString(),
    timeMax: new Date(Date.now() + daysForward * 86400000).toISOString(),
    singleEvents: true,
    orderBy: 'startTime',
    maxResults: 2500,
  });

  const rooms = new Map<string, RoomUsage>();

  for (const event of res.data.items ?? []) {
    const when = event.start?.dateTime ?? event.start?.date ?? null;
    for (const a of event.attendees ?? []) {
      if (!a.resource || !a.email) continue;
      const found = rooms.get(a.email);
      if (found) {
        found.timesSeen++;
        if (when && (!found.lastSeen || when > found.lastSeen)) found.lastSeen = when;
        if (a.displayName && found.name === a.email) found.name = a.displayName;
      } else {
        rooms.set(a.email, {
          email: a.email,
          name: a.displayName ?? a.email,
          timesSeen: 1,
          lastSeen: when,
        });
      }
    }
  }

  return [...rooms.values()].sort((a, b) => b.timesSeen - a.timesSeen);
}

export async function updateEvent(
  cal: calendar_v3.Calendar,
  calendarId: string,
  eventId: string,
  input: Partial<EventInput>,
  sendUpdates: SendUpdates,
): Promise<EventSummary> {
  // patch, not update: callers should be able to change only the fields they name.
  const body: calendar_v3.Schema$Event = {};
  if (input.summary !== undefined) body.summary = input.summary;
  if (input.description !== undefined) body.description = input.description;
  if (input.location !== undefined) body.location = input.location;
  if (input.start !== undefined) body.start = toEventDateTime(input.start, input.timeZone);
  if (input.end !== undefined) body.end = toEventDateTime(input.end, input.timeZone);
  if (input.attendees !== undefined) body.attendees = input.attendees.map((email) => ({ email }));
  if (input.optionalAttendees !== undefined) {
    const optional = input.optionalAttendees.map((email) => ({ email, optional: true }));
    body.attendees = [...(body.attendees ?? []), ...optional];
  }
  if (input.recurrence !== undefined) body.recurrence = input.recurrence;
  if (input.visibility !== undefined) body.visibility = input.visibility;

  const res = await cal.events.patch({ calendarId, eventId, sendUpdates, requestBody: body });
  return toEventSummary(res.data);
}

export async function deleteEvent(
  cal: calendar_v3.Calendar,
  calendarId: string,
  eventId: string,
  sendUpdates: SendUpdates,
): Promise<void> {
  await cal.events.delete({ calendarId, eventId, sendUpdates });
}

export async function respondToEvent(
  cal: calendar_v3.Calendar,
  calendarId: string,
  eventId: string,
  response: 'accepted' | 'declined' | 'tentative',
  comment?: string,
): Promise<EventSummary> {
  const current = await cal.events.get({ calendarId, eventId });
  const attendees = current.data.attendees ?? [];
  const selfIndex = attendees.findIndex((a) => a.self);
  if (selfIndex === -1) {
    throw new Error(
      'You are not listed as an attendee on this event, so there is no invitation to respond to.',
    );
  }
  attendees[selfIndex] = {
    ...attendees[selfIndex],
    responseStatus: response,
    ...(comment ? { comment } : {}),
  };

  const res = await cal.events.patch({
    calendarId,
    eventId,
    sendUpdates: 'all',
    requestBody: { attendees },
  });
  return toEventSummary(res.data);
}

export async function freeBusy(
  cal: calendar_v3.Calendar,
  calendarIds: string[],
  timeMin: string,
  timeMax: string,
): Promise<Record<string, FreeBusySlot[]>> {
  const res = await cal.freebusy.query({
    requestBody: {
      timeMin,
      timeMax,
      items: calendarIds.map((id) => ({ id })),
    },
  });
  const out: Record<string, FreeBusySlot[]> = {};
  for (const [id, value] of Object.entries(res.data.calendars ?? {})) {
    out[id] = (value.busy ?? []).map((b) => ({ start: b.start ?? '', end: b.end ?? '' }));
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * Provider adapter
 * ------------------------------------------------------------------ */

/** Presents a Google Calendar client through the provider-neutral interface. */
export function googleCalendarApi(cal: calendar_v3.Calendar, accountEmail: string): CalendarApi {
  return {
    provider: 'google',
    accountEmail,
    listCalendars: () => listCalendars(cal),
    listEvents: (params) => listEvents(cal, params),
    getEvent: (calendarId, eventId) => getEvent(cal, calendarId, eventId),
    createEvent: (calendarId, input, sendUpdates) =>
      createEvent(cal, calendarId, input, sendUpdates, accountEmail),
    updateEvent: (calendarId, eventId, input, sendUpdates) =>
      updateEvent(cal, calendarId, eventId, input, sendUpdates),
    deleteEvent: (calendarId, eventId, sendUpdates) =>
      deleteEvent(cal, calendarId, eventId, sendUpdates),
    respondToEvent: (calendarId, eventId, response, comment) =>
      respondToEvent(cal, calendarId, eventId, response, comment),
    changeAttendees: (calendarId, eventId, change, sendUpdates) =>
      changeAttendees(cal, calendarId, eventId, change, sendUpdates, accountEmail),
    freeBusy: (calendarIds, timeMin, timeMax) => freeBusy(cal, calendarIds, timeMin, timeMax),
    findRoomsInHistory: (daysBack, daysForward) =>
      findRoomsInHistory(cal, daysBack, daysForward),
  };
}
