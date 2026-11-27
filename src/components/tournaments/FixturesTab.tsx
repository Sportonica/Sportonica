"use client";

import { useState, useTransition, useEffect, useRef, useMemo } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Plus, Trash2, X, History, Pencil, Search, ChevronDown, ChevronUp, Check } from "lucide-react";
import {
  recordMatchResult, setMatchTime, createMatch, deleteMatch, updateMatchTeams, getMatchAudit,
  getTeamRoster, getMatchPlayerStats, recordMatchPlayerStats,
  generateKnockoutBracket, generateKnockoutFromGroups, generateKnockoutFromPicks, setTeamSeed, setMatchStatus, regenerateTournamentFixtures,
  recordCricketResult, getMatchCricketStats, recordCricketPlayerStats, renameRound, updateLiveScore, swapBracketSlots,
} from "@/lib/tournaments/actions";
import { bracketPositions, sortByBracket, feederOf, bracketNumber, slotSource } from "@/lib/tournaments/bracket";
import { isActionError } from "@/lib/actionError";
import QualifierPicker from "./QualifierPicker";
import { friendlyTournamentError } from "@/lib/tournaments/types";
import { getSportKind, type SportKind } from "@/lib/sports";
import { sportKeyFor } from "@/lib/intelligence/registry";
import { basketballScoringModes, getBasketballBoxScore, getVolleyballMatchFacts, openMatchContest, saveBasketballBoxScore, type BasketballBoxScoreView } from "@/lib/intelligence/actions";
import { computeVolleyballStandings } from "@/lib/tournaments/standings";
import type { Side } from "@/lib/intelligence/core/types";
import type { BoxScoreLine } from "@/lib/intelligence/sports/basketball";
import { standingsScheme } from "@/lib/tournaments/standings";
import VolleyballResultModal from "./VolleyballResultModal";
import type { Tournament, TournamentTeam, TournamentMatch, TournamentMatchPlayerStat, TournamentCricketPlayerStat, MatchAuditEntry, TournamentStanding } from "@/lib/tournaments/types";

const inputStyle: React.CSSProperties = {
  padding: "5px 8px", borderRadius: 8, border: "1px solid rgba(242,237,230,0.15)",
  background: "transparent", color: "inherit", fontFamily: "inherit",
};

/** A score box with − and + either side: one tap per goal, no keyboard needed on a phone. */
function ScoreStepper({ label, value, onChange, aria }: { label: string; value: string; onChange: (v: string) => void; aria: string }) {
  const n = value === "" ? null : Number(value);
  return (
    <label className="tc-step">
      <span className="tc-dim tc-step-label">{label}</span>
      <span className="tc-step-row">
        <button type="button" className="tc-step-btn" aria-label={`${aria}: one less`} disabled={!n} onClick={() => onChange(String(Math.max(0, (n ?? 0) - 1)))}>−</button>
        <input type="number" inputMode="numeric" min={0} placeholder="0" value={value} onChange={(e) => onChange(e.target.value)} style={{ ...inputStyle, width: 50 }} aria-label={aria} />
        <button type="button" className="tc-step-btn" aria-label={`${aria}: one more`} onClick={() => onChange(String((n ?? 0) + 1))}>+</button>
      </span>
    </label>
  );
}

const KTM_TZ = "Asia/Kathmandu";
// Fixed +05:45 offset (no DST) — same convention as BookingFlow.tsx.
function ktmIso(dateStr: string, timeStr: string) {
  return `${dateStr}T${timeStr}:00+05:45`;
}
function toLocalDate(iso: string | null) {
  return iso ? new Date(iso).toLocaleDateString("en-CA", { timeZone: KTM_TZ }) : "";
}
function toLocalTime(iso: string | null) {
  return iso ? new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: KTM_TZ }) : "";
}

const DONE = new Set(["completed", "walkover", "cancelled"]);

// "Winner of X" quick-pick — reads matches already on the page, no
// bracket tree or auto-wiring involved. Lets an admin building round 2
// grab round 1's winner by name instead of having to remember/re-find
// it in the confirmed-teams list.
function winnerOptions(matches: TournamentMatch[], teamName: (id: string | null) => string) {
  // One entry per team: a team that won several rounds lists them all
  // ("Phase 1, Quarterfinal") rather than showing up once per win.
  const byId = new Map<string, { id: string; name: string; won: string[] }>();
  for (const m of matches) {
    if (!m.winner_team_id) continue;
    const entry = byId.get(m.winner_team_id) ?? { id: m.winner_team_id, name: teamName(m.winner_team_id), won: [] };
    if (!entry.won.includes(m.round_label)) entry.won.push(m.round_label);
    byId.set(m.winner_team_id, entry);
  }
  return [...byId.values()];
}

// For a knockout round after the first, who can play in it: the
// previous knockout round's winners (a bye's lone team counts), plus
// teams entering the knockout for the first time (seeded straight in,
// e.g. 12 Phase 1 winners + 20 direct entries = Round of 32). Anyone
// knocked out, or still waiting on an earlier result, isn't listed. null means no restriction: group/league rounds and the
// first knockout round draw from every confirmed team.
function previousRoundWinners(
  matches: TournamentMatch[], teams: TournamentTeam[], teamName: (id: string | null) => string,
  stage: TournamentMatch["stage"], round: number,
) {
  if (stage !== "knockout") return null;
  const earlier = matches.filter((m) => m.stage === "knockout" && m.round < round);
  if (earlier.length === 0) return null;
  const prevRound = Math.max(...earlier.map((m) => m.round));
  const prev = earlier.filter((m) => m.round === prevRound);

  const playedEarlier = new Set<string>();
  for (const m of earlier) {
    if (m.team_a_id) playedEarlier.add(m.team_a_id);
    if (m.team_b_id) playedEarlier.add(m.team_b_id);
  }

  const winners = new Map<string, { id: string; name: string; won: string[] }>();
  for (const m of prev) {
    const bye = !m.team_b_id ? m.team_a_id : !m.team_a_id ? m.team_b_id : null;
    const id = m.winner_team_id ?? bye;
    if (id && !winners.has(id)) winners.set(id, { id, name: teamName(id), won: [m.round_label] });
  }
  const direct = new Set(teams.filter((t) => !playedEarlier.has(t.id)).map((t) => t.id));
  return { winners: [...winners.values()], direct, prevLabel: prev[0].round_label };
}

