"use client";

// The public futsal match centre's live panel: the running clock, who
// scored and when, cards, team fouls, line-ups and substitutions, and the
// shoot-out. Everything is read from the contest the scorer updates, so it
// moves the moment an event is recorded (useLiveContest).

import type { ContestView } from "@/lib/intelligence/types";
import type { Side } from "@/lib/intelligence/core/types";
import { GOAL_KIND_NAME, futsalEngine, shootoutScore, teamFouls, type FutsalRules, type FutsalState } from "@/lib/intelligence/sports/futsal";
import { FutsalClockFace, shortName } from "./parts";
import "./futsal.css";

const SIDES: Side[] = ["a", "b"];

export default function FutsalMatchPanel({ contest }: { contest: ContestView }) {
  const s = contest.state as FutsalState | null;
  if (!s || !contest.context.sides) return null;
  const rules = futsalEngine.resolveRules(contest.rules) as FutsalRules;
  const ctx = contest.context;
  const sides = ctx.sides!;
  const live = contest.status === "live" || contest.status === "paused";

  // one timeline of what matters to a spectator, newest first
  type Item = { seq: number; minute: number; side: Side; icon: string; text: string };
  const items: Item[] = [
    ...s.goals.map((g) => ({
      seq: g.seq, minute: g.minute, side: g.side, icon: "⚽",
      text: `${g.player ? shortName(ctx, g.player) : "Goal"}${g.kind === "own_goal" ? " (own goal)" : g.kind !== "normal" ? ` (${GOAL_KIND_NAME[g.kind].toLowerCase()})` : ""}${g.assist ? `, assist ${shortName(ctx, g.assist)}` : ""}`,
    })),
    ...s.cards.map((c) => ({ seq: c.seq, minute: c.minute, side: c.side, icon: c.card === "yellow" ? "🟨" : "🟥", text: `${c.player ? shortName(ctx, c.player) : sides[c.side].name}${c.card === "second_yellow" ? " (second yellow)" : ""}` })),
    ...s.subs.map((q) => ({ seq: q.seq, minute: q.minute, side: q.side, icon: "⇄", text: `${shortName(ctx, q.in)} on, ${shortName(ctx, q.out)} off` })),
    ...s.misses.map((m) => ({ seq: m.seq, minute: m.minute, side: m.side, icon: "✕", text: `${m.kind === "ten_metre" ? "10 m kick" : "Penalty"} ${m.outcome}${m.player ? `: ${shortName(ctx, m.player)}` : ""}` })),
  ].sort((p, q) => q.minute - p.minute || q.seq - p.seq);

  const scorers = (x: Side) => {
    const by = new Map<string, { name: string; mins: string[] }>();
    for (const g of s.goals.filter((q) => q.side === x)) {
      const key = g.player ?? `unknown-${g.seq}`;
      const name = g.player ? shortName(ctx, g.player) : "Goal";
      const e = by.get(key) ?? { name, mins: [] };
      e.mins.push(`${g.minute}'${g.kind === "own_goal" ? " og" : g.kind === "penalty" || g.kind === "ten_metre" ? " pen" : ""}`);
      by.set(key, e);
    }
    return [...by.values()];
  };
  const pens = s.kicks.length ? shootoutScore(s) : null;

  return (
    <div className="si-grid fs-centre">
      <div className="si-card fs-live-head">
        {live ? <FutsalClockFace state={s} rules={rules} big /> : null}
        <div className="fs-scorers">
          {SIDES.map((x) => (
            <ul key={x} className={`fs-scorer-col ${x}`} aria-label={`${sides[x].name} goals`}>
              {scorers(x).map((g, i) => <li key={i}>⚽ {g.name} <span className="si-muted">{g.mins.join(", ")}</span></li>)}
            </ul>
          ))}
        </div>
        {live && s.period >= 1 ? (
          <div className="fs-fouls-row">
            {SIDES.map((x) => {
              const f = teamFouls(s, x);
              return <span key={x} className={f >= rules.accumulatedFoulLimit ? "hot" : undefined}>{sides[x].name}: {f} team foul{f === 1 ? "" : "s"} this half</span>;
            })}
          </div>
        ) : null}
        {pens ? (
          <div className="fs-kicks">
            <div className="si-pad-name">Penalties {pens.a}–{pens.b}</div>
            {SIDES.map((x) => (
              <div key={x} className="fs-kick-row"><span>{sides[x].name}</span>
                {s.kicks.filter((k) => k.side === x).map((k) => <i key={k.seq} className={k.scored ? "in" : "out"} title={k.player ? shortName(ctx, k.player) : undefined}>{k.scored ? "●" : "○"}</i>)}
              </div>
            ))}
          </div>
        ) : null}
      </div>

      {items.length ? (
        <div className="si-card">
          <h2 className="si-h2">Match events</h2>
          <ul className="fs-list">
            {items.map((it) => (
              <li key={it.seq} className={`fs-li ${it.side} fs-ev`}>
                <span className="fs-min">{it.minute}&apos;</span>
                <span className="fs-li-main"><b>{it.icon} {sides[it.side].name}</b><span>{it.text}</span></span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {s.lineup.a.length || s.lineup.b.length ? (
        <div className="si-card">
          <h2 className="si-h2">Line-ups</h2>
          <div className="fs-lineups">
            {SIDES.map((x) => {
              const starters = s.lineup[x];
              const subsOn = s.subs.filter((q) => q.side === x);
              const booked = (id: string) => s.cards.filter((c) => c.player === id).map((c) => (c.card === "yellow" ? "🟨" : "🟥")).join("");
              const goals = (id: string) => "⚽".repeat(s.goals.filter((g) => g.player === id && g.kind !== "own_goal").length);
              return (
                <div key={x}>
                  <div className="si-pad-name">{sides[x].name}</div>
                  <ol className="fs-xi">
                    {starters.map((id) => <li key={id}>{shortName(ctx, id)} {goals(id)}{booked(id)}{s.subs.some((q) => q.side === x && q.out === id) ? <span className="si-muted"> ↓</span> : null}</li>)}
                  </ol>
                  {subsOn.length ? (
                    <>
                      <div className="si-muted" style={{ fontSize: 12.5, marginTop: 6 }}>Substitutions</div>
                      <ul className="fs-xi subs">{subsOn.map((q) => <li key={q.seq}>{q.minute}&apos; {shortName(ctx, q.in)} for {shortName(ctx, q.out)} {goals(q.in)}{booked(q.in)}</li>)}</ul>
                    </>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}
