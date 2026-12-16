"use client";

import Link from "next/link";
import { useRef } from "react";
import { MapPin, Users, ChevronLeft, ChevronRight, ImageIcon, ShieldCheck, Star, Check } from "lucide-react";
import { sportColor } from "@/lib/sports";
import type { RailEvent, RailVenue, RailMatch } from "@/lib/play/homeRails";
import { intelPill } from "@/lib/intelligence/matchIntel";

const KTM = "Asia/Kathmandu";

function when(iso: string) {
  const d = new Date(iso);
  const key = (x: Date) => x.toLocaleDateString("en-CA", { timeZone: KTM });
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: KTM });
  if (key(d) === key(new Date())) return `Tonight · ${time}`;
  if (key(d) === key(new Date(Date.now() + 864e5))) return `Tomorrow · ${time}`;
  // No weekday here (unlike the fixtures list elsewhere) — this pill sits
  // in a narrow column between two team badges, and "Thu 24 Sept · 08:00"
  // was wide enough to overflow the pill and overlap the team names below it.
  return `${d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: KTM })} · ${time}`;
}

/** Shared shell: title, "see all" link, arrows, horizontal scroller. */
function Rail({
  title, sub, href, hrefLabel, children, appTitle, appHrefLabel, appList,
}: {
  title: string; sub?: string; href: string; hrefLabel: string; children: React.ReactNode;
  /** Native app only: a different heading/link label, and a list shown in
      place of the horizontal card scroller (globals.css swaps them). */
  appTitle?: string; appHrefLabel?: string; appList?: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const nudge = (dir: 1 | -1) =>
    ref.current?.scrollBy({ left: dir * (ref.current.clientWidth * 0.8), behavior: "smooth" });

  return (
    <section className="rail">
      <div className="rail-head">
        <div>
          <h2 className="rail-t">
            {appTitle ? <><span className="web-only">{title}</span><span className="app-only">{appTitle}</span></> : title}
          </h2>
          {sub && <p className="rail-s">{sub}</p>}
        </div>
        <div className="rail-ctl">
          <button onClick={() => nudge(-1)} aria-label="Scroll left"><ChevronLeft size={16} /></button>
          <button onClick={() => nudge(1)} aria-label="Scroll right"><ChevronRight size={16} /></button>
          <Link href={href} className="rail-all">
            {appHrefLabel ? <><span className="web-only">{hrefLabel} →</span><span className="app-only">{appHrefLabel}</span></> : <>{hrefLabel} →</>}
          </Link>
        </div>
      </div>
      <div className={`rail-scroll${appList ? " has-app-list" : ""}`} ref={ref}>{children}</div>
      {appList}
    </section>
  );
}

export function EventsRail({ events }: { events: RailEvent[] }) {
  if (events.length === 0) return null;
  return (
    <Rail
      title="Official events"
      sub="Tournaments and organised nights, run by venues and by us."
      href="/tournaments" hrefLabel="See all events"
    >
      {events.map((e) => {
        const c = e.sport_color ?? sportColor(e.sport);
        const platform = e.event_type === "platform_event";
        return (
          <Link key={e.id} href={e.is_tournament ? `/tournaments/${e.id}` : `/game/${e.id}`} className="rc rc-event" style={{ ["--rc-accent" as string]: c }}>
            <div className="rc-badge" style={{
              color: platform ? "#006241" : "#2E7D5B",
              borderColor: platform ? "rgba(0,98,65,.4)" : "rgba(46,125,91,.4)",
              background: platform ? "rgba(0,98,65,.12)" : "rgba(46,125,91,.12)",
            }}>
              {platform ? <><Star size={10} /> Sportonica</> : <><Check size={10} /> Official</>}
            </div>
            <div className="rc-sport" style={{ color: c }}>{e.sport}</div>
            <div className="rc-title">{e.title}</div>
            {e.organizer_name && <div className="rc-by">by {e.organizer_name}</div>}
            <div className="rc-meta"><MapPin size={11} /> {e.venue}</div>
            <div className="rc-when">{when(e.event_date)}</div>
            <div className="rc-foot">
              <span style={{ color: c }}>{e.slots_remaining} spots left</span>
              {/* organised events and tournaments: no fee, nothing shown (not "Free") */}
              {Number(e.fee) > 0 ? <span>Rs {e.fee}</span> : null}
            </div>
          </Link>
        );
      })}
    </Rail>
  );
}

export function VenuesRail({ venues }: { venues: RailVenue[] }) {
  if (venues.length === 0) return null;
  return (
    <Rail
      title="Venue near me"
      href="/create" hrefLabel="See all grounds"
    >
      {venues.map((v) => {
        const photo = v.photos?.[0];
        return (
          <Link key={v.id} href={`/create/${v.id}`} className="rc rc-venue" style={{ ["--rc-accent" as string]: sportColor(v.sports?.[0]) }}>
            <div className="rc-img">
              {photo
                // eslint-disable-next-line @next/next/no-img-element
                ? <img src={photo} alt={v.name} loading="lazy" />
                : <div className="rc-img-empty"><ImageIcon size={24} /></div>}
            </div>
            <div className="rc-title">{v.name}</div>
            <div className="rc-meta">{(v.sports ?? []).slice(0, 3).join(" · ") || v.venue_type}</div>
            <div className="rc-foot">
              <span>{v.address ?? "Kathmandu"}</span>
              {v.from_price && <span style={{ color: "#006241" }}>from Rs {v.from_price}/hr</span>}
            </div>
          </Link>
        );
      })}
    </Rail>
  );
}

export function GamesRail({ games }: { games: RailEvent[] }) {
  if (games.length === 0) return null;
  return (
    <Rail
      title="Play socially"
      sub="Someone booked a court and needs players. Take a spot."
      href="/discover" hrefLabel="See all games"
      appTitle="Open games" appHrefLabel="See all"
      appList={<GamesList games={games} />}
    >
      {games.map((g) => {
        const c = g.sport_color ?? sportColor(g.sport);
        // Play Together games (src/lib/playTogether/) live at their own
        // route, not /game/[id] — events_full rows (event_type: "pickup")
        // are the only ones that actually resolve there.
        const href = gameHref(g);
        return (
          <Link key={g.id} href={href} className="rc rc-game" style={{ ["--rc-accent" as string]: c }}>
            <div className="rc-sport" style={{ color: c }}>{g.sport}</div>
            <div className="rc-title">{g.title}</div>
            <div className="rc-host">
              <span className="rc-av">
                {g.host_avatar && /\.(jpe?g|png|gif|webp)$/i.test(g.host_avatar)
                  // eslint-disable-next-line @next/next/no-img-element
                  ? <img src={g.host_avatar} alt="" />
                  : (g.host_name ?? "H").charAt(0).toUpperCase()}
              </span>
              {g.host_name ?? "Host"}
              <span className="rc-trust"><ShieldCheck size={9} /> {g.host_trust ?? 50}</span>
            </div>
            <div className="rc-meta"><MapPin size={11} /> {g.venue}</div>
            <div className="rc-when">{when(g.event_date)}</div>
            <div className="rc-foot">
              <span><Users size={11} /> {g.slots_remaining} left</span>
              <span>{Number(g.fee) === 0 ? "Free" : `Rs ${g.fee}`}</span>
            </div>
          </Link>
        );
      })}
    </Rail>
  );
}

function TeamBadge({ name, logoUrl }: { name: string; logoUrl: string | null }) {
  return (
    <span className="rc-match-badge">
      {logoUrl
        // eslint-disable-next-line @next/next/no-img-element
        ? <img src={logoUrl} alt="" />
        : name.charAt(0).toUpperCase()}
    </span>
  );
}

function MatchSide({ team }: { team: RailMatch["teamA"] }) {
  return (
    <div className="rc-match-side">
      <TeamBadge name={team.name} logoUrl={team.logoUrl} />
      <span className="rc-match-side-name">{team.name}</span>
    </div>
  );
}

// The site-wide sport colours (sportColor()) are tuned for tinting a
// light chip or a thin stripe — on this card's dark floodlit background
// they read as muted. A brighter, more saturated version per sport reads
// better here specifically; only Futsal is set for now (the only sport
// with live matches today) rather than guessing brightened values for
// the other six sports without a reference for them.
const MATCH_ACCENT: Record<string, string> = {
  Futsal: "#539C49",
};

export function MatchCard({ m }: { m: RailMatch }) {
  const accent = MATCH_ACCENT[m.sport] ?? sportColor(m.sport);
  const live = m.status === "live";
  const completed = m.status === "completed";
  const started = live || completed;
  const aWon = completed && m.winnerTeamId === m.teamA.id;
  const bWon = completed && m.winnerTeamId === m.teamB.id;
  // single_event tournaments never generate a bracket/table, so the
  // Knockout/Table/Fixtures tabs don't exist there (see EventTabs'
  // NOT_FOR_SINGLE_EVENT) — the footer just links to the tournament
  // itself instead of a tab that would 404 into the Overview tab anyway.
  const hasTabs = m.format !== "single_event";
  const standingsTab = m.format === "knockout" ? "knockout" : "table";
  const standingsLabel = m.format === "knockout" ? "Bracket" : "Table";
  // A match scored event by event shows its score the way that sport
  // writes it, and opens its match centre rather than the tournament.
  const intel = m.intel;
  const pill = intel ? intelPill(intel) : null;
  const long = !!intel && (intel.a.length > 3 || intel.b.length > 3);

  return (
    <article className="rc rc-match" style={{ ["--rc-accent" as string]: accent }}>
      <Link href={intel ? `/tournaments/${m.tournamentId}/live/${intel.contestId}` : `/tournaments/${m.tournamentId}`} className="rc-match-hit">
        <div className="rc-match-comp">{m.tournamentName}</div>
        <div className="rc-match-meta">{m.sport} · {m.roundLabel}</div>

        <div className="rc-match-vs">
          <MatchSide team={m.teamA} />

          <div className="rc-match-center">
            {intel && started ? (
              <div className={`rc-match-bigscore${long ? " long" : ""}`}>
                <span className={bWon ? "lose" : ""}>{intel.a || "0"}</span>
                <i>:</i>
                <span className={aWon ? "lose" : ""}>{intel.b || "0"}</span>
              </div>
            ) : started ? (
              <div className="rc-match-bigscore">
                <span className={bWon ? "lose" : ""}>{m.scoreA}</span>
                <i>:</i>
                <span className={aWon ? "lose" : ""}>{m.scoreB}</span>
              </div>
            ) : (
              <div className="rc-match-bigscore vs">VS</div>
            )}
            {/* Always rendered (empty when there's no shootout) so the
                status pill sits at the same height on every card. */}
            <div className="rc-match-extra" aria-label={!intel && started && m.pensA != null && m.pensB != null ? `Penalties ${m.pensA} to ${m.pensB}` : undefined}>
              {!intel && started && m.pensA != null && m.pensB != null ? `(${m.pensA} : ${m.pensB})` : ""}
            </div>
            <div className={`rc-match-pill${(pill ? pill.live : live) ? " live" : ""}`}>
              {pill && started
                ? <>{pill.live && <i className="rc-live-dot" />}{pill.label}</>
                : live ? <><i className="rc-live-dot" />Live</> : completed ? "Full-time" : m.startsAt ? when(m.startsAt) : "TBD"}
            </div>
          </div>

          <MatchSide team={m.teamB} />
        </div>

        {/* The sport's own detail (quarter scores, current game, overs and
            target). It can be a whole sentence, so it gets the card's full
            width instead of the narrow column between the two crests. */}
        {intel && started && (
          <div className="rc-match-line">
            {[intel.status === "live" || intel.status === "paused" ? intel.period : null, intel.brief].filter(Boolean).join(" · ")}
          </div>
        )}
      </Link>

      {hasTabs && (
        <div className="rc-match-foot">
          <Link href={`/tournaments/${m.tournamentId}?tab=fixtures`}>Fixtures</Link>
          <Link href={`/tournaments/${m.tournamentId}?tab=${standingsTab}`}>{standingsLabel}</Link>
        </div>
      )}
    </article>
  );
}

// Arc look only (hidden elsewhere): live scores as a scoreboard. Each team
// gets its own row with its score at the right edge, so long names fit and
// the winner reads at a glance; the sport's detail line sits underneath.
export function ArcLiveScores({ matches }: { matches: RailMatch[] }) {
  if (matches.length === 0) return null;
  return (
    <section className="arc-only arc-live" aria-labelledby="arc-live-t">
      <div className="arc-live-head">
        <h2 id="arc-live-t">Live scores</h2>
        <Link href="/tournaments">All tournaments</Link>
      </div>
      <div className="arc-live-rail">
        {matches.map((m) => <ArcMatchCard key={m.id} m={m} />)}
      </div>
    </section>
  );
}

// Set scores written "25-23, 26-28, 25-22" become one chip per set, each
// marking which side took it. Anything else stays a plain line.
function setChips(brief: string): { a: number; b: number }[] | null {
  const parts = brief.split(/,\s*/);
  const sets = parts.map((x) => x.match(/^(\d+)\s*[-–]\s*(\d+)$/));
  if (parts.length < 2 || sets.some((x) => !x)) return null;
  return sets.map((x) => ({ a: Number(x![1]), b: Number(x![2]) }));
}

function ArcMatchCard({ m }: { m: RailMatch }) {
  const live = m.status === "live";
  const completed = m.status === "completed";
  const started = live || completed;
  const intel = m.intel;
  const pill = intel ? intelPill(intel) : null;
  const isLive = pill ? pill.live : live;
  const status = pill && started ? pill.label : live ? "Live" : completed ? "Full-time" : m.startsAt ? when(m.startsAt) : "Time to be set";
  const a = intel ? intel.a || "0" : m.scoreA ?? 0;
  const b = intel ? intel.b || "0" : m.scoreB ?? 0;
  const long = !!intel && (String(a).length > 3 || String(b).length > 3);
  const aWon = completed && m.winnerTeamId === m.teamA.id;
  const bWon = completed && m.winnerTeamId === m.teamB.id;
  const pens = !intel && started && m.pensA != null && m.pensB != null;
  const brief = intel && started ? intel.brief ?? "" : "";
  const chips = brief ? setChips(brief) : null;
  // The period is in the sentence above; this line is the sport's own detail.
  const line = intel && started ? (chips ? "" : brief) : pens ? `Penalties ${m.pensA}–${m.pensB}` : "";
  const hasTabs = m.format !== "single_event";
  const standingsTab = m.format === "knockout" ? "knockout" : "table";
  const standingsLabel = m.format === "knockout" ? "Bracket" : "Table";

  const side = (team: RailMatch["teamA"], won: boolean, lost: boolean) => (
    <div className={`arc-mc-side${won ? " win" : ""}${lost ? " lose" : ""}`}>
      <TeamBadge name={team.name} logoUrl={team.logoUrl} />
      <span className="arc-mc-name">{team.name}</span>
    </div>
  );

  return (
    <article className={`arc-mc${isLive ? " is-live" : ""}`}>
      <Link
        href={intel ? `/tournaments/${m.tournamentId}/live/${intel.contestId}` : `/tournaments/${m.tournamentId}`}
        className="arc-mc-hit"
        aria-label={`${m.teamA.name}${started ? ` ${a}` : ""} against ${m.teamB.name}${started ? ` ${b}` : ""}. ${status}. ${m.tournamentName}`}
      >
        <div className="arc-mc-pitch">
          <div className="arc-mc-top">
            <span className="arc-mc-k">{m.sport} · {m.roundLabel}</span>
            <span className={`arc-mc-st${isLive ? " live" : ""}`}>{isLive && <i aria-hidden="true" />}{status}</span>
          </div>
          <div className={`arc-mc-board${long ? " long" : ""}`}>
            {side(m.teamA, aWon, bWon)}
            <div className={`arc-mc-score${long ? " long" : ""}`}>
              {started ? (
                <><b className={bWon ? "dim" : ""}>{a}</b><i>–</i><b className={aWon ? "dim" : ""}>{b}</b></>
              ) : <b className="vs">vs</b>}
            </div>
            {side(m.teamB, bWon, aWon)}
          </div>
          {/* Set scores (or the sport's own detail) under the score: always
              one line, kept even when empty so every card is the same size. */}
          <p className="arc-mc-sets" aria-label={chips ? `Sets: ${brief}` : undefined}>
            {chips
              ? chips.map((c, i) => (
                  <span key={i}>{i > 0 && <i aria-hidden="true"> · </i>}<b className={c.a > c.b ? "w" : ""}>{c.a}</b>–<b className={c.b > c.a ? "w" : ""}>{c.b}</b></span>
                ))
              : line || "\u00a0"}
          </p>
        </div>
        <div className="arc-mc-body">
          <p className="arc-mc-comp">{m.tournamentName}</p>
        </div>
      </Link>
      {hasTabs && (
        <div className="arc-mc-foot">
          <Link href={`/tournaments/${m.tournamentId}?tab=fixtures`}>Fixtures</Link>
          <Link href={`/tournaments/${m.tournamentId}?tab=${standingsTab}`}>{standingsLabel}</Link>
        </div>
      )}
    </article>
  );
}

// The hero's live match as a slim notification rather than a full card:
// live dot, both teams and the running score on one line, tap through to
// the match. MatchCard stays the rail's card further down the page.
// The live toast's accent per sport: crimson for cricket, turf green for football and futsal,
// the sport's own colour otherwise.
const TOAST_ACCENT: Record<string, string> = { Cricket: "#FF2D55", Futsal: "#10B981", Football: "#10B981" };

function ToastBall({ sport }: { sport: string }) {
  if (sport === "Cricket") {
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden>
        <circle cx="12" cy="12" r="10" fill="currentColor" />
        <path d="M8.5 3.2c2.6 4.9 2.6 12.7 0 17.6M15.5 3.2c-2.6 4.9-2.6 12.7 0 17.6" fill="none" stroke="#fff" strokeWidth="1.4" strokeDasharray="2 1.6" />
      </svg>
    );
  }
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden>
      <circle cx="12" cy="12" r="10" fill="currentColor" />
      <path d="M12 7.6l4 2.9-1.5 4.7h-5L8 10.5z" fill="#fff" />
      <path d="M12 7.6V2.4M16 10.5l5-1.6M14.5 15.2l3 4.2M9.5 15.2l-3 4.2M8 10.5L3 8.9" stroke="#fff" strokeWidth="1.3" />
    </svg>
  );
}

