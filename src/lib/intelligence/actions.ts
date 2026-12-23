"use server";

// ================================================================
// Sports Intelligence API. Server actions, like the rest of the app
// (see docs/sports-intelligence/01-architecture.md for how these map
// to the endpoints in the brief).
//
// A scoring event goes:
//   validate (engine) -> score -> statistics -> one RPC that stores the
//   event and the resulting snapshot -> Realtime pushes the row to viewers.
// A normal event never replays history; only corrections and
// recalculateContest() do.
// ================================================================

import { randomUUID } from "node:crypto";
import { revalidatePath, unstable_cache } from "next/cache";
import { createClient, getViewerId, runAsSignedOutVisitor } from "@/lib/supabase/server";
import { actionError, isActionError, safeActionError, type ActionError } from "@/lib/actionError";
import { friendlyTournamentError, type TournamentMatch } from "@/lib/tournaments/types";
import {
  EngineError, applyCorrection, applyCorrections, applyInsertion, describe, effectiveEvents, newEnvelope, reconstruct, recordEvent, summarize,
  type MatchEnvelope,
} from "./core/engine";
import {
  CORRECTION_VOID, RulesError,
  type EngineEvent, type MatchAnswer, type MatchContext, type MirrorScore, type Side, type SideContext, type SportIntelligenceEngine, type SportKey, type StatLine, type StoredEvent,
} from "./core/types";
import { getEngine, isSportKey, listIntelligenceSportsSync, sportKeyFor } from "./registry";
import { planBasketballPlayerSwap } from "./sports/basketballEdits";
import { oversOf, planBulkEdit, planWicketFollowOn, type CricketBulkEdit, type FollowOn, type OverRef } from "./sports/cricketEdits";
import { aggregate } from "./aggregate";
import type { CricketMatchFacts, VolleyballMatchFacts } from "@/lib/tournaments/standings";
import type { CricketLine, PartnershipRecord } from "@/lib/tournaments/cricketRecords";
import { toView, type ContestRow } from "./view";
import { swimEventKey, swimEventName, swimPerformance, type SwimEntry, type SwimmingRules } from "./sports/swimming";
import { isBoxScore, type BasketballState, type BoxScoreLine } from "./sports/basketball";
import { checkBoxScoreSave } from "./boxScorePlan";
import type { VolleyballState } from "./sports/volleyball";
import { playerLines, type FutsalState } from "./sports/futsal";
import { IN_PLAY, LIVE_CONTEST_COLUMNS, livePlayerLines, type LiveContestRow } from "./volleyballLive";
import { checkSetScores, pointsScored, type SetScore, type VolleyballRules } from "./sports/volleyballRules";
import {
  friendlyIntelligenceError,
  type ContestIntelligence, type ContestView, type HistoryReport, type HistoryRow, type LeaderRow,
  type HistoryFilter, type RecalculationReport, type RecordEventInput, type RecordEventResult,
  type SwimEventPerformance, type TimelineEntry, type TournamentLeaders,
} from "./types";

type Sb = Awaited<ReturnType<typeof createClient>>;

interface EventRow {
  id: string;
  contest_id: string;
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  occurred_at: string;
  // when the server stored it (occurred_at is when the scorer tapped)
  recorded_at?: string;
  recorded_by: string | null;
  client_id: string;
  voids_event_id: string | null;
  replaces_event_id: string | null;
  reason: string | null;
}

async function requireUser() {
  const sb = await createClient();
  const { data: { user } } = await sb.auth.getUser();
  return { sb, user };
}

const fail = (message: string): ActionError => actionError(friendlyIntelligenceError(friendlyTournamentError(message)));

// One spelling for an instant. Postgres returns "+00:00" where the
// scorer's device sent "Z"; the engines copy the event time into the
// state (start and finish times), so without this a replay differs from
// the live state by text alone and recalculation reports false drift.
const iso = (t: string): string => new Date(t).toISOString();

const toStored = (r: EventRow): StoredEvent => ({
  id: r.id, seq: r.seq, type: r.type, payload: r.payload ?? {}, occurredAt: iso(r.occurred_at), recordedBy: r.recorded_by,
  clientId: r.client_id, voidsEventId: r.voids_event_id, replacesEventId: r.replaces_event_id, reason: r.reason,
});

// Everything the snapshot RPCs store alongside the state.
function snapshot(engine: SportIntelligenceEngine, env: MatchEnvelope, ctx: MatchContext, rules: unknown) {
  const summary = summarize(engine, env, ctx, rules);
  const mirror: MirrorScore | null = engine.mirrorScore(env.sport, ctx, rules);
  // raw counters are kept for finished contests only
  // a team's win follows the match result, which a forfeit or a declared result sets without the score deciding it
  const lines: StatLine[] | null = env.status === "completed"
    ? engine.calculateStatistics(env.sport, ctx, rules).lines.map((l) => (l.subject === "team" && "wins" in l.raw && env.result ? { ...l, raw: { ...l.raw, wins: env.result.winner === l.side ? 1 : 0 } } : l))
    : null;
  return { summary, mirror, lines };
}

async function loadContest(sb: Sb, contestId: string): Promise<ContestRow | ActionError> {
  const { data, error } = await sb.from("si_contests").select("*").eq("id", contestId).maybeSingle();
  if (error) return fail(error.message);
  if (!data) return fail("CONTEST_NOT_FOUND");
  if (!isSportKey(data.sport)) return actionError("This match uses a sport that has no scoring engine.");
  return data as ContestRow;
}

async function loadEvents(sb: Sb, contestId: string): Promise<EventRow[] | ActionError> {
  const all: EventRow[] = [];
  // PostgREST caps a response at 1000 rows; a long match has more events than that
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from("si_events").select("*").eq("contest_id", contestId).order("seq", { ascending: true }).range(from, from + 999);
    if (error) return fail(error.message);
    all.push(...((data ?? []) as EventRow[]));
    if (!data || data.length < 1000) break;
  }
  return all;
}

// ── GET /sports ─────────────────────────────────────────────────

export async function listIntelligenceSports() {
  return listIntelligenceSportsSync();
}

// ── reading a contest ───────────────────────────────────────────

/** The score before and after a correction, as stored with it. */
function auditOf(payload: Record<string, unknown> | null | undefined): { scoreBefore?: string; scoreAfter?: string } {
  const a = payload?.audit as { scoreBefore?: unknown; scoreAfter?: unknown } | undefined;
  return {
    ...(typeof a?.scoreBefore === "string" ? { scoreBefore: a.scoreBefore } : {}),
    ...(typeof a?.scoreAfter === "string" ? { scoreAfter: a.scoreAfter } : {}),
  };
}

/** GET /matches/:id, /live, /score. Public: RLS decides what is visible. */
export async function getContest(contestId: string): Promise<ContestView | ActionError> {
  const sb = await createClient();
  const row = await loadContest(sb, contestId);
  return isActionError(row) ? row : toView(row);
}

export async function getContestForMatch(matchId: string): Promise<ContestView | null | ActionError> {
  const sb = await createClient();
  const { data, error } = await sb.from("si_contests").select("*").eq("match_id", matchId).maybeSingle();
  if (error) return fail(error.message);
  return data ? toView(data as ContestRow) : null;
}

/** Every contest of a tournament, newest activity first (score cards, scorer hub). */
export async function listTournamentContests(tournamentId: string): Promise<ContestView[] | ActionError> {
  const sb = await createClient();
  const { data, error } = await sb.from("si_contests").select("*").eq("tournament_id", tournamentId).order("created_at", { ascending: true });
  if (error) return fail(error.message);
  return ((data ?? []) as ContestRow[]).filter((r) => isSportKey(r.sport)).map(toView);
}

export async function canScoreTournament(tournamentId: string): Promise<boolean> {
  const { sb, user } = await requireUser();
  if (!user) return false;
  const { data, error } = await sb.rpc("si_can_score", { p_tournament_id: tournamentId });
  return !error && data === true;
}

// Signed-out spectators all get the same timeline and statistics, so
// share one copy for 15 s instead of building it for each of them (a
// cricket timeline replays every ball of the match). Scorers and other
// signed-in viewers read live. A failed read throws, so it's never cached.
function sharedWhileSignedOut<A extends unknown[], R>(name: string, read: (...args: A) => Promise<R | ActionError>) {
  const shared = unstable_cache(
    (...args: A) => runAsSignedOutVisitor(async () => {
      const res = await read(...args);
      if (isActionError(res)) throw new Error(res.message);
      return res;
    }),
    [`${name}-signed-out`],
    { revalidate: 15 },
  );
  return async (...args: A): Promise<R | ActionError> =>
    (await getViewerId()) ? read(...args) : shared(...args).catch(() => read(...args));
}

/** GET /matches/:id/statistics and /analytics, computed from the cached state. */
export async function getContestIntelligence(contestId: string): Promise<ContestIntelligence | ActionError> {
  return sharedContestIntelligence(contestId);
}
const sharedContestIntelligence = sharedWhileSignedOut("contest-intelligence", readContestIntelligence);

async function readContestIntelligence(contestId: string): Promise<ContestIntelligence | ActionError> {
  const sb = await createClient();
  const row = await loadContest(sb, contestId);
  if (isActionError(row)) return row;
  const engine = getEngine(row.sport as SportKey);
  try {
    const rules = engine.resolveRules(row.rules);
    const stats = engine.calculateStatistics(row.state.sport, row.context, rules);
    return {
      players: stats.players, teams: stats.teams, analytics: engine.calculateAdvancedAnalytics(row.state.sport, row.context, rules),
      ...(engine.rulesGuide ? { guide: engine.rulesGuide(rules) } : {}),
    };
  } catch (e) {
    return safeActionError(e, "The statistics for this match could not be calculated.");
  }
}

/**
 * Ask a plain-language question about one match ("Who has the most
 * rebounds?", "What is an and-one?"). Answered by the sport's engine from
 * the match's recorded state only; nothing is estimated or invented.
 */
