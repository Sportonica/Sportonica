// Futsal (and the football Kathmandu plays on futsal courts): goals,
// cards, accumulated fouls, line-ups and substitutions, two halves,
// extra time and a penalty shoot-out.
//
// The score is never typed: it is the goals recorded (plus any manual
// adjustment, which needs a reason). A quick "goal for this team" and a
// full goal with scorer, assist, kind and minute are the same GOAL event,
// so both scoring modes feed one score, one timeline and one set of
// player figures. Rules: docs/sports-intelligence/08-futsal.md.

import {
  RulesError, SIDES, isSide, otherSide,
  type Analytics, type EngineEvent, type GuideSection, type Issue, type MatchContext, type MatchResult, type ScoreView,
  type Side, type SportIntelligenceEngine, type StatColumn, type StatLine, type StatTable, type StatValue, type Statistics,
} from "../core/types";
import { isNonNegInt, isPosInt, mergeRules, playerName, playersOf, ratio, round, sideName, sideOfPlayer, str } from "../core/util";

export interface FutsalRules {
  /** length of each half, in minutes */
  halfMinutes: number;
  /** length of each half of extra time; 0 = no extra time (a level knockout goes straight to penalties) */
  extraTimeMinutes: number;
  /** team fouls in a half before every further foul is a 10-metre kick (futsal: 5) */
  accumulatedFoulLimit: number;
  playersOnCourt: number;
  timeoutsPerHalf: number;
  /** a knockout match cannot end level: set from the fixture when the match is opened */
  knockout: boolean;
}

export const FUTSAL_DEFAULTS: FutsalRules = {
  halfMinutes: 20, extraTimeMinutes: 5, accumulatedFoulLimit: 5, playersOnCourt: 5, timeoutsPerHalf: 1, knockout: false,
};

export const GOAL_KINDS = ["normal", "penalty", "free_kick", "own_goal", "ten_metre"] as const;
export type GoalKind = (typeof GOAL_KINDS)[number];
export const GOAL_KIND_NAME: Record<GoalKind, string> = {
  normal: "Goal", penalty: "Penalty", free_kick: "Free kick", own_goal: "Own goal", ten_metre: "10 m kick",
};
const MISS_OUTCOMES = ["saved", "missed", "woodwork"] as const;

export interface FutsalGoal { seq: number; side: Side; player: string | null; assist: string | null; kind: GoalKind; period: number; minute: number }
export interface FutsalCard { seq: number; side: Side; player: string | null; card: "yellow" | "second_yellow" | "red"; period: number; minute: number; reason: string | null }
export interface FutsalFoul { seq: number; side: Side; player: string | null; period: number; minute: number; count: number }
export interface FutsalSub { seq: number; side: Side; in: string; out: string; period: number; minute: number }
export interface FutsalMiss { seq: number; side: Side; player: string | null; kind: "penalty" | "ten_metre"; outcome: string; period: number; minute: number }
export interface FutsalKick { seq: number; side: Side; player: string | null; scored: boolean }

export interface FutsalClock {
  running: boolean;
  /** when the clock last started (event time); null while stopped */
  since: string | null;
  /** seconds already played in this period before `since` */
  base: number;
}

export interface FutsalState {
  /** 0 before kick-off, 1 and 2 the halves, 3 and 4 the halves of extra time */
  period: number;
  periodOpen: boolean;
  clock: FutsalClock;
  goals: FutsalGoal[];
  cards: FutsalCard[];
  fouls: FutsalFoul[];
  subs: FutsalSub[];
  timeouts: { seq: number; side: Side; period: number; minute: number }[];
  misses: FutsalMiss[];
  adjustments: { seq: number; side: Side; delta: number; period: number; reason: string }[];
  kicks: FutsalKick[];
  lineup: Record<Side, string[]>;
  onCourt: Record<Side, string[]>;
  /** everyone who took part: started or came on */
  appeared: string[];
  sentOff: string[];
  /** the score when each period ended, for the period table */
  periodEnds: { period: number; a: number; b: number }[];
  log: { seq: number; text: string }[];
  lastSeq: number;
}

// ── rules ───────────────────────────────────────────────────────

function resolveRules(input: unknown): FutsalRules {
  const r = mergeRules(FUTSAL_DEFAULTS, input);
  if (typeof r.knockout === "string") r.knockout = r.knockout === "true";
  if (!isPosInt(r.halfMinutes) || r.halfMinutes > 60) throw new RulesError("Minutes per half must be a whole number from 1 to 60");
  if (!isNonNegInt(r.extraTimeMinutes) || r.extraTimeMinutes > 30) throw new RulesError("Extra time must be 0 to 30 minutes a half");
  if (!isPosInt(r.accumulatedFoulLimit) || r.accumulatedFoulLimit > 20) throw new RulesError("The accumulated foul limit must be 1 to 20");
  if (!isPosInt(r.playersOnCourt) || r.playersOnCourt > 11) throw new RulesError("Players on court must be 1 to 11");
  if (!isNonNegInt(r.timeoutsPerHalf) || r.timeoutsPerHalf > 5) throw new RulesError("Timeouts per half must be 0 to 5");
  if (typeof r.knockout !== "boolean") throw new RulesError("Knockout must be true or false");
  return r;
}

// ── clock and minutes ───────────────────────────────────────────

export function periodSeconds(period: number, rules: FutsalRules): number {
  return (period >= 3 ? rules.extraTimeMinutes : rules.halfMinutes) * 60;
}

/** Minutes of the match before this period starts (2nd half starts at 20'). */
export function periodOffset(period: number, rules: FutsalRules): number {
  if (period <= 1) return 0;
  if (period === 2) return rules.halfMinutes;
  if (period === 3) return rules.halfMinutes * 2;
  return rules.halfMinutes * 2 + rules.extraTimeMinutes;
}

