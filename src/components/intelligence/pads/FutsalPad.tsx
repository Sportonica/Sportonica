"use client";

// The futsal scorer. Basic mode is one big Goal button per team: tap
// it and the score, the timeline and the public match centre move.
// Detailed mode records the scorer, assist, kind of goal and minute.
// Both send the same GOAL event, so a match can switch between them at
// any time. Cards, fouls, line-ups, substitutions, the clock and the
// shoot-out are below. The engine decides what is possible; the pad
// only offers buttons.

import { useEffect, useRef, useState } from "react";
import type { Side } from "@/lib/intelligence/core/types";
import { futsalEngine, goalsFor, shootoutScore, shootoutWinner, teamFouls, type FutsalRules, type FutsalState } from "@/lib/intelligence/sports/futsal";
import { FutsalClockFace, GoalForm, currentMinute, shortName } from "../futsal/parts";
import { LineupPicker, PlayerChips, SIDE_KEYS, type PadProps } from "./shared";
import "../futsal/futsal.css";

type Mode = "basic" | "detailed";
const MODE_KEY = "sportonica:futsal-mode";

export default function FutsalPad({ contest, send }: PadProps) {
  const s = contest.state as FutsalState;
  const rules = futsalEngine.resolveRules(contest.rules) as FutsalRules;
  const ctx = contest.context;
  const sides = ctx.sides!;
  const [mode, setModeState] = useState<Mode>("basic");
  useEffect(() => {
    const t = setTimeout(() => {
      try { const m = localStorage.getItem(MODE_KEY); if (m === "basic" || m === "detailed") setModeState(m); } catch { /* no storage: basic */ }
    }, 0);
    return () => clearTimeout(t);
  }, []);
  const setMode = (m: Mode) => { setModeState(m); try { localStorage.setItem(MODE_KEY, m); } catch { /* fine */ } };

  // a goal button pressed twice by accident inside a moment is one goal
  const lastGoal = useRef<Record<Side, number>>({ a: -Infinity, b: -Infinity });
  const [blocked, setBlocked] = useState<Side | null>(null);
  // `at`: the tap's own time stamp (ms since the page opened), only ever compared with another tap's
  const quickGoal = (x: Side, at: number) => {
    const now = at;
    if (now - lastGoal.current[x] < 1200) return;
    lastGoal.current[x] = now;
    setBlocked(x); setTimeout(() => setBlocked(null), 1200);
    send("GOAL", { side: x });
  };

  const sc = { a: goalsFor(s, "a"), b: goalsFor(s, "b") };
  const isLevel = sc.a === sc.b;
  const inShootout = s.kicks.length > 0;
  const [shootoutOpen, setShootoutOpen] = useState(false);
  const canShootout = !s.periodOpen && (s.period === 2 || s.period === 4) && isLevel && !shootoutWinner(s);
  const canExtraTime = !s.periodOpen && !inShootout && (s.period === 2 || s.period === 3) && rules.extraTimeMinutes > 0 && (isLevel || s.period === 3);

  return (
    <div className="si-pad fs-pad">
      {/* the clock and the periods */}
      <div className="fs-clockbar">
        <FutsalClockFace state={s} rules={rules} big />
        <div className="si-row fs-clock-tools">
          {!s.periodOpen && s.period === 0 ? <button type="button" className="si-btn primary" onClick={() => send("PERIOD_START")}>Kick off 1st half</button> : null}
          {!s.periodOpen && s.period === 1 ? <button type="button" className="si-btn primary" onClick={() => send("PERIOD_START")}>Start 2nd half</button> : null}
          {canExtraTime ? <button type="button" className="si-btn primary" onClick={() => send("PERIOD_START")}>{s.period === 2 ? "Start extra time" : "Start extra time, 2nd half"}</button> : null}
          {canShootout && !inShootout && !shootoutOpen ? <button type="button" className="si-btn" onClick={() => setShootoutOpen(true)}>Penalty shoot-out</button> : null}
          {s.periodOpen ? (
            <>
              {s.clock.running
                ? <button type="button" className="si-btn" onClick={() => send("CLOCK_STOP")}>Pause clock</button>
                : <button type="button" className="si-btn primary" onClick={() => send("CLOCK_START")}>Resume clock</button>}
              <button type="button" className="si-btn" onClick={() => { if (window.confirm(`End the ${s.period === 1 ? "1st half" : s.period === 2 ? "2nd half" : "half"}?`)) send("PERIOD_END"); }}>End half</button>
              <button type="button" className="si-btn small" onClick={() => {
                const t = window.prompt("Set the clock to (minutes:seconds played in this half)", "");
                if (!t) return;
                const m = /^\s*(\d{1,2})(?::(\d{1,2}))?\s*$/.exec(t);
                if (!m) { window.alert("Write it like 12:30"); return; }
                send("CLOCK_SET", { seconds: Number(m[1]) * 60 + Number(m[2] ?? 0) });
              }}>Set clock</button>
            </>
          ) : null}
        </div>
      </div>

      {s.period === 0 && !s.periodOpen ? <Lineups state={s} rules={rules} contest={contest} send={send} open /> : null}

      {s.periodOpen ? (
        <>
          <div className="fs-mode" role="tablist" aria-label="Scoring mode">
            {(["basic", "detailed"] as const).map((m) => (
              <button key={m} type="button" role="tab" aria-selected={mode === m} className={`fs-mode-btn${mode === m ? " on" : ""}`} onClick={() => setMode(m)}>
                {m === "basic" ? "Basic scoring" : "Detailed scoring"}
              </button>
            ))}
          </div>

          {mode === "basic" ? (
            <div className="si-grid" style={{ gap: 8 }}>
              <div className="si-keys two">
                {SIDE_KEYS.map((x) => (
                  <button type="button" key={x} className={`si-key-btn score big fs-goal ${x}`} disabled={blocked === x} onClick={(e) => quickGoal(x, e.timeStamp)} aria-label={`Add goal for ${sides[x].name}`}>
                    <small>+ Goal</small><b>{sides[x].name}</b><span className="fs-goal-n">{sc[x]}</span>
                  </button>
                ))}
              </div>
              <div className="si-muted" style={{ fontSize: 12.5 }}>One tap adds a goal at the current minute. Add the scorer later from the goal list, or switch to Detailed scoring.</div>
            </div>
          ) : (
            <GoalForm ctx={ctx} state={s} rules={rules} action="Record goal"
              onSave={(d) => send("GOAL", { side: d.side, kind: d.kind, ...(d.player ? { player: d.player } : {}), ...(d.assist ? { assist: d.assist } : {}), minute: d.minute ?? currentMinute(s, rules) })} />
          )}

          <Discipline state={s} rules={rules} contest={contest} send={send} />
          <Lineups state={s} rules={rules} contest={contest} send={send} />

          <details className="si-more">
            <summary>Adjust the score by hand</summary>
            <div className="si-grid" style={{ gap: 8 }}>
              <div className="si-muted" style={{ fontSize: 12.5 }}>For a goal the referee gave or took away that can&apos;t be fixed from the goal list. Needs a reason and shows in the timeline.</div>
              {SIDE_KEYS.map((x) => (
                <div className="si-row" key={x}>
                  <span style={{ minWidth: 120, fontWeight: 700 }}>{sides[x].name}: {sc[x]}</span>
                  {([1, -1] as const).map((d) => (
                    <button type="button" key={d} className="si-btn small" disabled={d === -1 && sc[x] < 1} onClick={() => {
                      const reason = window.prompt(`Why ${d > 0 ? "add a goal to" : "take a goal from"} ${sides[x].name}?`);
                      if (reason?.trim()) send("SCORE_ADJUST", { side: x, delta: d, reason: reason.trim() });
                    }}>{d > 0 ? "+1" : "−1"}</button>
                  ))}
                </div>
              ))}
            </div>
          </details>
        </>
      ) : null}

      {!s.periodOpen && s.period >= 1 && !(inShootout || shootoutOpen) ? (
        <div className="si-info">
          {s.period === 1 ? "Half-time. Start the 2nd half when play resumes."
            : canExtraTime && s.period === 2 ? "Full time, and the score is level. Start extra time, go to a penalty shoot-out, or complete the match if a draw stands."
            : canShootout ? "Level after extra time. Hold a penalty shoot-out."
            : s.period === 3 ? "Extra time half-time."
            : "Full time. Tap Complete match to make the result final."}
        </div>
      ) : null}

      {inShootout || shootoutOpen ? <Shootout state={s} rules={rules} contest={contest} send={send} /> : null}
    </div>
  );
}