export async function askContest(contestId: string, question: string): Promise<MatchAnswer | ActionError> {
  const q = typeof question === "string" ? question.trim().slice(0, 300) : "";
  if (!q) return actionError("Ask a question about the match.");
  const sb = await createClient();
  const row = await loadContest(sb, contestId);
  if (isActionError(row)) return row;
  const engine = getEngine(row.sport as SportKey);
  if (!engine.answerQuestion) return actionError("Questions are not available for this sport yet.");

  // "why was this basket cancelled?": corrections live in the event log, not the game state
  if (/(cancel|void|revers|undo|undone|removed|taken (away|off)|disallow|correct|wiped)/i.test(q)) {
    const loaded = await loadEvents(sb, contestId);
    if (isActionError(loaded)) return loaded;
    const fix = [...loaded].reverse().find((e) => e.voids_event_id || e.replaces_event_id);
    if (!fix) return { kind: "data", answer: "Nothing has been corrected or undone in this match." };
    const target = loaded.find((e) => e.id === (fix.voids_event_id ?? fix.replaces_event_id));
    try {
      const rules = engine.resolveRules(row.rules);
      const what = target ? describe(engine, toStored(target), row.context, rules) : "an event";
      const now = fix.replaces_event_id ? `replaced by "${describe(engine, toStored(fix), row.context, rules)}"` : "reversed";
      const { scoreBefore, scoreAfter } = auditOf(fix.payload);
      const when = new Date(fix.recorded_at ?? fix.occurred_at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kathmandu" });
      const score = scoreBefore && scoreAfter && scoreBefore !== scoreAfter ? ` The score went from ${scoreBefore} to ${scoreAfter}.` : "";
      return { kind: "data", answer: `"${what}" (event ${target?.seq ?? "?"}) was ${now} by a scorer at ${when}. Reason given: ${fix.reason ?? "none"}.${score}` };
    } catch (e) {
      return safeActionError(e, "That question could not be answered.");
    }
  }
  try {
    return engine.answerQuestion(row.state.sport, row.context, engine.resolveRules(row.rules), q);
  } catch (e) {
    return safeActionError(e, "That question could not be answered.");
  }
}

/** GET /matches/:id/events. Newest first, `limit` at a time; pass the last seq seen as `before` for the next page. */
export async function getContestEvents(
  contestId: string, opts: { before?: number; limit?: number } = {},
): Promise<{ entries: TimelineEntry[]; hasMore: boolean } | ActionError> {
  // only the parts that change the answer go into the shared copy's key
  const limit = Math.min(Math.max(Number(opts.limit ?? 50) || 50, 1), 200);
  const before = opts.before === undefined || opts.before === null ? null : Number(opts.before);
  return sharedContestEvents(contestId, before, limit);
}
const sharedContestEvents = sharedWhileSignedOut("contest-events", readContestEvents);

async function readContestEvents(
  contestId: string, before: number | null, limit: number,
): Promise<{ entries: TimelineEntry[]; hasMore: boolean } | ActionError> {
  const opts = { before: before ?? undefined };
  const sb = await createClient();
  const row = await loadContest(sb, contestId);
  if (isActionError(row)) return row;
  const engine = getEngine(row.sport as SportKey);

  let rules: unknown;
  try { rules = engine.resolveRules(row.rules); } catch (e) { return safeActionError(e, "This match has invalid rules."); }

  let page: EventRow[];
  let all: EventRow[] | null = null;
  let labels: Record<number, string> = {};
  let positions: Map<string, number> | null = null;
  let hasMore: boolean;

  if (engine.eventLabel) {
    // numbering an event (cricket's "17.4") needs the state before it, so replay the log
    const loaded = await loadEvents(sb, contestId);
    if (isActionError(loaded)) return loaded;
    all = loaded;
    labels = reconstruct(engine, row.context, rules, loaded.map(toStored)).labels;
    positions = effectiveEvents(loaded.map(toStored)).positions;
    const desc = [...loaded].reverse().filter((e) => opts.before === undefined || e.seq < opts.before);
    page = desc.slice(0, limit);
    hasMore = desc.length > limit;
  } else {
    let q = sb.from("si_events").select("*").eq("contest_id", contestId).order("seq", { ascending: false }).limit(limit + 1);
    if (opts.before !== undefined) q = q.lt("seq", opts.before);
    const { data, error } = await q;
    if (error) return fail(error.message);
    const rows = (data ?? []) as EventRow[];
    hasMore = rows.length > limit;
    page = rows.slice(0, limit);
  }

  // which of these were later corrected
  const ids = page.map((e) => e.id);
  let corrections: EventRow[] = [];
  if (all) corrections = all.filter((e) => e.voids_event_id || e.replaces_event_id);
  else if (ids.length) {
    const [v, r] = await Promise.all([
      sb.from("si_events").select("*").eq("contest_id", contestId).in("voids_event_id", ids),
      sb.from("si_events").select("*").eq("contest_id", contestId).in("replaces_event_id", ids),
    ]);
    corrections = [...((v.data ?? []) as EventRow[]), ...((r.data ?? []) as EventRow[])];
  }
  const supersededIds = new Set(corrections.map((c) => c.voids_event_id ?? c.replaces_event_id).filter((x): x is string => !!x));

  const targetIds = page.map((e) => e.voids_event_id ?? e.replaces_event_id).filter((x): x is string => !!x);
  const targetSeq = new Map<string, number>();
  if (targetIds.length) {
    const known = (all ?? page).filter((e) => targetIds.includes(e.id));
    for (const e of known) targetSeq.set(e.id, e.seq);
    const missing = targetIds.filter((id) => !targetSeq.has(id));
    if (missing.length) {
      const { data } = await sb.from("si_events").select("id, seq").in("id", missing);
      for (const e of (data ?? []) as { id: string; seq: number }[]) targetSeq.set(e.id, e.seq);
    }
  }

  const recorderIds = [...new Set(page.map((e) => e.recorded_by).filter((x): x is string => !!x))];
  const { data: profiles } = recorderIds.length
    ? await sb.from("profiles").select("id, full_name, name").in("id", recorderIds)
    : { data: [] as { id: string; full_name: string | null; name: string | null }[] };
  const nameOf = new Map((profiles ?? []).map((p) => [p.id, p.full_name ?? p.name ?? "Scorer"]));

  const derived = new Map<number, string[]>();
  for (const d of engine.derivedLog(row.state.sport)) derived.set(d.seq, [...(derived.get(d.seq) ?? []), d.text]);

  const entries: TimelineEntry[] = page.map((e) => {
    const ev: EngineEvent = { id: e.id, seq: e.seq, type: e.type, payload: e.payload ?? {}, occurredAt: e.occurred_at };
    const target = e.voids_event_id ?? e.replaces_event_id;
    return {
      id: e.id, seq: e.seq, type: e.type,
      text: describe(engine, ev, row.context, rules),
      label: labels[e.seq] ?? null,
      ...(positions ? { position: positions.get(e.id) ?? e.seq } : {}),
      occurredAt: e.occurred_at,
      recordedBy: e.recorded_by ? nameOf.get(e.recorded_by) ?? "Scorer" : null,
      superseded: supersededIds.has(e.id),
      correction: target ? {
        kind: e.voids_event_id ? "void" : "replace", targetSeq: targetSeq.get(target) ?? null, reason: e.reason ?? "",
        ...auditOf(e.payload),
      } : null,
      derived: derived.get(e.seq) ?? [],
      payload: e.payload ?? {},
    };
  });
  return { entries, hasMore };
}

// ── opening a contest ───────────────────────────────────────────

async function sideContext(sb: Sb, teamId: string): Promise<SideContext | ActionError> {
  const [{ data: team, error: tErr }, { data: rows, error: pErr }] = await Promise.all([
    sb.from("tournament_teams").select("id, name").eq("id", teamId).maybeSingle(),
    sb.from("tournament_team_players").select("id, user_id, guest_name, jersey_number, position, joined_at").eq("team_id", teamId).order("joined_at", { ascending: true }),
  ]);
  if (tErr || pErr) return fail((tErr ?? pErr)!.message);
  if (!team) return fail("TEAM_NOT_FOUND");
  const players = (rows ?? []) as { id: string; user_id: string | null; guest_name: string | null; jersey_number: number | null; position: string | null }[];
  const userIds = players.map((p) => p.user_id).filter((x): x is string => !!x);
  const { data: profiles } = userIds.length
    ? await sb.from("profiles").select("id, full_name, name, username").in("id", userIds)
    : { data: [] as { id: string; full_name: string | null; name: string | null; username: string | null }[] };
  const prof = new Map((profiles ?? []).map((p) => [p.id, p]));
  return {
    teamId: team.id, name: team.name,
    players: players.map((p) => {
      const pr = p.user_id ? prof.get(p.user_id) : undefined;
      return { id: p.id, name: pr?.full_name ?? pr?.name ?? pr?.username ?? p.guest_name ?? "Player", number: p.jersey_number, userId: p.user_id, position: p.position };
    }),
  };
}

function reval(tournamentId: string, contestId?: string) {
  revalidatePath("/");
  revalidatePath(`/tournaments/${tournamentId}`);
  revalidatePath(`/tournaments/${tournamentId}/score`);
  if (contestId) revalidatePath(`/tournaments/${tournamentId}/live/${contestId}`);
}

/**
 * initializeMatch for a fixture: freezes the two rosters and the
 * competition's rules, and creates the contest. Opening a fixture that
 * already has a contest returns it.
 */
export async function openMatchContest(matchId: string, rulesOverride?: Record<string, unknown>): Promise<ContestView | ActionError> {
  const { sb, user } = await requireUser();
  if (!user) return actionError("UNAUTHORIZED");

  const existing = await sb.from("si_contests").select("*").eq("match_id", matchId).maybeSingle();
  if (existing.error) return fail(existing.error.message);
  if (existing.data) return toView(existing.data as ContestRow);

  const { data: match, error: mErr } = await sb.from("tournament_matches").select("*").eq("id", matchId).maybeSingle();
  if (mErr) return fail(mErr.message);
  if (!match) return fail("MATCH_NOT_FOUND");
  const m = match as TournamentMatch;
  if (!m.team_a_id || !m.team_b_id) return fail("TEAMS_NOT_SET");

  const { data: t, error: tErr } = await sb.from("tournaments").select("id, sport, format, scoring_rules").eq("id", m.tournament_id).maybeSingle();
  if (tErr) return fail(tErr.message);
  if (!t) return fail("TOURNAMENT_NOT_FOUND");
  const sport = sportKeyFor(t.sport);
  if (!sport || sport === "swimming") return actionError(`${t.sport} matches are scored from the fixtures tab, not the live scorer.`);

  const engine = getEngine(sport);
  // futsal: whether a level score must be settled, by the same test record_match_result() uses
  const fixtureRules = sport === "futsal" ? { knockout: t.format !== "league" && m.stage !== "group" } : {};
  let rules: unknown;
  try { rules = engine.resolveRules({ ...(t.scoring_rules ?? {}), ...fixtureRules, ...(rulesOverride ?? {}) }); }
  catch (e) { return actionError(e instanceof RulesError ? `Scoring rules: ${e.message}` : "The tournament's scoring rules are invalid."); }

  const [a, b] = await Promise.all([sideContext(sb, m.team_a_id), sideContext(sb, m.team_b_id)]);
  if (isActionError(a)) return a;
  if (isActionError(b)) return b;
  const ctx: MatchContext = { sport, sides: { a, b } };
  const env = newEnvelope(engine, ctx, rules);

  const { data, error } = await sb.rpc("si_open_contest", {
    p_tournament_id: m.tournament_id, p_match_id: matchId, p_race_category_id: null, p_sport: sport,
    p_label: `${a.name} v ${b.name}`, p_rules: rules, p_context: ctx, p_state: env, p_summary: summarize(engine, env, ctx, rules),
  });
  if (error) return fail(error.message);
  reval(m.tournament_id);
  return toView(data as ContestRow);
}

/** initializeMatch for a swimming race: one event, one round, one heat. */
export async function openSwimRace(
  tournamentId: string,
  input: Partial<SwimmingRules> & { entries: SwimEntry[]; raceCategoryId?: string | null },
): Promise<ContestView | ActionError> {
  const { sb, user } = await requireUser();
  if (!user) return actionError("UNAUTHORIZED");
  const engine = getEngine("swimming");
  const { raceCategoryId, ...rulesInput } = input;
  let rules: SwimmingRules;
  try { rules = engine.resolveRules(rulesInput) as SwimmingRules; }
  catch (e) { return actionError(e instanceof RulesError ? `Race setup: ${e.message}` : "The race setup is invalid."); }

  const ctx: MatchContext = { sport: "swimming", sides: null };
  const env = newEnvelope(engine, ctx, rules);
  const summary = summarize(engine, env, ctx, rules);
  const { data, error } = await sb.rpc("si_open_contest", {
    p_tournament_id: tournamentId, p_match_id: null, p_race_category_id: raceCategoryId ?? null, p_sport: "swimming",
    p_label: summary.view.periodLabel, p_rules: rules, p_context: ctx, p_state: env, p_summary: summary,
  });
  if (error) return fail(error.message);
  reval(tournamentId);
  return toView(data as ContestRow);
}

// ── keeping the fixture row in step ─────────────────────────────

// While a match is live the snapshot RPC mirrors the score. When it
// ends, the result goes through the existing RPCs so that bracket
// progression and standings behave exactly as for a hand-entered score.
async function syncFixture(sb: Sb, row: ContestRow, env: MatchEnvelope, mirror: MirrorScore | null): Promise<string | null> {
  if (!row.match_id || !row.context.sides) return null;
  const teamOf = (s: Side | null) => (s ? row.context.sides![s].teamId : null);
  const warn = (message: string) => message.includes("CASCADE_CONFIRMATION_REQUIRED")
    // never forced from here: a cascade resets later rounds' results
    ? "The match was saved, but the fixture still shows the old result: the new one changes who advances, and a later round already involves the old winner. Sort out that round in the Fixtures tab, then reopen and complete this match again."
    : `The match was saved, but the fixture could not be updated: ${friendlyTournamentError(message)}`;

  if (env.status === "postponed" || env.status === "cancelled" || env.status === "abandoned") {
    const { error } = await sb.rpc("set_match_status", { p_match_id: row.match_id, p_status: env.status === "postponed" ? "postponed" : "cancelled" });
    return error ? warn(error.message) : null;
  }
  if (env.status !== "completed" || !env.result) return null;

  const base = {
    p_match_id: row.match_id, p_score_a: null as number | null, p_score_b: null as number | null, p_winner_team_id: null as string | null,
    p_score_a_et: null, p_score_b_et: null, p_score_a_pens: null, p_score_b_pens: null, p_confirm_cascade: false,
  };
  if (env.result.method === "forfeit" || env.result.method === "walkover") {
    const { error } = await sb.rpc("record_match_result", { ...base, p_winner_team_id: teamOf(env.result.winner) });
    return error ? warn(error.message) : null;
  }
  if (!mirror) return null;
  if (mirror.cricket) {
    const { error } = await sb.rpc("record_cricket_result", {
      p_match_id: row.match_id, p_runs_a: mirror.scoreA, p_wickets_a: mirror.cricket.wicketsA, p_overs_a: mirror.cricket.oversA,
      p_runs_b: mirror.scoreB, p_wickets_b: mirror.cricket.wicketsB, p_overs_b: mirror.cricket.oversB,
      p_toss_winner_team_id: null, p_toss_decision: null, p_target_runs: mirror.cricket.target,
      p_winner_team_id: teamOf(env.result.winner), p_confirm_cascade: false,
    });
    return error ? warn(error.message) : null;
  }
  if (mirror.football) {
    const f = mirror.football;
    const { error } = await sb.rpc("record_match_result", {
      ...base, p_score_a: f.regA, p_score_b: f.regB, p_score_a_et: f.etA, p_score_b_et: f.etB, p_score_a_pens: f.pensA, p_score_b_pens: f.pensB,
    });
    if (error) return warn(error.message);
    return syncFootballPlayerStats(sb, row, env);
  }
  const { error } = await sb.rpc("record_match_result", { ...base, p_score_a: mirror.scoreA, p_score_b: mirror.scoreB });
  return error ? warn(error.message) : null;
}

// Futsal: each player's goals, assists and cards go to the same table the
// fixtures' stats form writes, so the leaderboard, player cards, fines and
// the scorers under a result read them unchanged. Player of the match is
// not scored live: whatever the organiser picked is kept. A player whose
// figures were taken away by a correction is written back to zero.
async function syncFootballPlayerStats(sb: Sb, row: ContestRow, env: MatchEnvelope): Promise<string | null> {
  if (!row.match_id || env.status !== "completed" || env.result?.method !== "played") return null;
  const lines = playerLines(env.sport as FutsalState, row.context);
  const { data: existing, error: readErr } = await sb.from("tournament_match_player_stats").select("team_player_id, is_mom").eq("match_id", row.match_id);
  if (readErr) return `The result was saved, but player figures could not be updated: ${friendlyTournamentError(readErr.message)}`;
  const mom = new Map(((existing ?? []) as { team_player_id: string; is_mom: boolean }[]).map((r) => [r.team_player_id, r.is_mom]));
  const ids = new Set([...lines.keys(), ...mom.keys()]);
  if (!ids.size) return null;
  const stats = [...ids].map((id) => {
    const l = lines.get(id);
    return {
      team_player_id: id, goals: l?.goals ?? 0, assists: l?.assists ?? 0, is_mom: mom.get(id) ?? false,
      yellow_cards: Math.min(l?.yellow_cards ?? 0, 2), red_card: (l?.red_cards ?? 0) > 0,
    };
  });
  const { error } = await sb.rpc("record_match_player_stats", { p_match_id: row.match_id, p_stats: stats });
  return error ? `The result was saved, but player figures could not be updated: ${friendlyTournamentError(error.message)}` : null;
}

// ── POST /matches/:id/events (and start, pause, resume, complete) ──



const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function recordContestEvent(contestId: string, input: RecordEventInput): Promise<RecordEventResult | ActionError> {
  const { sb, user } = await requireUser();
  if (!user) return actionError("UNAUTHORIZED");
  if (!UUID.test(input.clientId)) return actionError("Missing event id. Reload and try again.");
  if (input.type === CORRECTION_VOID) return actionError("Use a correction to reverse an event.");
  const occurredAt = input.occurredAt && !Number.isNaN(Date.parse(input.occurredAt)) ? new Date(input.occurredAt).toISOString() : new Date().toISOString();

  // Two scorers at once: the loser of the race gets SEQ_CONFLICT, and
  // is retried once against the fresh state before being told.
  for (let attempt = 0; attempt < 2; attempt++) {
    const row = await loadContest(sb, contestId);
    if (isActionError(row)) return row;
    const engine = getEngine(row.sport as SportKey);

    let rules: unknown, env: MatchEnvelope;
    try {
      rules = engine.resolveRules(row.rules);
      const ev: EngineEvent = { id: input.clientId, seq: row.last_seq + 1, type: input.type, payload: input.payload ?? {}, occurredAt };
      env = recordEvent(engine, row.state, ev, row.context, rules);
    } catch (e) {
      if (e instanceof EngineError || e instanceof RulesError) return actionError(e.message);
      return safeActionError(e, "That event could not be recorded.");
    }

    const snap = snapshot(engine, env, row.context, rules);
    const { data, error } = await sb.rpc("si_append_event", {
      p_contest_id: contestId, p_expected_seq: row.last_seq, p_type: input.type, p_payload: input.payload ?? {},
      p_client_id: input.clientId, p_occurred_at: occurredAt, p_voids_event_id: null, p_replaces_event_id: null, p_reason: null,
      p_status: env.status, p_state: env, p_summary: snap.summary, p_lines: snap.lines, p_mirror: snap.mirror,
    });
    if (error) {
      if (error.message.includes("SEQ_CONFLICT") && attempt === 0) continue;
      return fail(error.message);
    }
    const res = data as { duplicate: boolean; contest: ContestRow };
    if (res.duplicate) return { contest: toView(res.contest), duplicate: true, warning: null };

    const before = engine.mirrorScore(row.state.sport, row.context, rules);
    const statusChanged = env.status !== row.status;
    const warning = statusChanged ? await syncFixture(sb, row, env, snap.mirror) : null;
    // the cached pages only show the mirrored score, so only bust them when it moved
    // points added to a finished match change its stat lines, which cached pages read
    const finishedRecord = !!engine.statisticalEvents?.includes(input.type) && env.status === "completed";
    if (statusChanged || finishedRecord || JSON.stringify(before) !== JSON.stringify(snap.mirror)) reval(row.tournament_id, contestId);
    return { contest: toView(res.contest), duplicate: false, warning };
  }
  return fail("SEQ_CONFLICT");
}

// ── corrections ─────────────────────────────────────────────────

/**
 * Reverse an event, or replace it with a corrected one. Nothing is
 * deleted: the correction is a new event naming the one it corrects,
 * with who made it, when and why. Refused if it would leave any later
 * event impossible.
 */
export async function correctContestEvent(
  contestId: string, targetEventId: string, reason: string, clientId: string,
  replacement?: { type: string; payload: Record<string, unknown> },
): Promise<RecordEventResult | ActionError> {
  const { sb, user } = await requireUser();
  if (!user) return actionError("UNAUTHORIZED");
  if (!UUID.test(clientId)) return actionError("Missing event id. Reload and try again.");
  if (!reason.trim()) return fail("REASON_REQUIRED");

  const row = await loadContest(sb, contestId);
  if (isActionError(row)) return row;
  const loaded = await loadEvents(sb, contestId);
  if (isActionError(loaded)) return loaded;
  const engine = getEngine(row.sport as SportKey);
  const now = new Date().toISOString();

  const target = loaded.find((e) => e.id === targetEventId);
  // cricket: a wicket edited away (or put on the other batter) changes who batted after it
  const follow = row.sport === "cricket" && replacement?.type === "DELIVERY" ? planWicketFollowOn(loaded.map(toStored), targetEventId, replacement.payload) : [];
  if (follow.length && replacement) return correctWithFollowOn(sb, user.id, row, loaded, targetEventId, replacement, follow, reason.trim(), clientId);
  const correction: StoredEvent = {
    id: randomUUID(), seq: row.last_seq + 1, occurredAt: replacement && target ? iso(target.occurred_at) : now, recordedBy: user.id, clientId, reason: reason.trim(),
    ...(replacement
      ? { type: replacement.type, payload: replacement.payload, replacesEventId: targetEventId }
      : { type: CORRECTION_VOID, payload: {}, voidsEventId: targetEventId }),
  };

  let rules: unknown, env: MatchEnvelope;
  try {
    rules = engine.resolveRules(row.rules);
    env = applyCorrection(engine, row.context, rules, loaded.map(toStored), correction).envelope;
  } catch (e) {
    if (e instanceof EngineError || e instanceof RulesError) return actionError(e.message);
    return safeActionError(e, "That correction could not be applied.");
  }

  const snap = snapshot(engine, env, row.context, rules);
  // the audit trail keeps the score before and after the correction
  const scoreOf = (v: { score?: Record<Side, string> } | undefined) => (v?.score ? `${v.score.a}-${v.score.b}` : null);
  const audit = { scoreBefore: scoreOf(row.summary?.view), scoreAfter: scoreOf(snap.summary.view) };
  correction.payload = { ...correction.payload, audit };
  const { data, error } = await sb.rpc("si_append_event", {
    p_contest_id: contestId, p_expected_seq: row.last_seq, p_type: correction.type, p_payload: correction.payload,
    p_client_id: clientId, p_occurred_at: correction.occurredAt,
    p_voids_event_id: correction.voidsEventId ?? null, p_replaces_event_id: correction.replacesEventId ?? null, p_reason: correction.reason,
    p_status: env.status, p_state: env, p_summary: snap.summary, p_lines: snap.lines, p_mirror: snap.mirror,
  });
  if (error) return fail(error.message);
  const res = data as { duplicate: boolean; contest: ContestRow };
  // a corrected result has to reach the fixture too; a player's own record has nothing to send it
  const recordOnly = !!target && (
    (!!engine.statisticalEvents?.includes(target.type) && (!replacement || replacement.type === target.type))
    // volleyball stats changed on an entered result: the sets and the winner stand
    || (target.type === "FINAL_SETS" && replacement?.type === "FINAL_SETS" && row.status === "completed" && env.status === "completed" && row.summary?.result?.winner === env.result?.winner && JSON.stringify(engine.mirrorScore(row.state.sport, row.context, rules)) === JSON.stringify(snap.mirror))
  );
  const warning = res.duplicate || recordOnly ? null : await syncFixture(sb, row, env, snap.mirror);
  reval(row.tournament_id, contestId);
  return { contest: toView(res.contest), duplicate: res.duplicate, warning };
}

// ── one match's rules ───────────────────────────────────────────

/**
 * Change the rules of a match that is already set up for scoring. Every
 * event is replayed under the new rules, and the change is refused if
 * any of them would no longer be possible (fewer overs than were already
 * bowled, a quarter that no longer exists). A finished match's result is
 * re-sent to the fixture, as after a correction.
 */
export async function setContestRules(contestId: string, input: Record<string, unknown>): Promise<RecordEventResult | ActionError> {
  const { sb, user } = await requireUser();
  if (!user) return actionError("UNAUTHORIZED");
  const row = await loadContest(sb, contestId);
  if (isActionError(row)) return row;
  if (row.sport === "swimming") return actionError("A race's rules are set when it is created.");
  const loaded = await loadEvents(sb, contestId);
  if (isActionError(loaded)) return loaded;
  const engine = getEngine(row.sport as SportKey);

  let rules: unknown, oldRules: unknown;
  try { rules = engine.resolveRules(input); } catch (e) { return actionError(e instanceof RulesError ? e.message : "Those rules are not valid."); }
  try { oldRules = engine.resolveRules(row.rules); } catch { oldRules = null; }
  const events = loaded.map(toStored);
  const errorsOf = (r: unknown) => reconstruct(engine, row.context, r, events).issues.filter((i) => i.severity === "error");
  // problems the log already had are not this change's fault
  const before = new Set(oldRules === null ? [] : errorsOf(oldRules).map((i) => i.message));
  const rebuilt = reconstruct(engine, row.context, rules, events);
  const introduced = rebuilt.issues.find((i) => i.severity === "error" && !before.has(i.message));
  if (introduced) return actionError(`These rules don't fit what has already been recorded: ${introduced.message}`);

  const env = rebuilt.envelope as MatchEnvelope;
  const snap = snapshot(engine, env, row.context, rules);
  const { data, error } = await sb.rpc("si_set_contest_rules", {
    p_contest_id: contestId, p_expected_seq: row.last_seq, p_rules: rules,
    p_status: env.status, p_state: env, p_summary: snap.summary, p_lines: snap.lines, p_mirror: snap.mirror,
  });
  // checked before fail(): it hides raw database text, including "function does not exist"
  if (error) {
    const known = friendlyIntelligenceError(error.message);
    return actionError(known !== error.message ? known : friendlyTournamentError(error.message));
  }
  // a finished match may now have a different result
  const warning = env.status === "completed" || env.status !== row.status ? await syncFixture(sb, row, env, snap.mirror) : null;
  reval(row.tournament_id, contestId);
  return { contest: toView(data as ContestRow), duplicate: false, warning };
}

// ── recalculateScore(matchId) ───────────────────────────────────

/**
 * Rebuild the contest from its events and overwrite the cached
 * snapshot with the result. Reports every problem found in the log
 * (duplicates, gaps, impossible events, broken invariants) and whether
 * the snapshot had drifted from what the events say.
 */
/** A ball edit plus its knock-on changes, saved as one (see planWicketFollowOn). */
async function correctWithFollowOn(
  sb: Sb, userId: string, row: ContestRow, loaded: EventRow[], targetEventId: string,
  replacement: { type: string; payload: Record<string, unknown> }, follow: FollowOn[], reason: string, clientId: string,
): Promise<RecordEventResult | ActionError> {
  const engine = getEngine("cricket");
  const stored = loaded.map(toStored);
  const target = stored.find((e) => e.id === targetEventId);
  if (!target) return fail("EVENT_NOT_FOUND");
  const name = (id: unknown) => row.context.sides ? [...row.context.sides.a.players, ...row.context.sides.b.players].find((p) => p.id === id)?.name ?? "a batter" : "a batter";
  const all = [{ target, payload: replacement.payload } as FollowOn, ...follow];
  const corrections: StoredEvent[] = all.map((f, i) => ({
    id: randomUUID(), seq: row.last_seq + 1 + i, occurredAt: f.target.occurredAt, recordedBy: userId,
    clientId: i === 0 ? clientId : randomUUID(), reason,
    ...("remove" in f ? { type: CORRECTION_VOID, payload: {}, voidsEventId: f.target.id } : { type: f.target.type, payload: f.payload, replacesEventId: f.target.id }),
  }));

  let rules: unknown, env: MatchEnvelope;
  try {
    rules = engine.resolveRules(row.rules);
    env = applyCorrections(engine, row.context, rules, stored, corrections).envelope;
  } catch (e) {
    if (e instanceof EngineError || e instanceof RulesError) return actionError(e.message);
    return safeActionError(e, "That correction could not be applied.");
  }
  const snap = snapshot(engine, env, row.context, rules);
  const { data, error } = await sb.rpc("si_append_events", {
    p_contest_id: row.id, p_expected_seq: row.last_seq,
    p_events: corrections.map((c) => ({ type: c.type, payload: c.payload, client_id: c.clientId, occurred_at: c.occurredAt, replaces_event_id: c.replacesEventId ?? null, voids_event_id: c.voidsEventId ?? null, reason: c.reason })),
    p_status: env.status, p_state: env, p_summary: snap.summary, p_lines: snap.lines, p_mirror: snap.mirror,
  });
  if (error) return fail(error.message);
  const res = data as { duplicate: boolean; contest: ContestRow };
  const fixture = res.duplicate ? null : await syncFixture(sb, row, env, snap.mirror);
  reval(row.tournament_id, row.id);
  const removed = follow.find((f) => "remove" in f);
  const moved = follow.filter((f) => !("remove" in f)).length;
  const note = removed
    ? `${name((removed.target.payload as { player?: unknown }).player)} no longer comes in here; the ${moved} ball${moved === 1 ? "" : "s"} after it ${moved === 1 ? "was" : "were"} moved to the batter who stays in.`
    : `The two batters swapped from this ball on (${moved} event${moved === 1 ? "" : "s"} moved).`;
  return { contest: toView(res.contest), duplicate: res.duplicate, warning: [note, fixture].filter(Boolean).join(" ") };
}

/**
 * A ball the scorer missed, put in its place: just before `beforeEventId`.
 * The match is replayed with it, and refused if that makes it impossible.
 */
export async function insertContestEvent(
  contestId: string, beforeEventId: string, input: { type: string; payload: Record<string, unknown> }, reason: string, clientId: string,
): Promise<RecordEventResult | ActionError> {
  const { sb, user } = await requireUser();
  if (!user) return actionError("UNAUTHORIZED");
  if (!UUID.test(clientId) || !UUID.test(beforeEventId)) return actionError("Missing event id. Reload and try again.");
  if (!reason.trim()) return fail("REASON_REQUIRED");
  const row = await loadContest(sb, contestId);
  if (isActionError(row)) return row;
  const loaded = await loadEvents(sb, contestId);
  if (isActionError(loaded)) return loaded;
  const engine = getEngine(row.sport as SportKey);
  const target = loaded.find((e) => e.id === beforeEventId);
  if (!target) return fail("EVENT_NOT_FOUND");
  const payload = { ...input.payload, insertBefore: beforeEventId };
  const ev: StoredEvent = { id: randomUUID(), seq: row.last_seq + 1, type: input.type, payload, occurredAt: iso(target.occurred_at), recordedBy: user.id, clientId };

  let rules: unknown, env: MatchEnvelope;
  try {
    rules = engine.resolveRules(row.rules);
    env = applyInsertion(engine, row.context, rules, loaded.map(toStored), ev).envelope;
  } catch (e) {
    if (e instanceof EngineError || e instanceof RulesError) return actionError(e.message);
    return safeActionError(e, "That ball could not be added.");
  }
  const snap = snapshot(engine, env, row.context, rules);
  const { data, error } = await sb.rpc("si_append_event", {
    p_contest_id: contestId, p_expected_seq: row.last_seq, p_type: input.type, p_payload: payload,
    p_client_id: clientId, p_occurred_at: ev.occurredAt, p_voids_event_id: null, p_replaces_event_id: null, p_reason: reason.trim(),
    p_status: env.status, p_state: env, p_summary: snap.summary, p_lines: snap.lines, p_mirror: snap.mirror,
  });
  if (error) return fail(error.message);
  const res = data as { duplicate: boolean; contest: ContestRow };
  const warning = res.duplicate ? null : await syncFixture(sb, row, env, snap.mirror);
  reval(row.tournament_id, contestId);
  return { contest: toView(res.contest), duplicate: res.duplicate, warning };
}

/** Cricket: the overs bowled so far and who bowled each, for "change the bowler of an over". */
export async function getCricketOvers(contestId: string): Promise<OverRef[] | ActionError> {
  const sb = await createClient();
  const row = await loadContest(sb, contestId);
  if (isActionError(row)) return row;
  if (row.sport !== "cricket") return actionError("Only cricket matches have overs.");
  const loaded = await loadEvents(sb, contestId);
  if (isActionError(loaded)) return loaded;
  const engine = getEngine("cricket");
  try { return oversOf(engine, row.context, engine.resolveRules(row.rules), loaded.map(toStored)); }
  catch (e) { return safeActionError(e, "The overs could not be listed."); }
}

/**
 * One fix across many events, stored as one correction. The wrong player
 * picked (cricket: their batting, bowling or fielding; basketball: every
 * event that names them; the two swap if both played) or, in cricket, the
 * wrong bowler for an over.
 */
export async function bulkCorrectContest(
  contestId: string, edit: CricketBulkEdit, reason: string, clientId: string,
): Promise<RecordEventResult & { changed: number } | ActionError> {
  const { sb, user } = await requireUser();
  if (!user) return actionError("UNAUTHORIZED");
  if (!UUID.test(clientId)) return actionError("Missing event id. Reload and try again.");
  if (!reason.trim()) return fail("REASON_REQUIRED");

  const row = await loadContest(sb, contestId);
  if (isActionError(row)) return row;
  if (row.sport !== "cricket" && row.sport !== "basketball") return actionError("This fix is for cricket and basketball matches.");
  if (row.sport === "basketball" && edit.kind !== "player") return actionError("Basketball has no overs.");
  const loaded = await loadEvents(sb, contestId);
  if (isActionError(loaded)) return loaded;
  const engine = getEngine(row.sport as SportKey);
  const stored = loaded.map(toStored);

  let rules: unknown, env: MatchEnvelope, corrections: StoredEvent[];
  try {
    rules = engine.resolveRules(row.rules);
    const plan = row.sport === "basketball" && edit.kind === "player"
      ? planBasketballPlayerSwap(stored, row.context, edit.from, edit.to)
      : planBulkEdit(engine, row.context, rules, stored, edit);
    corrections = plan.map((x, i) => ({
      id: randomUUID(), seq: row.last_seq + 1 + i, type: x.target.type, payload: x.payload, occurredAt: x.target.occurredAt,
      recordedBy: user.id, clientId: i === 0 ? clientId : randomUUID(), replacesEventId: x.target.id, reason: reason.trim(),
    }));
    env = applyCorrections(engine, row.context, rules, stored, corrections).envelope;
  } catch (e) {
    if (e instanceof EngineError || e instanceof RulesError) return actionError(e.message);
    if (e instanceof Error) return actionError(e.message);
    return safeActionError(e, "That change could not be applied.");
  }

  const snap = snapshot(engine, env, row.context, rules);
  const { data, error } = await sb.rpc("si_append_events", {
    p_contest_id: contestId, p_expected_seq: row.last_seq,
    p_events: corrections.map((c) => ({ type: c.type, payload: c.payload, client_id: c.clientId, occurred_at: c.occurredAt, replaces_event_id: c.replacesEventId, reason: c.reason })),
    p_status: env.status, p_state: env, p_summary: snap.summary, p_lines: snap.lines, p_mirror: snap.mirror,
  });
  if (error) return fail(error.message);
  const res = data as { duplicate: boolean; contest: ContestRow };
  const warning = res.duplicate ? null : await syncFixture(sb, row, env, snap.mirror);
  reval(row.tournament_id, contestId);
  return { contest: toView(res.contest), duplicate: res.duplicate, warning, changed: corrections.length };
}

export async function recalculateContest(contestId: string): Promise<RecalculationReport | ActionError> {
  const { sb, user } = await requireUser();
  if (!user) return actionError("UNAUTHORIZED");
  const row = await loadContest(sb, contestId);
  if (isActionError(row)) return row;
  const loaded = await loadEvents(sb, contestId);
  if (isActionError(loaded)) return loaded;
  const engine = getEngine(row.sport as SportKey);

  let rules: unknown;
  try { rules = engine.resolveRules(row.rules); } catch (e) { return safeActionError(e, "This match has invalid rules."); }
  // pick up players added to the teams, and rule changes saved for the
  // tournament (overs, bowler limit), since the match was opened
  let ctxNow = row.context;
  const old = row.context.sides;
  if (old) {
    const [a, b] = await Promise.all([sideContext(sb, old.a.teamId), sideContext(sb, old.b.teamId)]);
    if (!isActionError(a) && !isActionError(b)
      && (a.players.length !== old.a.players.length || b.players.length !== old.b.players.length)) {
      ctxNow = { sport: row.context.sport, sides: { a, b } };
    }
  }
  const { data: tour } = await sb.from("tournaments").select("scoring_rules").eq("id", row.tournament_id).maybeSingle();
  let rulesNow: unknown = rules;
  const saved = (tour as { scoring_rules?: Record<string, unknown> | null } | null)?.scoring_rules;
  if (saved && Object.keys(saved).length) {
    try { rulesNow = engine.resolveRules(saved); } catch { /* keep the match's own rules */ }
  }
  if (ctxNow !== row.context || JSON.stringify(sortKeys(rulesNow)) !== JSON.stringify(sortKeys(rules))) {
    const { data: upd, error: uErr } = await sb.rpc("si_refresh_roster", { p_contest_id: contestId, p_context: ctxNow, p_rules: rulesNow });
    if (uErr) return fail(uErr.message);
    row.context = (upd as ContestRow).context;
    row.rules = (upd as ContestRow).rules;
    rules = rulesNow;
  }
  const rebuilt = reconstruct(engine, row.context, rules, loaded.map(toStored));
  const env = rebuilt.envelope as MatchEnvelope;
  // compare as stored JSON: undefined keys and key order do not survive the database
  const drift = JSON.stringify(sortKeys(JSON.parse(JSON.stringify(env)))) !== JSON.stringify(sortKeys(row.state));

  const snap = snapshot(engine, env, row.context, rules);
  const { data, error } = await sb.rpc("si_save_snapshot", {
    p_contest_id: contestId, p_expected_seq: row.last_seq, p_status: env.status, p_state: env,
    p_summary: snap.summary, p_lines: snap.lines, p_mirror: snap.mirror,
  });
  if (error) return fail(error.message);
  if (drift) reval(row.tournament_id, contestId);
  return { contest: toView(data as ContestRow), issues: rebuilt.issues, drift, events: effectiveEvents(loaded.map(toStored)).list.length };
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]));
  return v;
}