export function LiveMatchToast({ m }: { m: RailMatch }) {
  const intel = m.intel;
  const a = intel ? intel.a || "0" : m.scoreA ?? 0;
  const b = intel ? intel.b || "0" : m.scoreB ?? 0;
  const accent = TOAST_ACCENT[m.sport] ?? sportColor(m.sport);
  // Overs / chase line first when the match is scored ball by ball, then the tournament.
  const sub = [intel?.brief, m.tournamentName, m.roundLabel].filter(Boolean).join(" · ");
  return (
    <Link
      href={intel ? `/tournaments/${m.tournamentId}/live/${intel.contestId}` : `/tournaments/${m.tournamentId}`}
      className="rc-toast"
      style={{ "--rc-toast-accent": accent } as React.CSSProperties}
      aria-label={`Live ${m.sport}: ${m.teamA.name} ${a}, ${m.teamB.name} ${b}. ${m.tournamentName}`}
    >
      <span className="rc-toast-live"><i className="rc-toast-dot" />Live</span>
      <span className="rc-toast-body">
        <span className="rc-toast-score">
          <span className="rc-toast-team">{m.teamA.name}</span>
          <b>{a} – {b}</b>
          <span className="rc-toast-team">{m.teamB.name}</span>
        </span>
        <small>{TOAST_ACCENT[m.sport] && <span className="rc-toast-sport"><ToastBall sport={m.sport} /></span>}{sub}</small>
      </span>
      <ChevronRight size={14} className="rc-toast-go" />
    </Link>
  );
}