/** Seconds played in the current period at this instant. Pure: the instant is passed in. */
export function elapsedAt(clock: FutsalClock, at: string | number): number {
  if (!clock.running || !clock.since) return clock.base;
  const now = typeof at === "number" ? at : Date.parse(at);
  const since = Date.parse(clock.since);
  if (!Number.isFinite(now) || !Number.isFinite(since)) return clock.base;
  return clock.base + Math.max(0, (now - since) / 1000);
}

/** The match minute a moment falls in: 1' for the first minute, 21' for the first of the 2nd half. */
export function minuteAt(s: FutsalState, rules: FutsalRules, at: string | number): number {
  if (s.period === 0) return 0;
  const secs = Math.min(elapsedAt(s.clock, at), periodSeconds(s.period, rules));
  return periodOffset(s.period, rules) + Math.min(Math.floor(secs / 60) + 1, periodSeconds(s.period, rules) / 60 || 1);
}

export const PERIOD_NAME = ["Before kick-off", "1st half", "2nd half", "Extra time, 1st half", "Extra time, 2nd half"];
const PERIOD_SHORT = ["", "1H", "2H", "ET1", "ET2"];

// ── reading the state ───────────────────────────────────────────

export function goalsFor(s: FutsalState, side: Side, maxPeriod = 9): number {
  return s.goals.filter((g) => g.side === side && g.period <= maxPeriod).length
    + s.adjustments.filter((a) => a.side === side && a.period <= maxPeriod).reduce((n, a) => n + a.delta, 0);
}

export function score(s: FutsalState): Record<Side, number> {
  return { a: goalsFor(s, "a"), b: goalsFor(s, "b") };
}

export function shootoutScore(s: FutsalState): Record<Side, number> {
  return { a: s.kicks.filter((k) => k.side === "a" && k.scored).length, b: s.kicks.filter((k) => k.side === "b" && k.scored).length };
}

/** Five kicks each, then sudden death; decided as soon as one side cannot be caught. */
export function shootoutWinner(s: FutsalState): Side | null {
  if (!s.kicks.length) return null;
  const taken = { a: s.kicks.filter((k) => k.side === "a").length, b: s.kicks.filter((k) => k.side === "b").length };
  const sc = shootoutScore(s);
  if (taken.a <= 5 && taken.b <= 5) {
    if (sc.a > sc.b + (5 - taken.b)) return "a";
    if (sc.b > sc.a + (5 - taken.a)) return "b";
    if (taken.a < 5 || taken.b < 5) return null;
  }
  if (taken.a === taken.b && sc.a !== sc.b) return sc.a > sc.b ? "a" : "b";
  return null;
}

/** Team fouls in the current half (extra time carries on from the 2nd half, as in futsal's laws). */
export function teamFouls(s: FutsalState, side: Side, period = s.period): number {
  const window = period >= 2 ? [2, 3, 4] : [period];
  return s.fouls.filter((f) => f.side === side && window.includes(f.period)).length;
}

function timeoutsLeft(s: FutsalState, side: Side, rules: FutsalRules): number | null {
  if (s.period < 1 || s.period > 2) return null;
  return Math.max(0, rules.timeoutsPerHalf - s.timeouts.filter((t) => t.side === side && t.period === s.period).length);
}

function yellowsOf(s: FutsalState, player: string): number {
  return s.cards.filter((c) => c.player === player && c.card === "yellow").length;
}

const level = (s: FutsalState): boolean => { const sc = score(s); return sc.a === sc.b; };

function phase(s: FutsalState, rules: FutsalRules): string {
  if (s.kicks.length) return shootoutWinner(s) ? "Penalties: decided" : "Penalty shoot-out";
  if (s.periodOpen) return PERIOD_NAME[s.period] ?? `Period ${s.period}`;
  if (s.period === 0) return "Before kick-off";
  if (s.period === 1) return "Half-time";
  if (s.period === 2) return rules.knockout && level(s) ? "Full time: level" : "Full time";
  if (s.period === 3) return "Extra time: half-time";
  return "After extra time";
}

// ── validation ──────────────────────────────────────────────────

const minuteOk = (v: unknown) => v === undefined || v === null || (isNonNegInt(v) && v <= 300);

function playerOn(ctx: MatchContext, id: unknown, side: Side, what: string): string | null {
  if (id === undefined || id === null) return null;
  if (typeof id !== "string") return `The ${what} must be a player`;
  if (sideOfPlayer(ctx, id) !== side) return `The ${what} is not in ${sideName(ctx, side)}`;
  return null;
}