// ── historical statistics ───────────────────────────────────────


interface LineRow {
  contest_id: string; tournament_id: string; sport: string; subject: string; subject_key: string;
  team_id: string | null; team_player_id: string | null; user_id: string | null; event_key: string | null;
  raw: Record<string, number>; played_at: string;
}

async function history(sb: Sb, column: "user_id" | "team_id", id: string, subject: "player" | "team", sport: SportKey, f: HistoryFilter): Promise<HistoryReport | ActionError> {
  let q = sb.from("si_stat_lines").select("*").eq(column, id).eq("subject", subject).eq("sport", sport)
    .order("played_at", { ascending: false }).limit(Math.min(f.limit ?? 500, 1000));
  if (f.tournamentId) q = q.eq("tournament_id", f.tournamentId);
  if (f.from) q = q.gte("played_at", f.from);
  if (f.to) q = q.lte("played_at", f.to);
  if (f.eventKey) q = q.eq("event_key", f.eventKey);
  const { data, error } = await q;
  if (error) return fail(error.message);
  const lines = (data ?? []) as LineRow[];
  const agg = aggregate(getEngine(sport), subject, lines.map((l) => l.raw));
  const rows: HistoryRow[] = lines.map((l) => ({ contestId: l.contest_id, tournamentId: l.tournament_id, playedAt: l.played_at, eventKey: l.event_key, raw: l.raw }));
  return { sport, contests: agg.contests, columns: agg.columns, values: agg.values, rows };
}

