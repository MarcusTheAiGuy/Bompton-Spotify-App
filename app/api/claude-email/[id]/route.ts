import { NextRequest, NextResponse } from "next/server";
import {
  claudeEmailBrief,
  claudeEmailLinkProblem,
  deliverClaudeEmail,
  type Reply,
} from "@/lib/claude-email";

export const dynamic = "force-dynamic";
// Sending the email is one Resend call; this is headroom, not a need.
export const maxDuration = 60;

// GET|POST /api/claude-email/<id>?sig=…
//
// The link the app hands the Claude scheduled task when it asks for an email
// (lib/claude-email.ts, docs/claude-emails.md). It needs no session: the
// signature is the key, and it only ever reaches this one request.
//
//   GET  → what to write: the persona, its pre-written email, the fact sheet,
//          and the last few emails Claude wrote of this kind.
//   POST → {"blocks": [...], "headline"?: "..."} sends Claude's email;
//          {"giveUp": "why"} sends the pre-written one instead. A 422 lists
//          what to fix, and the request keeps waiting.

async function handle(
  request: NextRequest,
  params: Promise<{ id: string }>,
  act: (id: string) => Promise<Reply>,
) {
  const { id } = await params;
  try {
    const problem = claudeEmailLinkProblem(id, request.nextUrl.searchParams.get("sig"));
    if (problem) {
      return NextResponse.json(
        { ok: false, error: "BadLink", message: problem },
        { status: 403 },
      );
    }
    const { status, body } = await act(id);
    return NextResponse.json(body, { status });
  } catch (error) {
    const name = error instanceof Error ? error.name : "Error";
    const message = error instanceof Error ? error.message : String(error);
    console.error("[claude-email.route.failed]", { id, method: request.method, name, message });
    return NextResponse.json(
      {
        ok: false,
        error: name,
        message: /does not exist/i.test(message)
          ? "ClaudeEmailRequest table doesn't exist yet. Visit /troubleshooting and click 'Initialize ClaudeEmailRequest table'."
          : `${message}. Check DATABASE_URL and the Vercel logs.`,
      },
      { status: 500 },
    );
  }
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  return handle(request, params, claudeEmailBrief);
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  return handle(request, params, async (id) => {
    let payload: unknown;
    try {
      payload = await request.json();
    } catch (error) {
      return {
        status: 400,
        body: {
          ok: false,
          error: "InvalidJson",
          message: `The body isn't JSON (${error instanceof Error ? error.message : String(error)}). Send {"blocks": [...]} or {"giveUp": "why"} with Content-Type: application/json.`,
        },
      };
    }
    return deliverClaudeEmail(id, payload);
  });
}
