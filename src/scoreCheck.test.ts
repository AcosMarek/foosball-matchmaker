import { describe, expect, it } from "vitest";
import {
  CHECK_WINDOW_MS,
  mayEnterScore,
  readScoreEntries,
  scoreMark,
  scoreNews,
  settleScore,
  type ScoreEntry,
} from "./scoreCheck";

const PLAYERS = ["ada", "bo", "cy", "di"];
const LOGGED = { red: 10, blue: 7 };
const OTHER = { red: 10, blue: 8 };
const FLIPPED = { red: 7, blue: 10 };

let clock = 0;
const entry = (score: { red: number; blue: number }): ScoreEntry => ({ ...score, at: (clock += 1) });

// A 2v2 that ada logged as 10–7, with what the players have entered since.
const settle = (entries: Record<string, ScoreEntry> = {}, players: string[] = PLAYERS) =>
  settleScore({ logged: LOGGED, recordedBy: "ada", entries, players });

describe("the score that counts", () => {
  it("is the logged one while nobody says otherwise", () => {
    const check = settle();

    expect(check.score).toEqual(LOGGED);
    expect(check.status).toBe("agreed");
    expect(check.rival).toBeNull();
    expect(scoreMark(check)).toBeUndefined();
  });

  it("changes at once when the scorer enters another", () => {
    const check = settle({ ada: entry(OTHER) });

    expect(check.score).toEqual(OTHER);
    expect(check.logged).toEqual(LOGGED);
    expect(check.status).toBe("corrected");
    expect(check.rival).toBeNull();
  });

  it("stands against one other player, who is named as questioning it", () => {
    const check = settle({ di: entry(OTHER) });

    expect(check.score).toEqual(LOGGED);
    expect(check.status).toBe("questioned");
    expect(check.rival).toEqual({ score: OTHER, uid: "di" });
    expect(scoreMark(check)).toBeUndefined();
  });

  it("gives way to two players who enter the same score", () => {
    const check = settle({ di: entry(OTHER), cy: entry(OTHER) });

    expect(check.score).toEqual(OTHER);
    expect(check.status).toBe("corrected");
    // The logged score is now the one out of favour, and its scorer the one behind it.
    expect(check.rival).toEqual({ score: LOGGED, uid: "ada" });
    expect(scoreMark(check)).toBe("corrected");
  });

  it("does not give way to two players who enter different scores", () => {
    const check = settle({ di: entry(OTHER), cy: entry(FLIPPED) });

    expect(check.score).toEqual(LOGGED);
    expect(check.status).toBe("questioned");
    // The one entered first.
    expect(check.rival).toEqual({ score: OTHER, uid: "di" });
  });

  it("stands, disputed, when the players are split two against two", () => {
    const check = settle({ cy: entry(FLIPPED), di: entry(FLIPPED), bo: entry(LOGGED) });

    expect(check.score).toEqual(LOGGED);
    expect(check.status).toBe("disputed");
    expect(check.rival).toEqual({ score: FLIPPED, uid: "cy" });
    expect(scoreMark(check)).toBe("disputed");
  });

  it("goes back to the logged score when a correction is met with an even split", () => {
    const corrected = settle({ cy: entry(OTHER), di: entry(OTHER) });
    expect(corrected.score).toEqual(OTHER);

    const split = settle({ cy: entry(OTHER), di: entry(OTHER), bo: entry(LOGGED) });
    expect(split.score).toEqual(LOGGED);
    expect(split.status).toBe("disputed");
  });

  it("follows three players against one", () => {
    const check = settle({ bo: entry(OTHER), cy: entry(OTHER), di: entry(OTHER) });

    expect(check.score).toEqual(OTHER);
    expect(check.status).toBe("corrected");
  });

  it("takes the scorer's new score over one other player's", () => {
    const check = settle({ di: entry(FLIPPED), ada: entry(OTHER) });

    expect(check.score).toEqual(OTHER);
    expect(check.status).toBe("corrected");
    expect(check.rival).toEqual({ score: FLIPPED, uid: "di" });
  });

  it("is disputed in a 1v1 as soon as the opponent enters another", () => {
    const check = settle({ bo: entry(FLIPPED) }, ["ada", "bo"]);

    expect(check.score).toEqual(LOGGED);
    expect(check.status).toBe("disputed");
  });

  it("ignores entries from people who were not in the match, and impossible scores", () => {
    const check = settle({
      eve: entry(OTHER),
      fay: entry(OTHER),
      di: { red: 10, blue: 10, at: 1 },
      cy: { red: 3, blue: 2, at: 2 },
    });

    expect(check.score).toEqual(LOGGED);
    expect(check.status).toBe("agreed");
  });

  it("counts every entry when the teams are unknown", () => {
    const check = settle({ cy: entry(OTHER), di: entry(OTHER) }, []);

    expect(check.score).toEqual(OTHER);
  });
});

