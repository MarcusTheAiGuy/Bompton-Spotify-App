import { createHmac, timingSafeEqual } from "node:crypto";
import type { ClaudeEmailRequest, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { CREW_TIME_ZONE, latestAddBy, type CrewMember } from "@/lib/bompton";
import { loadBomptonDataFromDb } from "@/lib/bompton-playlist-db";
import { loadCrew } from "@/lib/crew";
import { renderBlocks, type Block, type WrittenBody } from "@/lib/email-blocks";
import {
  renderFridayReminderEmail,
  sendFridayReminderEmail,
  type FridayReminderEmailInput,
} from "@/lib/friday-reminder-email";
import { findLateAdders } from "@/lib/late-add-detection";
import {
  renderLateAddEmail,
  sendLateAddEmail,
  type LateAddEmailInput,
} from "@/lib/late-add-email";
import {
  appendRecentPlays,
  summarizeListening,
  type ListeningSummary,
} from "@/lib/listening-history";
import { getRecentlyPlayed, type SpotifyPlaylistTrack } from "@/lib/spotify";
import { displayCrewName } from "@/lib/spotify-user-names";

// Reminder emails written by a Claude scheduled task, on the owner's Claude
// plan. docs/claude-emails.md has the whole story and the setup. In short:
//
//   1. When a late-add roast or the Friday reminder is due, the app saves what
//      the email is for as a ClaudeEmailRequest (the persona whose turn it is,
//      and a fact sheet of up-to-date listening) and fires the task's API
//      trigger with a signed link to that request as the only payload.
//   2. The task's session reads the request from the link, writes the body in
//      the persona's voice, and posts it back to the same link.
//   3. The app checks it and sends it through Resend under the persona's
//      subject, like any pre-written one, and records the send in
//      LateAddNotification or FridayReminderNotification as usual.
//
// The pre-written persona goes out instead when the task can't be asked (not
// set up, out of usage, unreachable: the caller sends it at once), when the
// session gives up, or when nothing usable has come back within
// ANSWER_WITHIN_MS (at the next late-add check: the daily cron, or anyone
// opening the dashboard).

const ANSWER_WITHIN_MS = 30 * 60_000;
// A send takes seconds; one still "sending" after this was cut off.
const SEND_CUT_OFF_AFTER_MS = 10 * 60_000;
// A Friday reminder that missed its answer still goes out the same day (the
// daily cron runs two hours after the Friday one), but not the day after.
const FRIDAY_FALLBACK_WITHIN_MS = 12 * 60 * 60_000;
const FIRE_TIMEOUT_MS = 15_000;
// The routine fire endpoint's contract, as the To-Do app's Worker uses it.
const FIRE_HEADERS = {
  "anthropic-beta": "experimental-cc-routine-2026-04-01",
  "anthropic-version": "2023-06-01",
};
const RECENT_PLAYS = 50;
const TOP_ITEMS = 10;
const EARLIER_EMAILS = 5;
const DAY_MS = 24 * 60 * 60_000;

const MISSING_TABLE =
  "ClaudeEmailRequest table doesn't exist yet. Visit /troubleshooting and click 'Initialize ClaudeEmailRequest table'.";

export type Reply = { status: number; body: Record<string, unknown> };

function errorText(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function toJson(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

// ---------------------------------------------------------------------------
// Set-up: the task's API trigger, and the link handed to it.
// ---------------------------------------------------------------------------

function fireConfig(): { url: string; token: string } | null {
  const url = process.env.CLAUDE_EMAIL_FIRE_URL?.trim();
  const token = process.env.CLAUDE_EMAIL_FIRE_TOKEN?.trim();
  return url && token ? { url, token } : null;
}

export function claudeEmailsConfigured(): boolean {
  return fireConfig() !== null;
}

// Where the session can reach this app.
function appBaseUrl(): string | null {
  const production = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  if (production) return `https://${production}`;
  const configured = (process.env.NEXTAUTH_URL ?? process.env.AUTH_URL)?.trim();
  return configured ? configured.replace(/\/+$/, "") : null;
}

// The link is signed with the Auth.js secret, like the crew-export link, so
// only this deployment can make one and the session needs no key of its own.
const NO_SECRET =
  "NEXTAUTH_SECRET (or AUTH_SECRET) is not set, so the link handed to Claude can't be signed or checked. Set it in the Vercel project's environment variables and redeploy.";

function linkSecret(): string | undefined {
  return process.env.NEXTAUTH_SECRET ?? process.env.AUTH_SECRET;
}

function signature(id: string): string {
  const secret = linkSecret();
  if (!secret) throw new Error(NO_SECRET);
  return createHmac("sha256", secret).update(`claude-email:${id}`).digest("hex");
}

// Requests still on their way: waiting for Claude, or being sent. A send
// still "sending" after SEND_CUT_OFF_AFTER_MS was cut off, so it no longer
// holds anything up; settleOverdueRequests marks it failed.
function inFlight(): Prisma.ClaudeEmailRequestWhereInput {
  return {
    preview: false,
    OR: [
      { status: "waiting" },
      {
        status: "sending",
        claimedAt: { gte: new Date(Date.now() - SEND_CUT_OFF_AFTER_MS) },
      },
    ],
  };
}

// Null when the link is good; otherwise what is wrong with it.
export function claudeEmailLinkProblem(id: string, sig: string | null): string | null {
  if (!sig) {
    return "The link is missing its `sig` parameter — it was probably cut off when it was copied.";
  }
  const expected = Buffer.from(signature(id));
  const given = Buffer.from(sig);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return "The link's signature doesn't match. It was edited or cut off, or NEXTAUTH_SECRET has changed since the email was asked for.";
  }
  return null;
}

// ---------------------------------------------------------------------------
// The fact sheet: what Claude is given to write from. Names, never emails.
// ---------------------------------------------------------------------------

// "Thursday, Dec 3, 3:50 PM", in the crew's time zone.
function formatLocal(date: Date): string {
  return date.toLocaleString("en-US", {
    weekday: "long",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: CREW_TIME_ZONE,
  });
}

// Fridays are stored as UTC midnight of their date.
function formatFriday(date: Date): string {
  return date.toLocaleDateString("en-US", {
    weekday: "long",
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

// Saves Spotify's last 50 plays for a member to the play log, so what the
// email reads is as fresh as Spotify allows. A failure leaves the log as it
// was.
export async function refreshRecentPlays(userId: string): Promise<void> {
  try {
    const recent = await getRecentlyPlayed(userId);
    await appendRecentPlays(userId, recent.items ?? []);
  } catch (error) {
    console.error("[claude-email.refresh-plays.failed]", {
      userId,
      message: errorText(error),
    });
  }
}

// One piece of the fact sheet. A piece that can't be read is null, and the
// email is written without it.
async function piece<T>(label: string, read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    console.error("[claude-email.facts.failed]", { label, message: errorText(error) });
    return null;
  }
}

async function recentPlays(userId: string, take = RECENT_PLAYS): Promise<string[]> {
  const plays = await prisma.listeningPlay.findMany({
    where: { userId },
    orderBy: { playedAt: "desc" },
    take,
    select: { trackName: true, trackArtist: true, playedAt: true },
  });
  return plays.map(
    (p) => `${p.trackName} by ${p.trackArtist}, ${formatLocal(p.playedAt)}`,
  );
}

// The newest snapshot of a top list, best first. Spotify's "short" lists
// cover about the last four weeks.
async function topList(userId: string, kind: string): Promise<string[]> {
  const snapshot = await prisma.listeningSnapshot.findFirst({
    where: { userId, kind },
    orderBy: { day: "desc" },
    select: { data: true },
  });
  const items = Array.isArray(snapshot?.data) ? snapshot.data : [];
  return items.slice(0, TOP_ITEMS).map((raw) => {
    const item = (raw ?? {}) as { name?: unknown; artists?: unknown };
    return item.artists ? `${item.name} by ${item.artists}` : String(item.name);
  });
}

function listeningFacts(listening: ListeningSummary | null) {
  if (!listening) return null;
  return {
    plays: listening.plays,
    topArtist: listening.topArtist,
    topTrack: listening.topTrack,
    lastPlayed: {
      title: listening.lastPlayed.title,
      artist: listening.lastPlayed.artist,
      when: formatLocal(listening.lastPlayed.at),
    },
  };
}

function addFacts(add: { title: string; artist: string; addedAt: Date } | null) {
  return add && { title: add.title, artist: add.artist, when: formatLocal(add.addedAt) };
}

async function lateAddFacts(input: LateAddEmailInput) {
  const userId = input.offender.id;
  return {
    now: formatLocal(new Date()),
    season: input.bomptonYear,
    crew: input.crew.map(displayCrewName),
    offender: displayCrewName(input.offender),
    fridaysBehind: input.weeksBehind,
    missedFridays: input.missedFridays.map(formatFriday),
    standings: input.standings.map((s) => ({
      name: displayCrewName(s.member),
      fridaysBehind: s.missedCount,
    })),
    roastsThisSeasonCountingThisOne: input.roastNumber,
    lastAdd: addFacts(input.lastAdd),
    loggedSinceFirstMissedFriday: listeningFacts(input.listening),
    recentPlays: await piece("recent plays", () => recentPlays(userId)),
    topTracksLastFourWeeks: await piece("top tracks", () =>
      topList(userId, "top-tracks-short"),
    ),
    topArtistsLastFourWeeks: await piece("top artists", () =>
      topList(userId, "top-artists-short"),
    ),
    playlistLinkOnFile: input.playlistUrl !== null,
  };
}

async function fridayFacts(
  input: FridayReminderEmailInput,
  crew: CrewMember[],
  seasonTracks: SpotifyPlaylistTrack[],
) {
  const weekAgo = new Date(Date.now() - 7 * DAY_MS);
  const members = [];
  // One member at a time, so the Spotify calls don't burst.
  for (const member of crew) {
    await refreshRecentPlays(member.id);
    members.push({
      name: displayCrewName(member),
      lastAdd: addFacts(latestAddBy(member, seasonTracks)),
      loggedLastSevenDays: listeningFacts(
        await piece("week of plays", () => summarizeListening(member.id, weekAgo)),
      ),
      recentPlays: await piece("recent plays", () => recentPlays(member.id, 15)),
      topTracksLastFourWeeks: await piece("top tracks", () =>
        topList(member.id, "top-tracks-short"),
      ),
      topArtistsLastFourWeeks: await piece("top artists", () =>
        topList(member.id, "top-artists-short"),
      ),
    });
  }
  return {
    now: formatLocal(new Date()),
    season: input.bomptonYear,
    crew: crew.map(displayCrewName),
    friday: formatFriday(input.fridayDate),
    weekOfFiftyTwo: input.week,
    owedCountingToday: input.owed,
    closedSeasons: input.closedSeasons,
    members,
    playlistLinkOnFile: input.playlistUrl !== null,
  };
}

// ---------------------------------------------------------------------------
// Asking.
// ---------------------------------------------------------------------------

export type EmailToWrite =
  | { kind: "late-add"; input: LateAddEmailInput }
  | {
      kind: "friday";
      input: FridayReminderEmailInput;
      crew: CrewMember[];
      seasonTracks: SpotifyPlaylistTrack[];
    };

export type AskResult =
  | { asked: true; requestId: string }
  | { asked: false; reason: string };

// Saves the request and fires the task. When it can't (`asked: false`), the
// caller sends the pre-written email at once, as it always did. A test
// (`preview`) is written and kept, and sent to nobody.
export async function askClaudeToWrite(
  email: EmailToWrite,
  { preview = false }: { preview?: boolean } = {},
): Promise<AskResult> {
  const config = fireConfig();
  if (!config) {
    return {
      asked: false,
      reason:
        "CLAUDE_EMAIL_FIRE_URL and CLAUDE_EMAIL_FIRE_TOKEN aren't both set, so Claude-written emails are off. docs/claude-emails.md says how to set them up.",
    };
  }
  const baseUrl = appBaseUrl();
  if (!baseUrl) {
    return {
      asked: false,
      reason:
        "Can't tell this app's public address, so there is no link to hand Claude. Set NEXTAUTH_URL to it (e.g. https://bompton.example.com) in the Vercel project and redeploy.",
    };
  }
  if (!linkSecret()) return { asked: false, reason: NO_SECRET };

  let request: ClaudeEmailRequest | undefined;
  try {
    const rendered =
      email.kind === "late-add"
        ? renderLateAddEmail(email.input)
        : renderFridayReminderEmail(email.input);
    // Saved before the slow part, so that a second check running at the same
    // moment (two dashboards opening together) finds it.
    request = await prisma.claudeEmailRequest.create({
      data: {
        kind: email.kind,
        preview,
        userId: email.kind === "late-add" ? email.input.offender.id : null,
        weekOf: email.kind === "friday" ? email.input.fridayDate : null,
        personaKey: rendered.personaKey,
        subject: rendered.subject,
        input: toJson(email.input),
        facts: {},
      },
    });
    // Of two requests for the same email, the earlier one goes ahead.
    if (!preview) {
      const first = await prisma.claudeEmailRequest.findFirst({
        where: {
          ...inFlight(),
          kind: email.kind,
          ...(email.kind === "late-add"
            ? { userId: request.userId }
            : { weekOf: request.weekOf }),
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true },
      });
      if (first && first.id !== request.id) {
        await prisma.claudeEmailRequest.delete({ where: { id: request.id } });
        return { asked: true, requestId: first.id };
      }
    }
    const facts =
      email.kind === "late-add"
        ? await lateAddFacts(email.input)
        : await fridayFacts(email.input, email.crew, email.seasonTracks);
    await prisma.claudeEmailRequest.update({
      where: { id: request.id },
      data: { facts: toJson(facts) },
    });
  } catch (error) {
    const message = errorText(error);
    console.error("[claude-email.create.failed]", { kind: email.kind, message });
    const reason = /does not exist/i.test(message)
      ? MISSING_TABLE
      : `Couldn't save the request for Claude: ${message}. Check DATABASE_URL.`;
    // The caller sends the pre-written email now, so this one must not wait.
    if (request) await settle(request.id, { status: "refused", note: reason });
    return { asked: false, reason };
  }

  const link = `${baseUrl}/api/claude-email/${request.id}?sig=${signature(request.id)}`;
  let refusal: string | null = null;
  let sessionUrl: string | null = null;
  try {
    const response = await fetch(config.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.token}`,
        "Content-Type": "application/json",
        ...FIRE_HEADERS,
      },
      body: JSON.stringify({ text: link }),
      signal: AbortSignal.timeout(FIRE_TIMEOUT_MS),
    });
    if (response.ok) {
      const body = (await response.json().catch(() => null)) as {
        claude_code_session_url?: unknown;
      } | null;
      const url = body?.claude_code_session_url;
      if (typeof url === "string" && url.startsWith("https://claude.ai/")) {
        sessionUrl = url;
      }
    } else {
      const detail = (await response.text().catch(() => "")).slice(0, 300);
      refusal = `The scheduled task's API trigger refused (HTTP ${response.status})${detail ? `: ${detail}` : ""}. A 429 is most likely the Claude plan's usage limit; a 401 or 404 means CLAUDE_EMAIL_FIRE_TOKEN or CLAUDE_EMAIL_FIRE_URL is wrong.`;
    }
  } catch (error) {
    refusal = `Couldn't reach the scheduled task's API trigger: ${errorText(error)}. Check CLAUDE_EMAIL_FIRE_URL.`;
  }

  try {
    await prisma.claudeEmailRequest.update({
      where: { id: request.id },
      data: refusal
        ? { status: "refused", note: refusal, settledAt: new Date() }
        : { sessionUrl },
    });
  } catch (error) {
    console.error("[claude-email.record-fire.failed]", {
      id: request.id,
      message: errorText(error),
    });
  }
  if (refusal) {
    console.error("[claude-email.fire.refused]", { id: request.id, refusal });
    return { asked: false, reason: refusal };
  }
  console.log("[claude-email.asked]", {
    id: request.id,
    kind: email.kind,
    personaKey: request.personaKey,
    preview,
  });
  return { asked: true, requestId: request.id };
}

// Late-add roasts Claude is still writing, by offender: an offender with one
// is not asked again, and its persona counts as taken.
export async function lateAddRoastsInFlight(): Promise<
  Map<string, { personaKey: string; askedAt: Date }>
> {
  const roasts = new Map<string, { personaKey: string; askedAt: Date }>();
  try {
    const rows = await prisma.claudeEmailRequest.findMany({
      where: { ...inFlight(), kind: "late-add" },
      select: { userId: true, personaKey: true, createdAt: true },
    });
    for (const row of rows) {
      if (row.userId) {
        roasts.set(row.userId, { personaKey: row.personaKey, askedAt: row.createdAt });
      }
    }
  } catch (error) {
    const message = errorText(error);
    if (!/does not exist/i.test(message)) {
      console.error("[claude-email.in-flight.failed]", { message });
    }
  }
  return roasts;
}

// Whether Claude is still writing the reminder for this Friday.
export async function fridayReminderInFlight(weekOf: Date): Promise<boolean> {
  try {
    const row = await prisma.claudeEmailRequest.findFirst({
      where: { ...inFlight(), kind: "friday", weekOf },
      select: { id: true },
    });
    return row !== null;
  } catch (error) {
    const message = errorText(error);
    if (!/does not exist/i.test(message)) {
      console.error("[claude-email.in-flight.failed]", { message });
    }
    return false;
  }
}

// ---------------------------------------------------------------------------
// The session's side: reading the request, and sending the email back.
// ---------------------------------------------------------------------------

function reviveLateAddInput(raw: Prisma.JsonValue): LateAddEmailInput {
  const i = raw as unknown as LateAddEmailInput;
  return {
    ...i,
    missedFridays: i.missedFridays.map((d) => new Date(d)),
    lastAdd: i.lastAdd && { ...i.lastAdd, addedAt: new Date(i.lastAdd.addedAt) },
    listening: i.listening && {
      ...i.listening,
      lastPlayed: { ...i.listening.lastPlayed, at: new Date(i.listening.lastPlayed.at) },
    },
  };
}

function reviveFridayInput(raw: Prisma.JsonValue): FridayReminderEmailInput {
  const i = raw as unknown as FridayReminderEmailInput;
  return { ...i, fridayDate: new Date(i.fridayDate) };
}

// A written body as plain text, the button shown as its label.
export function writtenText(written: Prisma.JsonValue | null): string | null {
  const blocks = (written as WrittenBody | null)?.blocks;
  if (!Array.isArray(blocks)) return null;
  return renderBlocks(blocks, { text: (label) => `[${label}]`, html: () => "" }).text;
}

function notFound(id: string): Reply {
  return {
    status: 404,
    body: { ok: false, error: "NotFound", message: `No email request ${id}.` },
  };
}

function settledAlready(request: Pick<ClaudeEmailRequest, "status" | "note">): Reply {
  return {
    status: 409,
    body: {
      ok: false,
      error: "AlreadySettled",
      status: request.status,
      message: `This email is settled already (${request.status}${request.note ? `: ${request.note}` : ""}). Nothing more to do.`,
    },
  };
}

export async function claudeEmailBrief(id: string): Promise<Reply> {
  const request = await prisma.claudeEmailRequest.findUnique({ where: { id } });
  if (!request) return notFound(id);
  if (request.status !== "waiting") return settledAlready(request);

  const earlier = await prisma.claudeEmailRequest.findMany({
    where: {
      kind: request.kind,
      status: { in: ["sent", "previewed"] },
      ...(request.kind === "late-add" ? { userId: request.userId } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: EARLIER_EMAILS * 2,
    select: { createdAt: true, written: true },
  });
  const prewritten =
    request.kind === "late-add"
      ? renderLateAddEmail(reviveLateAddInput(request.input)).text
      : renderFridayReminderEmail(reviveFridayInput(request.input)).text;

  return {
    status: 200,
    body: {
      id: request.id,
      kind: request.kind,
      test: request.preview,
      howTo:
        "docs/claude-emails.md in the Bompton-Spotify-App repository says how to write this email and how to send it back.",
      subject: request.subject,
      persona: { key: request.personaKey, prewritten },
      facts: request.facts,
      earlierEmails: earlier
        .map((e) => ({ asked: formatLocal(e.createdAt), text: writtenText(e.written) }))
        .filter((e) => e.text !== null)
        .slice(0, EARLIER_EMAILS),
    },
  };
}

const LIMITS = {
  blocks: 40,
  paragraph: 1200,
  heading: 120,
  listItems: 15,
  listItem: 300,
  button: 60,
  footer: 300,
  headline: 140,
  total: 6000,
};

// Whether a posted body is one the app will send. Checks the shape and the
// limits only: whether it is funny, true and kind enough is the session's
// job (docs/claude-emails.md).
export function checkWrittenBody(
  payload: unknown,
): { ok: true; written: WrittenBody } | { ok: false; problems: string[] } {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return {
      ok: false,
      problems: ['Send a JSON object: {"blocks": [...], "headline": "optional"}.'],
    };
  }
  const { blocks, headline } = payload as { blocks?: unknown; headline?: unknown };
  const problems: string[] = [];
  if (!Array.isArray(blocks) || blocks.length === 0) {
    return { ok: false, problems: ["`blocks` must be a non-empty array."] };
  }
  if (blocks.length > LIMITS.blocks) {
    problems.push(`${blocks.length} blocks; at most ${LIMITS.blocks}.`);
  }
  const texts: string[] = [];
  const text = (value: unknown, where: string, max: number) => {
    if (typeof value !== "string" || value.trim() === "") {
      problems.push(`${where} must be non-empty text.`);
    } else {
      if (value.length > max) {
        problems.push(`${where} is ${value.length} characters; at most ${max}.`);
      }
      texts.push(value);
    }
  };
  let buttons = 0;
  blocks.forEach((block: unknown, index) => {
    const where = `Block ${index + 1}`;
    if (typeof block === "string") return text(block, `${where} (a paragraph)`, LIMITS.paragraph);
    const keys = block && typeof block === "object" ? Object.keys(block) : [];
    const value = keys.length === 1 ? (block as Record<string, unknown>)[keys[0]] : undefined;
    switch (keys.length === 1 ? keys[0] : null) {
      case "heading":
        return text(value, `${where} (a heading)`, LIMITS.heading);
      case "button":
        buttons += 1;
        return text(value, `${where} (the button)`, LIMITS.button);
      case "footer":
        return text(value, `${where} (the footer)`, LIMITS.footer);
      case "list":
        if (!Array.isArray(value) || value.length === 0 || value.length > LIMITS.listItems) {
          problems.push(`${where} (a list) must hold 1 to ${LIMITS.listItems} items.`);
          return;
        }
        value.forEach((item, n) => text(item, `${where}, item ${n + 1}`, LIMITS.listItem));
        return;
      default:
        problems.push(
          `${where} must be a string (a paragraph) or an object with exactly one of heading, list, button or footer.`,
        );
    }
  });
  if (buttons !== 1) {
    problems.push(`The email needs exactly one {"button": "label"} block (the playlist link); it has ${buttons}.`);
  }
  if (headline !== undefined) text(headline, "`headline`", LIMITS.headline);
  // A bare domain counts too: mail apps turn it into a link.
  const link =
    /https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|io|co|ca|fm|me|app|dev|ly|gg|tv|uk|us)\b/i;
  if (texts.some((t) => link.test(t))) {
    problems.push("No links in the text: the button is the only link, and the app adds it.");
  }
  const total = texts.reduce((sum, t) => sum + t.length, 0);
  if (total > LIMITS.total) {
    problems.push(`${total} characters of text; at most ${LIMITS.total}.`);
  }
  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    written: {
      blocks: blocks as Block[],
      ...(typeof headline === "string" ? { headline } : {}),
    },
  };
}

// Takes a waiting request for one send. False if something else got there
// first: a late answer racing the fallback, or two checks at once.
async function claim(id: string): Promise<boolean> {
  const { count } = await prisma.claudeEmailRequest.updateMany({
    where: { id, status: "waiting" },
    data: { status: "sending", claimedAt: new Date() },
  });
  return count === 1;
}

// Why a request's email should no longer go out, or null if it should: the
// roast's target caught up or was roasted some other way since, or this
// Friday's reminder has gone out already. `offenders`, when the caller has
// just worked them out, saves reading the playlists again. If the check
// can't be made, the email goes out.
async function noLongerDue(
  request: ClaudeEmailRequest,
  offenders?: ReadonlySet<string>,
): Promise<string | null> {
  try {
    if (request.kind === "friday") {
      const sent = await prisma.fridayReminderNotification.findFirst({
        where: { weekOf: request.weekOf ?? undefined, resendId: { not: null } },
        select: { id: true },
      });
      return sent ? "this Friday's reminder had gone out already" : null;
    }
    const roasted = await prisma.lateAddNotification.findFirst({
      where: { userId: request.userId ?? "", sentAt: { gte: request.createdAt } },
      select: { id: true },
    });
    if (roasted) return "they had been sent a roast since";
    let behind = offenders;
    if (!behind) {
      const [crew, data] = await Promise.all([loadCrew(), loadBomptonDataFromDb()]);
      behind = new Set(findLateAdders(data, crew).offenders.map((o) => o.member.id));
    }
    return behind.has(request.userId ?? "") ? null : "they had caught up";
  } catch (error) {
    console.error("[claude-email.still-due.failed]", {
      id: request.id,
      message: errorText(error),
    });
    return null;
  }
}

async function settle(
  id: string,
  data: Prisma.ClaudeEmailRequestUpdateInput,
): Promise<void> {
  try {
    await prisma.claudeEmailRequest.update({
      where: { id },
      data: { ...data, settledAt: new Date() },
    });
  } catch (error) {
    console.error("[claude-email.settle.failed]", { id, message: errorText(error) });
  }
}

// A row write after the email has gone out. Failing it must not report the
// send as failed.
async function record(label: string, write: () => Promise<unknown>): Promise<void> {
  try {
    await write();
  } catch (error) {
    console.error("[claude-email.record.failed]", { label, message: errorText(error) });
  }
}

// Sends a claimed request's email: Claude's body when `written` is given, the
// persona's own otherwise. Recorded in LateAddNotification or
// FridayReminderNotification with the same rows the direct sends write, so
// the cooldown, the weekly dedupe and the rotation all see it.
async function sendFor(
  request: ClaudeEmailRequest,
  written: WrittenBody | null,
  note: string | null,
): Promise<{ ok: true; resendId: string | null } | { ok: false; error: string }> {
  const isLateAdd = request.kind === "late-add";
  const lateAdd = isLateAdd ? reviveLateAddInput(request.input) : null;
  const friday = isLateAdd ? null : reviveFridayInput(request.input);
  try {
    let resendId: string | null;
    if (lateAdd) {
      const result = await sendLateAddEmail(lateAdd, written ?? undefined);
      resendId = result.resendId;
      await record("late-add", () =>
        prisma.lateAddNotification.create({
          data: {
            userId: lateAdd.offender.id,
            bomptonYear: lateAdd.bomptonYear,
            weeksBehind: lateAdd.weeksBehind,
            missedFridays: lateAdd.missedFridays.map((d) => d.toISOString()),
            ccEmails: result.ccEmails,
            emailSubject: result.subject,
            resendId,
          },
        }),
      );
    } else {
      const input = friday as FridayReminderEmailInput;
      const result = await sendFridayReminderEmail(input, written ?? undefined);
      resendId = result.resendId;
      await record("friday", () =>
        prisma.fridayReminderNotification.create({
          data: {
            bomptonYear: input.bomptonYear,
            weekOf: input.fridayDate,
            personaKey: result.personaKey,
            recipients: result.recipients,
            resendId,
          },
        }),
      );
    }
    await settle(request.id, {
      status: written ? "sent" : "fallback",
      ...(written ? { written: toJson(written) } : {}),
      note,
      resendId,
    });
    console.log("[claude-email.sent]", { id: request.id, claudeWrote: !!written, resendId });
    return { ok: true, resendId };
  } catch (error) {
    const message = errorText(error);
    console.error("[claude-email.send.failed]", { id: request.id, message });
    await record("send failure", () =>
      lateAdd
        ? prisma.lateAddNotification.create({
            data: {
              userId: lateAdd.offender.id,
              bomptonYear: lateAdd.bomptonYear,
              weeksBehind: lateAdd.weeksBehind,
              missedFridays: lateAdd.missedFridays.map((d) => d.toISOString()),
              ccEmails: [],
              emailSubject: "(failed to send)",
              errorMessage: message,
            },
          })
        : prisma.fridayReminderNotification.create({
            data: {
              bomptonYear: (friday as FridayReminderEmailInput).bomptonYear,
              weekOf: (friday as FridayReminderEmailInput).fridayDate,
              personaKey: "(failed to send)",
              recipients: (friday as FridayReminderEmailInput).recipients,
              errorMessage: message,
            },
          }),
    );
    await settle(request.id, {
      status: "failed",
      ...(written ? { written: toJson(written) } : {}),
      note: `${note ? `${note} ` : ""}The send failed: ${message}`,
    });
    return { ok: false, error: message };
  }
}

// What the session posts back: {"blocks": [...], "headline"?: "..."} to send
// its email, or {"giveUp": "why"} to have the pre-written one sent instead.
export async function deliverClaudeEmail(id: string, payload: unknown): Promise<Reply> {
  const request = await prisma.claudeEmailRequest.findUnique({ where: { id } });
  if (!request) return notFound(id);
  if (request.status !== "waiting") return settledAlready(request);

  const giveUpText =
    payload && typeof payload === "object"
      ? (payload as { giveUp?: unknown }).giveUp
      : undefined;
  const giveUp =
    typeof giveUpText === "string" && giveUpText.trim()
      ? giveUpText.trim().slice(0, 300)
      : null;
  let written: WrittenBody | null = null;
  if (giveUp === null) {
    const check = checkWrittenBody(payload);
    if (!check.ok) {
      return {
        status: 422,
        body: {
          ok: false,
          error: "EmailNotUsable",
          problems: check.problems,
          message:
            'Nothing was sent. Fix these and post again, or post {"giveUp": "why"} to have the pre-written email sent instead.',
        },
      };
    }
    written = check.written;
  }

  if (!(await claim(id))) {
    const now = await prisma.claudeEmailRequest.findUnique({ where: { id } });
    return settledAlready(now ?? request);
  }
  const note = giveUp ? `Claude gave up: ${giveUp}` : null;

  if (request.preview) {
    await settle(id, {
      status: "previewed",
      ...(written ? { written: toJson(written) } : {}),
      note,
    });
    return {
      status: 200,
      body: {
        ok: true,
        status: "previewed",
        message: "This was a test: the email is shown on /troubleshooting and went to nobody.",
      },
    };
  }

  const stale = await noLongerDue(request);
  if (stale) {
    await settle(id, {
      status: "expired",
      ...(written ? { written: toJson(written) } : {}),
      note: `Claude answered, but ${stale}, so nothing was sent.`,
    });
    return {
      status: 200,
      body: {
        ok: true,
        status: "expired",
        message: `Not sent: ${stale}. Nothing more to do.`,
      },
    };
  }

  const sent = await sendFor(request, written, note);
  return sent.ok
    ? {
        status: 200,
        body: {
          ok: true,
          status: written ? "sent" : "fallback",
          resendId: sent.resendId,
          message: written
            ? "Sent. Nothing more to do."
            : "The pre-written email was sent instead. Nothing more to do.",
        },
      }
    : {
        status: 502,
        body: {
          ok: false,
          error: "SendFailed",
          message: `The email was fine, but Resend refused it: ${sent.error}. Nothing more to do; the owner has to fix the Resend settings.`,
        },
      };
}

// Sends the pre-written email for every request Claude hasn't answered within
// ANSWER_WITHIN_MS, unless it is no longer due. Runs at each late-add check
// (the daily cron and every dashboard visit), after it has worked out who is
// behind.
export async function settleOverdueRequests(
  currentOffenders: ReadonlySet<string>,
): Promise<void> {
  let overdue: ClaudeEmailRequest[];
  try {
    const now = Date.now();
    await prisma.claudeEmailRequest.updateMany({
      where: {
        status: "sending",
        claimedAt: { lt: new Date(now - SEND_CUT_OFF_AFTER_MS) },
      },
      data: {
        status: "failed",
        note: "The send was cut off partway (the function was stopped), so it may or may not have gone out: check the Resend log.",
        settledAt: new Date(now),
      },
    });
    overdue = await prisma.claudeEmailRequest.findMany({
      where: {
        status: "waiting",
        createdAt: { lt: new Date(now - ANSWER_WITHIN_MS) },
      },
      orderBy: { createdAt: "asc" },
    });
  } catch (error) {
    const message = errorText(error);
    if (!/does not exist/i.test(message)) {
      console.error("[claude-email.overdue.failed]", { message });
    }
    return;
  }
  const late = `Claude didn't send the email back within ${ANSWER_WITHIN_MS / 60_000} minutes`;
  for (const request of overdue) {
    if (!(await claim(request.id))) continue;
    const stale = request.preview
      ? "it was a test"
      : request.kind === "friday" &&
          Date.now() - request.createdAt.getTime() > FRIDAY_FALLBACK_WITHIN_MS
        ? "the Friday had passed by the next check"
        : await noLongerDue(request, currentOffenders);
    if (stale) {
      await settle(request.id, {
        status: "expired",
        note: `${late}, and ${stale}, so nothing was sent.`,
      });
    } else {
      await sendFor(request, null, `${late}, so the pre-written one went out.`);
    }
  }
}

// The latest requests, newest first, for /troubleshooting.
export async function recentClaudeEmailRequests(take = 10) {
  return prisma.claudeEmailRequest.findMany({
    orderBy: { createdAt: "desc" },
    take,
    select: {
      id: true,
      createdAt: true,
      kind: true,
      status: true,
      preview: true,
      personaKey: true,
      subject: true,
      sessionUrl: true,
      written: true,
      note: true,
      settledAt: true,
    },
  });
}
