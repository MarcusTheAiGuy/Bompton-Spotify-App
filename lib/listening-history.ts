import { prisma } from "@/lib/prisma";
import type { SpotifyRecentlyPlayedItem } from "@/lib/spotify";

// Append-only mirror of /me/player/recently-played in the ListeningPlay
// table. Spotify only ever returns the last 50 plays per request, so
// the table fills as users hit the dashboard over time. We dedupe on
// (userId, trackSpotifyId, playedAt) so re-fetching is idempotent.

function isMissingTableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /does not exist/i.test(message);
}

export type ListeningSummary = {
  plays: number;
  topArtist: { name: string; plays: number };
  topTrack: { title: string; artist: string; plays: number };
  lastPlayed: { title: string; artist: string; at: Date };
};

// What the app has logged someone playing since `since`: how many plays,
// their most-played artist and track, and the last thing they played. Null
// when it has logged nothing. The log only ever holds part of what someone
// played, so every count here is "at least".
export async function summarizeListening(
  userId: string,
  since: Date,
): Promise<ListeningSummary | null> {
  const plays = await prisma.listeningPlay.findMany({
    where: { userId, playedAt: { gte: since } },
    select: { trackName: true, trackArtist: true, playedAt: true },
    orderBy: { playedAt: "asc" },
  });
  const last = plays[plays.length - 1];
  if (!last) return null;
  const artists = new Map<string, { name: string; plays: number }>();
  const tracks = new Map<
    string,
    { title: string; artist: string; plays: number }
  >();
  for (const play of plays) {
    const artist = artists.get(play.trackArtist) ?? {
      name: play.trackArtist,
      plays: 0,
    };
    artist.plays += 1;
    artists.set(play.trackArtist, artist);
    const trackKey = JSON.stringify([play.trackArtist, play.trackName]);
    const track = tracks.get(trackKey) ?? {
      title: play.trackName,
      artist: play.trackArtist,
      plays: 0,
    };
    track.plays += 1;
    tracks.set(trackKey, track);
  }
  const mostPlayed = <T extends { plays: number }>(all: Iterable<T>): T =>
    [...all].sort((a, b) => b.plays - a.plays)[0];
  return {
    plays: plays.length,
    topArtist: mostPlayed(artists.values()),
    topTrack: mostPlayed(tracks.values()),
    lastPlayed: { title: last.trackName, artist: last.trackArtist, at: last.playedAt },
  };
}

export async function appendRecentPlays(
  userId: string,
  items: SpotifyRecentlyPlayedItem[],
): Promise<{ inserted: number; skipped: number }> {
  if (items.length === 0) return { inserted: 0, skipped: 0 };

  const rows = items
    .map((item) => {
      const trackId = item.track?.id;
      const playedAt = item.played_at;
      if (!trackId || !playedAt) return null;
      return {
        userId,
        trackSpotifyId: trackId,
        trackName: item.track.name,
        trackArtist: item.track.artists?.[0]?.name ?? "",
        trackDurationMs: item.track.duration_ms ?? 0,
        playedAt: new Date(playedAt),
      };
    })
    .filter((r): r is NonNullable<typeof r> => r !== null);

  if (rows.length === 0) return { inserted: 0, skipped: 0 };

  try {
    const result = await prisma.listeningPlay.createMany({
      data: rows,
      skipDuplicates: true,
    });
    return {
      inserted: result.count,
      skipped: rows.length - result.count,
    };
  } catch (error) {
    if (isMissingTableError(error)) {
      console.warn(
        "[listening-history] ListeningPlay table missing — run `npm run db:push` to create it. Skipping recent-plays capture.",
      );
      return { inserted: 0, skipped: rows.length };
    }
    const message = error instanceof Error ? error.message : String(error);
    console.error("[listening-history.append-failed]", {
      userId,
      count: rows.length,
      message,
    });
    return { inserted: 0, skipped: rows.length };
  }
}
