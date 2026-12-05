import { prisma } from "@/lib/prisma";
import {
  CURRENT_BOMPTON_YEAR,
  latestAddBy,
  type CrewMember,
} from "@/lib/bompton";
import { loadBomptonDataFromDb } from "@/lib/bompton-playlist-db";
import type { SpotifyPlaylistTrack } from "@/lib/spotify";
import {
  askClaudeToWrite,
  claudeEmailsConfigured,
  lateAddRoastsInFlight,
  refreshRecentPlays,
  settleOverdueRequests,
} from "@/lib/claude-email";
import { loadCrew } from "@/lib/crew";
import { findLateAdders } from "@/lib/late-add-detection";
import {
  LATE_ADD_PERSONA_KEYS,
  LateAddEmailConfigError,
  LateAddEmailSendError,
  sendLateAddEmail,
  type LateAddEmailInput,
} from "@/lib/late-add-email";
import { summarizeListening } from "@/lib/listening-history";
import {
  loadLateAddPersonaHistory,
  nextPersonaIndex,
  type PersonaHistory,
} from "@/lib/persona-rotation";

// Core of POST /api/late-add-notifications, extracted so it can run either
// behind the route (session- or cron-authed HTTP call) OR directly
// in-process from the daily-sync cron. The cron used to reach this by
// fetching the route with a self-set `x-vercel-cron: 1` header, which is
// stripped at the edge (see lib/cron-auth.ts), so the call 401'd and no
// late-add roast email was ever sent by the cron — only a human opening
// the dashboard (session auth) triggered it. Calling this directly fixes
// that.
//
// Detects crew members more than `thresholdDays` (default 3) late on a
// Bompton add for the current season, then for each offender: checks the
// 24h LateAddNotification cooldown, sends a Resend email CCing the crew,
// and records the attempt.
//
// With the Claude scheduled task set up (lib/claude-email.ts), the roast is
// asked of Claude instead and goes out when it answers; if the task can't be
// asked, the pre-written persona goes out at once, as before. Each run first
// sends the pre-written roast for any request Claude left unanswered.

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

export type RunLateAddNotificationsResult = {
  status: number;
  body: Record<string, unknown>;
};

type OffenderActivity = Pick<
  LateAddEmailInput,
  "roastNumber" | "lastAdd" | "listening"
>;

// What the offender has been up to, for the personas that quote it (see
// LateAddEmailInput). Read fresh for each send so it is true on the day.
// Whatever can't be read comes back null and is logged — the roast still
// goes out, just without that detail.
async function loadOffenderActivity(
  offender: CrewMember,
  oldestMissedFriday: Date,
  seasonTracks: SpotifyPlaylistTrack[],
  callerId: string,
): Promise<OffenderActivity> {
  const lastAdd = latestAddBy(offender, seasonTracks);

  let roastNumber: OffenderActivity["roastNumber"] = null;
  try {
    const earlier = await prisma.lateAddNotification.count({
      where: {
        userId: offender.id,
        bomptonYear: CURRENT_BOMPTON_YEAR,
        resendId: { not: null },
      },
    });
    roastNumber = earlier + 1;
  } catch (error) {
    console.error("[late-add-notifications.roast-count.failed]", {
      callerId,
      userId: offender.id,
      message: error instanceof Error ? error.message : String(error),
    });
  }

  let listening: OffenderActivity["listening"] = null;
  try {
    listening = await summarizeListening(offender.id, oldestMissedFriday);
  } catch (error) {
    console.error("[late-add-notifications.listening.failed]", {
      callerId,
      userId: offender.id,
      since: oldestMissedFriday.toISOString(),
      message: error instanceof Error ? error.message : String(error),
    });
  }

  return { roastNumber, lastAdd, listening };
}