// How well a team name matches the search: 0 exact, 1 prefix, 2 start of
// a later word, 3 anywhere else, null no match. Lower sorts first.
function matchRank(name: string, q: string): number | null {
  const n = name.toLowerCase();
  const i = n.indexOf(q);
  if (i < 0) return null;
  if (n === q) return 0;
  if (i === 0) return 1;
  if (new RegExp(`(^|[^a-z0-9])${q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(n)) return 2;
  return 3;
}

// Wraps the first occurrence of q in <mark> so the matched part stands out.
function Highlight({ text, q }: { text: string; q: string }) {
  const i = q ? text.toLowerCase().indexOf(q) : -1;
  if (i < 0) return <>{text}</>;
  return <>{text.slice(0, i)}<mark className="tc-teamselect-mark">{text.slice(i, i + q.length)}</mark>{text.slice(i + q.length)}</>;
}

function TeamOption({ opt, q, selected, active, onPick, onHover }: {
  opt: { name: string; won?: string[] };
  q: string;
  selected: boolean;
  active?: boolean;
  onPick: () => void;
  onHover?: () => void;
}) {
  return (
    <div className={`tc-teamselect-opt ${selected ? "on" : ""} ${active ? "active" : ""}`} onClick={onPick} onMouseEnter={onHover}>
      {selected && <Check size={13} className="tc-teamselect-check" />}
      <span className="tc-teamselect-name"><Highlight text={opt.name} q={q} /></span>
      {opt.won && <span className="tc-teamselect-tag">Won {opt.won.join(", ")}</span>}
    </div>
  );
}

// A native <select> with 20+ teams (plus a "Winners" optgroup) is an
// unsearchable wall of options once a bracket gets big — this is a
// custom combobox instead: same value/onChange contract as a <select>
// (so every call site is untouched), but with a search box and a
// styled list that actually fits the tc-* design language.
function TeamSelect({ value, onChange, teams, winners, restrictTo, excludeId, placeholder, style }: {
  value: string;
  onChange: (id: string) => void;
  teams: TournamentTeam[];
  winners: { id: string; name: string; won: string[] }[];
  // Knockout rounds after the first: list only `winners` (the previous
  // round's winners) plus the `direct` entrants who skipped that round,
  // with a "Show all teams" escape hatch for corrections.
  restrictTo?: { direct: Set<string>; prevLabel: string } | null;
  excludeId?: string;
  placeholder: string;
  style?: React.CSSProperties;
}) {
  const winnerOpts = winners.filter((w) => w.id !== excludeId);
  const teamOpts = teams.filter((t) => t.id !== excludeId);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const restricted = !!restrictTo && !showAll;
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    function onDocPointerDown(e: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onDocPointerDown);
    return () => document.removeEventListener("mousedown", onDocPointerDown);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const raf = requestAnimationFrame(() => searchRef.current?.focus());
    return () => cancelAnimationFrame(raf);
  }, [open]);

  // Each team exactly once: round winners first (the likely pick when
  // building the next round), tagged with what they won, then the rest.
  // Picking "DERBY FC won Phase 1" and "DERBY FC" set the same id, so
  // listing both was just a duplicate row.
  const winnerIds = new Set(winnerOpts.map((w) => w.id));
  // When restricted, the team already in this slot stays listed (so the
  // trigger still shows its name) even if it didn't come through the
  // previous round.
  const options: { id: string; name: string; won?: string[] }[] = [
    ...winnerOpts.map((w) => ({ id: w.id, name: teamOpts.find((t) => t.id === w.id)?.name ?? w.name, won: w.won })),
    ...teamOpts
      .filter((t) => !winnerIds.has(t.id) && (!restricted || restrictTo.direct.has(t.id) || t.id === value))
      .map((t) => ({ id: t.id, name: t.name })),
  ];

  const q = query.trim().toLowerCase();
  // While searching, one flat list ranked by how well the name matches
  // so the team typed lands at the top.
  const results = !q ? [] : options
    .map((o, i) => ({ ...o, i, rank: matchRank(o.name, q) }))
    .filter((o) => o.rank !== null)
    .sort((a, b) => a.rank! - b.rank! || a.i - b.i);
  const noResults = !!q && results.length === 0;

  // Keyboard-highlighted result; resets to the best match on every keystroke.
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listRef.current?.querySelector(".tc-teamselect-opt.active")?.scrollIntoView({ block: "nearest" });
  }, [active, query]);

  function onSearchKey(e: React.KeyboardEvent) {
    if (e.key === "Escape") setOpen(false);
    else if (e.key === "ArrowDown" && results.length) { e.preventDefault(); setActive((a) => Math.min(a + 1, results.length - 1)); }
    else if (e.key === "ArrowUp" && results.length) { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
    else if (e.key === "Enter" && results[active]) { e.preventDefault(); pick(results[active].id); }
  }

  const selectedLabel = value === "" ? null
    : options.find((o) => o.id === value)?.name ?? teams.find((t) => t.id === value)?.name ?? null;

  function pick(id: string) {
    onChange(id);
    setOpen(false);
  }

  return (
    <div ref={rootRef} style={{ position: "relative", display: "inline-block" }}>
      <button
        type="button"
        className="tc-teamselect-trigger"
        style={style}
        onClick={() => { setOpen((v) => !v); setQuery(""); setActive(0); setShowAll(false); }}
        onKeyDown={(e) => { if (e.key === "Escape") setOpen(false); }}
      >
        <span className={selectedLabel ? undefined : "tc-teamselect-placeholder"}>{selectedLabel ?? placeholder}</span>
        <ChevronDown size={14} style={{ opacity: 0.6, flexShrink: 0, transition: "transform .15s", transform: open ? "rotate(180deg)" : undefined }} />
      </button>

      {open && (
        <div className="tc-teamselect-panel">
          <div className="tc-teamselect-search">
            <Search size={13} style={{ opacity: 0.5, flexShrink: 0 }} />
            <input
              ref={searchRef}
              value={query}
              onChange={(e) => { setQuery(e.target.value); setActive(0); }}
              onKeyDown={onSearchKey}
              placeholder="Search teams…"
              aria-label="Search teams"
            />
          </div>
          <div ref={listRef} className="tc-teamselect-list">
            {q ? (
              <>
                {results.map((o, i) => (
                  <TeamOption key={o.id} opt={o} q={q} selected={value === o.id} active={i === active}
                    onPick={() => pick(o.id)} onHover={() => setActive(i)} />
                ))}
                {noResults && (
                  <div className="tc-teamselect-empty">
                    {restricted ? <>No team still in the running matches &quot;{query}&quot;</> : <>No teams match &quot;{query}&quot;</>}
                  </div>
                )}
              </>
            ) : (
              <>
                <div className={`tc-teamselect-opt ${value === "" ? "on" : ""}`} onClick={() => pick("")}>
                  <span className="tc-teamselect-placeholder">{placeholder}</span>
                </div>
                {winnerIds.size > 0 && <div className="tc-teamselect-group">{restrictTo ? `Winners of ${restrictTo.prevLabel}` : "Winners"}</div>}
                {restricted && winnerIds.size === 0 && (
                  <div className="tc-teamselect-empty">No {restrictTo.prevLabel} winners yet. Record those results first.</div>
                )}
                {options.filter((o) => o.won).map((o) => (
                  <TeamOption key={o.id} opt={o} q="" selected={value === o.id} onPick={() => pick(o.id)} />
                ))}
                {options.some((o) => !o.won) && (
                  <div className="tc-teamselect-group">
                    {restricted ? "Entering this round" : winnerIds.size > 0 ? "Other teams" : "All confirmed teams"}
                  </div>
                )}
                {options.filter((o) => !o.won).map((o) => (
                  <TeamOption key={o.id} opt={o} q="" selected={value === o.id} onPick={() => pick(o.id)} />
                ))}
              </>
            )}
            {restrictTo && (
              <button type="button" className="tc-teamselect-toggle" onClick={() => { setShowAll((v) => !v); setActive(0); }}>
                {showAll ? "Show only teams still in the running" : "Show all teams"}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default function FixturesTab({
  tournament, teams, matches,
}: {
  tournament: Tournament;
  teams: TournamentTeam[]; // confirmed teams only
  matches: TournamentMatch[];
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [err, setErr] = useState<string | null>(null);
  const [recordingStats, setRecordingStats] = useState<TournamentMatch | null>(null);
  const [mode, setMode] = useState<"choose" | "manual" | "auto">("choose");
  const [addOpen, setAddOpen] = useState(false);
  const [regenMsg, setRegenMsg] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [editingRound, setEditingRound] = useState<string | null>(null);
  const [roundLabelDraft, setRoundLabelDraft] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkStatus, setBulkStatus] = useState<SettableStatus>("scheduled");
  const [showBulkReschedule, setShowBulkReschedule] = useState(false);
  const [bulkDate, setBulkDate] = useState("");
  const [bulkTime, setBulkTime] = useState("17:00");
  const [bulkCourt, setBulkCourt] = useState("");
  const errRef = useRef<HTMLDivElement | null>(null);
  const sportKind = getSportKind(tournament.sport);
  // sports with an event scorer (basketball …) are scored live from
  // /score, not with the football +1 buttons; their stats come from it too
  const liveScoringHref = sportKeyFor(tournament.sport) ? `/tournaments/${tournament.id}/score` : null;
  const scheme = standingsScheme(tournament.sport, tournament.scoring_rules);
  const drawless = !scheme.draws;
  // what a drawless sport's final score is: basketball plays overtime, set and game sports count sets or games
  const drawlessHint = /basketball/i.test(tournament.sport) ? "after overtime" : scheme.forName.toLowerCase();
  // basketball: each match is scored live in the scorer, entered as a box score, or neither yet.
  // Only one of those can hold its result, so the row offers what fits (see MatchRow).
  const basketball = sportKeyFor(tournament.sport) === "basketball";
  const volleyball = sportKeyFor(tournament.sport) === "volleyball";
  // futsal: a match is scored goal by goal in the live scorer, or its final score is typed here afterwards
  const futsal = sportKeyFor(tournament.sport) === "futsal";
  const [vbEntry, setVbEntry] = useState<TournamentMatch | null>(null);
  const [bbModes, setBbModes] = useState<Record<string, { contestId: string; mode: "box" | "live" }>>({});
  // cricket too: a match in the live scorer keeps its result there
  const tracksScorer = basketball || volleyball || futsal || sportKind === "cricket";
  const [boxScoring, setBoxScoring] = useState<{ match: TournamentMatch; prefill: { a: number | null; b: number | null } } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!tracksScorer) return;
    let stale = false;
    basketballScoringModes(tournament.id).then((res) => { if (!stale && !isActionError(res)) setBbModes(res); }).catch(() => { /* scoring tables unavailable: quick entry only */ });
    return () => { stale = true; };
  }, [tracksScorer, tournament.id, matches]);
  const bbFor = (m: TournamentMatch) => {
    if (!basketball && !volleyball) return null;
    const c = bbModes[m.id];
    return {
      mode: c?.mode ?? ("none" as const),
      scorerHref: c ? `/tournaments/${tournament.id}/score/${c.contestId}` : null,
      centreHref: c ? `/tournaments/${tournament.id}/live/${c.contestId}` : null,
    };
  };

  // The error banner sits at the top of a card that can scroll for a
  // while (many rounds/matches) — an action taken far down the list
  // otherwise fails silently as far as the admin can see, since the
  // message renders somewhere they've already scrolled past.
  useEffect(() => {
    if (err) errRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [err]);

  const teamsById = new Map(teams.map((t) => [t.id, t.name]));
  const teamName = (id: string | null) => (id ? teamsById.get(id) ?? "Unknown" : "TBD");

  const filteredMatches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return matches;
    return matches.filter((m) => {
      const haystack = [
        teamName(m.team_a_id), teamName(m.team_b_id), m.round_label,
        m.group_name ?? "", m.court_label ?? "", m.status,
      ].join(" ").toLowerCase();
      return haystack.includes(q);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [matches, query, teams]);

  function run(action: () => Promise<unknown>) {
    setErr(null);
    startTransition(async () => {
      const res = await action();
      if (isActionError(res)) { setErr(friendlyTournamentError(res.message)); return; }
      router.refresh();
    });
  }

  // Fans a bulk action out over every selected match individually — the
  // existing per-match RPCs (setMatchStatus, deleteMatch, setMatchTime)
  // already enforce the same permission/validation rules one at a time,
  // so this reuses them instead of adding new bulk-specific SQL.
  function runBulk(ids: string[], action: (id: string) => Promise<unknown>) {
    setErr(null);
    startTransition(async () => {
      const results = await Promise.all(ids.map((id) => action(id)));
      const failed = results.filter(isActionError);
      if (failed.length) {
        setErr(
          failed.length === ids.length
            ? failed[0].message
            : `${failed.length} of ${ids.length} failed: ${failed[0].message}`
        );
      }
      setSelected(new Set());
      router.refresh();
    });
  }

  function toggleSelected(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  const registrationClosed = tournament.status === "registration_closed" || tournament.status === "live";
  const canAddMatches = registrationClosed && teams.length >= 1;
  const canGenerateBracket =
    tournament.format === "knockout" && tournament.status === "registration_closed" && matches.length === 0 && teams.length >= 2;
  // Groups done (or under way): offer to build the linked knockout
  // bracket from the standings, once, before any knockout match exists.
  const groupMatches = matches.filter((m) => m.stage === "group");
  const groupsLeft = groupMatches.filter((m) => !DONE.has(m.status)).length;
  const canGenerateKnockout =
    tournament.format === "group_knockout" && tournament.status === "live"
    && groupMatches.length > 0 && !matches.some((m) => m.stage === "knockout");
  const [advancePerGroup, setAdvancePerGroup] = useState("2");
  const [pickQualifiers, setPickQualifiers] = useState(false);
  const volleyballTables = async (groups: string[]) => {
    const facts = await getVolleyballMatchFacts(tournament.id);
    return groups.map((g) => computeVolleyballStandings(matches, teams, tournament.scoring_rules, g, isActionError(facts) ? {} : facts) as TournamentStanding[]);
  };

  if (!canAddMatches && matches.length === 0) {
    return (
      <div className="tc-empty">
        {!registrationClosed
          ? "Close registration to start adding matches."
          : "Registration is closed, but no team is confirmed yet. Approve at least one team's payment (or add a walk-in team) before fixtures can be added."}
      </div>
    );
  }

  const rounds = new Map<string, TournamentMatch[]>();
  for (const m of filteredMatches) {
    if (!rounds.has(m.round_label)) rounds.set(m.round_label, []);
    rounds.get(m.round_label)!.push(m);
  }
  // Linked knockout rounds in bracket order; everything else as loaded.
  const positions = bracketPositions(matches);
  for (const [label, ms] of rounds) rounds.set(label, sortByBracket(ms, positions));
  // The bracket neighbours of a match (whole round, not just the search
  // hits), for moving it up or down a place.
  const neighbours = (m: TournamentMatch) => {
    if (!positions.has(m.id)) return { up: null, down: null };
    const round = sortByBracket(matches.filter((x) => x.stage === m.stage && x.round_label === m.round_label), positions);
    const i = round.findIndex((x) => x.id === m.id);
    return { up: round[i - 1] ?? null, down: round[i + 1] ?? null };
  };

  const REGEN_MESSAGES: Record<string, string> = {
    REBUILT: "Fixtures rebuilt from the current team list.",
    NO_MATCHES: "Nothing to regenerate. No bracket/schedule exists yet.",
    ALREADY_PLAYED: "Not regenerated. A match already has a result, which would be lost.",
    TEAMS_NOT_GROUPED: "Not regenerated. A confirmed team hasn't been assigned a group yet.",
  };

  function runRegenerate() {
    if (!window.confirm("Rebuild fixtures from the current confirmed team list? This only proceeds if no match has a result yet.")) return;
    setErr(null);
    setRegenMsg(null);
    startTransition(async () => {
      const res = await regenerateTournamentFixtures(tournament.id);
      if (isActionError(res)) { setErr(friendlyTournamentError(res.message)); return; }
      setRegenMsg(REGEN_MESSAGES[res] ?? res);
      router.refresh();
    });
  }

  return (
    <div className="tc-card">
      <div className="tc-card-t" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
        Fixtures
        {matches.length > 0 && (
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
              <Search size={14} style={{ position: "absolute", left: 8, opacity: 0.5, pointerEvents: "none" }} />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search fixtures…"
                aria-label="Search fixtures by team, round, or status"
                style={{ ...inputStyle, paddingLeft: 26, fontSize: 12, width: 180 }}
              />
            </div>
            <button className="tc-btn" disabled={pending} style={{ padding: "6px 10px", fontSize: 12 }} onClick={runRegenerate}>
              Regenerate fixtures
            </button>
          </div>
        )}
      </div>
      <div className="tc-card-sub">
        {canGenerateBracket && mode === "choose"
          ? "Choose how you'd like to build the bracket."
          : "Add each match by hand: pick both teams, a round, and (optionally) a group. Set the date/time per match once it's added."}
      </div>
      {regenMsg && <div className="tc-card-sub" style={{ marginBottom: 10 }}>{regenMsg}</div>}
      {err && <div ref={errRef} className="tc-err">{err}</div>}
      {notice && (
        <div className="tc-err" role="status">
          {notice}{" "}
          <button className="tc-btn" style={{ padding: "2px 8px", fontSize: 11 }} onClick={() => setNotice(null)}>Dismiss</button>
        </div>
      )}

      {filteredMatches.length > 0 && (
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
            <input
              type="checkbox"
              aria-label="Select all fixtures"
              checked={selected.size > 0 && filteredMatches.every((m) => selected.has(m.id))}
              ref={(el) => {
                if (el) el.indeterminate = selected.size > 0 && !filteredMatches.every((m) => selected.has(m.id));
              }}
              onChange={(e) => setSelected(e.target.checked ? new Set(filteredMatches.map((m) => m.id)) : new Set())}
            />
            Select all{query.trim() ? " (search results)" : ""}
          </label>
          {selected.size > 0 && (
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span className="tc-dim" style={{ fontSize: 12 }}>{selected.size} selected</span>
              <button className="tc-btn" disabled={pending} style={{ padding: "5px 8px", fontSize: 11.5 }} onClick={() => setSelected(new Set())}>
                Clear
              </button>
              <select
                value={bulkStatus} disabled={pending} aria-label="Bulk status"
                onChange={(e) => setBulkStatus(e.target.value as SettableStatus)}
                style={{ ...inputStyle, padding: "5px 6px", fontSize: 11.5 }}
              >
                {STATUS_OPTIONS.map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
              </select>
              <button
                className="tc-btn" disabled={pending} style={{ padding: "5px 8px", fontSize: 11.5 }}
                onClick={() => {
                  const ids = [...selected];
                  if (!window.confirm(`Set status to "${STATUS_LABEL[bulkStatus]}" for ${ids.length} selected match${ids.length > 1 ? "es" : ""}?`)) return;
                  runBulk(ids, (id) => setMatchStatus(id, bulkStatus));
                }}
              >
                Set status
              </button>
              <button
                className="tc-btn" disabled={pending} style={{ padding: "5px 8px", fontSize: 11.5 }}
                onClick={() => setShowBulkReschedule((v) => !v)}
              >
                Reschedule…
              </button>
              <button
                className="tc-btn" disabled={pending} style={{ padding: "5px 8px", fontSize: 11.5, color: "#ef4444" }}
                onClick={() => {
                  const ids = [...selected];
                  if (!window.confirm(`Delete ${ids.length} selected match${ids.length > 1 ? "es" : ""}? This can't be undone.`)) return;
                  runBulk(ids, (id) => deleteMatch(id));
                }}
              >
                <Trash2 size={12} style={{ verticalAlign: -2, marginRight: 4 }} />
                Delete
              </button>
            </div>
          )}
          {selected.size > 0 && showBulkReschedule && (
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", width: "100%" }}>
              <input type="date" value={bulkDate} onChange={(e) => setBulkDate(e.target.value)} style={inputStyle} aria-label="Bulk date" />
              <input type="time" value={bulkTime} onChange={(e) => setBulkTime(e.target.value)} style={inputStyle} aria-label="Bulk time" />
              <input
                value={bulkCourt} onChange={(e) => setBulkCourt(e.target.value)} placeholder="Court (optional)"
                style={{ ...inputStyle, width: 140 }} aria-label="Bulk court"
              />
              <button
                className="tc-btn primary" disabled={pending || !bulkDate} style={{ padding: "5px 8px", fontSize: 11.5 }}
                onClick={() => {
                  const ids = [...selected];
                  if (!window.confirm(`Set the date/time${bulkCourt.trim() ? " and court" : ""} for ${ids.length} selected match${ids.length > 1 ? "es" : ""}?`)) return;
                  runBulk(ids, (id) => setMatchTime(id, ktmIso(bulkDate, bulkTime), null, bulkCourt.trim() || undefined, undefined));
                  setShowBulkReschedule(false);
                }}
              >
                Apply
              </button>
            </div>
          )}
        </div>
      )}

      {volleyball && tournament.format === "group_knockout" && tournament.status === "registration_closed" && teams.length > 0 && (
        <VolleyballGroups teams={teams} pending={pending} onSave={(groups) => run(async () => {
          for (const [i, t] of teams.entries()) {
            const res = await setTeamSeed(t.id, t.seed ?? i + 1, groups[t.id] || undefined);
            if (isActionError(res)) return res;
          }
          return null;
        })} />
      )}

      {canGenerateKnockout && (
        <div className="tc-card" style={{ marginBottom: 16 }}>
          <div style={{ fontWeight: 700, fontSize: 15, marginBottom: 6 }}>Generate the knockout stage</div>
          <div className="tc-card-sub" style={{ marginBottom: 10 }}>
            Builds the bracket from the group standings, all the way to the Final, and moves each winner on automatically.
            Group winners play a runner-up from another group, and two teams from the same group can only meet again in the Final.
          </div>
          {volleyball && !teams.some((t) => t.group_name) ? (
            <div className="tc-dim" style={{ fontSize: 13 }}>
              These teams weren&apos;t put into groups before the first match, so the bracket can&apos;t be built from the groups. Add the knockout matches by hand below, then enter each next round&apos;s teams yourself.
            </div>
          ) : pickQualifiers ? (
            <QualifierPicker
              tournamentId={tournament.id} teams={teams} perGroup={Math.max(1, Number(advancePerGroup) || 2)} groupsLeft={groupsLeft} pending={pending}
              onGenerate={(picks) => run(() => generateKnockoutFromPicks(tournament.id, picks))}
              onCancel={() => setPickQualifiers(false)}
              loadTables={volleyball ? volleyballTables : undefined}
            />
          ) : (
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
              Teams through from each group
              <input
                type="number" min={1} value={advancePerGroup} onChange={(e) => setAdvancePerGroup(e.target.value)}
                style={{ ...inputStyle, width: 60 }} aria-label="Teams through from each group"
              />
            </label>
            <button
              className="tc-btn primary" disabled={pending || groupsLeft > 0 || !(Number(advancePerGroup) >= 1)}
              onClick={() => {
                if (!window.confirm(`Generate the knockout stage with the top ${advancePerGroup} of each group?`)) return;
                if (volleyball) {
                  // the volleyball table decides who goes through, not tournament_standings()
                  run(async () => {
                    const groups = [...new Set(teams.map((t) => t.group_name).filter((g): g is string => !!g))].sort();
                    const tables = await volleyballTables(groups);
                    const picks: Record<string, string[]> = {};
                    groups.forEach((g, i) => { picks[g] = (tables[i] as TournamentStanding[]).slice(0, Number(advancePerGroup)).map((r) => r.team_id); });
                    return generateKnockoutFromPicks(tournament.id, picks);
                  });
                  return;
                }
                run(() => generateKnockoutFromGroups(tournament.id, Number(advancePerGroup)));
              }}
            >
              Generate knockout stage
            </button>
            {groupsLeft > 0 && (
              <span className="tc-dim" style={{ fontSize: 12 }}>
                {groupsLeft} group {groupsLeft === 1 ? "match needs" : "matches need"} a result first.
              </span>
            )}
          </div>
          )}
          {!pickQualifiers ? (
            <button className="tc-btn" disabled={pending} style={{ marginTop: 10, padding: "6px 10px", fontSize: 12 }} onClick={() => setPickQualifiers(true)}>
              Choose the qualifiers yourself
            </button>
          ) : null}
        </div>
      )}

      {canGenerateBracket && mode === "choose" ? (
        <FixtureModeChooser onChoose={setMode} />
      ) : (
        <>
          {canGenerateBracket && mode === "auto" && (
            <>
              <GenerateBracketPanel
                teams={teams} pending={pending}
                onSeed={(teamId, seed) => run(() => setTeamSeed(teamId, seed))}
                onGenerate={() => {
                  if (!window.confirm(`Auto-generate the bracket for ${teams.length} teams? Byes are assigned automatically for any round that doesn't divide evenly. You can still edit any match by hand afterwards.`)) return;
                  run(() => generateKnockoutBracket(tournament.id));
                }}
              />
              <button className="tc-btn" disabled={pending} style={{ padding: "6px 10px", fontSize: 12, marginTop: -4, marginBottom: 16 }} onClick={() => setMode("choose")}>
                ‹ Choose a different way to build this
              </button>
            </>
          )}

          {canAddMatches && (!canGenerateBracket || mode === "manual") && (
            <>
              {/* on a phone the form waits behind a button, so the matches come first */}
              <button className="tc-btn tc-fx-add-toggle" onClick={() => setAddOpen((v) => !v)}>{addOpen ? "Close" : "+ Add a match"}</button>
              <div className={`tc-fx-addwrap${addOpen ? " open" : ""}`}>
              <AddMatchForm
                tournament={tournament} teams={teams} matches={matches} teamName={teamName} pending={pending}
                onAdd={(input) => run(() => createMatch(input))}
              />
              </div>
              {canGenerateBracket && (
                <button className="tc-btn" disabled={pending} style={{ padding: "6px 10px", fontSize: 12, marginTop: -8, marginBottom: 16 }} onClick={() => setMode("choose")}>
                  ‹ Choose a different way to build this
                </button>
              )}
            </>
          )}
        </>
      )}

      {matches.length === 0 ? (
        <div className="tc-empty">No matches added yet.</div>
      ) : filteredMatches.length === 0 ? (
        <div className="tc-empty">No fixtures match your search.</div>
      ) : (
        [...rounds.entries()].map(([label, ms]) => (
          <div key={label} style={{ marginBottom: 26 }}>
            {editingRound === label ? (
              <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8 }}>
                <input
                  value={roundLabelDraft}
                  onChange={(e) => setRoundLabelDraft(e.target.value)}
                  style={{ ...inputStyle, fontWeight: 700, width: 200 }}
                  aria-label="Round name"
                  autoFocus
                />
                <button
                  className="tc-btn primary" disabled={pending} style={{ padding: "5px 8px", fontSize: 11.5 }}
                  onClick={() => {
                    if (!roundLabelDraft.trim() || roundLabelDraft.trim() === label) { setEditingRound(null); return; }
                    run(() => renameRound(tournament.id, label, roundLabelDraft.trim()));
                    setEditingRound(null);
                  }}
                >
                  Save
                </button>
                <button className="tc-btn" disabled={pending} style={{ padding: "5px 8px", fontSize: 11.5 }} onClick={() => setEditingRound(null)}>
                  Cancel
                </button>
              </div>
            ) : (
              <div className="tc-card-sub" style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 700, opacity: 0.8, marginBottom: 8 }}>
                {label}
                <button
                  aria-label={`Rename ${label}`} disabled={pending}
                  onClick={() => { setRoundLabelDraft(label); setEditingRound(label); }}
                  style={{ background: "none", border: "none", color: "inherit", opacity: 0.5, cursor: "pointer", padding: 2, display: "flex" }}
                >
                  <Pencil size={12} />
                </button>
              </div>
            )}
            {canAddMatches && (
              <RoundAddMatch
                tournament={tournament} teams={teams} matches={matches} teamName={teamName} pending={pending}
                stage={ms[0].stage} round={ms[0].round} roundLabel={label} groupName={ms[0].group_name}
                onAdd={(input) => run(() => createMatch(input))}
              />
            )}
            <table className="tc-table tc-fx">
              <thead>
                <tr>
                  <th>
                    <input
                      type="checkbox"
                      aria-label={`Select all matches in ${label}`}
                      checked={ms.length > 0 && ms.every((m) => selected.has(m.id))}
                      ref={(el) => {
                        if (el) el.indeterminate = ms.some((m) => selected.has(m.id)) && !ms.every((m) => selected.has(m.id));
                      }}
                      onChange={(e) =>
                        setSelected((prev) => {
                          const next = new Set(prev);
                          for (const m of ms) { if (e.target.checked) next.add(m.id); else next.delete(m.id); }
                          return next;
                        })
                      }
                    />
                  </th>
                  <th>Match</th><th>When</th><th>Score</th><th></th>
                </tr>
              </thead>
              <tbody>
                {ms.map((m) => { const nb = neighbours(m); return (
                  <MatchRow
                    // Score in the key so the row's inputs pick up a live score
                    // saved elsewhere (another admin, or the +1 buttons) after refresh.
                    key={`${m.id}:${m.status}:${m.score_a}:${m.score_b}`} match={m} teams={teams} matches={matches} teamName={teamName} pending={pending}
                    sportKind={sportKind}
                    liveScoringHref={liveScoringHref}
                    basketball={bbFor(m)}
                    futsal={futsal}
                    scoredLive={(sportKind === "cricket" || futsal) && bbModes[m.id] ? { scorerHref: `/tournaments/${tournament.id}/score/${bbModes[m.id].contestId}`, centreHref: `/tournaments/${tournament.id}/live/${bbModes[m.id].contestId}` } : null}
                    onOpenScorer={() => run(async () => {
                      const c = await openMatchContest(m.id);
                      if (!isActionError(c)) router.push(`/tournaments/${tournament.id}/score/${c.id}`);
                      return c;
                    })}
                    volleyball={volleyball}
                    onBoxScore={(typed) => (volleyball ? setVbEntry(m) : setBoxScoring({ match: m, prefill: typed ?? { a: m.score_a, b: m.score_b } }))}
                    drawless={drawless}
                    drawlessHint={drawlessHint}
                    selected={selected.has(m.id)}
                    onToggleSelect={() => toggleSelected(m.id)}
                    onResult={(a, b, winnerId, et, pens, confirmCascade) => run(() => recordMatchResult(m.id, a, b, winnerId, et, pens, confirmCascade))}
                    onLiveScore={(a, b) => run(() => updateLiveScore(m.id, a, b))}
                    onCricketResult={(runsA, wicketsA, oversA, runsB, wicketsB, oversB, winnerId, toss, targetRuns, confirmCascade) =>
                      run(() => recordCricketResult(m.id, runsA, wicketsA, oversA, runsB, wicketsB, oversB, winnerId, toss, targetRuns, confirmCascade))
                    }
                    onRecordStats={() => setRecordingStats(m)}
                    onSetTime={(startsAt, endsAt, courtLabel, notes) => run(() => setMatchTime(m.id, startsAt, endsAt, courtLabel, notes))}
                    onSetStatus={(status) => run(() => setMatchStatus(m.id, status))}
                    onUpdateTeams={(teamAId, teamBId) => run(() => updateMatchTeams(m.id, teamAId, teamBId))}
                    onDelete={() => {
                      const note = m.winner_team_id && m.next_match_id
                        ? ` ${teamName(m.winner_team_id)} already advanced from this match. That will be reset too.`
                        : "";
                      if (!window.confirm(`Delete ${teamName(m.team_a_id)} vs ${teamName(m.team_b_id)}? This can't be undone.${note}`)) return;
                      run(() => deleteMatch(m.id));
                    }}
                    onMoveUp={nb.up ? () => run(() => swapBracketSlots(m.id, nb.up!.id)) : undefined}
                    onMoveDown={nb.down ? () => run(() => swapBracketSlots(m.id, nb.down!.id)) : undefined}
                  />
                ); })}
              </tbody>
            </table>
          </div>
        ))
      )}

      {vbEntry && (
        <VolleyballResultModal
          match={vbEntry}
          onClose={() => setVbEntry(null)}
          onSaved={(warning) => { setVbEntry(null); setNotice(warning); router.refresh(); }}
        />
      )}

      {boxScoring && (
        <BasketballBoxScoreModal
          match={boxScoring.match}
          teamName={teamName}
          prefill={boxScoring.prefill}
          onClose={() => setBoxScoring(null)}
          onSaved={(warning) => { setBoxScoring(null); setNotice(warning); router.refresh(); }}
        />
      )}

      {recordingStats && (
        sportKind === "cricket" ? (
          <CricketPlayerStatsModal
            match={recordingStats}
            teamName={teamName}
            onClose={() => setRecordingStats(null)}
            onSaved={() => { setRecordingStats(null); router.refresh(); }}
          />
        ) : (
          <MatchPlayerStatsModal
            match={recordingStats}
            teamName={teamName}
            yellowCardFine={tournament.yellow_card_fine}
            redCardFine={tournament.red_card_fine}
            onClose={() => setRecordingStats(null)}
            onSaved={() => { setRecordingStats(null); router.refresh(); }}
          />
        )
      )}
    </div>
  );
}

