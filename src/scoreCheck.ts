// What a match's score is when its players don't agree on it. The first score logged is
// one player's word. For a day after the match each of its players may enter the score
// they saw, once, and the score most of them stand behind is the one that counts. Whoever
// logged the first score stands behind it until they enter another.
//
// Nothing is stored but the entries themselves: the score that counts is worked out from
// them wherever a match is read, so ratings, the belt and the badges follow by themselves.
//
// Loaded by the serverless functions too (api/_lib/recap.ts), so its one runtime import is
// spelled with the .js extension they need.
import { isValidScore, type MatchScore } from "./matchmaking.js";

// How long after a match started its players may still enter a score. The Firestore rules
// enforce the same day.
export const CHECK_WINDOW_MS = 24 * 60 * 60 * 1000;

// One player's own account of the score, and when they gave it (ms).
export type ScoreEntry = MatchScore & { at: number };

// - agreed: nobody has entered anything else.
// - questioned: someone has, without (yet) the support to change the result.
// - corrected: most of the players stand behind another score than the one first logged.
// - disputed: everyone has spoken and they are split, so nothing more can settle it.
export type ScoreStatus = "agreed" | "questioned" | "corrected" | "disputed";

// The two statuses worth showing to everyone at the table.
export type ScoreMark = "corrected" | "disputed";

export type ScoreCheck = {
  // The score that counts.
  score: MatchScore;
  // The score first logged.
  logged: MatchScore;
  status: ScoreStatus;
  // The best-supported score other than the one that counts, and who entered it first
  // (the account that logged the match, for the logged score). Null while all agree.
  rival: { score: MatchScore; uid: string } | null;
};

type Input = {
  logged: MatchScore;
  // Who logged it (account id); "" when unknown.
  recordedBy: string;
  entries: Record<string, ScoreEntry>;
  // The account ids of the match's players. Entries from anyone else are ignored. Empty
  // when the teams are unknown, and then every entry counts.
  players: string[];
};

const keyOf = ({ red, blue }: MatchScore): string => `${red}-${blue}`;

export const sameScore = (a: MatchScore, b: MatchScore): boolean =>
  a.red === b.red && a.blue === b.blue;

export const settleScore = ({ logged, recordedBy, entries, players }: Input): ScoreCheck => {
  // One vote each: the scorer's is the logged score until they enter another.
  const votes = new Map<string, ScoreEntry>([[recordedBy, { ...logged, at: 0 }]]);
  for (const [uid, entry] of Object.entries(entries)) {
    if ((players.length === 0 || players.includes(uid) || uid === recordedBy) && isValidScore(entry)) {
      votes.set(uid, entry);
    }
  }

  type Tally = { score: MatchScore; count: number; firstAt: number; firstUid: string };
  const tallies = new Map<string, Tally>();
  for (const [uid, vote] of votes) {
    const key = keyOf(vote);
    const tally = tallies.get(key);
    if (!tally) {
      tallies.set(key, {
        score: { red: vote.red, blue: vote.blue },
        count: 1,
        firstAt: vote.at,
        firstUid: uid,
      });
    } else {
      tally.count += 1;
      if (vote.at < tally.firstAt) {
        tally.firstAt = vote.at;
        tally.firstUid = uid;
      }
    }
  }

  // Most votes first. Level scores go: the one first logged, then the one its scorer
  // stands behind now, then the one entered first. So the scorer's word holds until more
  // players say otherwise than say the same.
  const scorerKey = keyOf(votes.get(recordedBy) ?? logged);
  const loggedKey = keyOf(logged);
  const rank = (tally: Tally): number =>
    keyOf(tally.score) === loggedKey ? 0 : keyOf(tally.score) === scorerKey ? 1 : 2;
  const ordered = [...tallies.values()].sort(
    (a, b) => b.count - a.count || rank(a) - rank(b) || a.firstAt - b.firstAt,
  );

  const [first, second] = ordered;
  const level = !!second && second.count === first.count;
  // With the teams unknown, a split of two against two is taken as everyone.
  const everyone = players.length > 0 ? votes.size >= players.length : first.count >= 2;
  const status: ScoreStatus =
    level && everyone
      ? "disputed"
      : !sameScore(first.score, logged)
        ? "corrected"
        : second
          ? "questioned"
          : "agreed";

  return {
    score: first.score,
    logged: { red: logged.red, blue: logged.blue },
    status,
    rival: second ? { score: second.score, uid: second.firstUid } : null,
  };
};

// The mark a match carries in the history, if any.
export const scoreMark = (check: ScoreCheck): ScoreMark | undefined =>
  check.status === "corrected" || check.status === "disputed" ? check.status : undefined;

// The entries as stored on a session document: a map from account id to the score and a
// timestamp. Anything malformed is left out. An entry whose timestamp the server hasn't
// filled in yet (this device just wrote it) counts as entered now.
export const readScoreEntries = (raw: unknown, nowMs: number = Date.now()): Record<string, ScoreEntry> => {
  if (!raw || typeof raw !== "object") {
    return {};
  }

  const entries: Record<string, ScoreEntry> = {};
  for (const [uid, value] of Object.entries(raw as Record<string, unknown>)) {
    const entry = value as { red?: unknown; blue?: unknown; at?: unknown } | null;
    const score = { red: Number(entry?.red), blue: Number(entry?.blue) };
    if (!isValidScore(score)) {
      continue;
    }

    const at = entry?.at as { toMillis?: () => number } | null | undefined;
    entries[uid] = { ...score, at: typeof at?.toMillis === "function" ? at.toMillis() : nowMs };
  }

  return entries;
};

// Whether `uid` may still enter a score for a match: they played in it, haven't entered
// one, and its day isn't up. An entry is final, which is what keeps two players from
// flipping a result back and forth.
export const mayEnterScore = (
  uid: string,
  players: string[],
  entries: Record<string, ScoreEntry>,
  startedAt: Date,
  nowMs: number = Date.now(),
): boolean =>
  players.includes(uid) && !entries[uid] && nowMs - startedAt.getTime() < CHECK_WINDOW_MS;

// What an entry did, for telling people about it:
// - corrected: the score that counts changed (the players are told, and the channel).
// - disputed: the players turned out to be split (likewise).
// - asked: the score has just come into question and some players haven't said theirs
//   (they are asked, once).
// - null: nothing anyone needs to hear.
export type ScoreNews = "corrected" | "disputed" | "asked" | null;

export const scoreNews = (before: ScoreCheck, after: ScoreCheck, unanswered: number): ScoreNews => {
  if (after.status === "disputed" && before.status !== "disputed") {
    return "disputed";
  }
  if (!sameScore(before.score, after.score)) {
    return "corrected";
  }

  return !before.rival && after.rival && unanswered > 0 ? "asked" : null;
};