/** GET /players/:id/statistics: a linked account's record in one sport, across matches, tournaments or a date range. */
export async function getPlayerHistory(userId: string, sport: SportKey, filter: HistoryFilter = {}): Promise<HistoryReport | ActionError> {
  if (!isSportKey(sport)) return actionError("Unknown sport.");
  return history(await createClient(), "user_id", userId, "player", sport, filter);
}

/** GET /teams/:id/statistics. */
export async function getTeamHistory(teamId: string, sport: SportKey, filter: HistoryFilter = {}): Promise<HistoryReport | ActionError> {
  if (!isSportKey(sport)) return actionError("Unknown sport.");
  return history(await createClient(), "team_id", teamId, "team", sport, filter);
}

/** Tournament leaderboard: every player's totals and derived figures for one tournament. */
export async function getTournamentLeaders(tournamentId: string): Promise<TournamentLeaders | null | ActionError> {
  const sb = await createClient();
  const { data, error } = await sb.from("si_stat_lines").select("*").eq("tournament_id", tournamentId).eq("subject", "player").limit(5000);
  if (error) return fail(error.message);
  const { data: inPlay } = await sb.from("si_contests").select(LIVE_CONTEST_COLUMNS).eq("tournament_id", tournamentId).eq("sport", "volleyball").in("status", IN_PLAY);
  const lines: LineRow[] = [
    ...((data ?? []) as LineRow[]),
    ...livePlayerLines((inPlay ?? []) as unknown as LiveContestRow[]).map((l) => ({
      contest_id: l.contest_id, tournament_id: l.tournament_id, subject_key: l.subject_key, team_id: l.team_id, team_player_id: l.team_player_id, user_id: l.user_id, raw: l.raw,
      sport: "volleyball", subject: "player", event_key: null, played_at: "",
    })),
  ];
  if (!lines.length || !isSportKey(lines[0].sport)) return null;
  const sport = lines[0].sport;
  const engine = getEngine(sport);

  const groups = new Map<string, LineRow[]>();
  for (const l of lines) {
    // swimming: one row per athlete per event, since times only compare within an event
    const key = l.event_key ? `${l.subject_key}|${l.event_key}` : l.subject_key;
    groups.set(key, [...(groups.get(key) ?? []), l]);
  }

  // Names come from the rosters frozen into each contest, which are
  // public with the contest (the roster table itself is not).
  const { data: contests } = await sb.from("si_contests").select("context, rules").eq("tournament_id", tournamentId);
  const playerName = new Map<string, string>();
  const teamName = new Map<string, string>();
  for (const c of (contests ?? []) as { context: MatchContext; rules: { entries?: SwimEntry[] } }[]) {
    for (const side of Object.values(c.context?.sides ?? {})) {
      teamName.set(side.teamId, side.name);
      for (const pl of side.players) playerName.set(pl.id, pl.name);
    }
    for (const e of c.rules?.entries ?? []) {
      if (e.teamId) teamName.set(e.teamId, e.name);
      if (e.teamPlayerId) playerName.set(e.teamPlayerId, e.name);
      for (const sw of e.swimmers ?? []) if (sw.teamPlayerId) playerName.set(sw.teamPlayerId, sw.name);
    }
  }

  let columns = engine.deriveStats("player", {}).columns;
  const rows: LeaderRow[] = [...groups.entries()].map(([key, ls]) => {
    const agg = aggregate(engine, "player", ls.map((l) => l.raw));
    columns = agg.columns;
    const first = ls[0];
    const who = (first.team_player_id && playerName.get(first.team_player_id)) || (first.team_id && teamName.get(first.team_id)) || "Player";
    return {
      subjectKey: key,
      name: first.event_key ? `${who} (${eventKeyName(first.event_key)})` : who,
      teamName: (first.team_id && teamName.get(first.team_id)) || "",
      contests: agg.contests, values: agg.values,
    };
  });
  return { sport, columns, rows };
}