// The very first decision on an empty knockout bracket: build it by
// hand, or let the server auto-pair seeded teams into a full tree.
// Shown only while nothing exists yet — once a single match is added
// either way, this never comes back for this tournament.
function FixtureModeChooser({ onChoose }: { onChoose: (mode: "manual" | "auto") => void }) {
  return (
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12, marginTop: 12, marginBottom: 20 }}>
      <button
        onClick={() => onChoose("manual")}
        style={{
          textAlign: "left", cursor: "pointer", border: "1px solid rgba(242,237,230,0.14)", borderRadius: 14,
          padding: 18, background: "rgba(242,237,230,0.04)", color: "inherit", font: "inherit",
        }}
      >
        <div style={{ fontWeight: 700, fontSize: 15, marginBottom: 6 }}>Build it manually</div>
        <div className="tc-dim" style={{ fontSize: 12.5, lineHeight: 1.5 }}>
          You pick every matchup, round by round. Full control over pairings, byes, and seeding order.
        </div>
      </button>
      <button
        onClick={() => onChoose("auto")}
        style={{
          textAlign: "left", cursor: "pointer", border: "1px solid rgba(0,98,65,0.35)", borderRadius: 14,
          padding: 18, background: "rgba(0,98,65,0.08)", color: "inherit", font: "inherit",
        }}
      >
        <div style={{ fontWeight: 700, fontSize: 15, marginBottom: 6 }}>Auto-generate the bracket</div>
        <div className="tc-dim" style={{ fontSize: 12.5, lineHeight: 1.5 }}>
          Set seeds (optional), then the full knockout tree is built for you, with byes assigned automatically. You can still edit any match by hand afterwards.
        </div>
      </button>
    </div>
  );
}

const STAGE_LABELS: Record<"group" | "league" | "knockout", string> = {
  group: "Group stage", league: "League", knockout: "Knockout",
};

function AddMatchForm({ tournament, teams, matches, teamName, pending, onAdd }: {
  tournament: Tournament;
  teams: TournamentTeam[];
  matches: TournamentMatch[];
  teamName: (id: string | null) => string;
  pending: boolean;
  onAdd: (input: {
    tournamentId: string; stage: "group" | "league" | "knockout"; round: number;
    roundLabel: string; teamAId: string; teamBId?: string; groupName?: string;
  }) => void;
}) {
  const fixedStage: "group" | "league" | "knockout" | null =
    tournament.format === "league" ? "league" : tournament.format === "knockout" ? "knockout" : null;
  const [stage, setStage] = useState<"group" | "league" | "knockout">(fixedStage ?? "group");
  const [teamAId, setTeamAId] = useState("");
  const [teamBId, setTeamBId] = useState("");
  const [groupName, setGroupName] = useState("");
  const [round, setRound] = useState(() => (matches.length ? Math.max(...matches.map((m) => m.round)) : 1));
  const [roundLabel, setRoundLabel] = useState("");
  const [localErr, setLocalErr] = useState<string | null>(null);

  // A later knockout round lists only the previous round's winners
  // ("Show all teams" in the picker still reaches every confirmed team,
  // for fixing up a bye or a seed placement). Otherwise every team.
  const prevWinners = previousRoundWinners(matches, teams, teamName, stage, round);
  const winners = prevWinners?.winners ?? winnerOptions(matches, teamName);

  function submit() {
    if (!teamAId) { setLocalErr("Pick team A."); return; }
    if (teamBId && teamBId === teamAId) { setLocalErr("Pick two different teams."); return; }
    if (!roundLabel.trim()) { setLocalErr("Name this round (e.g. Quarterfinal, Matchday 3)."); return; }
    if (stage === "group" && !groupName.trim()) { setLocalErr("Enter a group name."); return; }
    setLocalErr(null);
    onAdd({
      tournamentId: tournament.id, stage, round, roundLabel: roundLabel.trim(),
      teamAId, teamBId: teamBId || undefined, groupName: stage === "group" ? groupName.trim() : undefined,
    });
    setTeamAId(""); setTeamBId("");
  }

  return (
    <div style={{ background: "rgba(0,98,65,0.06)", borderRadius: 12, padding: 16, marginTop: 12, marginBottom: 20 }}>
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end" }}>
        {!fixedStage && (
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span className="tc-dim" style={{ fontSize: 11 }}>Stage</span>
            <select value={stage} onChange={(e) => setStage(e.target.value as typeof stage)} style={{ ...inputStyle, width: 130 }}>
              <option value="group">{STAGE_LABELS.group}</option>
              <option value="knockout">{STAGE_LABELS.knockout}</option>
            </select>
          </label>
        )}
        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span className="tc-dim" style={{ fontSize: 11 }}>Team A</span>
          <TeamSelect
            value={teamAId} onChange={setTeamAId} teams={teams} winners={winners} restrictTo={prevWinners}
            excludeId={teamBId || undefined} placeholder="Select…" style={{ ...inputStyle, width: 190 }}
          />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span className="tc-dim" style={{ fontSize: 11 }}>Team B</span>
          <TeamSelect
            value={teamBId} onChange={setTeamBId} teams={teams} winners={winners} restrictTo={prevWinners}
            excludeId={teamAId || undefined} placeholder="TBD / bye" style={{ ...inputStyle, width: 190 }}
          />
        </label>
        {stage === "group" && (
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span className="tc-dim" style={{ fontSize: 11 }}>Group</span>
            <input value={groupName} onChange={(e) => setGroupName(e.target.value)} placeholder="A" style={{ ...inputStyle, width: 60 }} />
          </label>
        )}
        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span className="tc-dim" style={{ fontSize: 11 }}>Round #</span>
          <input type="number" min={1} value={round} onChange={(e) => setRound(Math.max(1, Number(e.target.value)))} style={{ ...inputStyle, width: 60 }} />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span className="tc-dim" style={{ fontSize: 11 }}>Round label</span>
          <input value={roundLabel} onChange={(e) => setRoundLabel(e.target.value)} placeholder="Quarterfinal" style={{ ...inputStyle, width: 140 }} />
        </label>
        <button className="tc-btn primary" disabled={pending} style={{ padding: "9px 14px" }} onClick={submit}>
          <Plus size={14} /> Add match
        </button>
      </div>
      {localErr && <div className="tc-err" style={{ marginTop: 10, marginBottom: 0 }}>{localErr}</div>}
    </div>
  );
}