function validateEvent(s: FutsalState, ev: EngineEvent, ctx: MatchContext, rules: FutsalRules): string | null {
  const p = ev.payload;
  const side = p.side;
  const needsSide = !["PERIOD_START", "PERIOD_END", "CLOCK_START", "CLOCK_STOP", "CLOCK_SET"].includes(ev.type);
  if (needsSide && !isSide(side)) return "Say which team";
  if (!minuteOk(p.minute)) return "The minute must be a whole number";
  const inShootout = s.kicks.length > 0;

  switch (ev.type) {
    case "PERIOD_START": {
      if (s.periodOpen) return `The ${PERIOD_NAME[s.period].toLowerCase()} is still being played. End it first`;
      if (inShootout) return "The penalty shoot-out has started";
      if (s.period >= 4) return "Extra time is over. Complete the match, or go to penalties";
      if (s.period === 2 || s.period === 3) {
        if (rules.extraTimeMinutes === 0) return "This match has no extra time. Go to penalties or complete the match";
        if (!level(s)) return "Extra time is only played when the score is level";
      }
      return null;
    }
    case "PERIOD_END":
      return s.periodOpen ? null : "No half is being played";
    case "CLOCK_START":
      if (!s.periodOpen) return "Start the half first";
      return s.clock.running ? "The clock is already running" : null;
    case "CLOCK_STOP":
      if (!s.periodOpen) return "No half is being played";
      return s.clock.running ? null : "The clock is already stopped";
    case "CLOCK_SET": {
      if (!s.periodOpen) return "Start the half first";
      const secs = p.seconds;
      if (!isNonNegInt(secs) || secs > periodSeconds(s.period, rules) + 15 * 60) return "That is not a time in this half";
      return null;
    }
    case "GOAL": {
      if (!s.periodOpen) return s.period === 0 ? "Kick off the 1st half before scoring" : "The ball is not in play. Start the next half first";
      const kind = p.kind ?? "normal";
      if (!GOAL_KINDS.includes(kind as GoalKind)) return "Unknown kind of goal";
      const own = kind === "own_goal";
      // an own goal counts for `side` but was put in by a player of the other team
      const scorerSide = own ? otherSide(side as Side) : (side as Side);
      const bad = playerOn(ctx, p.player, scorerSide, own ? "player who scored the own goal" : "scorer");
      if (bad) return bad;
      if (own && p.assist) return "An own goal has no assist";
      const badAssist = playerOn(ctx, p.assist, side as Side, "assist");
      if (badAssist) return badAssist;
      if (p.assist && p.assist === p.player) return "A player cannot assist their own goal";
      if (str(p.player) && s.sentOff.includes(p.player as string)) return `${playerName(ctx, p.player as string)} has been sent off`;
      if (str(p.assist) && s.sentOff.includes(p.assist as string)) return `${playerName(ctx, p.assist as string)} has been sent off`;
      return null;
    }
    case "PENALTY_MISS": {
      if (!s.periodOpen) return "The ball is not in play";
      if (p.kind !== undefined && p.kind !== "penalty" && p.kind !== "ten_metre") return "A penalty or a 10 m kick";
      if (p.outcome !== undefined && !MISS_OUTCOMES.includes(p.outcome as never)) return "Saved, missed or hit the woodwork";
      return playerOn(ctx, p.player, side as Side, "kicker");
    }
    case "FOUL": {
      if (!s.periodOpen) return "The ball is not in play";
      const bad = playerOn(ctx, p.player, side as Side, "player");
      if (bad) return bad;
      return str(p.player) && s.sentOff.includes(p.player as string) ? `${playerName(ctx, p.player as string)} has been sent off` : null;
    }
    case "CARD": {
      if (p.card !== "yellow" && p.card !== "red") return "A yellow card or a red card";
      const bad = playerOn(ctx, p.player, side as Side, "player");
      if (bad) return bad;
      if (str(p.player) && s.sentOff.includes(p.player as string)) return `${playerName(ctx, p.player as string)} has already been sent off`;
      return null;
    }
    case "LINEUP": {
      const ids = p.players;
      if (!Array.isArray(ids) || !ids.length) return "Pick the starting players";
      if (ids.length > rules.playersOnCourt) return `A team starts with at most ${rules.playersOnCourt} players`;
      if (new Set(ids).size !== ids.length) return "A player is picked twice";
      for (const id of ids) { const bad = playerOn(ctx, id, side as Side, "player"); if (bad) return bad; }
      if (s.subs.some((x) => x.side === side)) return "This team has already made substitutions. Fix the line-up from the timeline instead";
      return null;
    }
    case "SUBSTITUTION": {
      const badIn = playerOn(ctx, p.in, side as Side, "player coming on");
      const badOut = playerOn(ctx, p.out, side as Side, "player going off");
      if (!str(p.in) || !str(p.out)) return "Pick who comes on and who goes off";
      if (badIn || badOut) return badIn ?? badOut;
      if (p.in === p.out) return "Pick two different players";
      if (s.sentOff.includes(p.in as string)) return `${playerName(ctx, p.in as string)} has been sent off`;
      const court = s.onCourt[side as Side];
      if (court.length) {
        if (!court.includes(p.out as string)) return `${playerName(ctx, p.out as string)} is not on the court`;
        if (court.includes(p.in as string)) return `${playerName(ctx, p.in as string)} is already on the court`;
      }
      return null;
    }
    case "TIMEOUT": {
      if (s.period < 1 || s.period > 2) return "Timeouts are taken in the two halves";
      const left = timeoutsLeft(s, side as Side, rules);
      if (left === 0) return `${sideName(ctx, side as Side)} has no timeout left this half`;
      return null;
    }
    case "SCORE_ADJUST": {
      if (p.delta !== 1 && p.delta !== -1) return "Change the score by one at a time";
      if (!str(p.reason)) return "Say why the score is being changed";
      if (s.period === 0) return "Kick off before changing the score";
      if (p.delta === -1 && goalsFor(s, side as Side) < 1) return `${sideName(ctx, side as Side)} has no goals to take off`;
      return null;
    }
    case "SHOOTOUT_KICK": {
      if (s.periodOpen) return "Finish the half before the shoot-out";
      if (s.period < 2) return "The shoot-out comes after full time";
      if (!level(s)) return "A shoot-out is only for a level score";
      if (s.period === 2 && rules.extraTimeMinutes > 0 && !inShootout && p.skipExtraTime !== true) return "This match has extra time first. Play it, or confirm going straight to penalties";
      if (shootoutWinner(s)) return "The shoot-out is already decided";
      if (typeof p.scored !== "boolean") return "Say whether the kick was scored";
      const taken = { a: s.kicks.filter((k) => k.side === "a").length, b: s.kicks.filter((k) => k.side === "b").length };
      if (taken[side as Side] > taken[otherSide(side as Side)]) return `${sideName(ctx, otherSide(side as Side))} kicks next`;
      return playerOn(ctx, p.player, side as Side, "kicker");
    }
  }
  return `"${ev.type}" is not a futsal event`;
}