function eventKeyName(key: string): string {
  const [distance, stroke, , tag] = key.split("-");
  if (tag === "relayleg") return `${distance}m ${stroke} relay leg`;
  return swimEventName({ distance: Number(distance), stroke: stroke as SwimmingRules["stroke"], relay: tag === "relay", relayLegs: 4 });
}

/** GET /athletes/:id/performance: personal bests, season bests and progression per swimming event. */
export async function getAthletePerformance(userId: string): Promise<SwimEventPerformance[] | ActionError> {
  const sb = await createClient();
  const { data, error } = await sb.from("si_stat_lines").select("*").eq("user_id", userId).eq("sport", "swimming").eq("subject", "player")
    .order("played_at", { ascending: true }).limit(2000);
  if (error) return fail(error.message);
  const byEvent = new Map<string, LineRow[]>();
  for (const l of (data ?? []) as LineRow[]) {
    if (!l.event_key || typeof l.raw.fastestMs !== "number") continue; // unfinished swims have no time
    byEvent.set(l.event_key, [...(byEvent.get(l.event_key) ?? []), l]);
  }
  const season = String(new Date().getUTCFullYear());
  return [...byEvent.entries()].map(([eventKey, ls]) => {
    const swims = ls.map((l) => ({ timeMs: l.raw.fastestMs, date: l.played_at }));
    const latest = swims[swims.length - 1];
    const perf = swimPerformance(latest, swims.slice(0, -1));
    const inSeason = swims.filter((s) => s.date.slice(0, 4) === season).map((s) => s.timeMs);
    return {
      eventKey, eventName: eventKeyName(eventKey), swims: swims.length,
      personalBestMs: Math.min(...swims.map((s) => s.timeMs)),
      seasonBestMs: inSeason.length ? Math.min(...inSeason) : null,
      averageMs: Math.round(swims.reduce((t, s) => t + s.timeMs, 0) / swims.length),
      latestMs: latest.timeMs,
      latestImprovementMs: perf.improvementMs,
      latestImprovementPct: perf.improvementPct,
      latestIsPersonalBest: swims.length > 1 && perf.isPersonalBest,
      progression: swims,
    };
  });
}

/** For one finished race: each entry's time against that athlete's history in the same event. */
export async function getRacePerformance(contestId: string): Promise<Record<string, ReturnType<typeof swimPerformance>> | ActionError> {
  const sb = await createClient();
  const row = await loadContest(sb, contestId);
  if (isActionError(row)) return row;
  if (row.sport !== "swimming") return {};
  const rules = row.rules as unknown as SwimmingRules;
  const key = swimEventKey(rules);
  const { data: mine, error } = await sb.from("si_stat_lines").select("*").eq("contest_id", contestId).eq("event_key", key);
  if (error) return fail(error.message);
  const out: Record<string, ReturnType<typeof swimPerformance>> = {};
  for (const l of (mine ?? []) as LineRow[]) {
    if (typeof l.raw.fastestMs !== "number") continue;
    // history follows the account when the athlete is linked, otherwise the roster entry
    let q = sb.from("si_stat_lines").select("raw, played_at").eq("sport", "swimming").eq("event_key", key).neq("contest_id", contestId).lt("played_at", l.played_at).limit(500);
    q = l.user_id ? q.eq("user_id", l.user_id) : q.eq("subject_key", l.subject_key);
    const { data: past } = await q;
    const hist = ((past ?? []) as { raw: Record<string, number>; played_at: string }[])
      .filter((h) => typeof h.raw.fastestMs === "number").map((h) => ({ timeMs: h.raw.fastestMs, date: h.played_at }));
    out[String(l.raw.lane ?? l.subject_key)] = swimPerformance({ timeMs: l.raw.fastestMs, date: l.played_at }, hist);
  }
  return out;
}

// ── competition.rules ───────────────────────────────────────────

/** The rules a new contest in this tournament would be opened with. */
export async function getScoringRules(tournamentId: string): Promise<{ sport: SportKey; rules: Record<string, unknown> } | null | ActionError> {
  const sb = await createClient();
  const { data, error } = await sb.from("tournaments").select("sport, scoring_rules").eq("id", tournamentId).maybeSingle();
  if (error) return fail(error.message);
  const sport = sportKeyFor(data?.sport);
  if (!data || !sport || sport === "swimming") return null; // a swimming race carries its own rules
  try { return { sport, rules: getEngine(sport).resolveRules(data.scoring_rules ?? {}) as Record<string, unknown> }; }
  catch { return { sport, rules: getEngine(sport).resolveRules({}) as Record<string, unknown> }; }
}

/** A sport's defaults (for cricket, the defaults of one preset). */
export async function getRuleDefaults(sport: SportKey, preset?: string): Promise<Record<string, unknown> | ActionError> {
  if (!isSportKey(sport) || sport === "swimming") return actionError("Unknown sport.");
  try { return getEngine(sport).resolveRules(preset ? { preset } : {}) as Record<string, unknown>; }
  catch (e) { return actionError(e instanceof RulesError ? e.message : "Unknown preset."); }
}

/**
 * Save the competition's scoring rules. They apply to matches opened
 * for scoring from now on: a match already being scored keeps the rules
 * it started with.
 */
export async function saveScoringRules(tournamentId: string, input: Record<string, unknown>): Promise<Record<string, unknown> | ActionError> {
  const { sb, user } = await requireUser();
  if (!user) return actionError("UNAUTHORIZED");
  if (!(await canScoreTournament(tournamentId))) return fail("FORBIDDEN");
  const { data: t, error: tErr } = await sb.from("tournaments").select("sport").eq("id", tournamentId).maybeSingle();
  if (tErr) return fail(tErr.message);
  const sport = sportKeyFor(t?.sport);
  if (!sport || sport === "swimming") return actionError("This sport has no tournament-wide scoring rules.");
  let rules: Record<string, unknown>;
  try { rules = getEngine(sport).resolveRules(input) as Record<string, unknown>; }
  catch (e) { return actionError(e instanceof RulesError ? e.message : "Those rules are not valid."); }
  // not a direct update: row security lets only venue managers and super
  // admins update tournaments, and a refused update fails silently
  const { error } = await sb.rpc("si_set_scoring_rules", { p_tournament_id: tournamentId, p_rules: rules });
  if (error) return fail(error.message);
  revalidatePath(`/tournaments/${tournamentId}/score`);
  return rules;
}