// Quick "+" to drop one more match straight into a round section
// that already exists, without re-entering its stage/round/label —
// the alternative to AddMatchForm (which is for starting a brand new
// round) for the common case of just adding another game to one
// that's already on the page.
function RoundAddMatch({ tournament, teams, matches, teamName, pending, stage, round, roundLabel, groupName, onAdd }: {
  tournament: Tournament;
  teams: TournamentTeam[];
  matches: TournamentMatch[];
  teamName: (id: string | null) => string;
  pending: boolean;
  stage: "group" | "league" | "knockout";
  round: number;
  roundLabel: string;
  groupName: string | null;
  onAdd: (input: {
    tournamentId: string; stage: "group" | "league" | "knockout"; round: number;
    roundLabel: string; teamAId: string; teamBId?: string; groupName?: string;
  }) => void;
}) {
  const [open, setOpen] = useState(false);
  const [teamAId, setTeamAId] = useState("");
  const [teamBId, setTeamBId] = useState("");
  const [localErr, setLocalErr] = useState<string | null>(null);
  const prevWinners = previousRoundWinners(matches, teams, teamName, stage, round);
  const winners = prevWinners?.winners ?? winnerOptions(matches, teamName);

  if (!open) {
    return (
      <button className="tc-btn" disabled={pending} style={{ padding: "6px 10px", fontSize: 12, marginBottom: 10 }} onClick={() => setOpen(true)}>
        <Plus size={13} /> Add match to {roundLabel}
      </button>
    );
  }

  function submit() {
    if (!teamAId) { setLocalErr("Pick team A."); return; }
    if (teamBId && teamBId === teamAId) { setLocalErr("Pick two different teams."); return; }
    setLocalErr(null);
    onAdd({ tournamentId: tournament.id, stage, round, roundLabel, teamAId, teamBId: teamBId || undefined, groupName: groupName ?? undefined });
    setTeamAId(""); setTeamBId(""); setOpen(false);
  }

  return (
    <div style={{ background: "rgba(0,98,65,0.06)", borderRadius: 12, padding: 12, marginBottom: 10, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
      <TeamSelect value={teamAId} onChange={setTeamAId} teams={teams} winners={winners} restrictTo={prevWinners} excludeId={teamBId || undefined} placeholder="Team A" style={{ ...inputStyle, width: 170 }} />
      <span className="tc-dim">vs</span>
      <TeamSelect value={teamBId} onChange={setTeamBId} teams={teams} winners={winners} restrictTo={prevWinners} excludeId={teamAId || undefined} placeholder="TBD / bye" style={{ ...inputStyle, width: 170 }} />
      <button className="tc-btn primary" disabled={pending || !teamAId} style={{ padding: "6px 10px", fontSize: 12 }} onClick={submit}>Add</button>
      <button className="tc-btn" disabled={pending} style={{ padding: "6px 10px", fontSize: 12 }} onClick={() => { setOpen(false); setLocalErr(null); }}>Cancel</button>
      {localErr && <div className="tc-err" style={{ width: "100%", marginTop: 4, marginBottom: 0 }}>{localErr}</div>}
    </div>
  );
}

// Seed list + one-click auto-build — the alternative to hand-building
// fixtures via AddMatchForm. Byes/pairing/round wiring are all handled
// server-side (generate_knockout_bracket / build_knockout_bracket); this
// panel only collects seeds and fires the RPC.
function GenerateBracketPanel({ teams, pending, onSeed, onGenerate }: {
  teams: TournamentTeam[];
  pending: boolean;
  onSeed: (teamId: string, seed: number) => void;
  onGenerate: () => void;
}) {
  const sorted = [...teams].sort((a, b) => (a.seed ?? 999) - (b.seed ?? 999) || a.name.localeCompare(b.name));
  return (
    <div style={{ background: "rgba(0,98,65,0.06)", borderRadius: 12, padding: 16, marginTop: 12, marginBottom: 12, border: "1px solid rgba(0,98,65,0.15)" }}>
      <div style={{ fontWeight: 700, marginBottom: 4 }}>Generate bracket</div>
      <div className="tc-dim" style={{ fontSize: 12.5, marginBottom: 12 }}>
        Optionally set seeds below (unseeded teams are ordered by signup date), then auto-build the full knockout tree. Byes are assigned automatically. Or skip this and add matches by hand below instead.
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 12, maxWidth: 340 }}>
        {sorted.map((t, i) => (
          <div key={t.id} style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <input
              type="number" min={1} defaultValue={t.seed ?? undefined} placeholder={String(i + 1)}
              onBlur={(e) => { const v = Number(e.target.value); if (v > 0) onSeed(t.id, v); }}
              style={{ ...inputStyle, width: 50 }} aria-label={`${t.name} seed`}
            />
            <span style={{ fontSize: 13.5 }}>{t.name}</span>
          </div>
        ))}
      </div>
      <button className="tc-btn primary" disabled={pending || teams.length < 2} style={{ padding: "9px 14px" }} onClick={onGenerate}>
        Generate bracket ({teams.length} teams)
      </button>
    </div>
  );
}

type SettableStatus = "unscheduled" | "scheduled" | "live" | "postponed" | "cancelled";
const STATUS_OPTIONS: SettableStatus[] = ["unscheduled", "scheduled", "live", "postponed", "cancelled"];
const STATUS_LABEL: Record<SettableStatus, string> = {
  unscheduled: "Unscheduled", scheduled: "Scheduled", live: "Live", postponed: "Postponed", cancelled: "Cancelled",
};

// Which group each team is in. Only before play starts: set_team_seed() takes
// no changes once the first match is added, and the bracket reads these.
function VolleyballGroups({ teams, pending, onSave }: { teams: TournamentTeam[]; pending: boolean; onSave: (groups: Record<string, string>) => void }) {
  const [groups, setGroups] = useState<Record<string, string>>(() => Object.fromEntries(teams.map((t) => [t.id, t.group_name ?? ""])));
  const ready = teams.every((t) => groups[t.id]?.trim());
  return (
    <div className="tc-card" style={{ marginBottom: 16 }}>
      <div style={{ fontWeight: 700, fontSize: 15, marginBottom: 6 }}>Put teams in groups</div>
      <div className="tc-card-sub" style={{ marginBottom: 10 }}>Do this before adding the first match. The table and the knockout stage are built from these groups.</div>
      <div style={{ display: "grid", gap: 8, maxWidth: 360 }}>
        {teams.map((t) => (
          <label key={t.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, fontSize: 13.5 }}>
            {t.name}
            <input value={groups[t.id] ?? ""} placeholder="A" aria-label={`${t.name} group`} style={{ ...inputStyle, width: 70, minHeight: 44, fontSize: 16 }}
              onChange={(e) => setGroups((g) => ({ ...g, [t.id]: e.target.value.toUpperCase() }))} />
          </label>
        ))}
      </div>
      <button className="tc-btn primary" disabled={pending || !ready} style={{ marginTop: 12, padding: "9px 14px", minHeight: 44 }}
        onClick={() => onSave(Object.fromEntries(Object.entries(groups).map(([id, g]) => [id, g.trim()])))}>
        Save groups
      </button>
    </div>
  );
}

