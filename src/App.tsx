import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isValidTableCode, normalizeTableCode, parseJoinStamp } from "./matchmaking";
import { enterScore, getTable, leaveTable, registerOnTable } from "./api";
import { Brand, GlobalStyles, RodMark, TopBar, Wrapper } from "./ui";
import {
  useActiveSession,
  useAuth,
  useInstallHint,
  useJustScored,
  useMissedResult,
  useNotifications,
  usePendingResults,
  useRecentSessions,
  useScoreReminders,
  useSessionPlayers,
  useTableMemberCount,
  useRatingStats,
  useTableRegistration,
  useVisitedTables,
} from "./hooks";
import type { Departure, FoosballTable, Session } from "./types";
import { AuthBar, SignInPanel } from "./components/AuthCard";
import { LeaveTable } from "./components/LeaveTable";
import { ThemeSwitch } from "./components/ThemeSwitch";
import { AdminTableCard } from "./components/AdminTableCard";
import { InstallPrompt } from "./components/InstallPrompt";
import { NotificationPrompt } from "./components/NotificationPrompt";
import { TableSelector } from "./components/TableSelector";
import { MatchmakingCard } from "./components/MatchmakingCard";
import { MatchHistoryCard } from "./components/MatchHistoryCard";
import { LeaderboardCard } from "./components/LeaderboardCard";
import { StatsDialog } from "./components/StatsDialog";
import { matchesFor, tableStandings } from "./ratings";
import { matchCommentary } from "./commentary";
import { beltOf, describeBeltEvent } from "./belt";
import { badgesAt, badgesWonIn } from "./badges";
import { mayEnterScore } from "./scoreCheck";
import { prefersReducedMotion } from "./motion";
import { RecordResultCard } from "./components/RecordResultCard";
import { ResultCelebration } from "./components/ResultCelebration";
import { ScoreCheckCard } from "./components/ScoreCheckCard";
import { QrCard } from "./components/QrCard";

const STORAGE_KEY = "foosball:selectedTable";

const validTableCode = (raw: string): string => {
  const code = normalizeTableCode(raw || "");

  return isValidTableCode(code) ? code : "";
};

const tableFromSearch = () =>
  validTableCode(new URLSearchParams(window.location.search).get("table") || "");

const storedTable = (): string => {
  try {
    return validTableCode(localStorage.getItem(STORAGE_KEY) || "");
  } catch {
    return "";
  }
};

// Set when the app was opened through Slack's "Jump in" button: the time that post went
// out, in ms. Null for any other way in, and for a link too old to mean anything.
const joinStampFromSearch = (): number | null =>
  parseJoinStamp(new URLSearchParams(window.location.search).get("join"));

// Prefer a table provided via the URL; otherwise restore the last selected one.
const initialTable = (): string => tableFromSearch() || storedTable();

