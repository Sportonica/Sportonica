import assert from "node:assert/strict";
import { futsalEngine as E, minuteAt, playerLines, score, shootoutWinner, teamFouls } from "../../src/lib/intelligence/sports/futsal.ts";
import { RulesError } from "../../src/lib/intelligence/core/types.ts";
import { aggregate } from "../../src/lib/intelligence/aggregate.ts";
import { makeContext, openMatch, section, cell } from "./harness.mjs";

const ctx = makeContext("futsal", 8);
const st = (m) => m.env.sport;
const kickOff = (rules = {}) => { const m = openMatch(E, ctx, rules); m.push("MATCH_START"); m.push("PERIOD_START"); return m; };
const fullTime = (m) => { m.push("PERIOD_END"); m.push("PERIOD_START"); m.push("PERIOD_END"); };

section("futsal: basic and detailed goals feed one score", () => {
  const m = openMatch(E, ctx);
  m.push("MATCH_START");
  m.refuses("GOAL", { side: "a" }, /Kick off/, "a goal before kick-off");
  m.push("PERIOD_START");
  m.push("GOAL", { side: "a" }); // basic: team only
  m.push("GOAL", { side: "b", player: "b3", assist: "b1", kind: "normal", minute: 7 }); // detailed
  m.push("GOAL", { side: "a", player: "a2", kind: "penalty", minute: 12 });
  assert.deepEqual(score(st(m)), { a: 2, b: 1 });
  assert.equal(m.summary().view.score.a, "2");
  assert.equal(st(m).goals[1].minute, 7);
  const lines = playerLines(st(m), ctx);
  assert.equal(lines.get("b3").goals, 1);
  assert.equal(lines.get("b1").assists, 1);
  assert.equal(lines.get("a2").penalty_goals, 1);
  m.assertReconstructs("goals");
});

section("futsal: an own goal counts for the other team and is the opponent's", () => {
  const m = kickOff();
  m.refuses("GOAL", { side: "a", player: "a1", kind: "own_goal" }, /not in Bravo/, "an own goal by a player of the team it counts for");
  m.push("GOAL", { side: "a", player: "b4", kind: "own_goal" });
  assert.deepEqual(score(st(m)), { a: 1, b: 0 });
  assert.equal(playerLines(st(m), ctx).get("b4").own_goals, 1);
  assert.equal(playerLines(st(m), ctx).get("b4").goals, 0);
  m.refuses("GOAL", { side: "a", player: "a1", assist: "a1" }, /own goal/, "assisting yourself");
  m.refuses("GOAL", { side: "b", player: "a1" }, /not in Bravo/, "a scorer from the wrong team");
});

section("futsal: second yellow is a red, and a sent-off player can't score", () => {
  const m = kickOff();
  m.push("CARD", { side: "a", player: "a5", card: "yellow" });
  assert.equal(st(m).cards[0].card, "yellow");
  m.push("CARD", { side: "a", player: "a5", card: "yellow" });
  assert.equal(st(m).cards[1].card, "second_yellow");
  assert.ok(st(m).sentOff.includes("a5"));
  m.refuses("GOAL", { side: "a", player: "a5" }, /sent off/, "a goal by a sent-off player");
  m.refuses("CARD", { side: "a", player: "a5", card: "red" }, /already been sent off/, "carding a sent-off player");
  m.push("CARD", { side: "b", player: "b2", card: "red" });
  const l = playerLines(st(m), ctx);
  assert.equal(l.get("a5").red_cards, 1);
  assert.equal(l.get("a5").yellow_cards, 2);
  assert.equal(l.get("b2").red_cards, 1);
  assert.equal(m.summary().view.facts.find((f) => f.label === "Red cards").a, "1");
  m.assertReconstructs("cards");
});

section("futsal: accumulated fouls per half, 10 m kicks from the sixth", () => {
  const m = kickOff();
  for (let i = 0; i < 5; i++) m.push("FOUL", { side: "a" });
  assert.equal(teamFouls(st(m), "a"), 5);
  assert.match(m.summary().view.notes.join(" "), /10 m kick/);
  m.push("FOUL", { side: "a", player: "a1" });
  assert.match(m.rebuild().envelope.sport.log.at(-1).text, /10 m kick to Bravo/);
  m.push("PERIOD_END"); m.push("PERIOD_START");
  assert.equal(teamFouls(st(m), "a"), 0, "fouls start again in the 2nd half");
  m.refuses("FOUL", { side: "a", player: "z9" }, /not in Alpha/, "a foul by a stranger");
});