// ── the reducer ─────────────────────────────────────────────────

function initializeMatch(): FutsalState {
  return {
    period: 0, periodOpen: false, clock: { running: false, since: null, base: 0 },
    goals: [], cards: [], fouls: [], subs: [], timeouts: [], misses: [], adjustments: [], kicks: [],
    lineup: { a: [], b: [] }, onCourt: { a: [], b: [] }, appeared: [], sentOff: [], periodEnds: [], log: [], lastSeq: 0,
  };
}

function stopClock(s: FutsalState, at: string) {
  if (!s.clock.running) return;
  s.clock = { running: false, since: null, base: elapsedAt(s.clock, at) };
}

function appear(s: FutsalState, id: string | null) {
  if (id && !s.appeared.includes(id)) s.appeared.push(id);
}

function updateScore(s: FutsalState, ev: EngineEvent, ctx: MatchContext, rules: FutsalRules): FutsalState {
  const p = ev.payload;
  const side = p.side as Side;
  const minute = isNonNegInt(p.minute) ? p.minute : minuteAt(s, rules, ev.occurredAt);
  const log = (text: string) => s.log.push({ seq: ev.seq, text });
  s.lastSeq = ev.seq;

  switch (ev.type) {
    case "PERIOD_START":
      s.period += 1; s.periodOpen = true;
      s.clock = { running: true, since: ev.occurredAt, base: 0 };
      // the starting players are on from the first whistle
      if (s.period === 1) for (const x of SIDES) for (const id of s.onCourt[x]) appear(s, id);
      break;
    case "PERIOD_END": {
      stopClock(s, ev.occurredAt);
      s.periodOpen = false;
      const sc = score(s);
      s.periodEnds.push({ period: s.period, a: sc.a, b: sc.b });
      const name = s.period === 1 ? "Half-time" : s.period === 2 ? "Full time" : s.period === 3 ? "End of extra time 1st half" : "End of extra time";
      log(`${name}: ${sideName(ctx, "a")} ${sc.a} – ${sc.b} ${sideName(ctx, "b")}`);
      if ((s.period === 2 || s.period === 4) && rules.knockout && sc.a === sc.b) {
        log(s.period === 2 && rules.extraTimeMinutes > 0 ? "Level: extra time to follow" : "Level: a penalty shoot-out decides it");
      }
      s.clock = { running: false, since: null, base: 0 };
      break;
    }
    case "CLOCK_START": s.clock = { running: true, since: ev.occurredAt, base: s.clock.base }; break;
    case "CLOCK_STOP": stopClock(s, ev.occurredAt); break;
    case "CLOCK_SET": s.clock = { running: s.clock.running, since: s.clock.running ? ev.occurredAt : null, base: p.seconds as number }; break;
    case "GOAL": {
      const kind = (p.kind as GoalKind | undefined) ?? "normal";
      const player = str(p.player), assist = str(p.assist);
      s.goals.push({ seq: ev.seq, side, player, assist, kind, period: s.period, minute });
      appear(s, player); appear(s, assist);
      break;
    }
    case "PENALTY_MISS":
      s.misses.push({ seq: ev.seq, side, player: str(p.player), kind: p.kind === "ten_metre" ? "ten_metre" : "penalty", outcome: str(p.outcome) ?? "missed", period: s.period, minute });
      appear(s, str(p.player));
      break;
    case "FOUL": {
      const count = teamFouls(s, side) + 1;
      s.fouls.push({ seq: ev.seq, side, player: str(p.player), period: s.period, minute, count });
      appear(s, str(p.player));
      if (count === rules.accumulatedFoulLimit) log(`${sideName(ctx, side)}: ${count} fouls this half. Every further foul gives a 10 m kick`);
      else if (count > rules.accumulatedFoulLimit) log(`${sideName(ctx, side)} foul ${count}: 10 m kick to ${sideName(ctx, otherSide(side))}`);
      break;
    }
    case "CARD": {
      const player = str(p.player);
      let card: FutsalCard["card"] = p.card === "red" ? "red" : "yellow";
      // the cause is recorded, the consequence worked out: a second yellow is a red
      if (card === "yellow" && player && yellowsOf(s, player) >= 1) card = "second_yellow";
      s.cards.push({ seq: ev.seq, side, player, card, period: s.period, minute, reason: str(p.reason) });
      appear(s, player);
      if (card !== "yellow" && player) {
        s.sentOff.push(player);
        s.onCourt[side] = s.onCourt[side].filter((x) => x !== player);
        log(`${playerName(ctx, player)} sent off${card === "second_yellow" ? " (second yellow)" : ""}`);
      }
      break;
    }
    case "LINEUP": {
      const ids = (p.players as string[]).slice();
      s.lineup[side] = ids;
      s.onCourt[side] = ids.filter((id) => !s.sentOff.includes(id));
      if (s.period >= 1) for (const id of ids) appear(s, id);
      break;
    }
    case "SUBSTITUTION": {
      const pin = p.in as string, pout = p.out as string;
      s.subs.push({ seq: ev.seq, side, in: pin, out: pout, period: s.period, minute });
      if (s.onCourt[side].length) s.onCourt[side] = s.onCourt[side].map((x) => (x === pout ? pin : x));
      appear(s, pin); appear(s, pout);
      break;
    }
    case "TIMEOUT":
      s.timeouts.push({ seq: ev.seq, side, period: s.period, minute });
      stopClock(s, ev.occurredAt);
      break;
    case "SCORE_ADJUST":
      s.adjustments.push({ seq: ev.seq, side, delta: p.delta as number, period: Math.max(1, s.period), reason: String(p.reason) });
      break;
    case "SHOOTOUT_KICK": {
      s.kicks.push({ seq: ev.seq, side, player: str(p.player), scored: p.scored === true });
      appear(s, str(p.player));
      const w = shootoutWinner(s);
      if (w) { const sc = shootoutScore(s); log(`${sideName(ctx, w)} win the shoot-out ${Math.max(sc.a, sc.b)}–${Math.min(sc.a, sc.b)}`); }
      break;
    }
  }
  return s;
}