// ── basketball box scores from the fixtures tab ─────────────────
// A basketball game nobody scored live is entered as a box score (one
// BOX_SCORE event per team) on its own contest, so it feeds the same
// standings, box score and career totals as live scoring, and editing it
// later is an ordinary correction with a reason on the record.

export interface BoxScoreSide { lines: BoxScoreLine[]; periods?: number[] | null }

export interface BasketballBoxScoreView {
  /** none: no scoring record yet; box: entered as a box score; live: scored play by play in the scorer */
  mode: "none" | "box" | "live";
  contestId: string | null;
  sides: Record<Side, SideContext>;
  box: Record<Side, BoxScoreSide | null>;
  /** what the form needs to add up a score */
  rules: { twoPointValue: number; threePointValue: number; freeThrowValue: number; periods: number; allowTie: boolean };
}

const formRules = (r: Record<string, unknown>): BasketballBoxScoreView["rules"] => {
  const x = getEngine("basketball").resolveRules(r) as { twoPointValue: number; threePointValue: number; freeThrowValue: number; periods: number; allowTie: boolean };
  return { twoPointValue: x.twoPointValue, threePointValue: x.threePointValue, freeThrowValue: x.freeThrowValue, periods: x.periods, allowTie: x.allowTie };
};

const DONE_MATCH = new Set(["completed", "walkover"]);

async function basketballMatch(sb: Sb, matchId: string) {
  const { data: match, error } = await sb.from("tournament_matches").select("*").eq("id", matchId).maybeSingle();
  if (error) return fail(error.message);
  if (!match) return fail("MATCH_NOT_FOUND");
  const m = match as TournamentMatch;
  if (!m.team_a_id || !m.team_b_id) return fail("TEAMS_NOT_SET");
  const { data: t } = await sb.from("tournaments").select("sport, scoring_rules").eq("id", m.tournament_id).maybeSingle();
  if (sportKeyFor(t?.sport) !== "basketball") return actionError("Box scores are for basketball matches.");
  return Object.assign(m, { scoringRules: (t?.scoring_rules ?? {}) as Record<string, unknown> });
}

/** The box score lines currently in force for each side, from the event log. */
async function currentBoxScore(sb: Sb, contestId: string) {
  const loaded = await loadEvents(sb, contestId);
  if (isActionError(loaded)) return loaded;
  const list = effectiveEvents(loaded.map(toStored)).list;
  const box: Record<Side, (BoxScoreSide & { eventId: string }) | null> = { a: null, b: null };
  const complete = [...list].reverse().find((e) => e.type === "MATCH_COMPLETE") ?? null;
  for (const e of list) {
    if (e.type !== "BOX_SCORE" || (e.payload.side !== "a" && e.payload.side !== "b")) continue;
    box[e.payload.side] = { eventId: e.id, lines: (e.payload.lines ?? []) as BoxScoreLine[], periods: (e.payload.periods as number[] | undefined) ?? null };
  }
  return { box, completeId: complete?.id ?? null, stored: loaded.map(toStored), playByPlay: list.some((e) => e.type === "PERIOD_START") };
}

export async function getBasketballBoxScore(matchId: string): Promise<BasketballBoxScoreView | ActionError> {
  const { sb, user } = await requireUser();
  if (!user) return actionError("UNAUTHORIZED");
  const m = await basketballMatch(sb, matchId);
  if (isActionError(m)) return m;
  const { data: existing } = await sb.from("si_contests").select("*").eq("match_id", matchId).maybeSingle();
  if (!existing) {
    const [a, b] = await Promise.all([sideContext(sb, m.team_a_id!), sideContext(sb, m.team_b_id!)]);
    if (isActionError(a)) return a;
    if (isActionError(b)) return b;
    let rules: BasketballBoxScoreView["rules"];
    try { rules = formRules(m.scoringRules); } catch { return actionError("The tournament's scoring rules are invalid."); }
    return { mode: "none", contestId: null, sides: { a, b }, box: { a: null, b: null }, rules };
  }
  const row = existing as ContestRow;
  const cur = await currentBoxScore(sb, row.id);
  if (isActionError(cur)) return cur;
  const strip = (x: (BoxScoreSide & { eventId: string }) | null) => (x ? { lines: x.lines, periods: x.periods } : null);
  return {
    mode: cur.playByPlay ? "live" : "box", contestId: row.id, sides: row.context.sides!,
    box: { a: strip(cur.box.a), b: strip(cur.box.b) },
    rules: formRules(row.rules),
  };
}

const boxPayload = (side: Side, b: BoxScoreSide) => ({
  side, lines: b.lines, ...(b.periods && b.periods.length ? { periods: b.periods } : {}),
});
const sameBox = (x: unknown, y: unknown) => JSON.stringify(sortKeys(x)) === JSON.stringify(sortKeys(y));

/**
 * Save both teams' box scores and finish the match: the result goes to
 * the fixture, bracket and table like any other. Saving again corrects
 * the lines that changed (`reason` required).
 */
export async function saveBasketballBoxScore(
  matchId: string, input: Record<Side, BoxScoreSide>, reason?: string,
): Promise<{ contestId: string; warning: string | null } | ActionError> {
  const { sb, user } = await requireUser();
  if (!user) return actionError("UNAUTHORIZED");
  const m = await basketballMatch(sb, matchId);
  if (isActionError(m)) return m;
  if (!(await canScoreTournament(m.tournament_id))) return fail("FORBIDDEN");

  const { data: existing } = await sb.from("si_contests").select("id").eq("match_id", matchId).maybeSingle();
  if (!existing && DONE_MATCH.has(m.status)) {
    return actionError("This match already has a result entered without a box score, so one cannot be added now.");
  }
  const opened = existing ? null : await openMatchContest(matchId);
  if (opened && isActionError(opened)) return opened;
  const contestId = existing?.id ?? opened!.id;

  const row = await loadContest(sb, contestId);
  if (isActionError(row)) return row;
  const cur = await currentBoxScore(sb, contestId);
  if (isActionError(cur)) return cur;
  if (cur.playByPlay) return actionError("This match was scored live, play by play. Correct it in the scorer instead.");

  const engine = getEngine("basketball");
  let rules: unknown;
  try { rules = engine.resolveRules(row.rules); } catch { return actionError("The match's scoring rules are invalid."); }
  const payload = { a: boxPayload("a", input.a), b: boxPayload("b", input.b) };
  const warnings: string[] = [];
  const record = async (type: string, p: Record<string, unknown> = {}) => {
    const res = await recordContestEvent(contestId, { type, payload: p, clientId: randomUUID() });
    if (isActionError(res)) return res;
    if (res.warning) warnings.push(res.warning);
    return null;
  };

  const changed = (["a", "b"] as Side[]).filter((side) => !cur.box[side] || !sameBox(boxPayload(side, cur.box[side]!), payload[side]));
  // a reason is needed to change what was saved, not to finish an entry that stopped half way
  if (changed.some((side) => cur.box[side]) && !reason?.trim()) return actionError("Say why the box score is changing.");
  const why = reason?.trim() || "Box score completed";
  // A finished game can never be level, and changing one side at a time can
  // pass through a level score (totals swapped: 60-58 to 58-60), so the
  // completion is reversed first, both sides corrected, then completed again.
  const uncomplete = changed.length > 0 && row.status === "completed" && !!cur.completeId;
  try {
    checkBoxScoreSave(engine, row.context, rules, row.state, cur.stored, row.last_seq,
      { a: cur.box.a?.eventId ?? null, b: cur.box.b?.eventId ?? null }, cur.completeId, changed, payload, why);
  } catch (e) {
    if (e instanceof EngineError) return actionError(e.message.replace(/^This correction is not possible: /, ""));
    return safeActionError(e, "That box score could not be checked.");
  }

  if (row.status === "scheduled" || row.status === "postponed") { const err = await record("MATCH_START"); if (err) return err; }
  if (uncomplete) {
    const res = await correctContestEvent(contestId, cur.completeId!, why, randomUUID());
    if (isActionError(res)) return res;
  }
  for (const side of changed) {
    const was = cur.box[side];
    if (!was) { const err = await record("BOX_SCORE", payload[side]); if (err) return err; continue; }
    const res = await correctContestEvent(contestId, was.eventId, why, randomUUID(), { type: "BOX_SCORE", payload: payload[side] });
    if (isActionError(res)) return res;
    if (res.warning) warnings.push(res.warning);
  }
  const after = await loadContest(sb, contestId);
  if (!isActionError(after) && after.status !== "completed") {
    const done = await record("MATCH_COMPLETE");
    if (done) return done;
  }
  return { contestId, warning: warnings[warnings.length - 1] ?? null };
}

// ── volleyball: the final set scores, entered after the match ───
//
// Everything goes through the same event log as live scoring: FINAL_SETS,
// then MATCH_COMPLETE, so the fixture, bracket and table update the same
// way. A later change replaces the event and keeps the old one, with a
// required reason, who changed it and when.

export interface VolleyballEntry { sets: SetScore[]; lines?: Record<string, unknown>[]; mvp?: string | null; notes?: string | null }

export interface VolleyballRevision { at: string; by: string | null; reason: string; from: SetScore[]; to: SetScore[] }

export interface VolleyballResultView {
  contestId: string | null;
  status: ContestRow["status"];
  sides: Record<Side, SideContext>;
  rules: VolleyballRules;
  /** the entered result in force; null when none has been entered */
  entry: VolleyballEntry | null;
  /** points from the Player points panel, on top of what this form holds */
  addedPoints: Record<string, number>;
  /** live points already recorded: entering a result needs confirming */
  livePoints: number;
  liveSets: SetScore[];
  revisions: VolleyballRevision[];
}

async function volleyballMatch(sb: Sb, matchId: string) {
  const { data: match, error } = await sb.from("tournament_matches").select("*").eq("id", matchId).maybeSingle();
  if (error) return fail(error.message);
  if (!match) return fail("MATCH_NOT_FOUND");
  const m = match as TournamentMatch;
  if (!m.team_a_id || !m.team_b_id) return fail("TEAMS_NOT_SET");
  const { data: t } = await sb.from("tournaments").select("sport, scoring_rules").eq("id", m.tournament_id).maybeSingle();
  if (sportKeyFor(t?.sport) !== "volleyball") return actionError("Set scores are for volleyball matches.");
  return Object.assign(m, { scoringRules: (t?.scoring_rules ?? {}) as Record<string, unknown> });
}

/**
 * A changed winner has to reach the bracket before the result is stored, or
 * the match and its fixture would disagree. The new winner moves on when
 * nothing later has been played; a later round with a result or a scoring
 * record is frozen to the old winner's roster, so the change is refused.
 */
async function moveVolleyballWinner(sb: Sb, m: TournamentMatch, sets: SetScore[], won: Side): Promise<ActionError | null> {
  const winner = won === "a" ? m.team_a_id : m.team_b_id;
  if (!DONE_MATCH.has(m.status) || !m.winner_team_id || m.winner_team_id === winner) return null;
  const seen = new Set<string>();
  for (let next = m.next_match_id; next && !seen.has(next);) {
    seen.add(next);
    const { data, error } = await sb.from("tournament_matches").select("id, status, round_label, next_match_id").eq("id", next).maybeSingle();
    if (error) return fail(error.message);
    if (!data) break;
    const { data: scored } = await sb.from("si_contests").select("id").eq("match_id", next).maybeSingle();
    if (scored || data.status === "completed" || data.status === "walkover" || data.status === "live") {
      return actionError(`This changes who advances, but ${data.round_label ?? "a later round"} has already been scored. Nothing was changed. Contact Sportonica to correct that round first.`);
    }
    next = data.next_match_id;
  }
  const { error } = await sb.rpc("record_match_result", {
    p_match_id: m.id, p_score_a: sets.filter((g) => g.a > g.b).length, p_score_b: sets.filter((g) => g.b > g.a).length, p_winner_team_id: null,
    p_score_a_et: null, p_score_b_et: null, p_score_a_pens: null, p_score_b_pens: null, p_confirm_cascade: true,
  });
  return error ? fail(error.message) : null;
}

