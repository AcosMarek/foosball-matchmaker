import { useState } from "react";
import styled from "@emotion/styled";
import {
  WINNING_GOALS,
  describeScore,
  isValidScore,
  matchSizeLabel,
  scoreWinner,
  teamCssColor,
  type MatchScore,
} from "../matchmaking";
import { CHECK_WINDOW_MS, sameScore } from "../scoreCheck";
import { Eyebrow, Hint, Icon, OutlinedCard, PrimaryButton, Row, TextButton } from "../ui";
import type { Session } from "../types";
import { ScoreInput, Team, TeamName, Teams } from "./RecordResultCard";

type Props = {
  // A scored match the signed-in user played in.
  session: Session;
  currentUid: string;
  // Stores this player's score for the match. Rejects when it wasn't saved.
  onSave: (score: MatchScore) => Promise<void>;
  onClose: () => void;
};

const Say = styled.p`
  margin: 0 0 0.9rem;
  font-size: 0.9375rem;
  line-height: 1.375rem;
  color: var(--md-sys-color-on-surface);
`;

// An inline way to the score entry, for the few who saw neither score.
const Other = styled.button`
  padding: 0;
  border: none;
  background: none;
  font: inherit;
  color: inherit;
  text-decoration: underline;
  text-underline-offset: 0.15em;
  cursor: pointer;
  &:hover,
  &:focus-visible {
    color: var(--md-sys-color-primary);
  }
`;

const formatClock = (date: Date): string =>
  date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

// "14:32" today, "Fri 10:58" on another day.
const formatDeadline = (date: Date, now: Date = new Date()): string =>
  date.toDateString() === now.toDateString()
    ? formatClock(date)
    : `${date.toLocaleDateString([], { weekday: "short" })} ${formatClock(date)}`;

const short = ({ red, blue }: MatchScore): string => `${red}–${blue}`;

// "10–8 to Red": the winner's goals first, whichever side that was.
const plain = (score: MatchScore): string =>
  `${Math.max(score.red, score.blue)}–${Math.min(score.red, score.blue)} to ${scoreWinner(score)}`;

const parseGoals = (value: string): number => (value.trim() === "" ? Number.NaN : Number(value));

