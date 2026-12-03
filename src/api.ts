import type { User } from "firebase/auth";
import {
  addDoc,
  collection,
  doc,
  getDoc,
  getDocs,
  getDocsFromServer,
  limit,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from "firebase/firestore";
import { db } from "./firebase";
import {
  buildMatchDisposition,
  describeDisposition,
  describeResult,
  describeScore,
  generateTableCode,
  joinOutcome,
  matchSizeLabel,
  mergeRoster,
  type RosterEntry,
  type MatchDisposition,
  type MatchPlayer,
  type MatchScore,
  type MatchSize,
  type TeamPosition,
} from "./matchmaking";
import {
  parseResultTeams,
  ratingDelta,
  ratingOf,
  teamAverage,
  teamsFromDisposition,
  type RatedTeam,
  type RatingStats,
} from "./ratings";
import { commentaryForNew } from "./commentary";
import { beltEventForNew, championOf, describeBeltEvent } from "./belt";
import { teamNamesFor } from "./teamNames";
import { balanceTeams, dispositionFromTeams } from "./teams";
import { toDate } from "./utils";
import { scoreNews, settleScore } from "./scoreCheck";
import type { FoosballTable, Session } from "./types";
import type { TableReach } from "../api/_lib/members";
import type { WeeklySession } from "./weekly";

const displayNameOf = (user: User): string => user.displayName || user.email || "Player";

// "Ada (1042)" for announcements, or just the name while ratings haven't loaded. The
// holder of the table's belt is announced as such: "Champion Ada (1042)".
const nameWithRating = (
  user: User,
  fallback: string,
  stats: RatingStats | null,
  champion = false,
): string => {
  const name = `${champion ? "Champion " : ""}${user.displayName || fallback}`;

  return stats ? `${name} (${ratingOf(stats, user.uid)})` : name;
};

const PUSH_ENDPOINT = import.meta.env.VITE_PUSH_ENDPOINT as string | undefined;

export const SLACK_WEBHOOK_PREFIX = "https://hooks.slack.com/services/";

// `rating` is what the player held going into the match and `delta` what the result did
// to it; both are left out when ratings aren't available, and Slack then shows names only.
type NotifyTeam = {
  color: string;
  // The side's made-up name for the match, in a 2v2.
  name?: string;
  // `champion` marks the holder of the table's belt.
  players: {
    name: string;
    position: TeamPosition;
    rating?: number;
    delta?: number;
    champion?: boolean;
  }[];
};

type NotifyPayload = {
  message: string;
  event: "start" | "join" | "ready" | "result" | "remind" | "check" | "corrected" | "disputed";
  recipients?: string[];
  tableCode?: string;
  teams?: NotifyTeam[];
  sessionId?: string;
};

// The lineup as the sender wants it, with ratings when they are known. `redDelta` is what
// a logged result did to Red's players; Blue's moved the same amount the other way.
const notifyTeams = (
  disposition: MatchDisposition | null,
  stats: RatingStats | null,
  redDelta?: number,
  names?: [string, string],
  championUid: string | null = null,
): NotifyTeam[] =>
  (disposition?.teams ?? []).map((team, index) => ({
    color: team.color,
    ...(names && disposition?.size === 4 ? { name: names[index] } : {}),
    players: team.players.map((entry) => ({
      name: entry.player.displayName,
      position: entry.position,
      ...(stats ? { rating: ratingOf(stats, entry.player.uid) } : {}),
      ...(redDelta === undefined ? {} : { delta: index === 0 ? redDelta : -redDelta }),
      ...(championUid && entry.player.uid === championUid ? { champion: true } : {}),
    })),
  }));

// Fan-out via the serverless sender: Web Push plus a Slack post when the table has a
// webhook configured. A "start" is pushed to everyone registered on the table (the sender
// resolves them itself); every other event goes to the listed recipients. Resolves to the
// number of users reached by push, and rejects when the sender refuses the request so a
// misconfigured relay can't pass for a delivered alert. No-op until the endpoint is set,
// so local dev without it still works.
const sendNotification = async (
  user: User,
  { recipients = [], message, tableCode = "", event, teams = [], sessionId = "" }: NotifyPayload,
): Promise<number> => {
  if (!PUSH_ENDPOINT || (recipients.length === 0 && !tableCode)) {
    return 0;
  }

  const idToken = await user.getIdToken();
  const response = await fetch(PUSH_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ idToken, recipients, message, tableCode, event, teams, sessionId }),
  });
  if (!response.ok) {
    throw new Error(`Notification sender answered ${response.status}`);
  }

  const result = (await response.json().catch(() => ({}))) as { sent?: unknown };

  return typeof result.sent === "number" ? result.sent : 0;
};