function validateScore(s: FutsalState, ctx: MatchContext): Issue[] {
  const issues: Issue[] = [];
  for (const x of SIDES) {
    if (goalsFor(s, x) < 0) issues.push({ severity: "error", code: "NEGATIVE_SCORE", message: `${sideName(ctx, x)} has a negative score` });
  }
  return issues;
}

// ── read models ─────────────────────────────────────────────────

function cardCount(s: FutsalState, side: Side, kind: "yellow" | "red"): number {
  return s.cards.filter((c) => c.side === side && (kind === "yellow" ? c.card === "yellow" : c.card !== "yellow")).length;
}

function getCurrentState(s: FutsalState, ctx: MatchContext, rules: FutsalRules): ScoreView {
  const sc = score(s);
  const pens = s.kicks.length ? shootoutScore(s) : null;
  const facts: ScoreView["facts"] = [];
  if (s.period >= 1) facts.push({ label: s.period >= 2 ? "Team fouls (2nd half)" : "Team fouls (1st half)", a: String(teamFouls(s, "a")), b: String(teamFouls(s, "b")) });
  const ta = timeoutsLeft(s, "a", rules), tb = timeoutsLeft(s, "b", rules);
  if (ta !== null && tb !== null) facts.push({ label: "Timeouts left", a: String(ta), b: String(tb) });
  if (s.cards.length) {
    facts.push({ label: "Yellow cards", a: String(cardCount(s, "a", "yellow")), b: String(cardCount(s, "b", "yellow")) });
    if (s.cards.some((c) => c.card !== "yellow")) facts.push({ label: "Red cards", a: String(cardCount(s, "a", "red")), b: String(cardCount(s, "b", "red")) });
  }
  const periods: ScoreView["periods"] = [];
  for (let per = 1; per <= Math.max(s.period, 0); per++) {
    const g = (x: Side) => s.goals.filter((q) => q.side === x && q.period === per).length + s.adjustments.filter((q) => q.side === x && q.period === per).reduce((n, q) => n + q.delta, 0);
    periods.push({ label: PERIOD_SHORT[per] ?? `P${per}`, a: String(g("a")), b: String(g("b")) });
  }
  if (pens) periods.push({ label: "Pens", a: String(pens.a), b: String(pens.b) });
  const notes: string[] = [];
  for (const x of SIDES) {
    const f = teamFouls(s, x);
    if (s.periodOpen && f >= rules.accumulatedFoulLimit) notes.push(`${sideName(ctx, x)} has ${f} fouls this half: every further foul is a 10 m kick`);
  }
  const ht = s.periodEnds.find((e) => e.period === 1);
  return {
    kind: "versus",
    score: { a: String(sc.a), b: String(sc.b) },
    subScore: pens ? { a: `(${pens.a})`, b: `(${pens.b})` } : null,
    periodLabel: phase(s, rules),
    brief: ht && s.period >= 2 ? `HT ${ht.a}–${ht.b}` : undefined,
    facts, periods, notes,
  };
}

function scorersLine(s: FutsalState, ctx: MatchContext, side: Side): string | null {
  const goals = s.goals.filter((g) => g.side === side);
  if (!goals.length) return null;
  const parts = goals.map((g) => {
    const who = g.player ? playerName(ctx, g.player) : "Unknown";
    const tag = g.kind === "own_goal" ? " og" : g.kind === "penalty" ? " pen" : g.kind === "ten_metre" ? " 10m" : "";
    return `${who} ${g.minute}'${tag}`;
  });
  return `${sideName(ctx, side)}: ${parts.join(", ")}`;
}