// For a player who doesn't recognise the score on their match. Every player in it may
// enter the score they saw, once, and the one most of them enter is the one that counts
// (src/scoreCheck.ts). The card opens on another player's score, to agree with or not,
// when there is one; otherwise on the entry. Once this player has entered theirs, it says
// what came of it.
export const ScoreCheckCard = ({ session, currentUid, onSave, onClose }: Props) => {
  const check = session.check;
  const rival = check?.rival ?? null;
  const [entering, setEntering] = useState(!rival);
  const [red, setRed] = useState(String(check?.score.red ?? ""));
  const [blue, setBlue] = useState(String(check?.score.blue ?? ""));
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);

  if (!check || !session.result) {
    return null;
  }

  const standing = check.score;
  const mine = session.entries[currentUid];
  const loggedBy = session.result.recordedBy ?? "";
  const own = loggedBy === currentUid;
  const untouched = Object.keys(session.entries).length === 0;
  const until = formatDeadline(new Date(session.startedAt.getTime() + CHECK_WINDOW_MS));

  const nameOf = (uid: string): string => {
    const player = session.teams
      ?.flatMap((team) => team.players)
      .find((entry) => entry.uid === uid);

    return player?.displayName.trim().split(/\s+/)[0] || "A player";
  };

  // Two scores with different winners are told apart by the winner; otherwise by the goals.
  const flipped = !!rival && scoreWinner(rival.score) !== scoreWinner(standing);
  const label = (score: MatchScore): string =>
    flipped ? `${scoreWinner(score)} won` : short(score);

  const save = async (score: MatchScore) => {
    setBusy(true);
    setStatus("");
    try {
      await onSave(score);
    } catch (error) {
      const refused = (error as { code?: unknown } | null)?.code === "permission-denied";
      const message = error instanceof Error ? error.message : String(error);
      setEntering(true);
      setStatus(
        refused
          ? "Not saved — you have already entered a score for this match, or its day is up."
          : `Couldn't save: ${message}`,
      );
    } finally {
      setBusy(false);
    }
  };

  // Out of the entry: back to the other player's score when there is one.
  const leave = () => (rival ? setEntering(false) : onClose());

  const handleSubmit = () => {
    const score = { red: parseGoals(red), blue: parseGoals(blue) };
    if (!isValidScore(score)) {
      setStatus(`The winner scores ${WINNING_GOALS} and the loser fewer.`);
      return;
    }
    // Nothing to say: it is the score that stands, and nobody has questioned it.
    if (sameScore(score, standing) && !rival) {
      leave();
      return;
    }

    void save(score);
  };

  const heading = mine ? "Score entered" : entering ? "Correct the score" : "Score questioned";

  return (
    <OutlinedCard>
      <Eyebrow>
        <Icon size={16} aria-hidden>
          {mine ? "check_circle" : entering ? "edit" : "help"}
        </Icon>
        {heading} · {matchSizeLabel(session.targetPlayers)} at {formatClock(session.startedAt)}
      </Eyebrow>

      {session.teams && (
        <Teams>
          {session.teams.map((team) => (
            <Team key={team.color} style={{ borderLeftColor: teamCssColor(team.color) }}>
              <TeamName style={{ color: teamCssColor(team.color) }}>{team.color}</TeamName>
              <span>{team.players.map((player) => player.displayName).join(", ")}</span>
            </Team>
          ))}
        </Teams>
      )}

      {mine ? (
        <>
          <Say role="status">
            {check.status === "disputed"
              ? `The players are split, so ${describeScore(standing)} stands.`
              : sameScore(mine, standing)
                ? `${describeScore(standing)} is the score that counts.`
                : `${describeScore(standing)} stands until more players enter ${short(mine)}.`}
          </Say>
          <Row>
            <TextButton type="button" onClick={onClose}>
              Close
            </TextButton>
          </Row>
        </>
      ) : rival && !entering ? (
        <>
          <Say>
            <strong>{nameOf(rival.uid)}</strong> says it was <strong>{plain(rival.score)}</strong>,
            not {plain(standing)}.
          </Say>
          <Row>
            <PrimaryButton type="button" onClick={() => void save(rival.score)} disabled={busy}>
              <Icon aria-hidden>check</Icon>
              Yes, {label(rival.score)}
            </PrimaryButton>
            <TextButton type="button" onClick={() => void save(standing)} disabled={busy}>
              No, {label(standing)}
            </TextButton>
          </Row>
          <Hint>
            The score most of the players enter is the one that counts. Open until {until}.{" "}
            <Other type="button" onClick={() => setEntering(true)} disabled={busy}>
              Neither is right
            </Other>
          </Hint>
        </>
      ) : (
        <>
          <Row>
            <ScoreInput
              type="number"
              min={0}
              max={WINNING_GOALS}
              inputMode="numeric"
              placeholder="Red"
              aria-label="Red score"
              value={red}
              onChange={(event) => setRed(event.target.value)}
            />
            <ScoreInput
              type="number"
              min={0}
              max={WINNING_GOALS}
              inputMode="numeric"
              placeholder="Blue"
              aria-label="Blue score"
              value={blue}
              onChange={(event) => setBlue(event.target.value)}
            />
            <PrimaryButton type="button" onClick={handleSubmit} disabled={busy}>
              <Icon aria-hidden>check</Icon>
              Save score
            </PrimaryButton>
            <TextButton type="button" onClick={leave} disabled={busy}>
              Keep {short(standing)}
            </TextButton>
          </Row>
          <Hint>
            {status ||
              (own && untouched
                ? `You logged ${describeScore(standing)}. Your new score replaces it at once, and can't be changed again.`
                : untouched && session.targetPlayers === 2
                  ? `${nameOf(loggedBy)} logged ${describeScore(standing)}. It changes only if you both enter the same score; otherwise it stands, marked as disputed. You can enter one score, until ${until}.`
                  : untouched
                  ? `${nameOf(loggedBy)} logged ${describeScore(standing)}. Yours counts once one more player enters the same score. You can enter one score, until ${until}.`
                  : `The score most of the players enter is the one that counts. You can enter one score, until ${until}.`)}
          </Hint>
        </>
      )}
    </OutlinedCard>
  );
};
