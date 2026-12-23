"use client";

// Beside the futsal pad: every goal, card and substitution, each with Edit
// or Delete. Nothing is overwritten: an edit replaces the event in its
// place and a delete reverses it, both recorded with who, when and why.
// The score and every player's figures are worked out again from the
// events, so they can never disagree with the list.

import { useState, type ReactNode } from "react";
import type { ContestView, TimelineEntry } from "@/lib/intelligence/types";
import { GOAL_KIND_NAME, futsalEngine, type FutsalGoal, type FutsalRules, type FutsalState } from "@/lib/intelligence/sports/futsal";
import { GoalForm, shortName } from "./parts";
import "./futsal.css";

export function FutsalScorerSide({ contest, entries, busy, onEdit, onRemove, children }: {
  contest: ContestView; entries: TimelineEntry[]; busy: boolean;
  onEdit: (e: TimelineEntry, type: string, payload: Record<string, unknown>, reason: string) => void;
  onRemove: (e: TimelineEntry, reason: string) => void;
  children?: ReactNode;
}) {
  const s = contest.state as FutsalState;
  const rules = futsalEngine.resolveRules(contest.rules) as FutsalRules;
  const ctx = contest.context;
  const sides = ctx.sides!;
  const [editing, setEditing] = useState<number | null>(null);
  const bySeq = new Map(entries.filter((e) => !e.superseded).map((e) => [e.seq, e]));
  const entryOf = (seq: number) => bySeq.get(seq) ?? null;

  const remove = (seq: number, what: string) => {
    const e = entryOf(seq);
    if (!e) return;
    if (!window.confirm(`Delete ${what}? The score and player figures are recalculated. It stays in the history as deleted.`)) return;
    const reason = window.prompt("Reason (shown in the history)", "Entered by mistake");
    if (reason === null) return;
    onRemove(e, reason.trim() || "Deleted by the scorer");
  };

  const goalText = (g: FutsalGoal) => {
    const who = g.player ? shortName(ctx, g.player) : "Scorer not recorded";
    const tag = g.kind === "normal" ? "" : ` · ${GOAL_KIND_NAME[g.kind]}`;
    return <>{who}{tag}{g.assist ? <span className="si-muted"> · assist {shortName(ctx, g.assist)}</span> : null}</>;
  };

  return (
    <div className="si-grid">
      <div className="si-card">
        <div className="si-chart-head">
          <h2 className="si-h2" style={{ margin: 0 }}>Goals</h2>
          <a className="si-link-btn" href={`/tournaments/${contest.tournamentId}/live/${contest.id}`}>Match centre</a>
        </div>
        {s.goals.length ? (
          <ul className="fs-list">
            {[...s.goals].sort((p, q) => p.minute - q.minute || p.seq - q.seq).map((g) => (
              <li key={g.seq} className={`fs-li ${g.side}`}>
                {editing === g.seq ? (
                  <GoalForm ctx={ctx} state={s} rules={rules} initial={g} action="Save changes" onCancel={() => setEditing(null)}
                    onSave={(d) => {
                      const e = entryOf(g.seq);
                      if (!e) return;
                      const reason = window.prompt("Why is this goal being changed?", "Scorer details added");
                      if (reason === null) return;
                      onEdit(e, "GOAL", { side: d.side, kind: d.kind, ...(d.player ? { player: d.player } : {}), ...(d.assist ? { assist: d.assist } : {}), minute: d.minute ?? g.minute }, reason.trim() || "Goal edited");
                      setEditing(null);
                    }} />
                ) : (
                  <>
                    <span className="fs-min">{g.minute}&apos;</span>
                    <span className="fs-li-main"><b>{sides[g.side].name}</b><span>{goalText(g)}</span></span>
                    <span className="fs-li-act">
                      <button type="button" className="si-link-btn" disabled={busy || !entryOf(g.seq)} onClick={() => setEditing(g.seq)}>Edit</button>
                      <button type="button" className="si-link-btn danger" disabled={busy || !entryOf(g.seq)} onClick={() => remove(g.seq, `the goal for ${sides[g.side].name}`)}>Delete</button>
                    </span>
                  </>
                )}
              </li>
            ))}
          </ul>
        ) : <div className="si-muted" style={{ fontSize: 13 }}>No goals yet.</div>}
        {s.adjustments.length ? (
          <div className="si-muted" style={{ fontSize: 12.5, marginTop: 8 }}>
            Score adjusted by hand: {s.adjustments.map((a) => `${sides[a.side].name} ${a.delta > 0 ? "+1" : "−1"} (${a.reason})`).join("; ")}
            {s.adjustments.map((a) => (
              <button key={a.seq} type="button" className="si-link-btn danger" style={{ marginLeft: 6 }} disabled={busy || !entryOf(a.seq)} onClick={() => remove(a.seq, "this score adjustment")}>Undo {sides[a.side].name} {a.delta > 0 ? "+1" : "−1"}</button>
            ))}
          </div>
        ) : null}
      </div>

      {s.cards.length || s.subs.length || s.misses.length ? (
        <div className="si-card">
          <h2 className="si-h2">Cards, substitutions and penalties</h2>
          <ul className="fs-list">
            {[
              ...s.cards.map((c) => ({ seq: c.seq, minute: c.minute, side: c.side, node: <><span className={`fs-card ${c.card === "yellow" ? "y" : "r"}`} aria-hidden="true" />{c.card === "yellow" ? "Yellow" : c.card === "second_yellow" ? "Second yellow (red)" : "Red"}: {c.player ? shortName(ctx, c.player) : "team"}</>, what: "this card" })),
              ...s.subs.map((q) => ({ seq: q.seq, minute: q.minute, side: q.side, node: <>⇄ {shortName(ctx, q.in)} on, {shortName(ctx, q.out)} off</>, what: "this substitution" })),
              ...s.misses.map((m) => ({ seq: m.seq, minute: m.minute, side: m.side, node: <>{m.kind === "ten_metre" ? "10 m kick" : "Penalty"} {m.outcome}: {m.player ? shortName(ctx, m.player) : "team"}</>, what: "this missed penalty" })),
            ].sort((p, q) => p.minute - q.minute || p.seq - q.seq).map((x) => (
              <li key={x.seq} className={`fs-li ${x.side}`}>
                <span className="fs-min">{x.minute}&apos;</span>
                <span className="fs-li-main"><b>{sides[x.side].name}</b><span>{x.node}</span></span>
                <span className="fs-li-act"><button type="button" className="si-link-btn danger" disabled={busy || !entryOf(x.seq)} onClick={() => remove(x.seq, x.what)}>Delete</button></span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="si-card">{children}</div>
    </div>
  );
}