function Discipline({ state: s, rules, contest, send }: { state: FutsalState; rules: FutsalRules; contest: PadProps["contest"]; send: PadProps["send"] }) {
  const sides = contest.context.sides!;
  const [side, setSide] = useState<Side | null>(null);
  const [player, setPlayer] = useState<string | null>(null);
  const pick = (x: Side) => { setSide(side === x ? null : x); setPlayer(null); };
  const done = () => setPlayer(null);
  const players = side ? sides[side].players.filter((p) => !s.sentOff.includes(p.id)).sort((p, q) => Number(s.onCourt[side].includes(q.id)) - Number(s.onCourt[side].includes(p.id))) : [];
  const yellows = (id: string) => s.cards.filter((c) => c.player === id && c.card === "yellow").length;
  return (
    <div className="fs-section">
      <div className="si-pad-name">Fouls, cards and penalties</div>
      <div className="si-keys two">
        {SIDE_KEYS.map((x) => {
          const f = teamFouls(s, x);
          return (
            <button type="button" key={x} className={`si-key-btn fs-team ${x}${side === x ? " on" : ""}`} aria-pressed={side === x} onClick={() => pick(x)}>
              {sides[x].name}<span className={`fs-fouls${f >= rules.accumulatedFoulLimit ? " hot" : ""}`}>{f} foul{f === 1 ? "" : "s"}</span>
            </button>
          );
        })}
      </div>
      {side ? (
        <>
          <PlayerChips players={players} value={player} onChange={setPlayer} none="Team / not known"
            badge={(id) => [s.onCourt[side].includes(id) ? "on court" : null, yellows(id) ? "booked" : null].filter(Boolean).join(", ") || null} />
          <div className="si-keys fs-disc">
            <button type="button" className="si-key-btn" onClick={() => { send("FOUL", { side, ...(player ? { player } : {}) }); done(); }}>Foul</button>
            <button type="button" className="si-key-btn fs-yellow" onClick={() => {
              if (player && yellows(player) && !window.confirm(`${shortName(contest.context, player)} is already booked. A second yellow is a red card. Continue?`)) return;
              send("CARD", { side, card: "yellow", ...(player ? { player } : {}) }); done();
            }}>Yellow card</button>
            <button type="button" className="si-key-btn fs-red" onClick={() => {
              if (!window.confirm(`Red card for ${player ? shortName(contest.context, player) : sides[side].name}?`)) return;
              send("CARD", { side, card: "red", ...(player ? { player } : {}) }); done();
            }}>Red card</button>
            <button type="button" className="si-key-btn" onClick={() => {
              const kind = teamFouls(s, side === "a" ? "b" : "a") > rules.accumulatedFoulLimit && window.confirm("Was it a 10 m kick? (Cancel = a penalty)") ? "ten_metre" : "penalty";
              send("PENALTY_MISS", { side, kind, outcome: "missed", ...(player ? { player } : {}) }); done();
            }}>Penalty missed</button>
            {s.period <= 2 ? <button type="button" className="si-key-btn" onClick={() => { send("TIMEOUT", { side }); done(); }}>Timeout</button> : null}
          </div>
          <div className="si-muted" style={{ fontSize: 12.5 }}>A penalty that goes in is a goal: record it with the goal type Penalty.</div>
        </>
      ) : null}
    </div>
  );
}

