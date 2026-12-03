import { useState } from "react";
import styled from "@emotion/styled";
import { matchSizeLabel, teamCssColor } from "../matchmaking";
import { formatDelta, type MatchRating } from "../ratings";
import { Delta, Icon, PlayerName, Rating, TextButton } from "../ui";

export const MatchList = styled.ol`
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 0.5rem;
`;

// `--match-entry-bg` lets a host surface that already uses the default tone (the stats
// dialog) swap in one that stands out against it.
export const MatchEntry = styled.li`
  display: flex;
  align-items: center;
  gap: 0.6rem;
  flex-wrap: wrap;
  padding: 0.6rem 0.75rem;
  border-radius: var(--md-shape-small);
  background: var(--match-entry-bg, var(--md-sys-color-surface-container-high));
`;

export const MatchMeta = styled.span`
  font-size: 0.8125rem;
  color: var(--md-sys-color-on-surface-variant);
`;

const Mark = styled.span<{ disputed: boolean }>`
  display: inline-flex;
  align-items: center;
  gap: 0.2rem;
  font-size: 0.8125rem;
  color: ${(props) =>
    props.disputed ? "var(--md-sys-color-error)" : "var(--md-sys-color-on-surface-variant)"};
`;

const Correct = styled.button`
  margin-left: auto;
  padding: 0;
  border: none;
  background: none;
  font: inherit;
  font-size: 0.8125rem;
  color: var(--md-sys-color-on-surface-variant);
  text-decoration: underline;
  text-underline-offset: 0.15em;
  cursor: pointer;
  &:hover,
  &:focus-visible {
    color: var(--md-sys-color-primary);
  }
`;

const Sides = styled.div`
  flex-basis: 100%;
  display: grid;
  gap: 0.2rem;
`;

const Side = styled.div`
  display: flex;
  align-items: baseline;
  gap: 0.5rem;
  font-size: 0.875rem;
  line-height: 1.25rem;
`;

const SideName = styled.span`
  flex: none;
  min-width: 2.4rem;
  font-weight: 600;
`;

const Players = styled.span`
  flex: 1;
  min-width: 0;
`;

const Goals = styled.span<{ won: boolean }>`
  flex: none;
  min-width: 1.5rem;
  text-align: right;
  font-variant-numeric: tabular-nums;
  font-weight: ${(props) => (props.won ? 700 : 400)};
`;

const Change = styled(Delta)`
  flex: none;
  min-width: 2rem;
  text-align: right;
`;

const Note = styled.p`
  flex-basis: 100%;
  margin: 0;
  font-size: 0.8125rem;
  line-height: 1.125rem;
  font-style: italic;
  color: var(--md-sys-color-on-surface-variant);
`;

const More = styled(TextButton)`
  margin-top: 0.5rem;
`;

// "22 Oct 10:58", with the year once the match is from an earlier one.
export const formatMatchTime = (at: Date, now: Date = new Date()): string => {
  const date = at.toLocaleDateString([], {
    day: "numeric",
    month: "short",
    ...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });

  return `${date} ${at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
};

const DEFAULT_PAGE = 5;

type Props = {
  // Newest first.
  matches: MatchRating[];
  currentUid: string;
  // Names the table in each entry; for lists that span tables.
  tableLabel?: (tableCode: string) => string;
  pageSize?: number;
  // A line of commentary per match, by session id (see src/commentary.ts).
  notes?: Record<string, string>;
  // Who holds the table's championship belt now, when the list is one table's.
  championUid?: string | null;
  // Session ids of the matches this player may still enter a different score for.
  correctable?: string[];
  onCorrect?: (sessionId: string) => void;
};

// Rated results, a page at a time: each side with the rating its players took into the
// match, the goals, and the points the side gained or lost.
export const RatedMatchList = ({
  matches,
  currentUid,
  tableLabel,
  pageSize = DEFAULT_PAGE,
  notes,
  championUid = null,
  correctable,
  onCorrect,
}: Props) => {
  const [shown, setShown] = useState(pageSize);
  const hidden = matches.length - shown;

  return (
    <>
      <MatchList>
        {matches.slice(0, shown).map((match) => {
          const goals = [match.score.red, match.score.blue];
          // What became of a score its players didn't agree on.
          const mark = match.mark;

          return (
            <MatchEntry key={match.sessionId}>
              <MatchMeta>
                {matchSizeLabel(match.size)} · {formatMatchTime(match.startedAt)}
                {tableLabel && ` · ${tableLabel(match.tableCode)}`}
              </MatchMeta>
              {mark && (
                <Mark
                  disputed={mark === "disputed"}
                  title={
                    mark === "disputed"
                      ? "The players entered different scores and were split, so the first one stands"
                      : "The players corrected this score"
                  }
                >
                  <Icon size={16} aria-hidden>
                    {mark === "disputed" ? "balance" : "edit"}
                  </Icon>
                  {mark === "disputed" ? "Disputed" : "Corrected"}
                </Mark>
              )}
              {onCorrect && correctable?.includes(match.sessionId) && (
                <Correct type="button" onClick={() => onCorrect(match.sessionId)}>
                  Wrong score?
                </Correct>
              )}
              <Sides>
                {match.teams.map((team, side) => (
                  <Side key={team.color}>
                    <SideName style={{ color: teamCssColor(team.color) }}>{team.color}</SideName>
                    <Players>
                      {team.players.map((player, index) => (
                        <span key={player.uid}>
                          {index > 0 && ", "}
                          <PlayerName
                            name={
                              player.uid === currentUid ? (
                                <strong>{player.displayName}</strong>
                              ) : (
                                player.displayName
                              )
                            }
                            champion={player.uid === championUid}
                          />{" "}
                          <Rating>{match.before[player.uid]}</Rating>
                        </span>
                      ))}
                    </Players>
                    <Goals won={goals[side] > goals[1 - side]}>{goals[side]}</Goals>
                    <Change value={match.delta[side]}>{formatDelta(match.delta[side])}</Change>
                  </Side>
                ))}
              </Sides>
              {notes?.[match.sessionId] && <Note>{notes[match.sessionId]}</Note>}
            </MatchEntry>
          );
        })}
      </MatchList>
      {hidden > 0 && (
        <More type="button" onClick={() => setShown(shown + pageSize)}>
          Show older ({hidden} more)
        </More>
      )}
    </>
  );
};
