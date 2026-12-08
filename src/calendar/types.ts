import type { Provider } from '../providers.js';

export interface CalendarSummary {
  id: string;
  summary: string;
  description: string | null;
  timeZone: string | null;
  primary: boolean;
  accessRole: string;
}

export interface AttendeeInfo {
  email: string;
  /** Human name, and for a room the booking name such as "FS-3-Reef (12)". */
  displayName: string | null;
  /**
   * One vocabulary for both providers: needsAction | accepted | declined |
   * tentative. Outlook's own words (none, tentativelyAccepted, …) are mapped
   * onto these so an agent never has to know which mailbox it is looking at.
   */
  responseStatus: string;
  optional: boolean;
  /**
   * True for a meeting room or other bookable resource. Without this an agent
   * cannot tell a room's opaque resource address from a person's, and will
   * happily drop the room when rewriting the attendee list.
   */
  isResource: boolean;
  isOrganizer: boolean;
  isSelf: boolean;
}

export interface EventSummary {
  id: string;
  status: string;
  summary: string;
  description: string | null;
  location: string | null;
  /** ISO 8601 with offset for timed events, or YYYY-MM-DD for all-day events. */
  start: string | null;
  end: string | null;
  allDay: boolean;
  organizer: string | null;
  attendees: AttendeeInfo[];
  /** The resource attendees, split out because "which room is booked" is a question worth answering directly. */
  rooms: AttendeeInfo[];
  /** Google Meet or Teams join link, whichever the account's provider makes. */
  hangoutLink: string | null;
  htmlLink: string | null;
  /** RRULE strings. Outlook's structured pattern is rendered as one for parity. */
  recurrence: string[] | null;
  /** Your own response on this event, when you are an attendee. */
  selfResponseStatus: string | null;
  /** Whether you organise this event. Non-organisers can often still edit. */
  isOrganizer: boolean;
  guestsCanModify: boolean;
  /** Set when this is one occurrence of a repeating event; the id of the series. */
  recurringEventId: string | null;
  isRecurringInstance: boolean;
  /**
   * One vocabulary for both providers: default | public | private |
   * confidential. Outlook's sensitivity words are mapped (normal → default);
   * its "personal" level has no Google equivalent and passes through as-is.
   */
  visibility: string;
  /**
   * Present (and true) only when you organise the event, it has at least one
   * person as guest, and you are not on its guest list — the state an event
   * created through the API is left in, since only Google's own UI adds the
   * creator. update_event's includeOrganizer repairs it.
   */
  organizerMissingFromGuests?: true;
}

export interface EventInput {
  summary: string;
  description?: string;
  location?: string;
  /** ISO 8601 datetime, or YYYY-MM-DD for an all-day event. */
  start: string;
  end: string;
  timeZone?: string;
  attendees?: string[];
  /** Attendees marked optional — invited, but shown as optional in the client. */
  optionalAttendees?: string[];
  addConference?: boolean;
  recurrence?: string[];
  /**
   * Who may see the event's details. Google takes these words directly;
   * Outlook stores them as sensitivity, where "public" does not exist and is
   * written as normal — the tool layer says so when that happens.
   */
  visibility?: 'default' | 'public' | 'private' | 'confidential';
  /**
   * Put the account itself on the guest list as accepted, as calendar apps do
   * for whoever creates a meeting. Only acted on where the provider needs it.
   */
  includeOrganizer?: boolean;
}

/** What happened to the organiser's own place on the guest list. */
export interface OrganizerOutcome {
  added: boolean;
  /** Why not, or what the provider does instead, for the response's notes. */
  note?: string;
}

export interface AttendeeChange {
  /** Addresses to add. A room is added by its resource address, like anyone else. */
  add?: string[];
  /**
   * Addresses to invite as optional. An address already on the event as
   * required is flipped to optional rather than invited twice.
   */
  addOptional?: string[];
  /** Addresses to remove. */
  remove?: string[];
  /** Replace the entire list. Mutually exclusive with add/remove. */
  replace?: string[];
  /** Add the account itself as accepted when it organises the event but is missing. */
  includeOrganizer?: boolean;
}

export interface FreeBusySlot {
  start: string;
  end: string;
}

export type SendUpdates = 'all' | 'externalOnly' | 'none';

export interface ListEventsParams {
  calendarId: string;
  timeMin?: string;
  timeMax?: string;
  query?: string;
  maxResults: number;
}

export interface RoomUsage {
  email: string;
  name: string;
  timesSeen: number;
  lastSeen: string | null;
}

/** Everything the calendar tools need, with the provider hidden behind it. */
export interface CalendarApi {
  readonly provider: Provider;
  readonly accountEmail: string;

  listCalendars(): Promise<CalendarSummary[]>;
  listEvents(params: ListEventsParams): Promise<EventSummary[]>;
  getEvent(calendarId: string, eventId: string): Promise<EventSummary>;
  createEvent(
    calendarId: string,
    input: EventInput,
    sendUpdates: SendUpdates,
  ): Promise<{ event: EventSummary; organizer?: OrganizerOutcome }>;
  updateEvent(
    calendarId: string,
    eventId: string,
    input: Partial<EventInput>,
    sendUpdates: SendUpdates,
  ): Promise<EventSummary>;
  deleteEvent(calendarId: string, eventId: string, sendUpdates: SendUpdates): Promise<void>;
  respondToEvent(
    calendarId: string,
    eventId: string,
    response: 'accepted' | 'declined' | 'tentative',
    comment?: string,
  ): Promise<EventSummary>;
  changeAttendees(
    calendarId: string,
    eventId: string,
    change: AttendeeChange,
    sendUpdates: SendUpdates,
  ): Promise<{
    event: EventSummary;
    added: string[];
    removed: string[];
    /** Existing attendees flipped to optional by addOptional. */
    madeOptional: string[];
    unchanged: number;
    /** Set when includeOrganizer was asked for. */
    organizer?: OrganizerOutcome;
  }>;
  freeBusy(
    calendarIds: string[],
    timeMin: string,
    timeMax: string,
  ): Promise<Record<string, FreeBusySlot[]>>;
  findRoomsInHistory(daysBack: number, daysForward: number): Promise<RoomUsage[]>;
}