function getMatchSummary(s: FutsalState, ctx: MatchContext, rules: FutsalRules): string[] {
  const sc = score(s);
  const lines = [`${sideName(ctx, "a")} ${sc.a} – ${sc.b} ${sideName(ctx, "b")} (${phase(s, rules).toLowerCase()})`];
  for (const x of SIDES) { const l = scorersLine(s, ctx, x); if (l) lines.push(l); }
  if (s.kicks.length) { const p = shootoutScore(s); lines.push(`Penalties: ${p.a}–${p.b}`); }
  const reds = s.cards.filter((c) => c.card !== "yellow" && c.player);
  if (reds.length) lines.push(`Sent off: ${reds.map((c) => `${playerName(ctx, c.player)} ${c.minute}'`).join(", ")}`);
  if (s.period === 0) lines.push("The match has not kicked off yet.");
  return lines;
}

interface PlayerLine { goals: number; assists: number; own_goals: number; penalty_goals: number; penalties_missed: number; yellow_cards: number; red_cards: number; fouls: number; appearances: number; starts: number; shootout_scored: number }

export function playerLines(s: FutsalState, ctx: MatchContext): Map<string, PlayerLine & { side: Side }> {
  const out = new Map<string, PlayerLine & { side: Side }>();
  const get = (id: string) => {
    let r = out.get(id);
    if (!r) {
      r = { side: sideOfPlayer(ctx, id) ?? "a", goals: 0, assists: 0, own_goals: 0, penalty_goals: 0, penalties_missed: 0, yellow_cards: 0, red_cards: 0, fouls: 0, appearances: 0, starts: 0, shootout_scored: 0 };
      out.set(id, r);
    }
    return r;
  };
  for (const id of s.appeared) get(id).appearances = 1;
  for (const x of SIDES) for (const id of s.lineup[x]) get(id).starts = 1;
  for (const g of s.goals) {
    if (g.player) {
      const r = get(g.player);
      if (g.kind === "own_goal") r.own_goals += 1;
      else { r.goals += 1; if (g.kind === "penalty" || g.kind === "ten_metre") r.penalty_goals += 1; }
    }
    if (g.assist) get(g.assist).assists += 1;
  }
  for (const m of s.misses) if (m.player) get(m.player).penalties_missed += 1;
  for (const c of s.cards) if (c.player) { if (c.card === "yellow") get(c.player).yellow_cards += 1; else { get(c.player).red_cards += 1; if (c.card === "second_yellow") get(c.player).yellow_cards += 1; } }
  for (const f of s.fouls) if (f.player) get(f.player).fouls += 1;
  for (const k of s.kicks) if (k.player && k.scored) get(k.player).shootout_scored += 1;
  return out;
}

const PLAYER_COLUMNS: StatColumn[] = [
  { key: "goals", label: "Goals", kind: "raw" }, { key: "assists", label: "Assists", kind: "raw" },
  { key: "penalty_goals", label: "Pen goals", kind: "raw" }, { key: "own_goals", label: "Own goals", kind: "raw" },
  { key: "yellow_cards", label: "Yellow", kind: "raw" }, { key: "red_cards", label: "Red", kind: "raw" },
  { key: "fouls", label: "Fouls", kind: "raw" }, { key: "started", label: "Started", kind: "raw", format: "text" },
];

function calculatePlayerStatistics(s: FutsalState, ctx: MatchContext): StatTable[] {
  const lines = playerLines(s, ctx);
  return SIDES.map((x) => {
    const roster = playersOf(ctx, x);
    const rows = roster.filter((pl) => lines.has(pl.id)).map((pl) => {
      const l = lines.get(pl.id)!;
      return { id: pl.id, name: `${pl.number != null ? `#${pl.number} ` : ""}${pl.name}`, side: x, values: {
        goals: l.goals, assists: l.assists, penalty_goals: l.penalty_goals, own_goals: l.own_goals,
        yellow_cards: l.yellow_cards, red_cards: l.red_cards, fouls: l.fouls, started: l.starts ? "Yes" : l.appearances ? "Sub" : "",
      } as Record<string, StatValue> };
    }).sort((p, q) => (q.values.goals as number) - (p.values.goals as number) || (q.values.assists as number) - (p.values.assists as number));
    return { key: `players-${x}`, title: sideName(ctx, x), columns: PLAYER_COLUMNS, rows };
  });
}

function teamRaw(s: FutsalState, x: Side): Record<string, number> {
  const sc = score(s);
  return {
    goals_for: sc[x], goals_against: sc[otherSide(x)],
    fouls: s.fouls.filter((f) => f.side === x).length,
    yellow_cards: s.cards.filter((c) => c.side === x && c.card === "yellow").length,
    red_cards: s.cards.filter((c) => c.side === x && c.card !== "yellow").length,
    penalties_scored: s.goals.filter((g) => g.side === x && (g.kind === "penalty" || g.kind === "ten_metre")).length,
    penalties_missed: s.misses.filter((m) => m.side === x).length,
    substitutions: s.subs.filter((q) => q.side === x).length,
    timeouts: s.timeouts.filter((t) => t.side === x).length,
    wins: sc[x] > sc[otherSide(x)] ? 1 : 0,
  };
}

function calculateTeamStatistics(s: FutsalState, ctx: MatchContext): StatTable[] {
  const cols: StatColumn[] = [
    { key: "goals_for", label: "Goals", kind: "raw" }, { key: "fouls", label: "Fouls", kind: "raw" },
    { key: "yellow_cards", label: "Yellow", kind: "raw" }, { key: "red_cards", label: "Red", kind: "raw" },
    { key: "penalties_scored", label: "Pens scored", kind: "raw" }, { key: "penalties_missed", label: "Pens missed", kind: "raw" },
    { key: "substitutions", label: "Subs", kind: "raw" }, { key: "timeouts", label: "Timeouts", kind: "raw" },
  ];
  return [{ key: "teams", title: "Team figures", columns: cols, rows: SIDES.map((x) => ({ id: x, name: sideName(ctx, x), side: x, values: teamRaw(s, x) })) }];
}

function calculateStatistics(s: FutsalState, ctx: MatchContext): Statistics {
  const lines: StatLine[] = [];
  if (ctx.sides) {
    for (const [id, l] of playerLines(s, ctx)) {
      const side = l.side;
      const pl = playersOf(ctx, side).find((q) => q.id === id);
      const { side: _drop, ...raw } = l;
      void _drop;
      lines.push({ subject: "player", subjectKey: id, side, teamId: ctx.sides[side].teamId, teamPlayerId: id, userId: pl?.userId ?? null, eventKey: null, raw: { ...raw } });
    }
    for (const x of SIDES) lines.push({ subject: "team", subjectKey: ctx.sides[x].teamId, side: x, teamId: ctx.sides[x].teamId, teamPlayerId: null, userId: null, eventKey: null, raw: teamRaw(s, x) });
  }
  return { players: calculatePlayerStatistics(s, ctx), teams: calculateTeamStatistics(s, ctx), lines };
}

