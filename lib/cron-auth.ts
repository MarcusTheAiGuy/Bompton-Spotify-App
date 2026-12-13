import { createHash, timingSafeEqual } from "node:crypto";
import type { NextRequest } from "next/server";

// Returns true if the request may run cron-only work, false otherwise — we
// fail closed so the public cron URLs can't be hit by anyone on the
// internet to trigger a crew-wide Spotify sync and roast-email blast.
//
// The rule depends on whether CRON_SECRET is set in the project's
// environment variables:
//
//   - CRON_SECRET set: the request must carry
//     `Authorization: Bearer $CRON_SECRET`, and nothing else is accepted.
//     The `x-vercel-cron` header is not looked at. Vercel's cron docs
//     ("Securing cron jobs") say it sends the variable's value in exactly
//     that header on every cron invocation, so the two crons in vercel.json
//     keep working.
//     The same header works for a manual call (e.g. curl during testing).
//   - CRON_SECRET not set: a request carrying `x-vercel-cron: 1` is
//     accepted, so the crons run without any env var setup.
//
// To turn the strict mode on: add CRON_SECRET (a random string of 16+
// letters and numbers, no spaces or line breaks) to the Vercel project's
// Production environment variables and redeploy.
//
// Routes that also accept a signed-in crew member check the session
// themselves; this function only answers the cron half.
export function isAuthorizedCron(request: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return request.headers.get("x-vercel-cron") === "1";

  const authorization = request.headers.get("authorization");
  if (
    authorization !== null &&
    constantTimeEqual(authorization, `Bearer ${secret}`)
  ) {
    return true;
  }

  // The routes' own 401 messages can't say which rule turned the caller
  // away, so say it here — but only for a request that was trying to be a
  // cron call. A signed-in member's button press carries neither header and
  // stays quiet.
  const claimsVercelCron = request.headers.get("x-vercel-cron") !== null;
  if (authorization !== null || claimsVercelCron) {
    console.warn("[cron-auth.rejected]", {
      path: request.nextUrl.pathname,
      authorizationHeader: authorization === null ? "missing" : "present",
      xVercelCronHeader: claimsVercelCron ? "present (ignored)" : "missing",
      message:
        authorization === null
          ? "CRON_SECRET is set, so the `x-vercel-cron` header is ignored and the request needed `Authorization: Bearer $CRON_SECRET`, which it did not send. A real Vercel cron invocation sends it; anything else has to add the header itself."
          : "CRON_SECRET is set and the request's Authorization header is not `Bearer $CRON_SECRET`. If this was a Vercel cron invocation, check the CRON_SECRET value in the Vercel project's Production environment variables for spaces or line breaks, then redeploy. If it was a manual call, send the current value.",
    });
  }
  return false;
}

// `===` on strings stops at the first character that differs, so how long
// it takes says how much of a guess was right. Hash both sides (which also
// makes them the same length, as timingSafeEqual requires) and compare the
// digests in constant time instead.
function constantTimeEqual(a: string, b: string): boolean {
  return timingSafeEqual(
    createHash("sha256").update(a).digest(),
    createHash("sha256").update(b).digest(),
  );
}