export async function runLateAddNotifications({
  thresholdDays = 3,
  dryRun = false,
  preview = false,
  callerId,
}: {
  thresholdDays?: number;
  dryRun?: boolean;
  // A test for /troubleshooting: ask Claude to write the first offender's
  // roast as if it were due, kept there and sent to nobody. No cooldown, and
  // nothing else is sent.
  preview?: boolean;
  // For log lines only — "vercel-cron" for the cron, the user id otherwise.
  callerId: string;
}): Promise<RunLateAddNotificationsResult> {
  let crew: CrewMember[];
  let data;
  try {
    [crew, data] = await Promise.all([loadCrew(), loadBomptonDataFromDb()]);
  } catch (error) {
    const name = error instanceof Error ? error.name : "PrismaError";
    const message = error instanceof Error ? error.message : String(error);
    console.error("[late-add-notifications.load.failed]", { callerId, message });
    return {
      status: 500,
      body: {
        error: name,
        message: `Failed to load crew + Bompton data: ${message}. Check DATABASE_URL and that the schema is migrated.`,
      },
    };
  }

  const detection = findLateAdders(
    data,
    crew,
    new Date(),
    thresholdDays,
    CURRENT_BOMPTON_YEAR,
  );

  const standings = detection.perMemberSummary.map((s) => ({
    member: s.member,
    missedCount: s.missedFridayCount,
  }));

  const currentSeason = data.find((d) => d.year === CURRENT_BOMPTON_YEAR);
  const playlistUrl = currentSeason?.playlist?.id
    ? `https://open.spotify.com/playlist/${currentSeason.playlist.id}`
    : null;

  // Roasts Claude never answered go out pre-written now, unless their target
  // has caught up since.
  if (!dryRun && !preview) {
    await settleOverdueRequests(
      new Set(detection.offenders.map((o) => o.member.id)),
    );
  }
  const askingClaude = preview || claudeEmailsConfigured();
  // Read even with Claude switched off, so a roast still waiting on Claude
  // isn't sent a second time pre-written.
  const inFlight = await lateAddRoastsInFlight();

  type Outcome = {
    userId: string;
    userLabel: string;
    weeksBehind: number;
    status:
      | "emailed"
      | "claude-writing"
      | "skipped-cooldown"
      | "skipped-no-email"
      | "skipped-dry-run"
      | "config-error"
      | "send-error";
    cooldownUntil?: string;
    error?: { name: string; message: string };
    resendId?: string | null;
    subject?: string;
    ccEmails?: string[];
    personaKey?: string;
    // Why an email that should have been Claude's went out pre-written.
    claudeNote?: string;
  };

  const outcomes: Outcome[] = [];

  // Roast rotation: see lib/persona-rotation.ts. Roasts that have never been
  // sent go first, then whichever has waited longest. Only successful sends
  // count, so a failed send is retried with the same roast. The history is
  // read once and updated as each send goes out, so a run with 2+ offenders
  // gives each of them a different roast.
  let personaHistory: PersonaHistory;
  try {
    personaHistory = await loadLateAddPersonaHistory(crew);
  } catch (error) {
    const name = error instanceof Error ? error.name : "PrismaError";
    const message = error instanceof Error ? error.message : String(error);
    if (/does not exist/i.test(message)) {
      // Table not initialized — let the per-offender cooldown lookup raise
      // the user-actionable config-error with the troubleshooting link.
      personaHistory = new Map();
    } else {
      console.error("[late-add-notifications.persona-history.failed]", {
        callerId,
        name,
        message,
      });
      return {
        status: 500,
        body: {
          error: name,
          message: `Failed to read LateAddNotification for the roast rotation: ${message}. Check DATABASE_URL.`,
        },
      };
    }
  }
  // A roast Claude is still writing has taken its persona.
  for (const { personaKey, askedAt } of inFlight.values()) {
    personaHistory.set(
      personaKey,
      Math.max(personaHistory.get(personaKey) ?? 0, askedAt.getTime()),
    );
  }

  for (const offender of detection.offenders) {
    const userLabel = offender.member.name ?? offender.member.email ?? offender.member.id;
    const email = offender.member.email;

    if (!email) {
      outcomes.push({
        userId: offender.member.id,
        userLabel,
        weeksBehind: offender.weeksBehind,
        status: "skipped-no-email",
        error: {
          name: "NoEmailOnFile",
          message: `Crew member ${userLabel} has no email column set in the User table. Sign them out and back in via Spotify so Auth.js writes their email, or update prisma User.email manually.`,
        },
      });
      continue;
    }

    const writing = preview ? undefined : inFlight.get(offender.member.id);
    if (writing) {
      outcomes.push({
        userId: offender.member.id,
        userLabel,
        weeksBehind: offender.weeksBehind,
        status: "claude-writing",
        personaKey: writing.personaKey,
      });
      continue;
    }

    // 24h cooldown lookup. Reads the most recent send for this user; if
    // it's inside the window, skip. Done inside the loop instead of a
    // batched query because we expect at most ~4 offenders per call.
    let recent: { id: string; sentAt: Date } | null = null;
    try {
      recent = await prisma.lateAddNotification.findFirst({
        where: {
          userId: offender.member.id,
          sentAt: { gte: new Date(Date.now() - ONE_DAY_MS) },
        },
        select: { id: true, sentAt: true },
        orderBy: { sentAt: "desc" },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/does not exist/i.test(message)) {
        outcomes.push({
          userId: offender.member.id,
          userLabel,
          weeksBehind: offender.weeksBehind,
          status: "config-error",
          error: {
            name: "MissingTable",
            message:
              "LateAddNotification table doesn't exist yet. Visit /troubleshooting and click 'Initialize LateAddNotification table'.",
          },
        });
        continue;
      }
      throw error;
    }

    if (recent && !preview) {
      const cooldownUntilMs = recent.sentAt.getTime() + ONE_DAY_MS;
      outcomes.push({
        userId: offender.member.id,
        userLabel,
        weeksBehind: offender.weeksBehind,
        status: "skipped-cooldown",
        cooldownUntil: new Date(cooldownUntilMs).toISOString(),
      });
      continue;
    }

    const personaIndex = nextPersonaIndex(
      LATE_ADD_PERSONA_KEYS,
      personaHistory,
    );
    const personaKey = LATE_ADD_PERSONA_KEYS[personaIndex];

    if (dryRun) {
      // Report the roast this offender would get, and count it as sent so the
      // next offender in the run is shown the one after it.
      personaHistory.set(personaKey, Date.now());
      outcomes.push({
        userId: offender.member.id,
        userLabel,
        weeksBehind: offender.weeksBehind,
        status: "skipped-dry-run",
        personaKey,
      });
      continue;
    }

    let claudeNote: string | undefined;
    try {
      // Spotify's latest plays first, so what the roast quotes is current.
      await refreshRecentPlays(offender.member.id);
      const activity = await loadOffenderActivity(
        offender.member,
        offender.missedFridays[0],
        currentSeason?.tracks ?? [],
        callerId,
      );
      const input: LateAddEmailInput = {
        offender: offender.member,
        offenderEmail: email,
        crew,
        weeksBehind: offender.weeksBehind,
        missedFridays: offender.missedFridays,
        standings,
        bomptonYear: CURRENT_BOMPTON_YEAR,
        playlistUrl,
        personaIndex,
        ...activity,
      };
      if (askingClaude) {
        const asked = await askClaudeToWrite(
          { kind: "late-add", input },
          { preview },
        );
        if (asked.asked || preview) {
          personaHistory.set(personaKey, Date.now());
          outcomes.push({
            userId: offender.member.id,
            userLabel,
            weeksBehind: offender.weeksBehind,
            ...(asked.asked
              ? { status: "claude-writing" as const, personaKey }
              : {
                  status: "config-error" as const,
                  error: { name: "ClaudeNotAsked", message: asked.reason },
                }),
          });
          if (preview) break;
          continue;
        }
        // Couldn't ask: the pre-written roast goes out now, as it always did.
        claudeNote = asked.reason;
      }
      const result = await sendLateAddEmail(input);
      personaHistory.set(personaKey, Date.now());
      try {
        await prisma.lateAddNotification.create({
          data: {
            userId: offender.member.id,
            bomptonYear: CURRENT_BOMPTON_YEAR,
            weeksBehind: offender.weeksBehind,
            missedFridays: offender.missedFridays.map((d) => d.toISOString()),
            ccEmails: result.ccEmails,
            emailSubject: result.subject,
            resendId: result.resendId,
          },
        });
      } catch (dbError) {
        console.error("[late-add-notifications.record.failed]", {
          callerId,
          userId: offender.member.id,
          resendId: result.resendId,
          message:
            dbError instanceof Error ? dbError.message : String(dbError),
        });
      }
      outcomes.push({
        userId: offender.member.id,
        userLabel,
        weeksBehind: offender.weeksBehind,
        status: "emailed",
        resendId: result.resendId,
        subject: result.subject,
        ccEmails: result.ccEmails,
        personaKey: result.personaKey,
        claudeNote,
      });
    } catch (error) {
      if (error instanceof LateAddEmailConfigError) {
        outcomes.push({
          userId: offender.member.id,
          userLabel,
          weeksBehind: offender.weeksBehind,
          status: "config-error",
          error: { name: error.name, message: error.message },
        });
        // Config errors apply to ALL offenders. No point trying the rest.
        console.error("[late-add-notifications.config-error]", {
          callerId,
          message: error.message,
        });
        break;
      }
      const name = error instanceof Error ? error.name : "UnknownError";
      const message = error instanceof Error ? error.message : String(error);
      const status =
        error instanceof LateAddEmailSendError ? error.status : 0;
      const errBody =
        error instanceof LateAddEmailSendError ? error.body : "";
      try {
        await prisma.lateAddNotification.create({
          data: {
            userId: offender.member.id,
            bomptonYear: CURRENT_BOMPTON_YEAR,
            weeksBehind: offender.weeksBehind,
            missedFridays: offender.missedFridays.map((d) => d.toISOString()),
            ccEmails: [],
            emailSubject: "(failed to send)",
            errorMessage: `${name}: ${message}`,
          },
        });
      } catch (dbError) {
        console.error("[late-add-notifications.record-failure.failed]", {
          callerId,
          userId: offender.member.id,
          message:
            dbError instanceof Error ? dbError.message : String(dbError),
        });
      }
      console.error("[late-add-notifications.send.failed]", {
        callerId,
        userId: offender.member.id,
        name,
        message,
        resendStatus: status,
        resendBody: errBody.slice(0, 500),
      });
      outcomes.push({
        userId: offender.member.id,
        userLabel,
        weeksBehind: offender.weeksBehind,
        status: "send-error",
        error: { name, message },
      });
    }
  }

  const emailed = outcomes.filter((o) => o.status === "emailed").length;
  const claudeWriting = outcomes.filter(
    (o) => o.status === "claude-writing",
  ).length;
  const skippedCooldown = outcomes.filter(
    (o) => o.status === "skipped-cooldown",
  ).length;
  const errors = outcomes.filter(
    (o) => o.status === "send-error" || o.status === "config-error",
  ).length;

  console.log("[late-add-notifications]", {
    callerId,
    thresholdDays,
    dryRun,
    preview,
    offenderCount: detection.offenders.length,
    emailed,
    claudeWriting,
    skippedCooldown,
    errors,
  });

  return {
    status: 200,
    body: {
      ok: errors === 0,
      year: detection.year,
      thresholdDays,
      dryRun,
      offenderCount: detection.offenders.length,
      emailed,
      claudeWriting,
      skippedCooldown,
      errors,
      outcomes,
      perMemberSummary: detection.perMemberSummary.map((s) => ({
        userId: s.member.id,
        userLabel: s.member.name ?? s.member.email ?? s.member.id,
        missedFridayCount: s.missedFridayCount,
      })),
    },
  };
}