function gameHref(g: RailEvent) {
  return g.event_type === "play_together" ? `/play-together/${g.id}` : `/game/${g.id}`;
}

/** Native app only: open games as a compact list (time · game and ground ·
    spots left), shown instead of the card scroller. */
function GamesList({ games }: { games: RailEvent[] }) {
  return (
    <div className="app-only app-games">
      {games.slice(0, 5).map((g) => {
        const d = new Date(g.event_date);
        const [hm, ap] = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: KTM }).split(" ");
        const day = d.toLocaleDateString("en-CA", { timeZone: KTM }) === new Date().toLocaleDateString("en-CA", { timeZone: KTM })
          ? ap
          // en-US on purpose: en-GB month names differ between Node and browsers ("Sep" / "Sept").
          : `${d.toLocaleDateString("en-US", { weekday: "short", timeZone: KTM })} ${ap}`;
        return (
          <Link key={g.id} href={gameHref(g)} className="app-game">
            <span className="app-game-time"><b>{hm}</b><small>{day}</small></span>
            <span className="app-game-txt">
              <b>{g.title}</b>
              <small>{[g.venue, g.sport].filter(Boolean).join(" · ")}</small>
            </span>
            <span className="app-game-spots">{g.slots_remaining} {g.slots_remaining === 1 ? "spot" : "spots"}</span>
          </Link>
        );
      })}
    </div>
  );
}