function MatchRow({ match, teams, matches, teamName, sportKind, liveScoringHref, basketball, volleyball, futsal, scoredLive, onOpenScorer, onBoxScore, drawless, drawlessHint, onResult, onLiveScore, onCricketResult, onRecordStats, onSetTime, onSetStatus, onUpdateTeams, onDelete, onMoveUp, onMoveDown, pending, selected, onToggleSelect }: {
  match: TournamentMatch;
  teams: TournamentTeam[];
  matches: TournamentMatch[];
  teamName: (id: string | null) => string;
  sportKind: SportKind;
  liveScoringHref: string | null;
  // basketball: how this match is being scored (null for other sports)
  basketball: { mode: "none" | "box" | "live"; scorerHref: string | null; centreHref: string | null } | null;
  // volleyball shares those modes: scored live, or the final set scores entered afterwards
  volleyball: boolean;
  futsal: boolean;
  // cricket and futsal: this match is in the live scorer, which holds its result
  scoredLive: { scorerHref: string; centreHref: string } | null;
  // basketball: open this match in the live scorer
  onOpenScorer: () => void;
  // open the box score, with the score typed so far for the team lines
  onBoxScore: (typed?: { a: number; b: number }) => void;
  // no draws in this sport (basketball): a level score is never a result
  drawless: boolean;
  drawlessHint: string;
  selected: boolean;
  onToggleSelect: () => void;
  onResult: (
    a: number | null, b: number | null, winnerId?: string,
    extraTime?: { scoreA: number; scoreB: number }, penalties?: { scoreA: number; scoreB: number },
    confirmCascade?: boolean
  ) => void;
  onLiveScore: (a: number, b: number) => void;
  onCricketResult: (
    runsA: number, wicketsA: number | null, oversA: number | null,
    runsB: number, wicketsB: number | null, oversB: number | null,
    winnerId?: string, toss?: { winnerTeamId: string; decision: "bat" | "bowl" }, targetRuns?: number,
    confirmCascade?: boolean
  ) => void;
  onRecordStats: () => void;
  onSetTime: (startsAt: string | null, endsAt: string | null, courtLabel?: string, notes?: string) => void;
  onSetStatus: (status: SettableStatus) => void;
  onUpdateTeams: (teamAId: string, teamBId?: string) => void;
  onDelete: () => void;
  // Swap this match's place in the bracket with its neighbour (who it
  // meets next changes; a winner already through moves with it).
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  pending: boolean;
}) {
  // An empty slot fed by an earlier bracket match names that match
  // ("Winner of Afghanistan v Nepal") instead of a bare TBD.
  const positions = useMemo(() => bracketPositions(matches), [matches]);
  const feederB = feederOf(matches, match, "b");
  const feederBPending = !!feederB && !DONE.has(feederB.status);
  const sideName = (slot: "a" | "b") => {
    const id = slot === "a" ? match.team_a_id : match.team_b_id;
    return id ? teamName(id) : slotSource(matches, positions, match, slot, teamName) ?? teamName(null);
  };
  const nextMatch = match.next_match_id ? matches.find((x) => x.id === match.next_match_id) : undefined;
  const nextNumber = nextMatch ? bracketNumber(matches, positions, nextMatch) : null;
  const [editingTime, setEditingTime] = useState(false);
  const [editingTeams, setEditingTeams] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [teamAId, setTeamAId] = useState(match.team_a_id ?? "");
  const [teamBId, setTeamBId] = useState(match.team_b_id ?? "");
  const [dateStr, setDateStr] = useState(toLocalDate(match.starts_at));
  const [timeStr, setTimeStr] = useState(toLocalTime(match.starts_at) || "17:00");
  const [courtLabel, setCourtLabel] = useState(match.court_label ?? "");
  const [notes, setNotes] = useState(match.notes ?? "");
  const [scoreA, setScoreA] = useState(match.score_a?.toString() ?? "");
  const [scoreB, setScoreB] = useState(match.score_b?.toString() ?? "");
  const [scoreAEt, setScoreAEt] = useState(match.score_a_et?.toString() ?? "");
  const [scoreBEt, setScoreBEt] = useState(match.score_b_et?.toString() ?? "");
  const [scoreAPens, setScoreAPens] = useState(match.score_a_pens?.toString() ?? "");
  const [scoreBPens, setScoreBPens] = useState(match.score_b_pens?.toString() ?? "");
  const bothSet = !!match.team_a_id && !!match.team_b_id;
  const done = DONE.has(match.status);
  const live = match.status === "live";
  const saveLabel = done ? "Update score" : live ? "Full-time" : "Save score";

  // Same previous-round rule as AddMatchForm.
  const prevWinners = previousRoundWinners(matches, teams, teamName, match.stage, match.round);
  const winners = prevWinners?.winners ?? winnerOptions(matches, teamName).filter((w) => w.id !== match.winner_team_id);

  // A knockout match can't end level — group/league draws are a valid
  // result on their own. When regulation is tied, reveal extra time;
  // if that's also tied, reveal penalties — same fallback order the
  // server enforces in record_match_result().
  const needsDecisiveWinner = match.stage === "knockout" || drawless;
  const regTied = scoreA !== "" && scoreB !== "" && Number(scoreA) === Number(scoreB);
  const etTied = scoreAEt !== "" && scoreBEt !== "" && Number(scoreAEt) === Number(scoreBEt);
  const showEt = needsDecisiveWinner && regTied && !drawless;
  const showPens = showEt && (etTied || (scoreAEt === "" && scoreBEt === ""));
  const decisive =
    !regTied
    || (scoreAEt !== "" && scoreBEt !== "" && !etTied)
    || (scoreAPens !== "" && scoreBPens !== "" && Number(scoreAPens) !== Number(scoreBPens));
  const canSave = scoreA !== "" && scoreB !== "" && (!needsDecisiveWinner || decisive);

  // The bracket only has a fixed next-match slot to overwrite when this
  // match was created via Generate Bracket (or manually opted in) — most
  // hand-built fixtures have no next_match_id, so this is a no-op for them.
  function computeWinner(): string | null {
    if (scoreA === "" || scoreB === "") return null;
    const a = Number(scoreA), b = Number(scoreB);
    if (a !== b) return a > b ? match.team_a_id : match.team_b_id;
    if (scoreAEt !== "" && scoreBEt !== "") {
      const ae = Number(scoreAEt), be = Number(scoreBEt);
      if (ae !== be) return ae > be ? match.team_a_id : match.team_b_id;
    }
    if (scoreAPens !== "" && scoreBPens !== "") {
      const ap = Number(scoreAPens), bp = Number(scoreBPens);
      if (ap !== bp) return ap > bp ? match.team_a_id : match.team_b_id;
    }
    return null;
  }

  // Only a change of winner unwinds later rounds (same rule as
  // record_match_result): re-saving with the same winner never does,
  // even if the next match's slot was edited by hand.
  function cascadeConflict(winnerId: string | null): TournamentMatch | null {
    if (!winnerId || !match.next_match_id || winnerId === match.winner_team_id) return null;
    const next = matches.find((m) => m.id === match.next_match_id);
    if (!next) return null;
    const currentSlotTeam = match.next_match_slot === "a" ? next.team_a_id : next.team_b_id;
    return currentSlotTeam && currentSlotTeam !== winnerId ? next : null;
  }

  // null: the organiser backed out. Otherwise whether they agreed to
  // reset later rounds, passed on as confirmCascade so the server never
  // resets anything nobody was asked about.
  function confirmCascadeIfNeeded(winnerId: string | null): boolean | null {
    const conflict = cascadeConflict(winnerId);
    if (!conflict) return false;
    const conflictTeam = match.next_match_slot === "a" ? conflict.team_a_id : conflict.team_b_id;
    return window.confirm(
      `${teamName(conflictTeam)} already advanced to ${conflict.round_label} based on the previous result. Changing this will reset that match (and anything it already fed into). Continue?`
    ) || null;
  }

  function save() {
    const et = scoreAEt !== "" && scoreBEt !== "" ? { scoreA: Number(scoreAEt), scoreB: Number(scoreBEt) } : undefined;
    const pens = scoreAPens !== "" && scoreBPens !== "" ? { scoreA: Number(scoreAPens), scoreB: Number(scoreBPens) } : undefined;
    const winner = computeWinner();
    const confirmCascade = confirmCascadeIfNeeded(winner);
    if (confirmCascade === null) return;
    onResult(Number(scoreA), Number(scoreB), undefined, et, pens, confirmCascade);
  }

  return (
    <tr className="tc-fx-row">
      <td className="tc-fx-sel">
        <input type="checkbox" aria-label={`Select ${teamName(match.team_a_id)} vs ${teamName(match.team_b_id)}`} checked={selected} onChange={onToggleSelect} />
      </td>
      <td className="tc-fx-match">
        {editingTeams ? (
          <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
            <TeamSelect
              value={teamAId} onChange={setTeamAId} teams={teams} winners={winners} restrictTo={prevWinners}
              excludeId={teamBId || undefined} placeholder="Team A" style={{ ...inputStyle, width: 160 }}
            />
            <span className="tc-dim">vs</span>
            <TeamSelect
              value={teamBId} onChange={setTeamBId} teams={teams} winners={winners} restrictTo={prevWinners}
              excludeId={teamAId || undefined} placeholder="TBD / bye" style={{ ...inputStyle, width: 160 }}
            />
            <button
              className="tc-btn primary" disabled={pending || !teamAId} style={{ padding: "5px 8px", fontSize: 11.5 }}
              onClick={() => {
                if (done && !window.confirm(`This match is already decided. Changing the teams will undo the result${match.next_match_id ? " and reset anything it already fed into" : ""}. Continue?`)) return;
                onUpdateTeams(teamAId, teamBId || undefined);
                setEditingTeams(false);
              }}
            >
              Save
            </button>
            <button className="tc-btn" disabled={pending} style={{ padding: "5px 8px", fontSize: 11.5 }} onClick={() => setEditingTeams(false)}>Cancel</button>
          </div>
        ) : (
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <div style={{ fontWeight: 600 }}>{sideName("a")} <span className="tc-dim">vs</span> {sideName("b")}</div>
            <button
              aria-label="Edit teams" disabled={pending}
              onClick={() => { setTeamAId(match.team_a_id ?? ""); setTeamBId(match.team_b_id ?? ""); setEditingTeams(true); }}
              style={{ background: "none", border: "none", color: "inherit", opacity: 0.5, cursor: "pointer", padding: 2, display: "flex" }}
            >
              <Pencil size={12} />
            </button>
            {(onMoveUp || onMoveDown) && (
              <>
                <button
                  aria-label="Move up in the bracket" title="Move up in the bracket" disabled={pending || !onMoveUp} onClick={onMoveUp}
                  style={{ background: "none", border: "none", color: "inherit", opacity: onMoveUp ? 0.5 : 0.15, cursor: onMoveUp ? "pointer" : "default", padding: 2, display: "flex" }}
                >
                  <ChevronUp size={14} />
                </button>
                <button
                  aria-label="Move down in the bracket" title="Move down in the bracket" disabled={pending || !onMoveDown} onClick={onMoveDown}
                  style={{ background: "none", border: "none", color: "inherit", opacity: onMoveDown ? 0.5 : 0.15, cursor: onMoveDown ? "pointer" : "default", padding: 2, display: "flex" }}
                >
                  <ChevronDown size={14} />
                </button>
              </>
            )}
          </div>
        )}
        {nextMatch && (
          <div className="tc-dim" style={{ fontSize: 11.5, marginTop: 2 }}>
            Winner goes to {nextMatch.round_label}{nextNumber ? ` ${nextNumber}` : ""}
          </div>
        )}
        {match.status === "walkover" && <span className="tc-badge warn">Walkover: {teamName(match.winner_team_id)}</span>}
        {match.status === "completed" && match.team_b_id === null && <span className="tc-badge ok">Bye</span>}
        {match.status === "completed" && match.team_b_id !== null && (
          match.winner_team_id
            ? <span className="tc-badge ok">Won: {teamName(match.winner_team_id)}</span>
            : <span className="tc-badge neutral">Draw</span>
        )}
      </td>
      <td className="tc-dim tc-fx-when" style={{ fontSize: 12.5 }}>
        {editingTime ? (
          <div style={{ display: "flex", gap: 4, alignItems: "center", flexWrap: "wrap", maxWidth: 300 }}>
            <input type="date" value={dateStr} onChange={(e) => setDateStr(e.target.value)} style={{ ...inputStyle, width: 130 }} />
            <input type="time" value={timeStr} onChange={(e) => setTimeStr(e.target.value)} style={{ ...inputStyle, width: 90 }} />
            <input
              value={courtLabel} onChange={(e) => setCourtLabel(e.target.value)} placeholder="Court / ground"
              style={{ ...inputStyle, width: 130 }} aria-label="Court or ground"
            />
            <input
              value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Notes"
              style={{ ...inputStyle, width: 130 }} aria-label="Match notes"
            />
            <button
              className="tc-btn primary" disabled={pending || !dateStr} style={{ padding: "5px 8px", fontSize: 11.5 }}
              onClick={() => { onSetTime(ktmIso(dateStr, timeStr), null, courtLabel.trim() || undefined, notes.trim() || undefined); setEditingTime(false); }}
            >
              Save
            </button>
            {match.starts_at && (
              <button
                className="tc-btn" disabled={pending} style={{ padding: "5px 8px", fontSize: 11.5 }}
                onClick={() => { onSetTime(null, null, courtLabel.trim() || undefined, notes.trim() || undefined); setEditingTime(false); }}
              >
                Clear time
              </button>
            )}
          </div>
        ) : (
          <button
            onClick={() => setEditingTime(true)}
            style={{ background: "none", border: "none", color: "inherit", cursor: "pointer", padding: 0, font: "inherit", textAlign: "left" }}
          >
            {match.starts_at
              ? new Date(match.starts_at).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: KTM_TZ })
              : <span style={{ textDecoration: "underline dotted" }}>Set date &amp; time</span>}
            {match.court_label && <span className="tc-dim"> · {match.court_label}</span>}
          </button>
        )}
      </td>
      <td className="tc-num tc-fx-score">
        {(match.status === "completed" || match.status === "live") && match.score_a !== null && match.score_b !== null ? (
          <>
            {match.status === "live" && <span className="tc-badge live" style={{ marginRight: 6 }}>Live</span>}
            {/* cricket shows wickets too: 180/4 – 156/2 */}
            {match.score_a}{match.wickets_a != null ? `/${match.wickets_a}` : ""} – {match.score_b}{match.wickets_b != null ? `/${match.wickets_b}` : ""}
            {match.score_a_pens !== null && match.score_b_pens !== null && (
              <div className="tc-dim" style={{ fontSize: 11, fontWeight: 400 }}>pens {match.score_a_pens}–{match.score_b_pens}</div>
            )}
            {match.score_a_pens === null && match.score_a_et !== null && match.score_b_et !== null && (
              <div className="tc-dim" style={{ fontSize: 11, fontWeight: 400 }}>aet {match.score_a_et}–{match.score_b_et}</div>
            )}
          </>
        ) : "—"}
      </td>
      <td className="tc-fx-act">
        {/* futsal scored live: the figures come from the scorer, and this is where player of the match is picked */}
        {(!liveScoringHref || futsal) && match.status === "completed" && match.team_a_id && match.team_b_id && match.score_a !== null && match.score_b !== null && (
          <button className="tc-btn" disabled={pending} onClick={onRecordStats} style={{ padding: "6px 10px", marginRight: 6 }}>Player stats</button>
        )}
        <button
          aria-label="Match history" onClick={() => setShowHistory((v) => !v)}
          style={{ background: "none", border: "none", color: "inherit", opacity: 0.6, cursor: "pointer", padding: 6 }}
        >
          <History size={14} />
        </button>
        <button aria-label="Delete match" disabled={pending} onClick={onDelete} style={{ background: "none", border: "none", color: "#ef4444", opacity: 0.7, cursor: "pointer", padding: 6 }}>
          <Trash2 size={14} />
        </button>
        {!done && (
          <select
            value={match.status} disabled={pending} aria-label="Match status"
            onChange={(e) => onSetStatus(e.target.value as SettableStatus)}
            style={{ ...inputStyle, padding: "5px 6px", fontSize: 11.5, marginLeft: 4 }}
          >
            {STATUS_OPTIONS.map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
          </select>
        )}
        {showHistory && <MatchHistoryPanel matchId={match.id} />}
        {match.status === "cancelled" ? null : match.team_b_id === null ? (
          // Only one side of the slot is filled — the other team never
          // showed up in the bracket (odd team count, a withdrawal, …).
          // update_match_teams() completes a match as a bye whenever
          // team B is left null, same mechanism the "Edit teams" pencil
          // above already uses — this just makes it a one-click action
          // instead of something you'd only find by opening that editor
          // and noticing Team B's "TBD / bye" placeholder.
          // A bracket match still to be played fills the slot, so no bye.
          feederBPending ? (
            <span className="tc-dim" style={{ fontSize: 12 }}>Waiting for {sideName("b").replace(/^Winner/, "the winner")}.</span>
          ) : match.team_a_id && !done ? (
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span className="tc-dim" style={{ fontSize: 12 }}>No opponent assigned.</span>
              <button
                className="tc-btn" disabled={pending} style={{ padding: "6px 8px", fontSize: 11.5 }}
                onClick={() => {
                  if (!window.confirm(`Give ${teamName(match.team_a_id)} a bye? They'll advance immediately with no match played.`)) return;
                  onUpdateTeams(match.team_a_id!, undefined);
                }}
              >
                Give {teamName(match.team_a_id)} a bye
              </button>
            </div>
          ) : null
        ) : !bothSet ? (
          <span className="tc-dim" style={{ fontSize: 12 }}>Waiting for teams</span>
        ) : volleyball && basketball && (basketball.mode !== "none" || match.status !== "walkover") ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 8, alignItems: "flex-start" }}>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button className="tc-btn primary" disabled={pending} style={{ padding: "8px 14px", fontSize: 12.5 }} onClick={() => onBoxScore()}>{done ? "Edit match result" : "Enter match result"}</button>
              {basketball.mode === "live" ? (
                <Link className="tc-btn" href={basketball.scorerHref!} style={{ padding: "8px 14px", fontSize: 12.5, textDecoration: "none" }}>{done ? "Open in scorer" : "Live scoring"}</Link>
              ) : basketball.mode === "none" && !done ? (
                <button className="tc-btn" disabled={pending} style={{ padding: "8px 14px", fontSize: 12.5 }} onClick={onOpenScorer}>Live scoring</button>
              ) : null}
              {basketball.scorerHref && match.status !== "walkover" && match.status !== "scheduled" ? <Link className="tc-btn" href={`${basketball.scorerHref}#player-points`} style={{ padding: "8px 14px", fontSize: 12.5, textDecoration: "none" }}>Player points</Link> : null}
              {basketball.centreHref ? <Link className="tc-btn" href={basketball.centreHref} style={{ padding: "8px 14px", fontSize: 12.5, textDecoration: "none" }}>Match page</Link> : null}
            </div>
            {!done && basketball.mode === "none" ? <span className="tc-dim" style={{ fontSize: 11 }}>Enter match result: the final set scores after the match. Live scoring: every rally as it happens.</span> : null}
            {!done && basketball.mode === "live" ? <span className="tc-dim" style={{ fontSize: 11 }}>Being scored live. Entering a result asks you to confirm first.</span> : null}
            {!done && basketball.mode === "none" && match.team_a_id && match.team_b_id ? (
              <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                <span className="tc-dim" style={{ fontSize: 11 }}>Or record a walkover:</span>
                {[match.team_a_id, match.team_b_id].map((id) => (
                  <button key={id} className="tc-btn" disabled={pending} style={{ padding: "6px 8px", fontSize: 11.5 }}
                    onClick={() => {
                      if (!window.confirm(`Record a walkover win for ${teamName(id)}? No score is recorded and this can't be undone.`)) return;
                      const confirmCascade = confirmCascadeIfNeeded(id);
                      if (confirmCascade === null) return;
                      onResult(null, null, id, undefined, undefined, confirmCascade);
                    }}>
                    {teamName(id)} wins
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : basketball && basketball.mode !== "none" ? (
          // the result lives in the scorer or the box score: typing a score here would contradict it
          <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
            {basketball.mode === "live" ? (
              <Link className="tc-btn primary" href={basketball.scorerHref!} style={{ padding: "6px 10px", fontSize: 11.5, textDecoration: "none" }}>
                {done ? "Open in scorer" : "Score live"}
              </Link>
            ) : (
              <button className="tc-btn primary" disabled={pending} style={{ padding: "6px 10px", fontSize: 11.5 }} onClick={() => onBoxScore()}>Edit box score</button>
            )}
            <Link className="tc-btn" href={basketball.centreHref!} style={{ padding: "6px 10px", fontSize: 11.5, textDecoration: "none" }}>Box score</Link>
            <span className="tc-dim" style={{ fontSize: 11 }}>{basketball.mode === "live" ? "Scored live: fix it in the scorer." : "Entered as a box score."}</span>
          </div>
        ) : basketball && !done ? (
          // basketball, not played yet: one way to score it live, one to enter it afterwards
          <div style={{ display: "flex", flexDirection: "column", gap: 8, alignItems: "flex-start" }}>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button className="tc-btn primary" disabled={pending} style={{ padding: "8px 14px", fontSize: 12.5 }} onClick={onOpenScorer}>Score match</button>
              <button className="tc-btn" disabled={pending} style={{ padding: "8px 14px", fontSize: 12.5 }}
                onClick={() => onBoxScore(match.score_a !== null && match.score_b !== null ? { a: match.score_a, b: match.score_b } : undefined)}>
                Enter final score
              </button>
            </div>
            <span className="tc-dim" style={{ fontSize: 11 }}>Score match: live, tap +1 / +2 / +3 as it happens. Enter final score: after the game, from the score sheet.</span>
            {match.team_a_id && match.team_b_id && (
              <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                <span className="tc-dim" style={{ fontSize: 11 }}>Or record a walkover:</span>
                {[match.team_a_id, match.team_b_id].map((id) => (
                  <button key={id} className="tc-btn" disabled={pending} style={{ padding: "6px 8px", fontSize: 11.5 }}
                    onClick={() => {
                      if (!window.confirm(`Record a walkover win for ${teamName(id)}? No score is recorded and this can't be undone.`)) return;
                      const confirmCascade = confirmCascadeIfNeeded(id);
                      if (confirmCascade === null) return;
                      onResult(null, null, id, undefined, undefined, confirmCascade);
                    }}>
                    {teamName(id)} wins
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : sportKind === "cricket" && scoredLive ? (
          <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
            <Link className="tc-btn primary" href={scoredLive.scorerHref} style={{ padding: "6px 10px", fontSize: 11.5, textDecoration: "none" }}>{done ? "Open in scorer" : "Score live"}</Link>
            <Link className="tc-btn" href={scoredLive.centreHref} style={{ padding: "6px 10px", fontSize: 11.5, textDecoration: "none" }}>Scorecard</Link>
            <span className="tc-dim" style={{ fontSize: 11 }}>Scored ball by ball: fix it in the scorer.</span>
          </div>
        ) : sportKind === "cricket" ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 8, alignItems: "flex-start" }}>
            {!done && liveScoringHref ? (
              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <button className="tc-btn primary" disabled={pending} style={{ padding: "8px 14px", fontSize: 12.5 }} onClick={onOpenScorer}>Score match</button>
                <span className="tc-dim" style={{ fontSize: 11 }}>ball by ball, live. Or enter the final score below.</span>
              </div>
            ) : null}
            <CricketScoreEntry match={match} teamName={teamName} pending={pending} onSave={onCricketResult} confirmCascadeIfNeeded={confirmCascadeIfNeeded} />
            {match.team_a_id && match.team_b_id && (
              <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                <span className="tc-dim" style={{ fontSize: 11 }}>Or record a walkover:</span>
                <button
                  className="tc-btn" disabled={pending} style={{ padding: "6px 8px", fontSize: 11.5 }}
                  onClick={() => {
                    if (!window.confirm(`Record a walkover win for ${teamName(match.team_a_id)}? No score is recorded and this can't be undone.`)) return;
                    const confirmCascade = confirmCascadeIfNeeded(match.team_a_id);
                    if (confirmCascade === null) return;
                    onResult(null, null, match.team_a_id!, undefined, undefined, confirmCascade);
                  }}
                >
                  {teamName(match.team_a_id)} wins
                </button>
                <button
                  className="tc-btn" disabled={pending} style={{ padding: "6px 8px", fontSize: 11.5 }}
                  onClick={() => {
                    if (!window.confirm(`Record a walkover win for ${teamName(match.team_b_id)}? No score is recorded and this can't be undone.`)) return;
                    const confirmCascade = confirmCascadeIfNeeded(match.team_b_id);
                    if (confirmCascade === null) return;
                    onResult(null, null, match.team_b_id!, undefined, undefined, confirmCascade);
                  }}
                >
                  {teamName(match.team_b_id)} wins
                </button>
              </div>
            )}
          </div>
        ) : futsal && scoredLive ? (
          <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
            <Link className="tc-btn primary" href={scoredLive.scorerHref} style={{ padding: "6px 10px", fontSize: 11.5, textDecoration: "none" }}>{done ? "Open in scorer" : "Score live"}</Link>
            <Link className="tc-btn" href={scoredLive.centreHref} style={{ padding: "6px 10px", fontSize: 11.5, textDecoration: "none" }}>Match centre</Link>
            <span className="tc-dim" style={{ fontSize: 11 }}>Scored goal by goal: fix goals and cards in the scorer.</span>
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 8, alignItems: "flex-start" }}>
            {/* Live scoring: "Start match" puts it live at 0 : 0, then each
                +1 pushes the new score straight to the public pages. The
                inputs below correct it ("Update live score") or finish it
                ("Full-time", which records the result and advances the winner). */}
            {!done && futsal ? (
              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <button className="tc-btn primary" disabled={pending} style={{ padding: "8px 14px", fontSize: 12.5 }} onClick={onOpenScorer}>Score live</button>
                <span className="tc-dim" style={{ fontSize: 11 }}>goals, cards, line-ups and the clock, live on the match centre. Or enter the final score below.</span>
              </div>
            ) : !done && liveScoringHref ? (
              <Link className="tc-btn primary" href={liveScoringHref} style={{ padding: "6px 10px", fontSize: 11.5, textDecoration: "none" }}>
                Score live
              </Link>
            ) : !done && (live ? (
              <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                <span className="tc-badge live">Live</span>
                <button className="tc-btn" disabled={pending} style={{ padding: "6px 8px", fontSize: 11.5 }}
                  onClick={() => onLiveScore((match.score_a ?? 0) + 1, match.score_b ?? 0)}>
                  +1 {teamName(match.team_a_id)}
                </button>
                <button className="tc-btn" disabled={pending} style={{ padding: "6px 8px", fontSize: 11.5 }}
                  onClick={() => onLiveScore(match.score_a ?? 0, (match.score_b ?? 0) + 1)}>
                  +1 {teamName(match.team_b_id)}
                </button>
              </div>
            ) : (
              <button className="tc-btn" disabled={pending} style={{ padding: "6px 10px", fontSize: 11.5 }}
                onClick={() => onLiveScore(0, 0)}>
                Start match (live 0 : 0)
              </button>
            ))}
            <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
              <ScoreStepper label={`${teamName(match.team_a_id)}`} value={scoreA} onChange={setScoreA} aria={`${teamName(match.team_a_id)} score`} />
              <span className="tc-dim" style={{ alignSelf: "flex-end", marginBottom: 8 }}>–</span>
              <ScoreStepper label={`${teamName(match.team_b_id)}`} value={scoreB} onChange={setScoreB} aria={`${teamName(match.team_b_id)} score`} />
              {live && (
                <button
                  className="tc-btn" disabled={pending || scoreA === "" || scoreB === ""} style={{ padding: "6px 10px", alignSelf: "flex-end" }}
                  onClick={() => onLiveScore(Number(scoreA), Number(scoreB))}
                >
                  Update live score
                </button>
              )}
              {!showEt && (
                <button
                  className="tc-btn primary" disabled={pending || !canSave} style={{ padding: "6px 10px", alignSelf: "flex-end" }}
                  onClick={save}
                >
                  {saveLabel}
                </button>
              )}
            </div>
            {drawless && regTied && (
              <span className="tc-dim" style={{ fontSize: 11 }}>
                A match can&apos;t end level in this sport. Enter the final score ({drawlessHint}).
              </span>
            )}

            {showEt && (
              <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                <span className="tc-dim" style={{ fontSize: 11, width: "100%" }}>Level after regulation. Extra time score:</span>
                <ScoreStepper label={`${teamName(match.team_a_id)} (ET)`} value={scoreAEt} onChange={setScoreAEt} aria={`${teamName(match.team_a_id)} extra time score`} />
                <span className="tc-dim" style={{ alignSelf: "flex-end", marginBottom: 8 }}>–</span>
                <ScoreStepper label={`${teamName(match.team_b_id)} (ET)`} value={scoreBEt} onChange={setScoreBEt} aria={`${teamName(match.team_b_id)} extra time score`} />
                {!showPens && (
                  <button className="tc-btn primary" disabled={pending || !canSave} style={{ padding: "6px 10px", alignSelf: "flex-end" }} onClick={save}>
                    {saveLabel}
                  </button>
                )}
              </div>
            )}

            {showPens && (
              <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                <span className="tc-dim" style={{ fontSize: 11, width: "100%" }}>Still level. Penalty shootout score:</span>
                <ScoreStepper label={`${teamName(match.team_a_id)} (pens)`} value={scoreAPens} onChange={setScoreAPens} aria={`${teamName(match.team_a_id)} penalty score`} />
                <span className="tc-dim" style={{ alignSelf: "flex-end", marginBottom: 8 }}>–</span>
                <ScoreStepper label={`${teamName(match.team_b_id)} (pens)`} value={scoreBPens} onChange={setScoreBPens} aria={`${teamName(match.team_b_id)} penalty score`} />
                <button className="tc-btn primary" disabled={pending || !canSave} style={{ padding: "6px 10px", alignSelf: "flex-end" }} onClick={save}>
                  {saveLabel}
                </button>
              </div>
            )}

            {match.team_a_id && match.team_b_id && (
              <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                <span className="tc-dim" style={{ fontSize: 11 }}>Or record a walkover:</span>
                <button
                  className="tc-btn" disabled={pending} style={{ padding: "6px 8px", fontSize: 11.5 }}
                  onClick={() => {
                    if (!window.confirm(`Record a walkover win for ${teamName(match.team_a_id)}? No score is recorded and this can't be undone.`)) return;
                    const confirmCascade = confirmCascadeIfNeeded(match.team_a_id);
                    if (confirmCascade === null) return;
                    onResult(null, null, match.team_a_id!, undefined, undefined, confirmCascade);
                  }}
                >
                  {teamName(match.team_a_id)} wins
                </button>
                <button
                  className="tc-btn" disabled={pending} style={{ padding: "6px 8px", fontSize: 11.5 }}
                  onClick={() => {
                    if (!window.confirm(`Record a walkover win for ${teamName(match.team_b_id)}? No score is recorded and this can't be undone.`)) return;
                    const confirmCascade = confirmCascadeIfNeeded(match.team_b_id);
                    if (confirmCascade === null) return;
                    onResult(null, null, match.team_b_id!, undefined, undefined, confirmCascade);
                  }}
                >
                  {teamName(match.team_b_id)} wins
                </button>
              </div>
            )}
          </div>
        )}
      </td>
    </tr>
  );
}

// Cricket score entry — runs/wickets/overs per side, a toss, and an
// explicit organiser-picked winner instead of one computed from the two
// run totals (a chase completed early, a no-result, or a tie can't be
// told apart from runs_a/runs_b alone the way a goals-based score can).
function CricketScoreEntry({ match, teamName, pending, onSave, confirmCascadeIfNeeded }: {
  match: TournamentMatch;
  teamName: (id: string | null) => string;
  pending: boolean;
  onSave: (
    runsA: number, wicketsA: number | null, oversA: number | null,
    runsB: number, wicketsB: number | null, oversB: number | null,
    winnerId?: string, toss?: { winnerTeamId: string; decision: "bat" | "bowl" }, targetRuns?: number,
    confirmCascade?: boolean
  ) => void;
  confirmCascadeIfNeeded: (winnerId: string | null) => boolean | null;
}) {
  const [runsA, setRunsA] = useState(match.score_a?.toString() ?? "");
  const [wicketsA, setWicketsA] = useState(match.wickets_a?.toString() ?? "");
  const [oversA, setOversA] = useState(match.overs_a?.toString() ?? "");
  const [runsB, setRunsB] = useState(match.score_b?.toString() ?? "");
  const [wicketsB, setWicketsB] = useState(match.wickets_b?.toString() ?? "");
  const [oversB, setOversB] = useState(match.overs_b?.toString() ?? "");
  const [tossWinner, setTossWinner] = useState(match.toss_winner_team_id ?? "");
  const [tossDecision, setTossDecision] = useState<"bat" | "bowl">(match.toss_decision ?? "bat");
  const [targetRuns, setTargetRuns] = useState(match.target_runs?.toString() ?? "");
  // The result is picked, not worked out from the runs: a chase won early, a tie, a super over and a
  // no result all need saying. Stored the way the table reads it (standings.ts cricketOutcome):
  // a winner with level runs is a super over win; no winner with level runs a tie, otherwise no result.
  type Result = "" | "a" | "b" | "tie" | "so_a" | "so_b" | "nr";
  const [result, setResult] = useState<Result>(() => {
    if (!DONE.has(match.status)) return "";
    const level = match.score_a !== null && match.score_a === match.score_b;
    if (match.winner_team_id) return (match.winner_team_id === match.team_a_id ? (level ? "so_a" : "a") : (level ? "so_b" : "b"));
    return level && (match.overs_a || match.overs_b) ? "tie" : "nr";
  });
  // who batted first: kept as the target (first innings + 1), so records can tell a chase from a defence
  const [battedFirst, setBattedFirst] = useState<"" | "a" | "b">(() => {
    if (match.target_runs === null || match.score_a === null || match.score_b === null) return "";
    if (match.score_a === match.target_runs - 1 && match.score_b !== match.target_runs - 1) return "a";
    if (match.score_b === match.target_runs - 1 && match.score_a !== match.target_runs - 1) return "b";
    return "";
  });
  const done = DONE.has(match.status);
  const level = runsA !== "" && runsA === runsB;
  const problem =
    !result ? "Pick the result."
    : result === "nr" ? null
    : runsA === "" || runsB === "" ? "Enter both sides' runs."
    : (result === "tie" || result === "so_a" || result === "so_b") && !level ? "A tie (or a super over) needs the two scores level."
    : (result === "a" || result === "b") && level ? "Scores are level: pick Tie, or the team that won the super over."
    : null;

  function save() {
    const winner = result === "a" || result === "so_a" ? match.team_a_id : result === "b" || result === "so_b" ? match.team_b_id : null;
    const confirmCascade = confirmCascadeIfNeeded(winner);
    if (confirmCascade === null) return;
    // no result with nothing entered: saved as no balls bowled
    const nr = result === "nr";
    const ra = runsA === "" && nr ? 0 : Number(runsA), rb = runsB === "" && nr ? 0 : Number(runsB);
    const target = targetRuns !== "" ? Number(targetRuns) : battedFirst ? (battedFirst === "a" ? ra : rb) + 1 : undefined;
    onSave(
      ra, wicketsA === "" ? null : Number(wicketsA), oversA === "" ? (nr && runsA === "" ? 0 : null) : Number(oversA),
      rb, wicketsB === "" ? null : Number(wicketsB), oversB === "" ? (nr && runsB === "" ? 0 : null) : Number(oversB),
      winner ?? undefined,
      tossWinner ? { winnerTeamId: tossWinner, decision: tossDecision } : undefined,
      target,
      confirmCascade,
    );
  }

  return (
    <div className="tc-ck-entry" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div className="tc-ck-sides" style={{ display: "flex", gap: 12, alignItems: "flex-end", flexWrap: "wrap" }}>
        {[
          { label: teamName(match.team_a_id), runs: runsA, setRuns: setRunsA, wickets: wicketsA, setWickets: setWicketsA, overs: oversA, setOvers: setOversA },
          { label: teamName(match.team_b_id), runs: runsB, setRuns: setRunsB, wickets: wicketsB, setWickets: setWicketsB, overs: oversB, setOvers: setOversB },
        ].map((side, i) => (
          <div key={i} style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <span className="tc-dim" style={{ fontSize: 10.5 }}>{side.label}</span>
            <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
              <input
                type="number" placeholder="Runs" value={side.runs} onChange={(e) => side.setRuns(e.target.value)}
                style={{ ...inputStyle, width: 60 }} aria-label={`${side.label} runs`}
              />
              <span className="tc-dim">/</span>
              <input
                type="number" placeholder="Wkts" min={0} max={10} value={side.wickets} onChange={(e) => side.setWickets(e.target.value)}
                style={{ ...inputStyle, width: 55 }} aria-label={`${side.label} wickets`}
              />
              <span className="tc-dim">in</span>
              <input
                type="number" placeholder="Overs" step={0.1} value={side.overs} onChange={(e) => side.setOvers(e.target.value)}
                style={{ ...inputStyle, width: 60 }} aria-label={`${side.label} overs`}
              />
            </div>
          </div>
        ))}
      </div>

      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <label style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <span className="tc-dim" style={{ fontSize: 10.5 }}>Toss won by</span>
          <select value={tossWinner} onChange={(e) => setTossWinner(e.target.value)} style={{ ...inputStyle, width: 140 }}>
            <option value="">—</option>
            {match.team_a_id && <option value={match.team_a_id}>{teamName(match.team_a_id)}</option>}
            {match.team_b_id && <option value={match.team_b_id}>{teamName(match.team_b_id)}</option>}
          </select>
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <span className="tc-dim" style={{ fontSize: 10.5 }}>Elected to</span>
          <select value={tossDecision} onChange={(e) => setTossDecision(e.target.value as "bat" | "bowl")} style={{ ...inputStyle, width: 90 }}>
            <option value="bat">Bat</option>
            <option value="bowl">Bowl</option>
          </select>
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <span className="tc-dim" style={{ fontSize: 10.5 }}>Batted first</span>
          <select value={battedFirst} onChange={(e) => setBattedFirst(e.target.value as "" | "a" | "b")} style={{ ...inputStyle, width: 140 }} aria-label="Batted first">
            <option value="">Not recorded</option>
            {match.team_a_id && <option value="a">{teamName(match.team_a_id)}</option>}
            {match.team_b_id && <option value="b">{teamName(match.team_b_id)}</option>}
          </select>
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <span className="tc-dim" style={{ fontSize: 10.5 }}>Target (optional, else first innings + 1)</span>
          <input
            type="number" placeholder="Runs" value={targetRuns} onChange={(e) => setTargetRuns(e.target.value)}
            style={{ ...inputStyle, width: 80 }} aria-label="Target runs"
          />
        </label>
      </div>

      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <label style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <span className="tc-dim" style={{ fontSize: 10.5 }}>Result</span>
          <select value={result} onChange={(e) => setResult(e.target.value as Result)} style={{ ...inputStyle, width: 240 }} aria-label="Result">
            <option value="">Pick the result</option>
            {match.team_a_id && <option value="a">{teamName(match.team_a_id)} won</option>}
            {match.team_b_id && <option value="b">{teamName(match.team_b_id)} won</option>}
            <option value="tie">Tie</option>
            {match.team_a_id && <option value="so_a">Tie, {teamName(match.team_a_id)} won the super over</option>}
            {match.team_b_id && <option value="so_b">Tie, {teamName(match.team_b_id)} won the super over</option>}
            <option value="nr">No result (abandoned)</option>
          </select>
        </label>
        <button className="tc-btn primary" disabled={pending || !!problem} style={{ padding: "6px 10px", alignSelf: "flex-end" }} onClick={save}>
          {done ? "Update score" : "Save score"}
        </button>
      </div>
      {problem && result ? <div className="tc-dim" style={{ fontSize: 12, color: "#b3261e" }}>{problem}</div> : null}
      {result === "nr" ? <div className="tc-dim" style={{ fontSize: 12 }}>Runs can be left empty for a match abandoned before a ball. Both teams get the no-result points.</div> : null}
    </div>
  );
}

type RosterPlayer = { id: string; user_id: string | null; guest_name: string | null; name: string; jersey_number: number | null; team: "a" | "b" };

// Shirt number in front of the name, so the scorer can match players to
// what they see on the pitch. Blank space keeps names aligned when a
// player has no number.
function JerseyNo({ n }: { n: number | null }) {
  return (
    <span
      aria-label={n == null ? undefined : `Jersey ${n}`}
      style={{
        display: "inline-block", minWidth: 26, marginRight: 8, padding: "1px 0", borderRadius: 6,
        textAlign: "center", fontSize: 12, fontWeight: 800, fontVariantNumeric: "tabular-nums",
        background: n == null ? "transparent" : "rgba(0,98,65,0.12)", color: "var(--sodium, #006241)",
      }}
    >
      {n ?? ""}
    </span>
  );
}

const money = (n: number) => "Rs " + Math.round(n).toLocaleString("en-IN");

function MatchPlayerStatsModal({
  match, teamName, yellowCardFine, redCardFine, onClose, onSaved,
}: {
  match: TournamentMatch;
  teamName: (id: string | null) => string;
  yellowCardFine: number;
  redCardFine: number;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [roster, setRoster] = useState<RosterPlayer[]>([]);
  const [teamTab, setTeamTab] = useState<"a" | "b">("a");
  const [goals, setGoals] = useState<Record<string, string>>({});
  const [assists, setAssists] = useState<Record<string, string>>({});
  const [yellows, setYellows] = useState<Record<string, string>>({});
  const [reds, setReds] = useState<Record<string, boolean>>({});
  const [mom, setMom] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const trackingFines = yellowCardFine > 0 || redCardFine > 0;

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      match.team_a_id ? getTeamRoster(match.team_a_id) : Promise.resolve([]),
      match.team_b_id ? getTeamRoster(match.team_b_id) : Promise.resolve([]),
      getMatchPlayerStats(match.id),
    ]).then(([a, b, stats]) => {
      if (cancelled) return;
      const rosterA = (isActionError(a) ? [] : a).map((p) => ({ ...p, team: "a" as const }));
      const rosterB = (isActionError(b) ? [] : b).map((p) => ({ ...p, team: "b" as const }));
      setRoster([...rosterA, ...rosterB]);
      if (!isActionError(stats)) {
        const g: Record<string, string> = {};
        const asst: Record<string, string> = {};
        const y: Record<string, string> = {};
        const r: Record<string, boolean> = {};
        let m: string | null = null;
        for (const s of stats as TournamentMatchPlayerStat[]) {
          g[s.team_player_id] = String(s.goals);
          asst[s.team_player_id] = String(s.assists);
          y[s.team_player_id] = String(s.yellow_cards);
          r[s.team_player_id] = s.red_card;
          if (s.is_mom) m = s.team_player_id;
        }
        setGoals(g);
        setAssists(asst);
        setYellows(y);
        setReds(r);
        setMom(m);
      }
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [match.id, match.team_a_id, match.team_b_id]);

  function fineFor(p: RosterPlayer) {
    const y = Math.min(Number(yellows[p.id]) || 0, 2);
    return y * yellowCardFine + (reds[p.id] ? redCardFine : 0);
  }
  const totalFine = roster.reduce((sum, p) => sum + fineFor(p), 0);

  function submit() {
    setErr(null);
    startTransition(async () => {
      const stats = roster.map((p) => ({
        team_player_id: p.id,
        goals: Number(goals[p.id]) || 0,
        assists: Number(assists[p.id]) || 0,
        is_mom: p.id === mom,
        yellow_cards: Math.min(Number(yellows[p.id]) || 0, 2),
        red_card: !!reds[p.id],
      }));
      const res = await recordMatchPlayerStats(match.id, stats);
      if (isActionError(res)) { setErr(friendlyTournamentError(res.message)); return; }
      onSaved();
    });
  }

  return (
    <div className="tc-scrim" onClick={onClose}>
      <div className="tc-modal" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
          <h3 style={{ margin: 0, fontFamily: "'Inter',sans-serif", fontSize: 18, fontWeight: 800 }}>Player stats</h3>
          <button aria-label="Close" onClick={onClose} style={{ background: "none", border: "none", color: "inherit", opacity: 0.6, cursor: "pointer", width: 36, height: 36, display: "grid", placeItems: "center" }}><X size={18} /></button>
        </div>
        <div className="tc-dim" style={{ fontSize: 12.5, marginBottom: 16 }}>
          {teamName(match.team_a_id)} {match.score_a}–{match.score_b} {teamName(match.team_b_id)}
        </div>

        {loading ? (
          <div className="tc-empty">Loading roster…</div>
        ) : roster.length === 0 ? (
          <div className="tc-empty">Neither team has a roster to record stats for.</div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            {match.team_a_id && match.team_b_id && (
              <div style={{ display: "flex", gap: 6, marginBottom: 12 }}>
                <button
                  className={`tc-btn ${teamTab === "a" ? "primary" : ""}`} style={{ padding: "7px 12px", fontSize: 12.5 }}
                  onClick={() => setTeamTab("a")}
                >
                  {teamName(match.team_a_id)} <span style={{ opacity: 0.7, marginLeft: 4 }}>{roster.filter((p) => p.team === "a").length}</span>
                </button>
                <button
                  className={`tc-btn ${teamTab === "b" ? "primary" : ""}`} style={{ padding: "7px 12px", fontSize: 12.5 }}
                  onClick={() => setTeamTab("b")}
                >
                  {teamName(match.team_b_id)} <span style={{ opacity: 0.7, marginLeft: 4 }}>{roster.filter((p) => p.team === "b").length}</span>
                </button>
              </div>
            )}
            <div className="tc-sheet-head" style={{ display: "grid", gridTemplateColumns: `1.4fr 55px 55px 55px 45px 45px${trackingFines ? " 70px" : ""}`, gap: 8, fontSize: 11, fontWeight: 700, opacity: 0.6, textTransform: "uppercase", letterSpacing: ".04em", marginBottom: 6, minWidth: 470 }}>
              <div>Player</div><div>Goals</div><div>Assists</div><div>Yellow</div><div>Red</div><div>MOM</div>{trackingFines && <div>Fine</div>}
            </div>
            {roster.filter((p) => !match.team_b_id || p.team === teamTab).map((p) => (
              <div key={p.id} className="tc-sheet-row" style={{ display: "grid", gridTemplateColumns: `1.4fr 55px 55px 55px 45px 45px${trackingFines ? " 70px" : ""}`, gap: 8, alignItems: "center", padding: "6px 0", minWidth: 470 }}>
                <div className="tc-cell-name" style={{ fontSize: 13.5, display: "flex", alignItems: "baseline" }}><JerseyNo n={p.jersey_number} /><span>{p.name}{!p.user_id && <span style={{ opacity: 0.55, fontSize: 11, marginLeft: 6 }}>Walk-in</span>}</span></div>
                <label className="tc-cell"><span className="tc-cell-l">Goals</span><input
                  type="number" min={0} value={goals[p.id] ?? ""}
                  onChange={(e) => setGoals((g) => ({ ...g, [p.id]: e.target.value }))}
                  style={{ ...inputStyle, width: 50 }} aria-label={`${p.name} goals`}
                /></label>
                <label className="tc-cell"><span className="tc-cell-l">Assists</span><input
                  type="number" min={0} value={assists[p.id] ?? ""}
                  onChange={(e) => setAssists((a) => ({ ...a, [p.id]: e.target.value }))}
                  style={{ ...inputStyle, width: 50 }} aria-label={`${p.name} assists`}
                /></label>
                <label className="tc-cell"><span className="tc-cell-l">Yellow</span><input
                  type="number" min={0} max={2} value={yellows[p.id] ?? ""}
                  onChange={(e) => setYellows((y) => ({ ...y, [p.id]: e.target.value }))}
                  style={{ ...inputStyle, width: 45 }} aria-label={`${p.name} yellow cards`}
                /></label>
                <label className="tc-cell"><span className="tc-cell-l">Red</span><input
                  type="checkbox" checked={!!reds[p.id]} onChange={(e) => setReds((r) => ({ ...r, [p.id]: e.target.checked }))}
                  style={{ justifySelf: "start", width: 18, height: 18 }} aria-label={`${p.name} red card`}
                /></label>
                <label className="tc-cell"><span className="tc-cell-l">Player of match</span><input
                  type="radio" name="mom" checked={mom === p.id} onChange={() => setMom(p.id)}
                  style={{ justifySelf: "start", width: 18, height: 18 }} aria-label={`${p.name} is man of the match`}
                /></label>
                {trackingFines && <div className="tc-num" style={{ fontSize: 12.5 }}>{fineFor(p) > 0 ? money(fineFor(p)) : "—"}</div>}
              </div>
            ))}
            {trackingFines && (
              <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 10, fontSize: 13, fontWeight: 700 }}>
                Total fines: {money(totalFine)}
              </div>
            )}
          </div>
        )}

        {err && <div className="tc-err" style={{ marginTop: 14 }}>{err}</div>}
        <button className="tc-btn primary" style={{ marginTop: 18, width: "100%", justifyContent: "center" }} disabled={pending || loading} onClick={submit}>
          {pending ? "Saving…" : "Save stats"}
        </button>
      </div>
    </div>
  );
}

// Cricket's stat sheet — batting (runs/balls/4s/6s/out) and bowling
// (overs/runs conceded/wickets/maidens) instead of goals/assists/cards.
// Same roster-fetch/team-tab/MOM shape as MatchPlayerStatsModal, backed
// by tournament_cricket_player_stats instead of tournament_match_player_stats.
function CricketPlayerStatsModal({
  match, teamName, onClose, onSaved,
}: {
  match: TournamentMatch;
  teamName: (id: string | null) => string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [roster, setRoster] = useState<RosterPlayer[]>([]);
  const [teamTab, setTeamTab] = useState<"a" | "b">("a");
  const [statTab, setStatTab] = useState<"bat" | "bowl">("bat");
  const [runs, setRuns] = useState<Record<string, string>>({});
  const [balls, setBalls] = useState<Record<string, string>>({});
  const [fours, setFours] = useState<Record<string, string>>({});
  const [sixes, setSixes] = useState<Record<string, string>>({});
  const [isOut, setIsOut] = useState<Record<string, boolean>>({});
  const [oversBowled, setOversBowled] = useState<Record<string, string>>({});
  const [runsConceded, setRunsConceded] = useState<Record<string, string>>({});
  const [wickets, setWickets] = useState<Record<string, string>>({});
  const [maidens, setMaidens] = useState<Record<string, string>>({});
  const [mom, setMom] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      match.team_a_id ? getTeamRoster(match.team_a_id) : Promise.resolve([]),
      match.team_b_id ? getTeamRoster(match.team_b_id) : Promise.resolve([]),
      getMatchCricketStats(match.id),
    ]).then(([a, b, stats]) => {
      if (cancelled) return;
      const rosterA = (isActionError(a) ? [] : a).map((p) => ({ ...p, team: "a" as const }));
      const rosterB = (isActionError(b) ? [] : b).map((p) => ({ ...p, team: "b" as const }));
      setRoster([...rosterA, ...rosterB]);
      if (!isActionError(stats)) {
        const r: Record<string, string> = {}, bl: Record<string, string> = {}, f: Record<string, string> = {}, s: Record<string, string> = {};
        const o: Record<string, boolean> = {};
        const ob: Record<string, string> = {}, rc: Record<string, string> = {}, w: Record<string, string> = {}, m: Record<string, string> = {};
        let mvp: string | null = null;
        for (const st of stats as TournamentCricketPlayerStat[]) {
          r[st.team_player_id] = String(st.runs);
          bl[st.team_player_id] = String(st.balls_faced);
          f[st.team_player_id] = String(st.fours);
          s[st.team_player_id] = String(st.sixes);
          o[st.team_player_id] = st.is_out;
          ob[st.team_player_id] = String(st.overs_bowled);
          rc[st.team_player_id] = String(st.runs_conceded);
          w[st.team_player_id] = String(st.wickets);
          m[st.team_player_id] = String(st.maidens);
          if (st.is_mom) mvp = st.team_player_id;
        }
        setRuns(r); setBalls(bl); setFours(f); setSixes(s); setIsOut(o);
        setOversBowled(ob); setRunsConceded(rc); setWickets(w); setMaidens(m);
        setMom(mvp);
      }
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [match.id, match.team_a_id, match.team_b_id]);

  function submit() {
    setErr(null);
    startTransition(async () => {
      const stats = roster.map((p) => ({
        team_player_id: p.id,
        runs: Number(runs[p.id]) || 0,
        balls_faced: Number(balls[p.id]) || 0,
        fours: Number(fours[p.id]) || 0,
        sixes: Number(sixes[p.id]) || 0,
        is_out: !!isOut[p.id],
        overs_bowled: Number(oversBowled[p.id]) || 0,
        runs_conceded: Number(runsConceded[p.id]) || 0,
        wickets: Number(wickets[p.id]) || 0,
        maidens: Number(maidens[p.id]) || 0,
        catches: 0,
        run_outs: 0,
        stumpings: 0,
        is_mom: p.id === mom,
      }));
      const res = await recordCricketPlayerStats(match.id, stats);
      if (isActionError(res)) { setErr(friendlyTournamentError(res.message)); return; }
      onSaved();
    });
  }

  return (
    <div className="tc-scrim" onClick={onClose}>
      <div className="tc-modal" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
          <h3 style={{ margin: 0, fontFamily: "'Inter',sans-serif", fontSize: 18, fontWeight: 800 }}>Player stats</h3>
          <button aria-label="Close" onClick={onClose} style={{ background: "none", border: "none", color: "inherit", opacity: 0.6, cursor: "pointer", width: 36, height: 36, display: "grid", placeItems: "center" }}><X size={18} /></button>
        </div>
        <div className="tc-dim" style={{ fontSize: 12.5, marginBottom: 16 }}>
          {teamName(match.team_a_id)} {match.score_a}/{match.wickets_a ?? "-"} ({match.overs_a ?? "-"}) vs {teamName(match.team_b_id)} {match.score_b}/{match.wickets_b ?? "-"} ({match.overs_b ?? "-"})
        </div>

        {loading ? (
          <div className="tc-empty">Loading roster…</div>
        ) : roster.length === 0 ? (
          <div className="tc-empty">Neither team has a roster to record stats for.</div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <div style={{ display: "flex", gap: 6, marginBottom: 10, flexWrap: "wrap" }}>
              {match.team_a_id && match.team_b_id && (
                <>
                  <button className={`tc-btn ${teamTab === "a" ? "primary" : ""}`} style={{ padding: "7px 12px", fontSize: 12.5 }} onClick={() => setTeamTab("a")}>
                    {teamName(match.team_a_id)} <span style={{ opacity: 0.7, marginLeft: 4 }}>{roster.filter((p) => p.team === "a").length}</span>
                  </button>
                  <button className={`tc-btn ${teamTab === "b" ? "primary" : ""}`} style={{ padding: "7px 12px", fontSize: 12.5 }} onClick={() => setTeamTab("b")}>
                    {teamName(match.team_b_id)} <span style={{ opacity: 0.7, marginLeft: 4 }}>{roster.filter((p) => p.team === "b").length}</span>
                  </button>
                </>
              )}
              <span style={{ flex: 1 }} />
              <button className={`tc-btn ${statTab === "bat" ? "primary" : ""}`} style={{ padding: "7px 12px", fontSize: 12.5 }} onClick={() => setStatTab("bat")}>Batting</button>
              <button className={`tc-btn ${statTab === "bowl" ? "primary" : ""}`} style={{ padding: "7px 12px", fontSize: 12.5 }} onClick={() => setStatTab("bowl")}>Bowling</button>
            </div>

            {statTab === "bat" ? (
              <>
                <div className="tc-sheet-head" style={{ display: "grid", gridTemplateColumns: "1.4fr 55px 55px 50px 50px 50px 45px", gap: 8, fontSize: 11, fontWeight: 700, opacity: 0.6, textTransform: "uppercase", letterSpacing: ".04em", marginBottom: 6, minWidth: 470 }}>
                  <div>Player</div><div>Runs</div><div>Balls</div><div>4s</div><div>6s</div><div>Out</div><div>MOM</div>
                </div>
                {roster.filter((p) => !match.team_b_id || p.team === teamTab).map((p) => (
                  <div key={p.id} className="tc-sheet-row" style={{ display: "grid", gridTemplateColumns: "1.4fr 55px 55px 50px 50px 50px 45px", gap: 8, alignItems: "center", padding: "6px 0", minWidth: 470 }}>
                    <div className="tc-cell-name" style={{ fontSize: 13.5, display: "flex", alignItems: "baseline" }}><JerseyNo n={p.jersey_number} /><span>{p.name}{!p.user_id && <span style={{ opacity: 0.55, fontSize: 11, marginLeft: 6 }}>Walk-in</span>}</span></div>
                    <label className="tc-cell"><span className="tc-cell-l">Runs</span><input type="number" min={0} value={runs[p.id] ?? ""} onChange={(e) => setRuns((r) => ({ ...r, [p.id]: e.target.value }))} style={{ ...inputStyle, width: 50 }} aria-label={`${p.name} runs`} /></label>
                    <label className="tc-cell"><span className="tc-cell-l">Balls</span><input type="number" min={0} value={balls[p.id] ?? ""} onChange={(e) => setBalls((b) => ({ ...b, [p.id]: e.target.value }))} style={{ ...inputStyle, width: 50 }} aria-label={`${p.name} balls faced`} /></label>
                    <label className="tc-cell"><span className="tc-cell-l">4s</span><input type="number" min={0} value={fours[p.id] ?? ""} onChange={(e) => setFours((f) => ({ ...f, [p.id]: e.target.value }))} style={{ ...inputStyle, width: 45 }} aria-label={`${p.name} fours`} /></label>
                    <label className="tc-cell"><span className="tc-cell-l">6s</span><input type="number" min={0} value={sixes[p.id] ?? ""} onChange={(e) => setSixes((s) => ({ ...s, [p.id]: e.target.value }))} style={{ ...inputStyle, width: 45 }} aria-label={`${p.name} sixes`} /></label>
                    <label className="tc-cell"><span className="tc-cell-l">Out</span><input type="checkbox" checked={!!isOut[p.id]} onChange={(e) => setIsOut((o) => ({ ...o, [p.id]: e.target.checked }))} style={{ justifySelf: "start", width: 18, height: 18 }} aria-label={`${p.name} is out`} /></label>
                    <label className="tc-cell"><span className="tc-cell-l">Player of match</span><input type="radio" name="mom" checked={mom === p.id} onChange={() => setMom(p.id)} style={{ justifySelf: "start", width: 18, height: 18 }} aria-label={`${p.name} is man of the match`} /></label>
                  </div>
                ))}
              </>
            ) : (
              <>
                <div className="tc-sheet-head" style={{ display: "grid", gridTemplateColumns: "1.4fr 55px 60px 55px 55px", gap: 8, fontSize: 11, fontWeight: 700, opacity: 0.6, textTransform: "uppercase", letterSpacing: ".04em", marginBottom: 6, minWidth: 400 }}>
                  <div>Player</div><div>Overs</div><div>Runs</div><div>Wkts</div><div>Maidens</div>
                </div>
                {roster.filter((p) => !match.team_b_id || p.team === teamTab).map((p) => (
                  <div key={p.id} className="tc-sheet-row" style={{ display: "grid", gridTemplateColumns: "1.4fr 55px 60px 55px 55px", gap: 8, alignItems: "center", padding: "6px 0", minWidth: 400 }}>
                    <div className="tc-cell-name" style={{ fontSize: 13.5, display: "flex", alignItems: "baseline" }}><JerseyNo n={p.jersey_number} /><span>{p.name}{!p.user_id && <span style={{ opacity: 0.55, fontSize: 11, marginLeft: 6 }}>Walk-in</span>}</span></div>
                    <label className="tc-cell"><span className="tc-cell-l">Overs</span><input type="number" min={0} step={0.1} value={oversBowled[p.id] ?? ""} onChange={(e) => setOversBowled((o) => ({ ...o, [p.id]: e.target.value }))} style={{ ...inputStyle, width: 50 }} aria-label={`${p.name} overs bowled`} /></label>
                    <label className="tc-cell"><span className="tc-cell-l">Runs given</span><input type="number" min={0} value={runsConceded[p.id] ?? ""} onChange={(e) => setRunsConceded((r) => ({ ...r, [p.id]: e.target.value }))} style={{ ...inputStyle, width: 55 }} aria-label={`${p.name} runs conceded`} /></label>
                    <label className="tc-cell"><span className="tc-cell-l">Wickets</span><input type="number" min={0} value={wickets[p.id] ?? ""} onChange={(e) => setWickets((w) => ({ ...w, [p.id]: e.target.value }))} style={{ ...inputStyle, width: 50 }} aria-label={`${p.name} wickets`} /></label>
                    <label className="tc-cell"><span className="tc-cell-l">Maidens</span><input type="number" min={0} value={maidens[p.id] ?? ""} onChange={(e) => setMaidens((m) => ({ ...m, [p.id]: e.target.value }))} style={{ ...inputStyle, width: 50 }} aria-label={`${p.name} maidens`} /></label>
                  </div>
                ))}
              </>
            )}
          </div>
        )}

        {err && <div className="tc-err" style={{ marginTop: 14 }}>{err}</div>}
        <button className="tc-btn primary" style={{ marginTop: 18, width: "100%", justifyContent: "center" }} disabled={pending || loading} onClick={submit}>
          {pending ? "Saving…" : "Save stats"}
        </button>
      </div>
    </div>
  );
}

function summarizeAudit(e: MatchAuditEntry): string {
  const nv = e.new_value as Record<string, unknown> | null;
  if (e.change_type === "created") return "Match created";
  if (e.change_type === "schedule") {
    const startsAt = nv?.starts_at as string | null | undefined;
    return startsAt
      ? `Scheduled for ${new Date(startsAt).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: KTM_TZ })}`
      : "Schedule cleared";
  }
  if (e.change_type === "result") {
    if (nv?.status === "walkover") return "Walkover recorded";
    if (nv?.status === "live") return `Live score ${nv?.score_a}–${nv?.score_b}`;
    return `Score set to ${nv?.score_a}–${nv?.score_b}`;
  }
  if (e.change_type === "teams") return "Teams changed";
  return e.change_type;
}

function MatchHistoryPanel({ matchId }: { matchId: string }) {
  const [loading, setLoading] = useState(true);
  const [entries, setEntries] = useState<(MatchAuditEntry & { changed_by_name: string })[]>([]);

  useEffect(() => {
    let cancelled = false;
    getMatchAudit(matchId).then((res) => {
      if (cancelled) return;
      if (!isActionError(res)) setEntries(res);
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [matchId]);

  return (
    <div style={{ marginTop: 8, padding: 10, borderRadius: 10, background: "rgba(128,128,128,0.08)", fontSize: 12 }}>
      {loading ? (
        <span className="tc-dim">Loading history…</span>
      ) : entries.length === 0 ? (
        <span className="tc-dim">No changes recorded yet.</span>
      ) : (
        entries.map((e) => (
          <div key={e.id} style={{ padding: "4px 0" }}>
            <span className="tc-dim">
              {new Date(e.created_at).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: KTM_TZ })}
            </span>
            {" · "}{summarizeAudit(e)}{" "}
            <span className="tc-dim">by {e.changed_by_name}</span>
          </div>
        ))
      )}
    </div>
  );
}

// Basketball box score: each player's line (or just the team's points)
// for a game nobody scored live. Saving finishes the match; saving again
// corrects it, with a reason that stays on the record.
const BOX_COLS: { key: keyof BoxScoreLine; label: string; title: string }[] = [
  { key: "twos", label: "2PM", title: "Two-point baskets made" },
  { key: "threes", label: "3PM", title: "Three-point baskets made" },
  { key: "ftm", label: "FTM", title: "Free throws made" },
  { key: "oreb", label: "OREB", title: "Offensive rebounds" },
  { key: "dreb", label: "DREB", title: "Defensive rebounds" },
  { key: "ast", label: "AST", title: "Assists" },
  { key: "stl", label: "STL", title: "Steals" },
  { key: "blk", label: "BLK", title: "Blocks" },
  { key: "tov", label: "TOV", title: "Turnovers" },
  { key: "pf", label: "PF", title: "Personal fouls" },
];
type BoxDraft = Record<string, Partial<Record<keyof BoxScoreLine, string>>>;
const TEAM_LINE = "__team";

function BasketballBoxScoreModal({ match, teamName, prefill, onClose, onSaved }: {
  match: TournamentMatch;
  teamName: (id: string | null) => string;
  // the live score so far, put on the team line when nothing is entered yet
  prefill: { a: number | null; b: number | null };
  onClose: () => void;
  onSaved: (warning: string | null) => void;
}) {
  const [view, setView] = useState<BasketballBoxScoreView | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [side, setSide] = useState<Side>("a");
  const [draft, setDraft] = useState<Record<Side, BoxDraft>>({ a: {}, b: {} });
  const [periods, setPeriods] = useState<Record<Side, string[]>>({ a: [], b: [] });
  const [reason, setReason] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const preA = prefill.a, preB = prefill.b;
  useEffect(() => {
    let cancelled = false;
    getBasketballBoxScore(match.id).then((v) => {
      if (cancelled) return;
      if (isActionError(v)) { setLoadErr(v.message); return; }
      const toDraft = (s: Side): BoxDraft => {
        const out: BoxDraft = {};
        for (const l of v.box[s]?.lines ?? []) {
          const row: Partial<Record<keyof BoxScoreLine, string>> = {};
          for (const [k, n] of Object.entries(l)) if (k !== "player" && typeof n === "number") row[k as keyof BoxScoreLine] = String(n);
          out[l.player ?? TEAM_LINE] = row;
        }
        const live = s === "a" ? preA : preB;
        if (!v.box[s] && live) out[TEAM_LINE] = { points: String(live) };
        return out;
      };
      setView(v);
      setDraft({ a: toDraft("a"), b: toDraft("b") });
      setPeriods({ a: (v.box.a?.periods ?? []).map(String), b: (v.box.b?.periods ?? []).map(String) });
    });
    return () => { cancelled = true; };
  }, [match.id, preA, preB]);

  const editing = !!(view?.box.a || view?.box.b);
  const num = (v: string | undefined) => (v && v.trim() !== "" ? Math.max(0, Math.floor(Number(v)) || 0) : 0);
  const pointsOf = (s: Side) => {
    if (!view) return 0;
    const r = view.rules;
    return Object.entries(draft[s]).reduce((t, [, l]) =>
      t + num(l.twos) * r.twoPointValue + num(l.threes) * r.threePointValue + num(l.ftm) * r.freeThrowValue + num(l.points), 0);
  };
  const set = (s: Side, who: string, key: keyof BoxScoreLine, value: string) =>
    setDraft((d) => ({ ...d, [s]: { ...d[s], [who]: { ...d[s][who], [key]: value } } }));
  const toLines = (s: Side): BoxScoreLine[] => Object.entries(draft[s]).flatMap(([who, l]) => {
    const line: BoxScoreLine = who === TEAM_LINE ? {} : { player: who };
    for (const [k, v] of Object.entries(l)) if (num(v) > 0) (line as Record<string, number>)[k] = num(v);
    return Object.keys(line).length > (who === TEAM_LINE ? 0 : 1) ? [line] : [];
  });
  const periodList = (s: Side) => (periods[s].some((x) => x.trim() !== "") ? periods[s].map(num) : null);
  const level = view && pointsOf("a") === pointsOf("b") && !view.rules.allowTie;

  function save() {
    setErr(null);
    const box = { a: { lines: toLines("a"), periods: periodList("a") }, b: { lines: toLines("b"), periods: periodList("b") } };
    for (const s of ["a", "b"] as Side[]) if (!box[s].lines.length) { setErr(`Enter ${teamName(s === "a" ? match.team_a_id : match.team_b_id)}'s points.`); return; }
    startTransition(async () => {
      const res = await saveBasketballBoxScore(match.id, box, editing ? reason : undefined);
      if (isActionError(res)) { setErr(res.message); return; }
      onSaved(res.warning);
    });
  }

  const cols = `minmax(130px, 1.6fr) repeat(${BOX_COLS.length}, 46px) 44px`;
  return (
    <div className="tc-scrim" onClick={onClose}>
      <div className="tc-modal" style={{ maxWidth: 860 }} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
          <h3 style={{ margin: 0, fontFamily: "'Inter',sans-serif", fontSize: 18, fontWeight: 800 }}>Box score</h3>
          <button aria-label="Close" onClick={onClose} style={{ background: "none", border: "none", color: "inherit", opacity: 0.6, cursor: "pointer", width: 36, height: 36, display: "grid", placeItems: "center" }}><X size={18} /></button>
        </div>
        <div className="tc-dim" style={{ fontSize: 12.5, marginBottom: 14 }}>
          {teamName(match.team_a_id)} <b className="tc-num">{pointsOf("a")}</b> – <b className="tc-num">{pointsOf("b")}</b> {teamName(match.team_b_id)}
          {" · "}Fill in what you have: a player&apos;s points, or only the team&apos;s total. Saving finishes the match.
        </div>

        {loadErr ? <div className="tc-empty">{loadErr}</div> : !view ? <div className="tc-empty">Loading rosters…</div> : view.mode === "live" ? (
          <div className="tc-empty">This match was scored live. Correct it in the live scorer.</div>
        ) : (
          <>
            <div style={{ display: "flex", gap: 6, marginBottom: 12 }}>
              {(["a", "b"] as Side[]).map((s) => (
                <button key={s} className={`tc-btn ${side === s ? "primary" : ""}`} style={{ padding: "7px 12px", fontSize: 12.5 }} onClick={() => setSide(s)}>
                  {view.sides[s].name} <span className="tc-num" style={{ opacity: 0.75, marginLeft: 4 }}>{pointsOf(s)}</span>
                </button>
              ))}
            </div>
            <div style={{ overflowX: "auto" }}>
              <div className="tc-sheet-head" style={{ display: "grid", gridTemplateColumns: cols, gap: 6, fontSize: 11, fontWeight: 700, opacity: 0.6, letterSpacing: ".04em", marginBottom: 6, minWidth: 720 }}>
                <div>PLAYER</div>{BOX_COLS.map((c) => <div key={c.key} title={c.title}>{c.label}</div>)}<div title="Points">PTS</div>
              </div>
              {view.sides[side].players.map((p) => {
                const l = draft[side][p.id] ?? {};
                const pts = num(l.twos) * view.rules.twoPointValue + num(l.threes) * view.rules.threePointValue + num(l.ftm) * view.rules.freeThrowValue;
                return (
                  <div key={p.id} className="tc-sheet-row" style={{ display: "grid", gridTemplateColumns: cols, gap: 6, alignItems: "center", padding: "4px 0", minWidth: 720 }}>
                    <div className="tc-cell-name" style={{ fontSize: 13.5, display: "flex", alignItems: "baseline" }}><JerseyNo n={p.number ?? null} /><span>{p.name}</span></div>
                    {BOX_COLS.map((c) => (
                      <label className="tc-cell" key={c.key}><span className="tc-cell-l">{c.label}</span><input type="number" min={0} inputMode="numeric" value={l[c.key] ?? ""} onChange={(e) => set(side, p.id, c.key, e.target.value)}
                        style={{ ...inputStyle, width: 44, padding: "5px 4px" }} aria-label={`${p.name} ${c.title}`} /></label>
                    ))}
                    <div className="tc-num tc-cell-pts" style={{ fontWeight: 800 }}>{pts || ""}</div>
                  </div>
                );
              })}
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
                <span style={{ fontSize: 13 }}>Points not credited to a player</span>
                <input type="number" min={0} inputMode="numeric" value={draft[side][TEAM_LINE]?.points ?? ""} onChange={(e) => set(side, TEAM_LINE, "points", e.target.value)}
                  style={{ ...inputStyle, width: 64 }} aria-label={`${view.sides[side].name} points not credited to a player`} />
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 10, flexWrap: "wrap" }}>
                <span style={{ fontSize: 13 }}>Score by period (optional)</span>
                {Array.from({ length: Math.max(view.rules.periods, periods[side].length) }, (_, i) => (
                  <input key={i} type="number" min={0} inputMode="numeric" placeholder={view.rules.periods === 4 ? `Q${i + 1}` : `P${i + 1}`} value={periods[side][i] ?? ""}
                    onChange={(e) => setPeriods((p) => { const next = [...p[side]]; next[i] = e.target.value; return { ...p, [side]: next }; })}
                    style={{ ...inputStyle, width: 52 }} aria-label={`${view.sides[side].name} period ${i + 1}`} />
                ))}
                <button className="tc-btn" style={{ padding: "5px 8px", fontSize: 11.5 }} onClick={() => setPeriods((p) => ({ ...p, [side]: [...p[side], ""] }))}>+ OT</button>
              </div>
            </div>

            {level ? <div className="tc-dim" style={{ fontSize: 12, marginTop: 12 }}>The score is level. A game can&apos;t end level: enter the score after overtime.</div> : null}
            {editing ? (
              <div style={{ marginTop: 12 }}>
                <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why is the box score changing? (kept on the record)" style={{ ...inputStyle, width: "100%" }} />
              </div>
            ) : null}
            {err ? <div style={{ color: "#ef4444", fontSize: 12.5, marginTop: 10 }}>{err}</div> : null}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 14 }}>
              <button className="tc-btn" onClick={onClose}>Cancel</button>
              <button className="tc-btn primary" disabled={pending || !!level || (editing && !reason.trim())} onClick={save}>
                {pending ? "Saving…" : editing ? "Save changes" : "Save and finish match"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