function Lineups({ state: s, rules, contest, send, open = false }: { state: FutsalState; rules: FutsalRules; contest: PadProps["contest"]; send: PadProps["send"]; open?: boolean }) {
  const sides = contest.context.sides!;
  const [out, setOut] = useState<Record<Side, string | null>>({ a: null, b: null });
  return (
    <details className="si-more fs-section" open={open}>
      <summary>Line-ups and substitutions</summary>
      <div className="si-grid" style={{ gap: 14 }}>
        {SIDE_KEYS.map((x) => {
          const court = s.onCourt[x];
          const bench = sides[x].players.filter((p) => !court.includes(p.id) && !s.sentOff.includes(p.id));
          const subbed = s.subs.some((q) => q.side === x);
          if (!s.lineup[x].length || (!subbed && s.period === 0)) {
            return (
              <div key={x} className="si-grid" style={{ gap: 6 }}>
                {s.lineup[x].length ? <div className="si-muted" style={{ fontSize: 12.5 }}>{sides[x].name} starting: {s.lineup[x].map((id) => shortName(contest.context, id)).join(", ")}. Pick again to change.</div> : null}
                <LineupPicker label={`${sides[x].name} starting ${rules.playersOnCourt}`} players={sides[x].players} size={rules.playersOnCourt} min={1}
                  onSave={(ids) => send("LINEUP", { side: x, players: ids })} action="Save starting line-up" />
              </div>
            );
          }
          return (
            <div key={x} className="si-grid" style={{ gap: 6 }}>
              <div className="si-pad-name">{sides[x].name}: tap who goes off, then who comes on</div>
              <div className="si-chips wrap" aria-label="On the court">
                {sides[x].players.filter((p) => court.includes(p.id)).map((p) => (
                  <button type="button" key={p.id} className={`si-chip${out[x] === p.id ? " on" : ""}`} onClick={() => setOut({ ...out, [x]: out[x] === p.id ? null : p.id })}>
                    {shortName(contest.context, p.id)}
                  </button>
                ))}
              </div>
              {out[x] ? (
                <div className="si-chips wrap" aria-label="Bench">
                  {bench.map((p) => (
                    <button type="button" key={p.id} className="si-chip fs-bench" onClick={() => { send("SUBSTITUTION", { side: x, out: out[x], in: p.id }); setOut({ ...out, [x]: null }); }}>
                      On: {shortName(contest.context, p.id)}
                    </button>
                  ))}
                  {!bench.length ? <span className="si-muted" style={{ fontSize: 12.5 }}>No one left on the bench.</span> : null}
                </div>
              ) : null}
            </div>
          );
        })}
        <div className="si-muted" style={{ fontSize: 12.5 }}>Optional: without line-ups the score, goals and cards still work; who played is then worked out from the goals and cards.</div>
      </div>
    </details>
  );
}