/** Native app only: the one card under the green top of home. It shows
    what matters right now, in this order: a live match, else the next
    open game with spots, else a nudge to book a ground. */
export function AppNowCard({ live, game }: { live?: RailMatch; game?: RailEvent }) {
  if (live) {
    const intel = live.intel;
    const a = intel ? intel.a || "0" : live.scoreA ?? 0;
    const b = intel ? intel.b || "0" : live.scoreB ?? 0;
    const line = intel
      ? [intel.period, intel.brief].filter(Boolean).join(" · ")
      : [live.sport, live.roundLabel].filter(Boolean).join(" · ");
    return (
      <Link
        href={intel ? `/tournaments/${live.tournamentId}/live/${intel.contestId}` : `/tournaments/${live.tournamentId}`}
        className="app-only app-now"
        aria-label={`Live: ${live.teamA.name} ${a}, ${live.teamB.name} ${b}. ${live.tournamentName}`}
      >
        <span className="app-now-k"><i className="app-now-dot" />Live · {live.tournamentName}</span>
        <span className="app-now-score">
          <span className="app-now-teams"><b>{live.teamA.name}</b><b>{live.teamB.name}</b></span>
          <span className="app-now-num">{a}<em>–</em>{b}</span>
        </span>
        {line && <span className="app-now-line">{line}</span>}
      </Link>
    );
  }
  if (game) {
    const d = new Date(game.event_date);
    const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: KTM });
    const day = d.toLocaleDateString("en-US", { weekday: "short", timeZone: KTM }).toUpperCase();
    const date = d.toLocaleDateString("en-US", { day: "numeric", timeZone: KTM });
    return (
      <Link href={gameHref(game)} className="app-only app-now">
        <span className="app-now-row">
          <span className="app-now-date"><small>{day}</small><b>{date}</b></span>
          <span className="app-now-txt">
            <span className="app-now-k">Open game near you</span>
            <b>{time} · {game.title}</b>
            <small>{[game.venue, `${game.slots_remaining} ${game.slots_remaining === 1 ? "spot" : "spots"} left`].filter(Boolean).join(" · ")}</small>
          </span>
          <span className="app-now-go">Join</span>
        </span>
      </Link>
    );
  }
  return (
    <Link href="/create" className="app-only app-now">
      <span className="app-now-row">
        <span className="app-now-txt">
          <span className="app-now-k">Nothing on yet</span>
          <b>Book a ground and start a game</b>
          <small>Open your booking and others can fill the spots.</small>
        </span>
        <span className="app-now-go">Book</span>
      </span>
    </Link>
  );
}

export function MatchesRail({ matches }: { matches: RailMatch[] }) {
  if (matches.length === 0) return null;
  return (
    <Rail
      title="Live scores"
      sub="Live and upcoming matches from tournaments on Sportonica."
      href="/tournaments" hrefLabel="See all tournaments"
    >
      {matches.map((m) => <MatchCard key={m.id} m={m} />)}
    </Rail>
  );
}
