import type { MatchPlayer, MatchScore, MatchSize } from "./matchmaking";
import type { RatedTeam } from "./ratings";
import type { ScoreCheck, ScoreEntry } from "./scoreCheck";

export type FoosballTable = {
  code: string;
  name: string;
};

// A table the player is no longer on: `left` when they chose to go, false when the app
// found on opening it that they had been taken off (or had left on another device).
export type Departure = {
  table: FoosballTable;
  left: boolean;
};

// The score here is the one that counts: the one first logged, unless the match's players
// have since entered another between them (see `check` on the session).
export type MatchResult = MatchScore & {
  lineup: string;
  recordedAt: Date | null;
  // Who logged the score (account id).
  recordedBy?: string;
};

export type Session = {
  id: string;
  startedAt: Date;
  startedBy: string;
  startedByName: string;
  targetPlayers: MatchSize;
  playerCount: number;
  result: MatchResult | null;
  // Called off by one of its players. It then counts for nothing, unless someone in the
  // match logs a score over the cancellation within the hour.
  cancelled: boolean;
  // Who called it off (account id and name); empty unless cancelled.
  cancelledBy: string;
  cancelledByName: string;
  // The teams picked when the match filled, [Red, Blue]. Null until then, and for matches
  // from before teams were stored, whose teams follow the join order.
  teams: [RatedTeam, RatedTeam] | null;
  // When the match filled; null while it is filling.
  readyAt: Date | null;
  // Whether its players have already been reminded to log the score.
  reminded: boolean;
  // The score each player has entered for a scored match, by account id, and what follows
  // from them (src/scoreCheck.ts). Empty and null until the match has a score.
  entries: Record<string, ScoreEntry>;
  check: ScoreCheck | null;
};

export type JoinedPlayer = MatchPlayer & {
  joinedAt: Date | null;
};