function calculateAdvancedAnalytics(s: FutsalState, ctx: MatchContext, rules: FutsalRules): Analytics {
  const total = rules.halfMinutes * 2 + (s.period >= 3 ? rules.extraTimeMinutes * 2 : 0);
  const bucket = 5;
  const labels: string[] = [];
  for (let m = 0; m < total; m += bucket) labels.push(`${m + 1}–${Math.min(m + bucket, total)}'`);
  const byBucket = (x: Side) => labels.map((_, i) => s.goals.filter((g) => g.side === x && g.minute > i * bucket && g.minute <= (i + 1) * bucket).length);
  const progression = (x: Side) => { let n = 0; return s.goals.map((g) => (g.side === x ? ++n : n)); };
  const sc = score(s);
  const insights: string[] = [];
  const top = [...playerLines(s, ctx)].sort((p, q) => q[1].goals - p[1].goals)[0];
  if (top && top[1].goals >= 2) insights.push(`${playerName(ctx, top[0])} has scored ${top[1].goals}${top[1].goals >= 3 ? ": a hat-trick" : ""}.`);
  const first = s.goals[0];
  if (first) insights.push(`${sideName(ctx, first.side)} scored first, in the ${first.minute}th minute.`);
  for (const x of SIDES) {
    const f = s.fouls.filter((q) => q.side === x).length;
    if (f >= rules.accumulatedFoulLimit) insights.push(`${sideName(ctx, x)} committed ${f} fouls.`);
  }
  const ht = s.periodEnds.find((e) => e.period === 1);
  if (ht && s.period >= 2) {
    const lead = (a: number, b: number) => Math.sign(a - b);
    if (lead(ht.a, ht.b) !== 0 && lead(sc.a, sc.b) !== lead(ht.a, ht.b)) insights.push(`${sideName(ctx, ht.a > ht.b ? "a" : "b")} led at half-time but no longer lead.`);
  }
  return {
    cards: [
      { label: "Goals", value: `${sc.a} – ${sc.b}` },
      { label: "Fouls", value: `${s.fouls.filter((f) => f.side === "a").length} – ${s.fouls.filter((f) => f.side === "b").length}` },
      { label: "Cards (Y/R)", value: `${cardCount(s, "a", "yellow")}/${cardCount(s, "a", "red")} – ${cardCount(s, "b", "yellow")}/${cardCount(s, "b", "red")}` },
      { label: "Goals per minute played", value: (() => { const r = ratio(sc.a + sc.b, Math.max(1, s.goals.length ? Math.max(...s.goals.map((g) => g.minute)) : 0)); return r === null ? "n/a" : String(round(r, 2)); })(), hint: "Up to the last goal" },
    ],
    charts: [
      { key: "goals-by-time", title: "Goals by time", type: "bar", labels, series: SIDES.map((x) => ({ name: sideName(ctx, x), side: x, values: byBucket(x) })), format: "int" },
      ...(s.goals.length ? [{ key: "score-flow", title: "Score after each goal", type: "line" as const, labels: s.goals.map((g) => `${g.minute}'`), series: SIDES.map((x) => ({ name: sideName(ctx, x), side: x, values: progression(x) })), format: "int" as const }] : []),
    ],
    tables: [],
    insights,
  };
}

function validateMatchCompletion(s: FutsalState, _ctx: MatchContext, rules: FutsalRules): string | null {
  if (s.periodOpen) return `End the ${PERIOD_NAME[s.period].toLowerCase()} first`;
  if (s.period < 2) return s.period === 0 ? "The match has not kicked off" : "Play the 2nd half first, or end the match early with a declared result";
  if (s.period === 3) return "Play the 2nd half of extra time first";
  if (rules.knockout && level(s)) {
    if (!s.kicks.length) return s.period === 2 && rules.extraTimeMinutes > 0 ? "A knockout match cannot end level: play extra time or a penalty shoot-out" : "A knockout match cannot end level: hold a penalty shoot-out";
    if (!shootoutWinner(s)) return "The penalty shoot-out is not decided yet";
  }
  if (s.kicks.length && !shootoutWinner(s)) return "The penalty shoot-out is not decided yet";
  return null;
}

function finalizeMatch(s: FutsalState): MatchResult {
  const sc = score(s);
  if (sc.a !== sc.b) {
    const w: Side = sc.a > sc.b ? "a" : "b";
    return { outcome: "win", winner: w, method: "played", margin: `${Math.max(sc.a, sc.b)}–${Math.min(sc.a, sc.b)}${s.period >= 3 ? " after extra time" : ""}` };
  }
  const w = shootoutWinner(s);
  if (w) { const p = shootoutScore(s); return { outcome: "win", winner: w, method: "played", margin: `${sc.a}–${sc.b}, ${Math.max(p.a, p.b)}–${Math.min(p.a, p.b)} on penalties` }; }
  return { outcome: "draw", winner: null, method: "played", margin: `${sc.a}–${sc.b}` };
}

function mirrorScore(s: FutsalState): FutsalMirror {
  const sc = score(s);
  const reg = { a: goalsFor(s, "a", 2), b: goalsFor(s, "b", 2) };
  const pens = s.kicks.length ? shootoutScore(s) : null;
  return {
    scoreA: sc.a, scoreB: sc.b,
    football: {
      regA: reg.a, regB: reg.b,
      // "aet" on the fixture is the score after extra time, as football writes it
      etA: s.period >= 3 ? sc.a : null, etB: s.period >= 3 ? sc.b : null,
      pensA: pens?.a ?? null, pensB: pens?.b ?? null,
    },
  };
}
export interface FutsalMirror { scoreA: number; scoreB: number; football: { regA: number; regB: number; etA: number | null; etB: number | null; pensA: number | null; pensB: number | null } }

