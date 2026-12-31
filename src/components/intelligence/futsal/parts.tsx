"use client";

// Pieces the futsal scorer, its goal editor and the public match centre
// share: the running match clock and the detailed goal form.

import { useEffect, useState } from "react";
import type { MatchContext, Participant, Side } from "@/lib/intelligence/core/types";
import {
  GOAL_KINDS, GOAL_KIND_NAME, PERIOD_NAME, elapsedAt, minuteAt, periodSeconds,
  type FutsalRules, type FutsalState, type GoalKind,
} from "@/lib/intelligence/sports/futsal";
import { PlayerChips } from "../pads/shared";

/** The current time, ticking every second while `on`. */
export function useNow(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

export const mmss = (secs: number): string => {
  const s = Math.max(0, Math.floor(secs));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};

/** The period clock as a scoreboard shows it: "12:34", counting up, with the period under it. */
export function FutsalClockFace({ state, rules, big = false }: { state: FutsalState; rules: FutsalRules; big?: boolean }) {
  const now = useNow(state.periodOpen && state.clock.running);
  const secs = state.periodOpen ? elapsedAt(state.clock, now) : 0;
  const len = state.period >= 1 ? periodSeconds(state.period, rules) : rules.halfMinutes * 60;
  const over = state.periodOpen && secs > len;
  // the server rendered these a moment earlier, so their seconds may differ when the page loads: the next tick corrects them
  return (
    <div className={`fs-clock${big ? " big" : ""}${state.periodOpen && !state.clock.running ? " stopped" : ""}`} aria-live="off">
      <b suppressHydrationWarning className={over ? "over" : undefined}>{state.periodOpen ? mmss(Math.min(secs, len)) : "--:--"}</b>
      {over ? <span suppressHydrationWarning className="fs-added">+{mmss(secs - len)}</span> : null}
      <span className="fs-period">
        {state.periodOpen ? `${PERIOD_NAME[state.period]}${state.clock.running ? "" : " · clock stopped"}` : null}
      </span>
    </div>
  );
}

/** The minute a tap made now falls in. */
export function currentMinute(state: FutsalState, rules: FutsalRules): number {
  return minuteAt(state, rules, Date.now());
}

export interface GoalDraft { side: Side; player: string | null; assist: string | null; kind: GoalKind; minute: number | null }

/** Detailed goal: team, scorer, assist, kind and minute. Used to add a goal and to edit one. */
export function GoalForm({ ctx, state, rules, initial, action, onSave, onCancel }: {
  ctx: MatchContext; state: FutsalState; rules: FutsalRules; initial?: Partial<GoalDraft>; action: string;
  onSave: (d: GoalDraft) => void; onCancel?: () => void;
}) {
  const sides = ctx.sides!;
  const [side, setSide] = useState<Side | null>(initial?.side ?? null);
  const [kind, setKind] = useState<GoalKind>(initial?.kind ?? "normal");
  const [player, setPlayer] = useState<string | null>(initial?.player ?? null);
  const [assist, setAssist] = useState<string | null>(initial?.assist ?? null);
  const [minute, setMinute] = useState<string>(initial?.minute != null ? String(initial.minute) : "");
  const now = useNow(state.periodOpen && state.clock.running);
  const own = kind === "own_goal";
  // an own goal is credited to `side` but put in by someone from the other team
  const scorerSide: Side | null = side ? (own ? (side === "a" ? "b" : "a") : side) : null;
  const available = (x: Side): Participant[] => sides[x].players.filter((p) => !state.sentOff.includes(p.id) || p.id === player || p.id === assist);
  const ordered = (x: Side) => {
    const court = state.onCourt[x];
    return [...available(x)].sort((p, q) => Number(court.includes(q.id)) - Number(court.includes(p.id)));
  };
  const reset = () => { setPlayer(null); setAssist(null); };
  const save = () => {
    if (!side) return;
    const m = minute.trim() === "" ? null : Number(minute);
    onSave({ side, player, assist: own ? null : assist, kind, minute: m !== null && Number.isInteger(m) && m >= 0 ? m : null });
    if (!initial) { setSide(null); setKind("normal"); reset(); setMinute(""); }
  };
  return (
    <div className="si-grid fs-goal-form" style={{ gap: 10 }}>
      <div className="si-pad-name">Scoring team</div>
      <div className="si-keys two">
        {(["a", "b"] as const).map((x) => (
          <button type="button" key={x} className={`si-key-btn fs-team ${x}${side === x ? " on" : ""}`} aria-pressed={side === x} onClick={() => { setSide(x); reset(); }}>{sides[x].name}</button>
        ))}
      </div>
      <div className="si-pad-name">Goal type</div>
      <div className="si-chips wrap">
        {GOAL_KINDS.map((k) => <button type="button" key={k} className={`si-chip${kind === k ? " on" : ""}`} onClick={() => { setKind(k); setPlayer(null); if (k === "own_goal") setAssist(null); }}>{GOAL_KIND_NAME[k]}</button>)}
      </div>
      {scorerSide ? (
        <>
          <div className="si-pad-name">{own ? `Own goal by (${sides[scorerSide].name})` : "Scorer"} <span className="si-muted">(optional)</span></div>
          <PlayerChips players={ordered(scorerSide)} value={player} onChange={(id) => { setPlayer(id); if (id && id === assist) setAssist(null); }} none="Not known"
            badge={(id) => (state.onCourt[scorerSide].includes(id) ? "on court" : null)} />
          {!own ? (
            <>
              <div className="si-pad-name">Assist <span className="si-muted">(optional)</span></div>
              <PlayerChips players={ordered(side!).filter((p) => p.id !== player)} value={assist} onChange={setAssist} none="No assist"
                badge={(id) => (state.onCourt[side!].includes(id) ? "on court" : null)} />
            </>
          ) : null}
        </>
      ) : <div className="si-muted" style={{ fontSize: 12.5 }}>Pick the team first.</div>}
      <label className="si-label" style={{ maxWidth: 220 }}>
        Minute
        <input className="si-input" inputMode="numeric" placeholder={initial ? "" : `now (${minuteAt(state, rules, now)}')`} value={minute}
          onChange={(e) => setMinute(e.target.value.replace(/[^0-9]/g, "").slice(0, 3))} aria-label="Minute of the goal" />
      </label>
      <div className="si-row">
        <button type="button" className="si-btn primary" disabled={!side} onClick={save}>{action}</button>
        {onCancel ? <button type="button" className="si-btn" onClick={onCancel}>Cancel</button> : null}
      </div>
    </div>
  );
}

export function shortName(ctx: MatchContext, id: string | null): string {
  if (!id || !ctx.sides) return "";
  const p = [...ctx.sides.a.players, ...ctx.sides.b.players].find((x) => x.id === id);
  if (!p) return "Unknown";
  return `${p.number != null ? `#${p.number} ` : ""}${p.name}`;
}