// Admin-only: who a table's match alerts reach. Asked of the server, which is the only
// place that can see both who is registered on the table and whose devices are signed up
// for push; it answers only for accounts in the `admins` collection.
const askMembers = async (
  user: User,
  tableCode: string,
  removeUid?: string,
): Promise<TableReach> => {
  if (!PUSH_ENDPOINT) {
    throw new Error("The notification sender isn't configured.");
  }

  // Lives next to the sender: …/api/send → …/api/members.
  const response = await fetch(new URL("members", PUSH_ENDPOINT), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ idToken: await user.getIdToken(), tableCode, removeUid }),
  });
  if (response.status === 403) {
    throw new Error("This account isn't listed as an admin on the server.");
  }
  if (!response.ok) {
    throw new Error(`The server answered ${response.status}`);
  }

  return (await response.json()) as TableReach;
};

// Every match started at a table since `since`, reduced to what the admin's weekly
// numbers count. Sessions are readable by anyone, so this needs no server.
export const getTableSessionsSince = async (
  tableCode: string,
  since: Date,
): Promise<WeeklySession[]> => {
  const snapshot = await getDocs(
    query(
      collection(db, "sessions"),
      where("tableCode", "==", tableCode),
      where("startedAt", ">=", since),
      orderBy("startedAt", "desc"),
    ),
  );

  return snapshot.docs.flatMap((session) => {
    const data = session.data();
    const startedAt = toDate(data.startedAt);
    if (!startedAt) {
      return [];
    }

    const target = data.targetPlayers === 2 ? 2 : 4;

    return [
      {
        startedAt,
        // The "game on" claim counts too: it is only ever made for a full match.
        filled: Number(data.playerCount ?? 0) >= target || !!data.readyNotifiedAt,
        scored: !!data.result,
        cancelled: !!data.cancelled,
      },
    ];
  });
};

export const getTableReach = (user: User, tableCode: string): Promise<TableReach> =>
  askMembers(user, tableCode);

// Admin-only: takes a player off one table and resolves to the list as it then stands.
// Their other tables, rating and match history are untouched, and they can rejoin.
export const removeFromTable = (user: User, tableCode: string, uid: string): Promise<TableReach> =>
  askMembers(user, tableCode, uid);

const memberRef = (user: User, tableCode: string) =>
  doc(db, "tableMembers", `${tableCode}_${user.uid}`);

// Joins a table on purpose: adding its code, rejoining, or starting or entering a match
// there. Writes the whole record, which also clears the mark left by having left the
// table or been taken off it.
export const registerOnTable = async (user: User, tableCode: string): Promise<void> => {
  await setDoc(memberRef(user, tableCode), {
    tableCode,
    uid: user.uid,
    displayName: displayNameOf(user),
    joinedAt: serverTimestamp(),
    email: user.email || "",
  });
};

// Keeps the player registered on the table the app happens to have open. Unlike
// registerOnTable this is not a decision by the player (the app reopens on whichever table
// was used last), so it respects a removal: it resolves to false, without writing, when
// the player left this table or was taken off it.
export const ensureRegistered = async (user: User, tableCode: string): Promise<boolean> => {
  const existing = await getDoc(memberRef(user, tableCode));
  if (existing.exists() && existing.data().removed === true) {
    return false;
  }

  await registerOnTable(user, tableCode);
  return true;
};

// Takes the player off a table at their own request. The record is flagged rather than
// deleted so that every device of theirs stops signing them back up, not just this one.
export const leaveTable = async (user: User, tableCode: string): Promise<void> => {
  await setDoc(memberRef(user, tableCode), {
    tableCode,
    uid: user.uid,
    displayName: displayNameOf(user),
    email: user.email || "",
    removed: true,
    removedAt: serverTimestamp(),
    removedBy: user.uid,
  });
};