const finalSetsOf = (stored: StoredEvent[]) => [...effectiveEvents(stored).list].reverse().find((e) => e.type === "FINAL_SETS") ?? null;

/**
 * The match's teams with anyone added to a roster since it was opened, so
 * their figures can still be entered afterwards. Nobody is dropped: earlier
 * events may name a player who has since left the team.
 */
async function sidesWithNewPlayers(sb: Sb, sides: Record<Side, SideContext>): Promise<Record<Side, SideContext> | ActionError> {
  const [a, b] = await Promise.all([sideContext(sb, sides.a.teamId), sideContext(sb, sides.b.teamId)]);
  if (isActionError(a)) return a;
  if (isActionError(b)) return b;
  const merged = (old: SideContext, now: SideContext): SideContext => ({ ...old, players: [...old.players, ...now.players.filter((p) => !old.players.some((o) => o.id === p.id))] });
  return { a: merged(sides.a, a), b: merged(sides.b, b) };
}

export async function getVolleyballResult(matchId: string): Promise<VolleyballResultView | ActionError> {
  const { sb, user } = await requireUser();
  if (!user) return actionError("UNAUTHORIZED");
  const m = await volleyballMatch(sb, matchId);
  if (isActionError(m)) return m;
  const { data: existing } = await sb.from("si_contests").select("*").eq("match_id", matchId).maybeSingle();
  if (!existing) {
    const [a, b] = await Promise.all([sideContext(sb, m.team_a_id!), sideContext(sb, m.team_b_id!)]);
    if (isActionError(a)) return a;
    if (isActionError(b)) return b;
    let rules: VolleyballRules;
    try { rules = getEngine("volleyball").resolveRules(m.scoringRules) as VolleyballRules; } catch { return actionError("The tournament's scoring rules are invalid."); }
    return { contestId: null, status: "scheduled" as ContestRow["status"], sides: { a, b }, rules, entry: null, addedPoints: {}, livePoints: 0, liveSets: [], revisions: [] };
  }
  const row = existing as ContestRow;
  const loaded = await loadEvents(sb, row.id);
  if (isActionError(loaded)) return loaded;
  const stored = loaded.map(toStored);
  const current = finalSetsOf(stored);
  const st = row.state.sport as VolleyballState;
  const sides = await sidesWithNewPlayers(sb, row.context.sides!);
  if (isActionError(sides)) return sides;

  // each replacement, oldest first: what it was, what it became, who and why
  const replaced = loaded.filter((e) => e.type === "FINAL_SETS" && e.replaces_event_id);
  const byIds = [...new Set(replaced.map((e) => e.recorded_by).filter((x): x is string => !!x))];
  const { data: people } = byIds.length ? await sb.from("profiles").select("id, full_name, name").in("id", byIds) : { data: [] as { id: string; full_name: string | null; name: string | null }[] };
  const who = new Map((people ?? []).map((p) => [p.id, p.full_name ?? p.name]));
  const revisions: VolleyballRevision[] = replaced.map((e) => ({
    at: e.recorded_at ?? e.occurred_at, by: (e.recorded_by && who.get(e.recorded_by)) || null, reason: e.reason ?? "",
    from: (loaded.find((x) => x.id === e.replaces_event_id)?.payload.sets ?? []) as SetScore[], to: (e.payload.sets ?? []) as SetScore[],
  }));

  return {
    contestId: row.id, status: row.status, sides, rules: getEngine("volleyball").resolveRules(row.rules) as VolleyballRules,
    entry: current ? { sets: current.payload.sets as SetScore[], lines: current.payload.lines as Record<string, unknown>[] | undefined, mvp: (current.payload.mvp as string | null | undefined) ?? null, notes: (current.payload.notes as string | null | undefined) ?? null } : null,
    addedPoints: effectiveEvents(stored).list.filter((e) => e.type === "PLAYER_POINTS").reduce<Record<string, number>>((all, e) => {
      const id = String(e.payload.player);
      all[id] = (all[id] ?? 0) + Number(e.payload.points);
      return all;
    }, {}),
    livePoints: st.rallies.length,
    liveSets: st.manual ? [] : st.sets.filter((g) => g.a + g.b > 0).map((g) => ({ a: g.a, b: g.b })),
    revisions,
  };
}

/**
 * Save the final set scores and finish the match. `clientId` comes from the
 * form, so a second tap or a retried request stores one result. Entering a
 * result over live scoring needs `confirmLive`; the live history stays.
 * Changing a saved result takes an optional `reason`.
 */
export async function saveVolleyballResult(
  matchId: string, input: VolleyballEntry, opts: { clientId: string; reason?: string; confirmLive?: boolean },
): Promise<{ contestId: string; warning: string | null } | ActionError> {
  const { sb, user } = await requireUser();
  if (!user) return actionError("UNAUTHORIZED");
  if (!UUID.test(opts.clientId)) return actionError("Missing event id. Reload and try again.");
  const m = await volleyballMatch(sb, matchId);
  if (isActionError(m)) return m;
  if (!(await canScoreTournament(m.tournament_id))) return fail("FORBIDDEN");

  const { data: found } = await sb.from("si_contests").select("id").eq("match_id", matchId).maybeSingle();
  const opened = found ? null : await openMatchContest(matchId);
  if (opened && isActionError(opened)) return opened;
  const contestId = found?.id ?? opened!.id;

  const row = await loadContest(sb, contestId);
  if (isActionError(row)) return row;
  const sides = await sidesWithNewPlayers(sb, row.context.sides!);
  if (isActionError(sides)) return sides;
  if (sides.a.players.length !== row.context.sides!.a.players.length || sides.b.players.length !== row.context.sides!.b.players.length) {
    const { error } = await sb.rpc("si_refresh_roster", { p_contest_id: contestId, p_context: { ...row.context, sides } });
    if (error) return fail(error.message);
  }
  const rules = getEngine("volleyball").resolveRules(row.rules) as VolleyballRules;
  const sets = (input.sets ?? []).map((g) => ({ a: g.a, b: g.b }));
  const check = checkSetScores(sets);
  if (check.errors.length) return actionError(check.errors.join(" "));

  const loaded = await loadEvents(sb, contestId);
  if (isActionError(loaded)) return loaded;
  const current = finalSetsOf(loaded.map(toStored));
  const st = row.state.sport as VolleyballState;
  const payload: Record<string, unknown> = {
    sets,
    ...(input.lines?.length ? { lines: input.lines } : {}),
    ...(input.mvp ? { mvp: input.mvp } : {}),
    ...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
    ...(st.rallies.length ? { overrideLive: true } : {}),
  };

  // already saved: the same again is a second tap; anything else is a correction
  if (current) {
    // bookkeeping isn't part of the result: whether it replaced live scoring, and a correction's audit
    const entered = (p: Record<string, unknown>) => Object.fromEntries(Object.entries(p).filter(([k]) => k !== "overrideLive" && k !== "audit"));
    if (JSON.stringify(sortKeys(entered(current.payload))) === JSON.stringify(sortKeys(entered(payload)))) {
      if (row.status !== "completed") {
        const done = await recordContestEvent(contestId, { type: "MATCH_COMPLETE", payload: {}, clientId: randomUUID() });
        if (isActionError(done)) return done;
        return { contestId, warning: done.warning };
      }
      return { contestId, warning: null };
    }
    // only the set scores need a reason from the organiser: stats can simply be updated
    const before = (current.payload.sets ?? []) as SetScore[];
    const sameSets = before.length === sets.length && before.every((g, i) => g.a === sets[i].a && g.b === sets[i].b);
    // the organiser may change the result as often as they like; a reason is optional
    const reason = opts.reason?.trim() || (sameSets ? "Player statistics updated" : "Result changed by the organiser");
    const moved = await moveVolleyballWinner(sb, m, sets, check.winner!);
    if (moved) return moved;
    const res = await correctContestEvent(contestId, current.id, reason, opts.clientId, { type: "FINAL_SETS", payload });
    if (isActionError(res)) return res;
    return { contestId, warning: res.warning };
  }

  if (st.rallies.length && !opts.confirmLive) {
    return actionError(`This match already has ${st.rallies.length} live points. Confirm that the entered result replaces the live score.`);
  }
  if (row.status === "cancelled" || row.status === "abandoned") return actionError("This match was called off. A result can't be entered.");
  // refused figures must be refused before the match is marked started, or it is left live at 0-0
  const refused = getEngine("volleyball").validateEvent(st, { id: opts.clientId, seq: row.last_seq + 1, type: "FINAL_SETS", payload, occurredAt: new Date().toISOString() }, { ...row.context, sides }, rules);
  if (refused) return actionError(refused);

  const warnings: string[] = [];
  const record = async (type: string, p: Record<string, unknown>, clientId: string = randomUUID()) => {
    const res = await recordContestEvent(contestId, { type, payload: p, clientId });
    if (isActionError(res)) return res;
    if (res.warning) warnings.push(res.warning);
    return null;
  };
  if (row.status === "scheduled" || row.status === "postponed") { const err = await record("MATCH_START", {}); if (err) return err; }
  if (row.status === "paused") { const err = await record("MATCH_RESUME", {}); if (err) return err; }
  if (row.status === "completed") {
    const moved = await moveVolleyballWinner(sb, m, sets, check.winner!);
    if (moved) return moved;
    const err = await record("MATCH_REOPEN", { reason: opts.reason?.trim() || "Result changed by the organiser" });
    if (err) return err;
  }
  const saved = await record("FINAL_SETS", payload, opts.clientId);
  if (saved) return saved;
  const done = await record("MATCH_COMPLETE", {});
  if (done) return done;
  return { contestId, warning: warnings[warnings.length - 1] ?? null };
}

/** Where and when a fixture is, for the public match page. */
export async function getMatchInfo(matchId: string): Promise<{ courtId: string | null; court: string | null; startsAt: string | null; round: string | null } | null> {
  const sb = await createClient();
  const { data } = await sb.from("tournament_matches").select("court_id, starts_at, round_label").eq("id", matchId).maybeSingle();
  if (!data) return null;
  const { data: court } = data.court_id ? await sb.from("courts").select("name").eq("id", data.court_id).maybeSingle() : { data: null };
  return { courtId: data.court_id, court: court?.name ?? null, startsAt: data.starts_at, round: data.round_label };
}

/** The two teams' logos for the match page's header. */
export async function getMatchLogos(tournamentId: string, contest: Pick<ContestView, "context">): Promise<Record<Side, string | null>> {
  const sides = contest.context.sides;
  if (!sides) return { a: null, b: null };
  const sb = await createClient();
  const { data } = await sb.from("tournament_teams").select("id, logo_url").eq("tournament_id", tournamentId).in("id", [sides.a.teamId, sides.b.teamId]);
  const logo = (id: string) => ((data ?? []) as { id: string; logo_url: string | null }[]).find((t) => t.id === id)?.logo_url ?? null;
  return { a: logo(sides.a.teamId), b: logo(sides.b.teamId) };
}

/** Each scored volleyball fixture's set scores, for points for and against on the table. */
export interface PlayerPointsEntry {
  id: string; player: string; points: number; at: string; by: string | null;
  state: "active" | "undone" | "replaced";
  reason: string | null;
  /** the amount this entry corrected */
  corrects: number | null;
}
export interface PlayerPointsView { entries: PlayerPointsEntry[]; photos: Record<string, string> }