function Shootout({ state: s, rules, contest, send }: { state: FutsalState; rules: FutsalRules; contest: PadProps["contest"]; send: PadProps["send"] }) {
  const sides = contest.context.sides!;
  const [kicker, setKicker] = useState<string | null>(null);
  const taken = { a: s.kicks.filter((k) => k.side === "a").length, b: s.kicks.filter((k) => k.side === "b").length };
  const next: Side = taken.a > taken.b ? "b" : "a";
  const p = shootoutScore(s);
  const won = shootoutWinner(s);
  const kick = (scored: boolean) => {
    send("SHOOTOUT_KICK", { side: next, scored, ...(kicker ? { player: kicker } : {}), ...(s.period === 2 && rules.extraTimeMinutes > 0 && !s.kicks.length ? { skipExtraTime: true } : {}) });
    setKicker(null);
  };
  return (
    <div className="fs-section fs-shootout">
      <div className="si-pad-name">Penalty shoot-out: {sides.a.name} {p.a} – {p.b} {sides.b.name}</div>
      <div className="fs-kicks">
        {SIDE_KEYS.map((x) => (
          <div key={x} className="fs-kick-row"><span>{sides[x].name}</span>
            {s.kicks.filter((k) => k.side === x).map((k) => <i key={k.seq} className={k.scored ? "in" : "out"} title={shortName(contest.context, k.player)}>{k.scored ? "●" : "○"}</i>)}
          </div>
        ))}
      </div>
      {won ? <div className="si-info">{sides[won].name} win the shoot-out. Tap Complete match.</div> : (
        <>
          <div className="si-pad-name">Next: {sides[next].name}</div>
          <PlayerChips players={sides[next].players.filter((pl) => !s.sentOff.includes(pl.id))} value={kicker} onChange={setKicker} none="Kicker not known" />
          <div className="si-keys two">
            <button type="button" className="si-key-btn big fs-in" onClick={() => kick(true)}>Scored</button>
            <button type="button" className="si-key-btn big fs-out" onClick={() => kick(false)}>Missed / saved</button>
          </div>
        </>
      )}
    </div>
  );
}