section("futsal: line-ups, substitutions and who played", () => {
  const m = openMatch(E, ctx); m.push("MATCH_START");
  m.refuses("LINEUP", { side: "a", players: ["a1", "a2", "a3", "a4", "a5", "a6"] }, /at most 5/, "six starters");
  m.push("LINEUP", { side: "a", players: ["a1", "a2", "a3", "a4", "a5"] });
  m.push("PERIOD_START");
  m.refuses("SUBSTITUTION", { side: "a", in: "a2", out: "a1" }, /already on the court/, "bringing on a player who is on");
  m.refuses("SUBSTITUTION", { side: "a", in: "a6", out: "a7" }, /not on the court/, "taking off a player on the bench");
  m.push("SUBSTITUTION", { side: "a", in: "a6", out: "a1" });
  assert.ok(st(m).onCourt.a.includes("a6") && !st(m).onCourt.a.includes("a1"));
  m.push("SUBSTITUTION", { side: "a", in: "a1", out: "a6" }); // rolling substitutions
  const l = playerLines(st(m), ctx);
  assert.equal(l.get("a1").starts, 1);
  assert.equal(l.get("a6").appearances, 1);
  assert.equal(l.get("a6").starts, 0);
  assert.ok(!l.has("a8"), "a player who never came on did not play");
  m.refuses("LINEUP", { side: "a", players: ["a1"] }, /substitutions/, "a new line-up after substitutions");
  m.assertReconstructs("subs");
});

section("futsal: the clock gives the minute; halves, extra time and the shoot-out", () => {
  const m = kickOff({ halfMinutes: 20, knockout: true });
  const s = st(m);
  const t0 = Date.parse(s.clock.since);
  assert.equal(minuteAt(s, m.rules, t0 + 30_000), 1);
  assert.equal(minuteAt(s, m.rules, t0 + 12 * 60_000 + 1000), 13);
  assert.equal(minuteAt(s, m.rules, t0 + 40 * 60_000), 20, "capped at the end of the half");
  m.push("CLOCK_STOP");
  m.refuses("CLOCK_STOP", {}, /already stopped/, "stopping a stopped clock");
  m.push("CLOCK_START");
  m.push("CLOCK_SET", { seconds: 600 });
  assert.equal(st(m).clock.base, 600);
  m.push("GOAL", { side: "a", minute: 4 });
  m.push("PERIOD_END");
  assert.match(m.summary().view.periodLabel, /Half-time/);
  m.push("PERIOD_START");
  m.push("GOAL", { side: "b", minute: 33 });
  m.push("PERIOD_END");
  assert.match(E.validateMatchCompletion(st(m), ctx, m.rules), /extra time or a penalty shoot-out/);
  m.refuses("MATCH_COMPLETE", {}, /cannot end level/, "a level knockout");
  m.push("PERIOD_START"); // extra time
  m.push("PERIOD_END");
  m.push("PERIOD_START");
  m.push("PERIOD_END");
  m.refuses("PERIOD_START", {}, /Extra time is over/, "a fifth period");
  m.push("SHOOTOUT_KICK", { side: "a", scored: true }); // either team may kick first (the toss)
  m.refuses("SHOOTOUT_KICK", { side: "a", scored: true }, /Bravo kicks next/, "kicking out of turn");
  for (const [side, scored] of [["b", true], ["a", true], ["b", false], ["a", true], ["b", true], ["a", true], ["b", true]]) m.push("SHOOTOUT_KICK", { side, scored });
  assert.equal(shootoutWinner(st(m)), null, "4-3 after four each: Bravo can still draw level");
  m.refuses("MATCH_COMPLETE", {}, /not decided/, "completing before the shoot-out is decided");
  m.push("SHOOTOUT_KICK", { side: "a", scored: true });
  assert.equal(shootoutWinner(st(m)), "a", "5-3 with one Bravo kick left is decided");
  m.push("MATCH_COMPLETE");
  assert.equal(m.env.result.winner, "a");
  assert.match(m.env.result.margin, /on penalties/);
  const mirror = E.mirrorScore(st(m), ctx, m.rules);
  assert.deepEqual(mirror.football, { regA: 1, regB: 1, etA: 1, etB: 1, pensA: 5, pensB: 3 });
  m.assertReconstructs("knockout");
});