/** Every point adjustment in a match, newest first, with who made it, for the scorer's panel. */
export async function getPlayerPoints(contestId: string): Promise<PlayerPointsView | ActionError> {
  const { sb, user } = await requireUser();
  if (!user) return actionError("UNAUTHORIZED");
  const row = await loadContest(sb, contestId);
  if (isActionError(row)) return row;
  if (!(await canScoreTournament(row.tournament_id))) return fail("FORBIDDEN");
  const loaded = await loadEvents(sb, contestId);
  if (isActionError(loaded)) return loaded;

  const dead = new Set(effectiveEvents(loaded.map(toStored)).superseded);
  const voidOf = new Map(loaded.filter((e) => e.voids_event_id).map((e) => [e.voids_event_id!, e]));
  const entries = loaded.filter((e) => e.type === "PLAYER_POINTS");

  const playerUsers = Object.values(row.context.sides ?? {}).flatMap((side) => side.players).filter((p) => p.userId);
  const ids = [...new Set([...entries.map((e) => e.recorded_by).filter((x): x is string => !!x), ...playerUsers.map((p) => p.userId!)])];
  const { data: people } = ids.length ? await sb.from("profiles").select("id, full_name, name, avatar_url").in("id", ids) : { data: [] as { id: string; full_name: string | null; name: string | null; avatar_url: string | null }[] };
  const who = new Map((people ?? []).map((p) => [p.id, p]));
  const photos: Record<string, string> = {};
  for (const p of playerUsers) { const url = who.get(p.userId!)?.avatar_url; if (url) photos[p.id] = url; }

  const byId = new Map(loaded.map((e) => [e.id, e]));
  return {
    photos,
    entries: entries.map((e): PlayerPointsEntry => {
      const by = e.recorded_by ? who.get(e.recorded_by) : undefined;
      const undone = voidOf.get(e.id);
      return {
        id: e.id, player: String(e.payload.player), points: Number(e.payload.points), at: e.recorded_at ?? e.occurred_at, by: by?.full_name ?? by?.name ?? null,
        state: !dead.has(e.id) ? "active" : undone ? "undone" : "replaced",
        reason: undone?.reason ?? e.reason ?? null,
        corrects: e.replaces_event_id ? Number(byId.get(e.replaces_event_id)?.payload.points ?? 0) || null : null,
      };
    }).reverse(),
  };
}

export async function getVolleyballMatchFacts(tournamentId: string): Promise<VolleyballMatchFacts | ActionError> {
  const sb = await createClient();
  const { data, error } = await sb.from("si_contests").select("match_id, sets:state->sport->sets")
    .eq("tournament_id", tournamentId).eq("sport", "volleyball").not("match_id", "is", null);
  if (error) return fail(error.message);
  const out: VolleyballMatchFacts = {};
  for (const r of (data ?? []) as unknown as { match_id: string; sets: SetScore[] | null }[]) {
    out[r.match_id] = { sets: (r.sets ?? []).map((g) => ({ a: g.a, b: g.b })) };
  }
  return out;
}

/** For each match with a scoring record: entered as a box score (basketball) or scored live. */
export async function basketballScoringModes(tournamentId: string): Promise<Record<string, { contestId: string; mode: "box" | "live" }> | ActionError> {
  const contests = await listTournamentContests(tournamentId);
  if (isActionError(contests)) return contests;
  const out: Record<string, { contestId: string; mode: "box" | "live" }> = {};
  for (const c of contests) {
    if (!c.matchId) continue;
    // futsal: opening the live scorer decides nothing until the match is started there, so the final score can still be typed in
    if (c.sport === "futsal" && c.lastSeq === 0) continue;
    const st = c.state as BasketballState | null;
    const entered = c.sport === "volleyball" ? (c.state as VolleyballState | null)?.manual === true : !!st && isBoxScore(st);
    out[c.matchId] = { contestId: c.id, mode: entered ? "box" : "live" };
  }
  return out;
}

// ── public game cards: what each finished game recorded ─────────

export interface MatchHighlight {
  contestId: string;
  sport: SportKey;
  /** quarter (or innings) scores as the score card shows them; null when there is only one */
  periods: { label: string; a: string; b: string }[] | null;
  result: string | null;
  /** the best performers, a line each: "#23 Rajesh 24 pts · 8 reb" */
  stars: { side: Side; text: string }[];
}

/**
 * Per fixture, the scored game's highlights for the public game cards:
 * period scores, the result line and its top performers (finished games
 * only, since a game's player lines are kept once it is complete).
 */
export async function getMatchHighlights(tournamentId: string): Promise<Record<string, MatchHighlight> | ActionError> {
  const sb = await createClient();
  const [{ data: contests, error }, { data: lines }] = await Promise.all([
    sb.from("si_contests").select("id, match_id, sport, summary, context").eq("tournament_id", tournamentId).not("match_id", "is", null),
    sb.from("si_stat_lines").select("contest_id, subject_key, team_player_id, raw").eq("tournament_id", tournamentId).eq("subject", "player").limit(5000),
  ]);
  if (error) return fail(error.message);
  const byContest = new Map<string, { id: string; raw: Record<string, number> }[]>();
  for (const l of (lines ?? []) as { contest_id: string; subject_key: string; team_player_id: string | null; raw: Record<string, number> }[]) {
    byContest.set(l.contest_id, [...(byContest.get(l.contest_id) ?? []), { id: l.team_player_id ?? l.subject_key, raw: l.raw ?? {} }]);
  }
  const out: Record<string, MatchHighlight> = {};
  for (const c of (contests ?? []) as { id: string; match_id: string; sport: SportKey; summary: { view?: { periods?: MatchHighlight["periods"] }; resultText?: string | null } | null; context: MatchContext }[]) {
    const sides = c.context?.sides;
    if (!sides) continue;
    const who = (id: string): { side: Side; name: string } | null => {
      for (const side of ["a", "b"] as Side[]) {
        const p = sides[side].players.find((x) => x.id === id);
        if (p) return { side, name: `${p.number != null ? `#${p.number} ` : ""}${p.name}` };
      }
      return null;
    };
    const n = (r: Record<string, number>, k: string) => r[k] ?? 0;
    const pl = byContest.get(c.id) ?? [];
    const stars: MatchHighlight["stars"] = [];
    const best = (score: (r: Record<string, number>) => number, text: (r: Record<string, number>) => string) => {
      for (const side of ["a", "b"] as Side[]) {
        const top = pl.map((x) => ({ x, w: who(x.id) })).filter((y) => y.w?.side === side && score(y.x.raw) > 0)
          .sort((p, q) => score(q.x.raw) - score(p.x.raw))[0];
        if (top) stars.push({ side, text: `${top.w!.name} ${text(top.x.raw)}` });
      }
    };
    if (c.sport === "basketball") {
      best((r) => n(r, "pts"), (r) => {
        const reb = n(r, "oreb") + n(r, "dreb");
        return [`${n(r, "pts")} pts`, reb ? `${reb} reb` : null, n(r, "ast") ? `${n(r, "ast")} ast` : null].filter(Boolean).join(" · ");
      });
    } else if (c.sport === "volleyball") {
      best(pointsScored, (r) => [`${pointsScored(r)} pts`, n(r, "digs") ? `${n(r, "digs")} digs` : null, n(r, "assists") ? `${n(r, "assists")} ast` : null].filter(Boolean).join(" · "));
    } else if (c.sport === "cricket") {
      best((r) => n(r, "batRuns"), (r) => `${n(r, "batRuns")} (${n(r, "batBalls")})`);
      best((r) => n(r, "wickets") * 1000 - n(r, "bowlRuns"), (r) => `${n(r, "wickets")}/${n(r, "bowlRuns")}`);
    } else if (c.sport === "futsal") {
      best((r) => n(r, "goals") * 10 + n(r, "assists"), (r) => [n(r, "goals") ? `${n(r, "goals")} goal${n(r, "goals") === 1 ? "" : "s"}` : null, n(r, "assists") ? `${n(r, "assists")} ast` : null].filter(Boolean).join(" · "));
    }
    const periods = c.summary?.view?.periods ?? null;
    out[c.match_id] = {
      contestId: c.id, sport: c.sport, periods: periods && periods.length > 1 ? periods : null,
      result: c.summary?.resultText ?? null, stars,
    };
  }
  return out;
}


/**
 * Cricket, per scored fixture, what the league table needs beyond the
 * fixture row: the balls each side was allowed (so net run rate charges a
 * side bowled out with that match's overs, shortened before or during it,
 * not the tournament's), and whether the match was abandoned (no result:
 * the fixture itself only shows "cancelled"). Null where an innings had
 * no limit.
 */
export async function getCricketMatchFacts(tournamentId: string): Promise<CricketMatchFacts | ActionError> {
  const sb = await createClient();
  const { data, error } = await sb.from("si_contests")
    .select("match_id, status, i0:state->sport->innings->0->>batting, m0:state->sport->innings->0->maxBalls, i1:state->sport->innings->1->>batting, m1:state->sport->innings->1->maxBalls")
    .eq("tournament_id", tournamentId).eq("sport", "cricket").not("match_id", "is", null);
  if (error) return fail(error.message);
  const out: CricketMatchFacts = {};
  for (const r of (data ?? []) as unknown as { match_id: string; status: string; i0: string | null; m0: number | null; i1: string | null; m1: number | null }[]) {
    const f = { a: null as number | null, b: null as number | null, abandoned: r.status === "abandoned", first: (r.i0 === "a" || r.i0 === "b" ? r.i0 : null) as "a" | "b" | null };
    if (r.i0 === "a" || r.i0 === "b") f[r.i0] = typeof r.m0 === "number" ? r.m0 : null;
    if (r.i1 === "a" || r.i1 === "b") f[r.i1] = typeof r.m1 === "number" ? r.m1 : null;
    out[r.match_id] = f;
  }
  return out;
}

/**
 * Cricket tournament records: every player's figures across the scored
 * matches (one stat line per player per match, so highest scores, best
 * bowling, fifties and hauls can be found), with names from the rosters
 * frozen into each match, and every partnership from the innings.
 * Recomputed on read, so a corrected ball is reflected at once.
 */
export async function getCricketRecords(tournamentId: string): Promise<{ lines: CricketLine[]; names: Record<string, { name: string; team: string }>; partnerships: PartnershipRecord[] } | ActionError> {
  const sb = await createClient();
  const [{ data: lineRows, error }, { data: contests, error: cErr }] = await Promise.all([
    sb.from("si_stat_lines").select("contest_id, team_player_id, subject_key, team_id, raw").eq("tournament_id", tournamentId).eq("subject", "player").eq("sport", "cricket").limit(5000),
    sb.from("si_contests").select("id, status, context, b0:state->sport->innings->0->>batting, p0:state->sport->innings->0->partnerships, b1:state->sport->innings->1->>batting, p1:state->sport->innings->1->partnerships")
      .eq("tournament_id", tournamentId).eq("sport", "cricket"),
  ]);
  if (error || cErr) return fail((error ?? cErr)!.message);
  const names: Record<string, { name: string; team: string }> = {};
  const partnerships: PartnershipRecord[] = [];
  type Stand = { wicket: number; runs: number; balls: number; batters: string[]; contrib?: Record<string, { runs: number; balls: number }>; unbroken?: boolean };
  for (const c of (contests ?? []) as unknown as { status: string; context: MatchContext; b0: string | null; p0: Stand[] | null; b1: string | null; p1: Stand[] | null }[]) {
    const sides = c.context?.sides;
    if (!sides) continue;
    for (const side of [sides.a, sides.b]) for (const pl of side.players) names[pl.id] = { name: pl.name, team: side.name };
    // records come from finished matches only: a stand still going is not a record yet
    if (c.status !== "completed") continue;
    for (const [bat, list] of [[c.b0, c.p0], [c.b1, c.p1]] as const) {
      if (bat !== "a" && bat !== "b") continue;
      for (const st of list ?? []) {
        const ids = [...new Set([...st.batters, ...Object.keys(st.contrib ?? {})])];
        partnerships.push({
          wicket: st.wicket, runs: st.runs, balls: st.balls, batters: ids.map((id) => names[id]?.name ?? "Player"),
          team: sides[bat].name, opponent: sides[bat === "a" ? "b" : "a"].name, unbroken: !!st.unbroken,
          ...(st.contrib ? { shares: ids.map((id) => ({ name: names[id]?.name ?? "Player", runs: st.contrib![id]?.runs ?? 0, balls: st.contrib![id]?.balls ?? 0 })) } : {}),
        });
      }
    }
  }
  const lines: CricketLine[] = ((lineRows ?? []) as { contest_id: string; team_player_id: string | null; subject_key: string; team_id: string | null; raw: Record<string, number> }[])
    .map((l) => ({ contestId: l.contest_id, playerId: l.team_player_id ?? l.subject_key, teamId: l.team_id, raw: l.raw ?? {} }));
  partnerships.sort((x, y) => y.runs - x.runs || x.balls - y.balls);
  return { lines, names, partnerships };
}