function deriveStats(subject: "player" | "team", raw: Record<string, number>): { columns: StatColumn[]; values: Record<string, StatValue> } {
  if (subject === "player") {
    const cols: StatColumn[] = [
      { key: "appearances", label: "Played", kind: "raw" }, { key: "goals", label: "Goals", kind: "raw" }, { key: "assists", label: "Assists", kind: "raw" },
      { key: "yellow_cards", label: "Yellow", kind: "raw" }, { key: "red_cards", label: "Red", kind: "raw" },
      { key: "gpg", label: "Goals per match", kind: "derived", format: "dec2" },
    ];
    return { columns: cols, values: { appearances: raw.appearances ?? 0, goals: raw.goals ?? 0, assists: raw.assists ?? 0, yellow_cards: raw.yellow_cards ?? 0, red_cards: raw.red_cards ?? 0, gpg: round(ratio(raw.goals ?? 0, raw.appearances ?? 0)) } };
  }
  const cols: StatColumn[] = [
    { key: "goals_for", label: "Scored", kind: "raw" }, { key: "goals_against", label: "Conceded", kind: "raw" }, { key: "wins", label: "Wins", kind: "raw" },
    { key: "fouls", label: "Fouls", kind: "raw" },
  ];
  return { columns: cols, values: { goals_for: raw.goals_for ?? 0, goals_against: raw.goals_against ?? 0, wins: raw.wins ?? 0, fouls: raw.fouls ?? 0 } };
}

function eventLabel(s: FutsalState, ev: EngineEvent, rules: FutsalRules): string | null {
  if (["PERIOD_START", "PERIOD_END", "CLOCK_START", "CLOCK_STOP", "CLOCK_SET", "LINEUP", "SHOOTOUT_KICK", "SCORE_ADJUST"].includes(ev.type)) return null;
  if (s.period === 0) return null;
  const m = isNonNegInt(ev.payload.minute) ? ev.payload.minute : minuteAt(s, rules, ev.occurredAt);
  return `${m}'`;
}

function describeEvent(ev: EngineEvent, ctx: MatchContext): string {
  const p = ev.payload;
  const team = isSide(p.side) ? sideName(ctx, p.side) : "";
  const who = (k: string) => (str(p[k]) ? playerName(ctx, p[k] as string) : null);
  switch (ev.type) {
    case "PERIOD_START": return "Kick-off";
    case "PERIOD_END": return "Half over";
    case "CLOCK_START": return "Clock started";
    case "CLOCK_STOP": return "Clock stopped";
    case "CLOCK_SET": return `Clock set to ${Math.floor(Number(p.seconds) / 60)}:${String(Number(p.seconds) % 60).padStart(2, "0")}`;
    case "GOAL": {
      const kind = (p.kind as GoalKind | undefined) ?? "normal";
      if (kind === "own_goal") return `Own goal${who("player") ? ` by ${who("player")}` : ""}: ${team} score`;
      const tag = kind === "normal" ? "" : ` (${GOAL_KIND_NAME[kind].toLowerCase()})`;
      return `GOAL ${team}${who("player") ? `: ${who("player")}` : ""}${tag}${who("assist") ? `, assist ${who("assist")}` : ""}`;
    }
    case "PENALTY_MISS": return `${p.kind === "ten_metre" ? "10 m kick" : "Penalty"} ${str(p.outcome) ?? "missed"}: ${who("player") ?? team}`;
    case "FOUL": return `Foul by ${who("player") ?? team}${who("player") ? ` (${team})` : ""}`;
    case "CARD": return `${p.card === "red" ? "Red" : "Yellow"} card: ${who("player") ?? team}${who("player") ? ` (${team})` : ""}${str(p.reason) ? `, ${str(p.reason)}` : ""}`;
    case "LINEUP": return `${team} starting line-up: ${Array.isArray(p.players) ? (p.players as string[]).map((id) => playerName(ctx, id)).join(", ") : ""}`;
    case "SUBSTITUTION": return `${team} substitution: ${who("in")} on, ${who("out")} off`;
    case "TIMEOUT": return `Timeout ${team}`;
    case "SCORE_ADJUST": return `Score corrected: ${team} ${Number(p.delta) > 0 ? "+1" : "−1"} (${str(p.reason) ?? ""})`;
    case "SHOOTOUT_KICK": return `Shoot-out, ${team}: ${who("player") ?? "kick"} ${p.scored ? "scores" : "misses"}`;
  }
  return ev.type;
}

function rulesGuide(rules: FutsalRules): GuideSection[] {
  return [
    { title: "Match", lines: [
      `Two halves of ${rules.halfMinutes} minutes.`,
      rules.extraTimeMinutes > 0 ? `A level knockout match goes to extra time (2 × ${rules.extraTimeMinutes} minutes), then penalties.` : "A level knockout match goes straight to penalties.",
      `${rules.playersOnCourt} players a side on the court; substitutions are unlimited.`,
      rules.timeoutsPerHalf ? `${rules.timeoutsPerHalf} timeout${rules.timeoutsPerHalf === 1 ? "" : "s"} per team in each half.` : "No timeouts.",
    ] },
    { title: "Fouls and cards", lines: [
      `Team fouls are counted per half. From foul ${rules.accumulatedFoulLimit + 1} in a half, each foul gives a 10 m kick.`,
      "A second yellow card is a red card: the player is sent off.",
    ] },
    { title: "Penalty shoot-out", lines: ["Five kicks each, then one each until one side scores and the other does not."] },
  ];
}

export const futsalEngine: SportIntelligenceEngine<FutsalRules, FutsalState> = {
  sport: "futsal",
  label: "Futsal",
  eventTypes: ["PERIOD_START", "PERIOD_END", "CLOCK_START", "CLOCK_STOP", "CLOCK_SET", "GOAL", "PENALTY_MISS", "FOUL", "CARD", "LINEUP", "SUBSTITUTION", "TIMEOUT", "SCORE_ADJUST", "SHOOTOUT_KICK"],
  resolveRules,
  initializeMatch,
  validateEvent,
  updateScore,
  validateScore,
  getCurrentState,
  getMatchSummary,
  calculatePlayerStatistics,
  calculateTeamStatistics,
  calculateStatistics,
  calculateAdvancedAnalytics,
  validateMatchCompletion,
  finalizeMatch,
  mirrorScore,
  deriveStats,
  derivedLog: (s) => s.log,
  eventLabel,
  describeEvent,
  rulesGuide,
};