section("futsal: a league match can be drawn; straight to penalties when there's no extra time", () => {
  const m = kickOff();
  fullTime(m);
  m.push("MATCH_COMPLETE");
  assert.equal(m.env.result.outcome, "draw");

  const k = kickOff({ knockout: true, extraTimeMinutes: 0 });
  fullTime(k);
  k.refuses("PERIOD_START", {}, /no extra time/, "extra time when there is none");
  for (const side of ["a", "b", "a", "b", "a", "b"]) k.push("SHOOTOUT_KICK", { side, scored: side === "a" });
  assert.equal(shootoutWinner(st(k)), "a", "3-0 after three each is decided");
  k.refuses("SHOOTOUT_KICK", { side: "a", scored: true }, /already decided/, "a kick after it is decided");
});

section("futsal: undo, edit and delete recalculate the score and player figures", () => {
  const m = kickOff();
  const g1 = m.push("GOAL", { side: "a" });
  const g2 = m.push("GOAL", { side: "a", player: "a3", minute: 9 });
  m.push("GOAL", { side: "b", player: "b1", minute: 11 });
  // the quick goal gets its scorer later: replaced in place
  m.correct("replace", g1.id, "Scorer added", "GOAL", { side: "a", player: "a4", assist: "a3", minute: 2 });
  let l = playerLines(st(m), ctx);
  assert.equal(l.get("a4").goals, 1);
  assert.equal(l.get("a3").assists, 1);
  assert.equal(st(m).goals[0].minute, 2, "the edited goal keeps its place");
  // deleted with a reason
  m.correct("void", g2.id, "Disallowed by the referee");
  assert.deepEqual(score(st(m)), { a: 1, b: 1 });
  l = playerLines(st(m), ctx);
  assert.equal(l.get("a3").goals, 0);
  // a manual adjustment needs a reason
  m.refuses("SCORE_ADJUST", { side: "b", delta: 1 }, /why/, "an adjustment without a reason");
  m.push("SCORE_ADJUST", { side: "b", delta: 1, reason: "Referee's card" });
  assert.deepEqual(score(st(m)), { a: 1, b: 2 });
});

section("futsal: timeouts per half, refusals leave the match untouched", () => {
  const m = kickOff({ timeoutsPerHalf: 1 });
  m.push("TIMEOUT", { side: "a" });
  assert.equal(st(m).clock.running, false, "a timeout stops the clock");
  m.refuses("TIMEOUT", { side: "a" }, /no timeout left/, "a second timeout in the half");
  m.refuses("GOAL", { side: "c" }, /which team/, "a goal for nobody");
  m.refuses("GOAL", { side: "a", kind: "bicycle" }, /Unknown kind/, "an unknown kind of goal");
  m.refuses("CARD", { side: "a", card: "blue" }, /yellow card or a red card/, "a blue card");
  assert.throws(() => E.resolveRules({ halfMinutes: 0 }), RulesError);
  assert.equal(E.resolveRules({ knockout: "true" }).knockout, true);
});

section("futsal: statistics, lines and history", () => {
  const m = kickOff();
  m.push("LINEUP", { side: "a", players: ["a1", "a2", "a3", "a4", "a5"] });
  m.push("GOAL", { side: "a", player: "a1", assist: "a2", minute: 3 });
  m.push("GOAL", { side: "a", player: "a1", minute: 8 });
  m.push("CARD", { side: "b", player: "b1", card: "yellow" });
  fullTime(m);
  m.push("MATCH_COMPLETE");
  const stats = m.stats();
  assert.equal(cell(stats.players, "players-a", "a1", "goals"), 2);
  assert.equal(cell(stats.players, "players-a", "a2", "assists"), 1);
  assert.equal(cell(stats.teams, "teams", "b", "yellow_cards"), 1);
  const a1 = stats.lines.find((l) => l.subjectKey === "a1");
  assert.equal(a1.raw.goals, 2);
  assert.equal(a1.raw.appearances, 1, "a starter appeared even though the line-up was set after kick-off");
  const agg = aggregate(E, "player", [a1.raw, a1.raw]);
  assert.equal(agg.values.goals, 4);
  assert.equal(agg.values.gpg, 2);
  assert.ok(m.analytics().charts.length >= 1);
  m.assertReconstructs("stats");
});