// Returns the joiner's position in the match. The counter bump makes this a transaction
// on the session doc, so simultaneous joins are serialised and each gets a distinct
// position instead of both reading the same stale count.
export const joinSession = async (
  user: User,
  sessionId: string,
  tableCode: string,
): Promise<number> => {
  const joinRef = doc(db, "sessionJoins", `${sessionId}_${user.uid}`);
  const sessionRef = doc(db, "sessions", sessionId);

  // Client transactions can't run queries, so the roster is sized up front. Taking the
  // larger of it and the stored counter repairs drift: joins written before playerCount
  // existed, or by a stale cached client on the old non-transactional path, added a
  // sessionJoins doc without ever incrementing the session.
  const joined = await getDocs(
    query(collection(db, "sessionJoins"), where("sessionId", "==", sessionId)),
  );

  return runTransaction(db, async (tx) => {
    const [joinSnap, sessionSnap] = await Promise.all([tx.get(joinRef), tx.get(sessionRef)]);
    const stored = Number(sessionSnap.data()?.playerCount ?? 0);
    const counted = Math.max(stored, joined.size);

    if (joinSnap.exists()) {
      if (counted > stored) {
        tx.update(sessionRef, { playerCount: counted });
      }

      return counted;
    }

    tx.set(joinRef, {
      sessionId,
      tableCode,
      uid: user.uid,
      joinedAt: serverTimestamp(),
      displayName: displayNameOf(user),
    });
    tx.update(sessionRef, { playerCount: counted + 1 });

    return counted + 1;
  });
};

// Announces a new match to the table: Web Push to every registered member (so they hear
// about it with the tab closed) plus Slack. Resolves to the number of members actually
// reached, which can be well below the registered count — not everyone has notifications
// switched on. Rejects when the sender fails, so the caller can say so.
export const notifyTableMembers = (
  user: User,
  tableCode: string,
  targetPlayers: MatchSize,
  stats: RatingStats | null = null,
): Promise<number> => {
  // When the champion starts a 1v1, whoever joins is playing for the belt.
  const champion = championOf(stats, tableCode) === user.uid;

  return sendNotification(user, {
    message: `${nameWithRating(user, "A player", stats, champion)} started a ${matchSizeLabel(
      targetPlayers,
    )} on ${tableCode}.${champion && targetPlayers === 2 ? " The belt is on the line." : ""}`,
    tableCode,
    event: "start",
  });
};

// Roster for a session, in join order. Forced to the server: a player arriving straight
// from a Slack link has a partly-synced cache holding their own write but not everyone
// else's, and a short read here costs the announcement its teams.
const readSessionPlayers = async (sessionId: string): Promise<RosterEntry[]> => {
  const joins = query(collection(db, "sessionJoins"), where("sessionId", "==", sessionId));
  const snapshot = await getDocsFromServer(joins).catch((error) => {
    console.error("roster read fell back to cache", error);
    return getDocs(joins);
  });

  return mergeRoster(
    snapshot.docs.map((joinDoc) => {
      const data = joinDoc.data();
      return {
        uid: String(data.uid || ""),
        displayName: String(data.displayName || "Player"),
        joinedAt: toDate(data.joinedAt),
      };
    }),
  );
};

// Picks the teams for a full match and stores them on the session, once: whoever gets
// there first decides, and everyone else (this caller included) takes what is stored.
// Storing matters because the teams depend on ratings, which keep moving as other results
// are logged; a lineup recomputed on each screen could change mid-game or differ between
// players. Resolves to null while the roster is still short of a full match.
export const ensureTeams = async (
  sessionId: string,
  players: MatchPlayer[],
  targetPlayers: MatchSize,
  stats: RatingStats | null,
): Promise<MatchDisposition | null> => {
  const proposed = balanceTeams(players, targetPlayers, stats);
  if (!proposed) {
    return null;
  }

  const sessionRef = doc(db, "sessions", sessionId);

  return runTransaction(db, async (tx) => {
    const stored = parseResultTeams((await tx.get(sessionRef)).data()?.teams);
    if (stored) {
      return dispositionFromTeams(stored, targetPlayers);
    }

    tx.update(sessionRef, { teams: teamsFromDisposition(proposed) });
    return proposed;
  });
};