export default function App() {
  const user = useAuth();
  const { visited, addVisited, removeVisited } = useVisitedTables();
  const [selectedTable, setSelectedTable] = useState<string>(initialTable);
  // The table this player has just left or been taken off, kept so they can be told and
  // offered a way back.
  const [departed, setDeparted] = useState<Departure | null>(null);
  // A pending "jump in" from a Slack link. Held here, not in the address: the flag is
  // taken off the address at once so that a reload or a restored tab can't join again.
  const [autoJoin, setAutoJoin] = useState<number | null>(joinStampFromSearch);
  // Whether this visit began with a live "Jump in" link, which stays true after the
  // flag itself has been used up.
  const cameToJoin = useRef(autoJoin !== null);
  useEffect(() => {
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has("join")) {
        url.searchParams.delete("join");
        window.history.replaceState(window.history.state, "", url);
      }
    } catch {
      // The address is a convenience; the app works without tidying it.
    }
  }, []);
  const activeSession = useActiveSession(selectedTable);
  const sessionPlayers = useSessionPlayers(user, activeSession?.id ?? null);
  const tableMemberCount = useTableMemberCount(user, selectedTable);
  const recentSessions = useRecentSessions(selectedTable);
  const notifications = useNotifications(user);
  const installHint = useInstallHint(user);
  const stats = useRatingStats(user);
  // This table's leaderboard: the overall ratings of the people who have played here.
  const standings = useMemo(
    () => (stats && selectedTable ? tableStandings(stats, selectedTable) : null),
    [stats, selectedTable],
  );
  // Whose statistics are open (an account id): the player's own from the top bar, or
  // anyone's by tapping them on the leaderboard. Null while the dialog is closed.
  const [statsFor, setStatsFor] = useState<string | null>(null);
  // A line of commentary for every scored match, by session id.
  const commentary = useMemo(() => (stats ? matchCommentary(stats) : {}), [stats]);
  // This table's championship belt: who holds it, and what each 1v1 did to it.
  const belt = useMemo(
    () => (stats && selectedTable ? beltOf(stats, selectedTable) : null),
    [stats, selectedTable],
  );
  const championUid = belt?.reign?.holder.uid ?? null;
  // Who holds which badge on this table right now.
  const badges = useMemo(
    () => (stats && selectedTable ? badgesAt(stats, selectedTable) : []),
    [stats, selectedTable],
  );
  // The commentary for this table's matches, with what happened to the belt added.
  const notes = useMemo(() => {
    const merged = { ...commentary };
    for (const [sessionId, event] of Object.entries(belt?.events ?? {})) {
      merged[sessionId] = [merged[sessionId], describeBeltEvent(event)].filter(Boolean).join(" ");
    }

    return merged;
  }, [commentary, belt]);

  // Puts a table out of sight on this device: off the list, deselected, and with a note
  // saying so. Used both when the player leaves and when the app finds, on opening the
  // table, that they are no longer on it.
  const handleDeparted = (code: string, left: boolean) => {
    const name = visited.find((table) => table.code === code)?.name || code;
    removeVisited(code);
    setSelectedTable((current) => (current === code ? "" : current));
    setDeparted({ table: { code, name }, left });
  };
  useTableRegistration(user, selectedTable, (code) => {
    // Pressing "Jump in" is a decision to play here, so it brings a player who had left
    // the table back onto it instead of turning them away. Checked against how the visit
    // began, not the flag: the flag may already have been spent on joining by the time
    // the membership check comes back.
    if (cameToJoin.current && user) {
      void registerOnTable(user, code).catch((error) =>
        console.error("Couldn't rejoin the table", error),
      );
      return;
    }

    handleDeparted(code, false);
  });

  // Remember the last selected table so it is restored on the next visit.
  useEffect(() => {
    try {
      if (selectedTable) {
        localStorage.setItem(STORAGE_KEY, selectedTable);
      } else {
        localStorage.removeItem(STORAGE_KEY);
      }
    } catch {
      // Ignore storage being unavailable (e.g. private browsing).
    }
  }, [selectedTable]);

  // On an iPhone in a browser tab, keep the selected table in the address bar. Adding the
  // site to the home screen saves the address it was added from, and the installed app
  // starts with empty storage, so this is what lets it open on the right table. Left
  // alone everywhere else, where the address never needs to change.
  const keepTableInAddress = installHint.needed;
  useEffect(() => {
    if (!keepTableInAddress) {
      return;
    }

    try {
      const url = new URL(window.location.href);
      if (selectedTable) {
        url.searchParams.set("table", selectedTable);
      } else {
        url.searchParams.delete("table");
      }
      window.history.replaceState(window.history.state, "", url);
    } catch {
      // The address is a convenience; the app works without it.
    }
  }, [keepTableInAddress, selectedTable]);

  // Resolve a table chosen via deep link or restored from a previous visit: look it up
  // to capture its name and remember it, or clear the selection if the code is unknown.
  useEffect(() => {
    if (!selectedTable || visited.some((table) => table.code === selectedTable)) {
      return;
    }

    let cancelled = false;
    getTable(selectedTable)
      .then((table) => {
        if (cancelled) {
          return;
        }
        if (table) {
          addVisited(table);
        } else {
          setSelectedTable("");
        }
      })
      .catch(() => {
        // Leave the selection untouched on transient errors.
      });

    return () => {
      cancelled = true;
    };
  }, [selectedTable, visited, addVisited]);

  // Joining by code, or rejoining, is a decision by the player, so it registers them
  // outright (clearing any earlier removal) before the table is opened; merely opening a
  // table would not.
  const handleJoinTable = (table: FoosballTable) => {
    setDeparted(null);
    addVisited(table);
    if (!user) {
      setSelectedTable(table.code);
      return;
    }

    void registerOnTable(user, table.code)
      .catch((error) => console.error("Couldn't join the table", error))
      .finally(() => setSelectedTable(table.code));
  };

  const handleLeaveTable = async () => {
    if (!user || !selectedTable) {
      return;
    }

    const code = selectedTable;
    await leaveTable(user, code);
    handleDeparted(code, true);
  };

  const adminEmails = useMemo(
    () =>
      (import.meta.env.VITE_ADMIN_EMAILS || "")
        .split(",")
        .map((email: string) => email.trim().toLowerCase())
        .filter(Boolean),
    [],
  );
  const isAdmin = !!user?.email && adminEmails.includes(user.email.toLowerCase());

  // Matches the signed-in user played in that haven't been scored yet. They outlive the
  // normal session lifecycle, so a player can still log one after the cooldown lapses or
  // a new match has started, for up to an hour.
  const pendingResults = usePendingResults(user, recentSessions);
  const justScored = useJustScored(pendingResults, recentSessions);
  useScoreReminders(user, selectedTable, recentSessions);
  // Their last game's result, for a player who wasn't looking when it came in. A result
  // arriving now always comes first.
  const missed = useMissedResult(user, selectedTable, recentSessions, cameToJoin.current);
  const resultSession = justScored.session ?? missed.session;
  const { clear: clearJustScored } = justScored;
  const { clear: clearMissed, markSeen } = missed;
  const closeResult = useCallback(() => {
    markSeen();
    clearJustScored();
    clearMissed();
  }, [markSeen, clearJustScored, clearMissed]);
  // A scored match whose score this player can still have a say on: they played in it,
  // haven't entered a score of their own, and its day isn't up (src/scoreCheck.ts).
  const uid = user?.uid ?? "";
  const mayEnter = useCallback(
    (session: Session): boolean =>
      !!session.result &&
      mayEnterScore(
        uid,
        (session.teams ?? []).flatMap((team) => team.players.map((player) => player.uid)),
        session.entries,
        session.startedAt,
      ),
    [uid],
  );
  // The match whose score this player is looking into: opened from its result card or the
  // match history, and kept open after they have entered a score, to say what came of it.
  const [checkFor, setCheckFor] = useState("");
  // The matches to show a score card for: that one, and any on which another player has
  // entered a different score and this player has yet to say theirs.
  const scoreChecks = useMemo(
    () =>
      recentSessions.filter(
        (session) => session.id === checkFor || (mayEnter(session) && !!session.check?.rival),
      ),
    [recentSessions, checkFor, mayEnter],
  );
  const correctable = useMemo(
    () => recentSessions.filter(mayEnter).map((session) => session.id),
    [recentSessions, mayEnter],
  );
  // Opened from further down the page, the card is brought into view.
  const checkSlot = useRef<HTMLDivElement>(null);
  const reveal = useRef(false);
  const openCheck = useCallback((sessionId: string) => {
    reveal.current = true;
    setCheckFor(sessionId);
  }, []);
  useEffect(() => {
    if (checkFor && reveal.current) {
      reveal.current = false;
      checkSlot.current?.scrollIntoView({
        block: "center",
        behavior: prefersReducedMotion() ? "auto" : "smooth",
      });
    }
  }, [checkFor]);

  // The match on the card, once the ratings include it, and the badges it handed out.
  const scoredMatch = (resultSession && stats?.matches[resultSession.id]) || null;
  const badgesWon = useMemo(
    () => (stats && scoredMatch ? badgesWonIn(stats, scoredMatch) : []),
    [stats, scoredMatch],
  );

  const selectedTableName =
    visited.find((table) => table.code === selectedTable)?.name ||
    selectedTable ||
    "No table selected";

  return (
    <Wrapper>
      <GlobalStyles />
      <TopBar>
        <Brand>
          <RodMark />
          <span>Foosball</span>
        </Brand>
        {user && (
          <AuthBar
            user={user}
            permission={notifications.permission}
            onRequestNotifications={notifications.requestPermission}
            onShowInstallHint={installHint.needed ? installHint.show : undefined}
            onOpenStats={selectedTable ? () => setStatsFor(user.uid) : undefined}
          />
        )}
      </TopBar>

      {notifications.promptOpen && (
        <NotificationPrompt
          onActivate={notifications.requestPermission}
          onDismiss={notifications.dismissPrompt}
          onSilence={notifications.silencePrompt}
        />
      )}

      {installHint.open && (
        <InstallPrompt onDismiss={installHint.dismiss} onSilence={installHint.silence} />
      )}

      {user && statsFor && (
        <StatsDialog
          key={statsFor}
          player={stats?.players.find((player) => player.uid === statsFor) ?? null}
          own={statsFor === user.uid}
          place={standings?.find((entry) => entry.player.uid === statsFor)?.place ?? null}
          placedCount={standings?.length ?? 0}
          tableName={selectedTableName}
          badges={badges}
          matches={stats ? matchesFor(stats, { uid: statsFor }) : []}
          tableLabel={(code) => visited.find((table) => table.code === code)?.name || code}
          notes={commentary}
          onClose={() => setStatsFor(null)}
        />
      )}

      {!user && <SignInPanel />}

      {user && (
        <>
          <TableSelector
            tables={visited}
            selectedTable={selectedTable}
            memberCount={tableMemberCount}
            onSelect={setSelectedTable}
            onJoin={handleJoinTable}
            departed={departed}
            onDismissDeparted={() => setDeparted(null)}
          />

          <MatchmakingCard
            user={user}
            selectedTable={selectedTable}
            selectedTableName={selectedTableName}
            activeSession={activeSession}
            sessionPlayers={sessionPlayers}
            stats={stats}
            championUid={championUid}
            beltDefences={belt?.reign?.defences ?? 0}
            autoJoinStamp={autoJoin}
            onAutoJoinDone={() => setAutoJoin(null)}
          />

          {resultSession && (
            <ResultCelebration
              key={resultSession.id}
              session={resultSession}
              match={scoredMatch}
              note={notes[resultSession.id]}
              badges={badgesWon}
              missed={!justScored.session}
              currentUid={user.uid}
              onClose={closeResult}
              onDispute={
                mayEnter(resultSession) &&
                !scoreChecks.some((session) => session.id === resultSession.id)
                  ? () => {
                      openCheck(resultSession.id);
                      closeResult();
                    }
                  : undefined
              }
            />
          )}

          <div ref={checkSlot}>
            {scoreChecks.map((session) => (
              <ScoreCheckCard
                key={session.id}
                session={session}
                currentUid={user.uid}
                onSave={(score) => {
                  // Held open from here on: once the entry lands, nothing else keeps a
                  // card another player's score had opened.
                  setCheckFor(session.id);

                  return enterScore(user, session, selectedTable, score, stats);
                }}
                onClose={() => setCheckFor("")}
              />
            ))}
          </div>

          {pendingResults.map((session) => (
            <RecordResultCard
              key={session.id}
              user={user}
              session={session}
              tableCode={selectedTable}
              stats={stats}
            />
          ))}

          {selectedTable && (
            <LeaderboardCard
              standings={standings}
              tableName={selectedTableName}
              currentUid={user.uid}
              belt={belt}
              onOpenPlayer={setStatsFor}
            />
          )}

          {selectedTable && (
            <MatchHistoryCard
              tableCode={selectedTable}
              sessions={recentSessions}
              stats={stats}
              notes={notes}
              currentUid={user.uid}
              championUid={championUid}
              correctable={correctable}
              onCorrect={openCheck}
            />
          )}

          {selectedTable && <QrCard selectedTable={selectedTable} />}
        </>
      )}

      {isAdmin && user && (
        <AdminTableCard
          user={user}
          selectedTable={selectedTable}
          selectedTableName={selectedTableName}
          onCreated={setSelectedTable}
        />
      )}

      <ThemeSwitch />

      {/* Last on the page on purpose: leaving is rare, and nobody should do it by accident. */}
      {user && selectedTable && (
        <LeaveTable key={selectedTable} tableName={selectedTableName} onLeave={handleLeaveTable} />
      )}
    </Wrapper>
  );
}