describe("reading stored entries", () => {
  it("takes the score and the time, and leaves out what is malformed", () => {
    const entries = readScoreEntries(
      {
        di: { red: 10, blue: 8, at: { toMillis: () => 5000 } },
        // Just written on this device: the server hasn't stamped it yet.
        cy: { red: 10, blue: 8, at: null },
        bo: { red: "ten", blue: 8 },
        eli: { red: 11, blue: 2, at: { toMillis: () => 1 } },
        fay: null,
      },
      9000,
    );

    expect(entries).toEqual({
      di: { red: 10, blue: 8, at: 5000 },
      cy: { red: 10, blue: 8, at: 9000 },
    });
  });

  it("reads nothing from a session without entries", () => {
    expect(readScoreEntries(undefined)).toEqual({});
    expect(readScoreEntries("nope")).toEqual({});
  });
});

describe("who may enter a score", () => {
  const startedAt = new Date(Date.UTC(2026, 11, 3, 10));
  const soon = startedAt.getTime() + 60 * 60 * 1000;

  it("is a player of the match who hasn't yet, within a day", () => {
    expect(mayEnterScore("di", PLAYERS, {}, startedAt, soon)).toBe(true);
    // The scorer too: that is how a typo gets fixed.
    expect(mayEnterScore("ada", PLAYERS, {}, startedAt, soon)).toBe(true);
  });

  it("is nobody else, nobody twice, and nobody after the day is up", () => {
    expect(mayEnterScore("eve", PLAYERS, {}, startedAt, soon)).toBe(false);
    expect(mayEnterScore("di", PLAYERS, { di: entry(OTHER) }, startedAt, soon)).toBe(false);
    expect(mayEnterScore("di", PLAYERS, {}, startedAt, startedAt.getTime() + CHECK_WINDOW_MS)).toBe(
      false,
    );
  });
});

describe("what an entry is news of", () => {
  it("asks the others when the score first comes into question", () => {
    expect(scoreNews(settle(), settle({ di: entry(OTHER) }), 2)).toBe("asked");
  });

  it("tells of a correction when the score that counts changes", () => {
    const questioned = settle({ di: entry(OTHER) });
    const corrected = settle({ di: entry(OTHER), cy: entry(OTHER) });

    expect(scoreNews(questioned, corrected, 1)).toBe("corrected");
    expect(scoreNews(settle(), settle({ ada: entry(OTHER) }), 3)).toBe("corrected");
  });

  it("tells of a dispute when the players turn out to be split", () => {
    const corrected = settle({ di: entry(OTHER), cy: entry(OTHER) });
    const split = settle({ di: entry(OTHER), cy: entry(OTHER), bo: entry(LOGGED) });

    expect(scoreNews(corrected, split, 0)).toBe("disputed");
  });

  it("is nothing when an entry only agrees, or nobody is left to ask", () => {
    const questioned = settle({ di: entry(OTHER) });
    const backed = settle({ di: entry(OTHER), bo: entry(LOGGED) });

    expect(scoreNews(questioned, backed, 1)).toBeNull();
    expect(scoreNews(settle(), settle({ di: entry(LOGGED) }), 2)).toBeNull();
    expect(scoreNews(settle(), settle({ bo: entry(FLIPPED) }, ["ada", "bo"]), 0)).toBe("disputed");
  });
});