// Every join posts to Slack so the channel can watch a match fill up. The join that fills
// it instead pushes the final lineup to the players already in: a one-time transactional
// claim on the session guarantees that "Game on!" alert is sent exactly once, even if
// several players fill the match at nearly the same moment. The player who triggered the
// fill is skipped (they already see the lineup on screen). Best-effort throughout.
export const notifyJoin = async (
  user: User,
  sessionId: string,
  tableCode: string,
  targetPlayers: MatchSize,
  position: number,
  knownPlayers: RosterEntry[] = [],
  stats: RatingStats | null = null,
): Promise<number> => {
  // Three sources, unioned: the query can come back short, the listener can lag the join
  // that just happened, and the joiner themselves is guaranteed to be in the match.
  const self: RosterEntry = {
    uid: user.uid,
    displayName: displayNameOf(user),
    joinedAt: null,
  };
  let players = mergeRoster(await readSessionPlayers(sessionId), knownPlayers, [self]);

  if (players.length < targetPlayers && position >= targetPlayers) {
    players = mergeRoster(await readSessionPlayers(sessionId), players);
  }

  const championUid = championOf(stats, tableCode);
  const outcome = joinOutcome(position, players.length, targetPlayers);
  if (!outcome.filled) {
    await sendNotification(user, {
      message: `${nameWithRating(
        user,
        displayNameOf(user),
        stats,
        championUid === user.uid,
      )} joined the game — ${outcome.remaining} spot${
        outcome.remaining === 1 ? "" : "s"
      } left.`,
      tableCode,
      event: "join",
    });

    return 0;
  }

  // The teams are settled before the announcement so it carries the lineup everyone will
  // see. Built from whatever the roster read returned: a short read costs the lineup
  // detail, and a refused write falls back to this client's own pick, but neither may
  // cost the announcement itself.
  const disposition = await ensureTeams(sessionId, players, targetPlayers, stats).catch((error) => {
    console.error("Couldn't store the teams", error);
    return balanceTeams(players, targetPlayers, stats);
  });

  const sessionRef = doc(db, "sessions", sessionId);
  const claimed = await runTransaction(db, async (tx) => {
    const snap = await tx.get(sessionRef);
    if (!snap.exists() || snap.data().readyNotifiedAt) {
      return false;
    }
    tx.update(sessionRef, { readyNotifiedAt: serverTimestamp() });
    return true;
  });
  if (!claimed) {
    return 0;
  }

  const lineup = disposition
    ? describeDisposition(disposition)
    : `${players.length}/${targetPlayers} in.`;
  const playing = players.slice(0, targetPlayers);
  const recipients = playing.filter((player) => player.uid !== user.uid);
  // The champion is announced whenever they play; in a 1v1 the belt is at stake as well.
  const champion = playing.find((player) => player.uid === championUid);
  const title = !champion
    ? ""
    : targetPlayers === 2
      ? ` Title match: ${champion.displayName} puts the belt on the line.`
      : ` ${champion.displayName} is the reigning champion.`;

  // Delivered via Web Push so recipients are alerted even with the tab closed. `message`
  // stays the terse push body; Slack renders the roster from `teams` instead.
  return sendNotification(user, {
    message: `Game on! ${lineup}${title}`,
    recipients: recipients.map((player) => player.uid),
    tableCode,
    event: "ready",
    teams: notifyTeams(disposition, stats, undefined, teamNamesFor(sessionId), championUid),
  });
};

export const getLatestSessionStart = async (tableCode: string): Promise<Date | null> => {
  const snapshot = await getDocs(
    query(
      collection(db, "sessions"),
      where("tableCode", "==", tableCode),
      orderBy("startedAt", "desc"),
      limit(1),
    ),
  );

  return toDate(snapshot.docs[0]?.data().startedAt);
};

// Creates the match and seats its starter. Announcing it is a separate, best-effort step
// (notifyTableMembers) so a notification failure can't read as a failed start.
export const startSession = async (
  user: User,
  tableCode: string,
  targetPlayers: MatchSize,
): Promise<void> => {
  const sessionRef = await addDoc(collection(db, "sessions"), {
    tableCode,
    startedBy: user.uid,
    startedByName: displayNameOf(user),
    startedAt: serverTimestamp(),
    targetPlayers,
    playerCount: 0,
  });

  await joinSession(user, sessionRef.id, tableCode);
};

export const getTable = async (code: string): Promise<FoosballTable | null> => {
  const snapshot = await getDoc(doc(db, "tables", code));
  if (!snapshot.exists()) {
    return null;
  }

  return { code: snapshot.id, name: String(snapshot.data().name || snapshot.id) };
};

export const createTable = async (user: User, name: string): Promise<string> => {
  let code = generateTableCode();
  let targetDoc = doc(db, "tables", code);

  while ((await getDoc(targetDoc)).exists()) {
    code = generateTableCode();
    targetDoc = doc(db, "tables", code);
  }

  await setDoc(targetDoc, {
    code,
    name,
    createdBy: user.uid,
    createdAt: serverTimestamp(),
  });

  return code;
};

export const isSlackWebhookUrl = (url: string): boolean => url.startsWith(SLACK_WEBHOOK_PREFIX);
// Admin-only: these live in tableIntegrations so the world-readable table doc never
// carries the webhook secret. Rules reject both calls for everyone else.
export const getTableSlackWebhook = async (tableCode: string): Promise<string> => {
  const snapshot = await getDoc(doc(db, "tableIntegrations", tableCode));

  return snapshot.exists() ? String(snapshot.data().slackWebhookUrl || "") : "";
};

export const setTableSlackWebhook = async (
  user: User,
  tableCode: string,
  webhookUrl: string,
): Promise<void> => {
  await setDoc(
    doc(db, "tableIntegrations", tableCode),
    {
      tableCode,
      slackWebhookUrl: webhookUrl,
      updatedBy: user.uid,
      updatedAt: serverTimestamp(),
    },
    { merge: true },
  );
};

// Rosters for several sessions at once, keyed by session id, each in join order. Used to
// rebuild the teams of results recorded before teams were stored on the result itself.
// Firestore caps an `in` filter at 30 values, so the ids go out in groups.
export const getSessionRosters = async (
  sessionIds: string[],
): Promise<Map<string, RosterEntry[]>> => {
  const groups: string[][] = [];
  for (let i = 0; i < sessionIds.length; i += 30) {
    groups.push(sessionIds.slice(i, i + 30));
  }

  const snapshots = await Promise.all(
    groups.map((group) =>
      getDocs(query(collection(db, "sessionJoins"), where("sessionId", "in", group))),
    ),
  );

  const bySession = new Map<string, RosterEntry[]>();
  for (const joinDoc of snapshots.flatMap((snapshot) => snapshot.docs)) {
    const data = joinDoc.data();
    const sessionId = String(data.sessionId || "");
    bySession.set(sessionId, [
      ...(bySession.get(sessionId) ?? []),
      {
        uid: String(data.uid || ""),
        displayName: String(data.displayName || "Player"),
        joinedAt: toDate(data.joinedAt),
      },
    ]);
  }

  return new Map([...bySession].map(([sessionId, roster]) => [sessionId, mergeRoster(roster)]));
};

// The teams a match was played with: the ones stored when it filled, or, for a match from
// before teams were stored, the join order that assigned them at the time.
export const getSessionDisposition = async (
  sessionId: string,
  targetPlayers: MatchSize,
  teams: [RatedTeam, RatedTeam] | null = null,
): Promise<MatchDisposition | null> =>
  teams
    ? dispositionFromTeams(teams, targetPlayers)
    : buildMatchDisposition(await readSessionPlayers(sessionId), targetPlayers);

// Any player in the match may log its score within an hour of its start, and only the
// first one counts; the rules enforce all three, so a tampered client can't score a match
// it wasn't in, overwrite a result, or log a game from long ago. The teams are stored with the
// score (who played where, by uid) so ratings never have to guess them from the join
// order later; `lineup` stays as the readable summary. Slack is best-effort.
export const recordMatchResult = async (
  user: User,
  sessionId: string,
  tableCode: string,
  score: MatchScore,
  disposition: MatchDisposition | null,
  stats: RatingStats | null = null,
  startedAt: Date = new Date(),
): Promise<void> => {
  // Worked out before the write: once the result lands, the live ratings already include
  // it and "going into the match" can no longer be read off them.
  const [red, blue] = (disposition?.teams ?? []).map((team) =>
    teamAverage(team.players.map((entry) => ratingOf(stats, entry.player.uid))),
  );
  const redDelta =
    stats && disposition
      ? ratingDelta(red, blue, score.red > score.blue, disposition.size, score)
      : undefined;

  // The line of commentary this result will carry in the app, and what it does to the
  // table's belt, so Slack reads the same.
  const match =
    stats && disposition
      ? {
          sessionId,
          tableCode,
          startedAt,
          size: disposition.size,
          score,
          teams: teamsFromDisposition(disposition),
        }
      : null;
  const remark = stats && match ? commentaryForNew(stats, match) : "";
  const beltEvent = stats && match ? beltEventForNew(stats, tableCode, match) : null;

  await updateDoc(doc(db, "sessions", sessionId), {
    result: {
      red: score.red,
      blue: score.blue,
      lineup: disposition ? describeDisposition(disposition) : "",
      ...(disposition ? { teams: teamsFromDisposition(disposition) } : {}),
      recordedBy: user.uid,
      recordedAt: serverTimestamp(),
    },
  });

  await sendNotification(user, {
    message: `Full time — ${describeResult(score)}${remark ? ` ${remark}` : ""}${
      beltEvent ? ` ${describeBeltEvent(beltEvent)}` : ""
    }`,
    tableCode,
    event: "result",
    teams: notifyTeams(disposition, stats, redDelta),
  }).catch(() => {});
};

const firstNameOf = (user: User): string => displayNameOf(user).trim().split(/\s+/)[0];

const clockOf = (date: Date): string =>
  date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

// A player's own account of a scored match's score. The first score logged is never
// overwritten: each player of the match may add theirs beside it, once, for a day after
// the match started, and the score most of them stand behind is the one that counts
// (src/scoreCheck.ts). The rules enforce who, when and once. Telling people is best-effort:
// the other players are asked to say theirs when a score first comes into question, and
// they and the channel hear of it when the score that counts changes or the players turn
// out to be split.
export const enterScore = async (
  user: User,
  session: Session,
  tableCode: string,
  score: MatchScore,
  stats: RatingStats | null = null,
): Promise<void> => {
  await updateDoc(doc(db, "sessions", session.id), {
    [`scores.${user.uid}`]: { red: score.red, blue: score.blue, at: serverTimestamp() },
  });

  const before = session.check;
  if (!before || !session.result) {
    return;
  }

  const players = (session.teams ?? []).flatMap((team) => team.players);
  const uids = players.map((player) => player.uid);
  const entries = { ...session.entries, [user.uid]: { ...score, at: Date.now() } };
  const after = settleScore({
    logged: before.logged,
    recordedBy: session.result.recordedBy ?? "",
    entries,
    players: uids,
  });
  const others = uids.filter((uid) => uid !== user.uid);
  const unanswered = others.filter((uid) => !entries[uid]);
  const news = scoreNews(before, after, unanswered.length);
  if (!news) {
    return;
  }

  const which = `the ${matchSizeLabel(session.targetPlayers)} at ${clockOf(session.startedAt)}`;
  if (news === "asked") {
    await sendNotification(user, {
      recipients: unanswered,
      message: `${firstNameOf(user)} says ${which} ended ${describeScore(score)}, not ${describeScore(
        before.score,
      )}. Open the app to say which is right.`,
      tableCode,
      event: "check",
    }).catch(() => {});
    return;
  }

  if (news === "disputed") {
    await sendNotification(user, {
      recipients: others,
      message: `Score disputed for ${which}: its players entered different scores and are split, so ${describeScore(
        after.score,
      )} stands.`,
      tableCode,
      event: "disputed",
    }).catch(() => {});
    return;
  }

  // What the corrected score does to the ratings each player took into the match.
  const rated = stats?.matches[session.id];
  const [red, blue] = rated
    ? rated.teams.map((team) => teamAverage(team.players.map((player) => rated.before[player.uid])))
    : [0, 0];
  const redDelta = rated
    ? ratingDelta(red, blue, after.score.red > after.score.blue, rated.size, after.score)
    : 0;

  await sendNotification(user, {
    recipients: others,
    message: `Score corrected for ${which}: ${describeResult(after.score)} It was ${describeScore(
      before.score,
    )} before.`,
    tableCode,
    event: "corrected",
    teams: rated
      ? rated.teams.map((team, index) => ({
          color: team.color,
          players: team.players.map((player) => ({
            name: player.displayName,
            position: player.position,
            rating: rated.before[player.uid],
            delta: index === 0 ? redDelta : -redDelta,
          })),
        }))
      : [],
  }).catch(() => {});
};

// Asks the sender to nudge a match's players to log their score. The sender decides
// whether it is due (filled a while ago, still open, not nudged before) and who gets it,
// so calling this early or twice is harmless. Resolves to the number of players reached.
export const remindToScore = (user: User, sessionId: string, tableCode: string): Promise<number> =>
  sendNotification(user, { message: "", tableCode, event: "remind", sessionId });

// Calls a match off: someone had to leave, or there is no fair score to log. It then has
// no result, so it never reaches the ratings. The same people who may log the score may
// cancel, within the same hour; the rules enforce it and keep who cancelled on the
// session. A cancellation is not the last word: until the hour is up any player in the
// match can still log a score over it, so cancelling can't be used to dodge a loss.
export const cancelMatch = async (user: User, sessionId: string): Promise<void> => {
  await updateDoc(doc(db, "sessions", sessionId), {
    cancelled: {
      by: user.uid,
      byName: displayNameOf(user).slice(0, 100),
      at: serverTimestamp(),
    },
  });
};
