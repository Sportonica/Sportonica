"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentType } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  LayoutGrid, Radio, Table2, GitBranch, CalendarDays, BarChart3, Users, X, Star, ChevronRight, LogIn, Phone, ClipboardList, ListOrdered,
} from "lucide-react";
import { getTeamRosterPublic, getRaceResults } from "@/lib/tournaments/actions";
import { isActionError } from "@/lib/actionError";
import { useProfile } from "@/lib/hooks/useProfile";
import { getSportKind } from "@/lib/sports";
import type { MatchIntel } from "@/lib/intelligence/matchIntel";
import type { TournamentLeaders } from "@/lib/intelligence/types";
import { cricketRulesOf, type CricketStanding } from "@/lib/tournaments/standings";
import { CricketLeaders, CricketTablePublic, rankPlayers, type CricketTournamentData } from "./CricketStats";
import { CricketCrest, CricketStatus } from "./CricketArt";
import { BasketballCrest, BasketballStatus } from "./BasketballArt";
import { BracketIcon, ClipboardIcon, HoopIcon, PlayerAvatar, StumpsIcon } from "./SportIcons";
import { getTournamentLeaders, type MatchHighlight } from "@/lib/intelligence/actions";
import { diffText, isVolleyball, ratioText, standingsScheme, type VolleyballStanding } from "@/lib/tournaments/standings";
import { VOLLEYBALL_LEADERBOARDS } from "@/lib/intelligence/sports/volleyballRules";
import {
  FORMAT_LABELS, compareStageRound, sideScore, tournamentPath,
  type Tournament, type TournamentTeam, type TournamentMatch,
  type TournamentStanding, type TournamentPlayerStatRow, type MatchScorer, type TournamentAwards, type RaceResultRow, type TournamentCricketStatRow,
} from "@/lib/tournaments/types";
import TournamentRegisterTab from "./TournamentRegisterTab";
import DayFixturesShareButton from "./DayFixturesShareButton";
import BracketBoard from "../BracketBoard";
import FormattedText from "./FormattedText";
import { useLiveRefresh } from "@/lib/hooks/useLiveRefresh";
import "./event-tabs.css";

const KTM = "Asia/Kathmandu";
const NOT_FOR_SINGLE_EVENT = new Set(["Match centre", "Table", "Knockout", "Fixtures", "Player Stats"]);
const TABS = ["Match centre", "Overview", "Register", "Table", "Knockout", "Fixtures", "Player Stats", "Results", "Teams"] as const;
type Tab = (typeof TABS)[number];

const TAB_ICON: Record<Tab, ComponentType<{ size?: number }>> = {
  "Match centre": Radio, Overview: LayoutGrid, Register: ClipboardList, Table: Table2, Knockout: GitBranch, Fixtures: CalendarDays,
  "Player Stats": BarChart3, Results: ListOrdered, Teams: Users,
};

const tabSlug = (t: Tab) => t.toLowerCase().replace(/\s+/g, "-");
// Accepts "register", "player-stats", "playerstats", "Teams", … from a
// shared/QR link and maps it to a real tab (case- and separator-insensitive).
function tabFromParam(raw: string | null | undefined): Tab | null {
  if (!raw) return null;
  const norm = raw.toLowerCase().replace(/[\s_-]+/g, "");
  return TABS.find((t) => t.toLowerCase().replace(/[\s_-]+/g, "") === norm) ?? null;
}

function statusInfo(status: Tournament["status"], startsAt: string | null): { label: string; cls: string } {
  // fixtures make a tournament "live" before its first day: still upcoming until it starts
  if (status === "live") return startsAt && Date.parse(startsAt) > Date.now() ? { label: "Upcoming", cls: "upcoming" } : { label: "Ongoing", cls: "ongoing" };
  if (status === "completed") return { label: "Completed", cls: "completed" };
  if (status === "cancelled") return { label: "Cancelled", cls: "cancelled" };
  return { label: "Upcoming", cls: "upcoming" };
}

export default function EventTabs({
  tournament, teams, matches, standingsByGroup, playerStats, leaders = null, cricket = null, highlights = {}, scorers = {}, awards, myTeam, loggedIn, initialTab, intel = {}, canScore = false,
}: {
  // basketball: per-player figures from its scored games
  leaders?: TournamentLeaders | null;
  // cricket: batting and bowling entered from the fixtures
  cricketStats?: TournamentCricketStatRow[];
  // cricket: leaderboards, records and team statistics, from the same calculations as the console
  cricket?: CricketTournamentData | null;
  // match id -> what the scorer recorded for that game (period scores, top performers)
  highlights?: Record<string, MatchHighlight>;
  // goals sports: match id -> who scored, was booked or player of the match
  scorers?: Record<string, MatchScorer[]>;
  // match id -> its score in that sport's own terms, for matches scored
  // event by event. Empty for football.
  intel?: Record<string, MatchIntel>;
  // organisers and scorers: a Live scoring button in the Match centre tab
  canScore?: boolean;
  tournament: Tournament;
  teams: TournamentTeam[];
  matches: TournamentMatch[];
  standingsByGroup: Record<string, TournamentStanding[]>;
  playerStats: TournamentPlayerStatRow[];
  awards: TournamentAwards;
  myTeam: TournamentTeam | null;
  loggedIn: boolean;
  // ?tab= from the URL (e.g. a "register straight away" QR / share link),
  // resolved server-side and passed down so the first paint is right.
  initialTab?: string;
}) {
  useLiveRefresh(matches.some((m) => m.status === "live"));
  const confirmedTeams = teams.filter((t) => t.status === "confirmed");
  const hasKnockout = matches.some((m) => m.stage === "knockout");
  const hasStandings = tournament.format === "league" || tournament.format === "group_knockout";
  const isSingleEvent = tournament.format === "single_event";
  const isIndividualRace = getSportKind(tournament.sport) === "individual_race";
  const isBasketballSport = tournament.sport === "Basketball";
  const isCricketSport = getSportKind(tournament.sport) === "cricket";
  // basketball and cricket call these their own way; the URL keeps the same tab keys
  const tabLabel = (t: Tab): string => {
    if (!isBasketballSport && !isCricketSport) return t;
    if (t === "Fixtures") return isCricketSport ? "Matches" : "Games";
    if (t === "Table") return isCricketSport ? "Points table" : "Standings";
    if (t === "Knockout") return "Bracket";
    if (t === "Player Stats") return "Leaders";
    return t;
  };
  // Hide the Register tab once the tournament is well underway with no
  // team of your own to manage — nothing to do there.
  const showRegister =
    !!myTeam ||
    ["published", "registration_open", "registration_closed"].includes(tournament.status);

  const visibleTabs = TABS.filter((t) => {
    if (isSingleEvent && NOT_FOR_SINGLE_EVENT.has(t)) return false;
    if (t === "Table" && !hasStandings) return false;
    if (t === "Knockout" && !hasKnockout) return false;
    if (t === "Register" && !showRegister) return false;
    if (t === "Results" && !isIndividualRace) return false;
    // games between two sides: live scores, what is next, the latest results
    if (t === "Match centre" && (isIndividualRace || (!canScore && !matches.some((m) => m.team_a_id && m.team_b_id)))) return false;
    return true;
  });
  // Always hydrate starting on Overview, then flip to the deep-linked tab
  // (?tab=register from a QR/share link) in an effect once the client is
  // interactive, instead of starting there directly. Next's streaming SSR
  // resolves this page's dynamic content through a Suspense boundary and
  // swaps it into the DOM via an inline script before the hydration
  // bundle is guaranteed to have run — a real, timing-dependent race. For
  // Overview that swap is harmless (nothing but static markup depends on
  // it), but a non-Overview initial tab occasionally lost that race and
  // never became interactive: no click handlers, no effects, permanently
  // stuck on the SSR fallback text. Overview has never reproduced that;
  // this trades one tab-switch's worth of flash for reliably ending up
  // interactive.
  const [tab, setTab] = useState<Tab>("Overview");
  useEffect(() => {
    const t = tabFromParam(initialTab);
    if (t) setTab(t);
    // Only ever apply the URL's tab once, right after mount — not on every
    // initialTab identity change (selectTab() below already owns the tab
    // after that).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const activeTab = visibleTabs.includes(tab) ? tab : "Overview";

  // Keep the URL in sync so the current tab is shareable — plain
  // history.replaceState, no server round-trip for a client-only switch.
  const selectTab = (t: Tab) => {
    setTab(t);
    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      if (t === "Overview") url.searchParams.delete("tab");
      else url.searchParams.set("tab", tabSlug(t));
      window.history.replaceState(window.history.state, "", url);
    }
  };
  const { user, loading: authLoading } = useProfile();
  const pathname = usePathname();

  const tabRefs = useRef<Partial<Record<Tab, HTMLButtonElement>>>({});
  const barRef = useRef<HTMLDivElement | null>(null);
  const [indicator, setIndicator] = useState<{ left: number; width: number } | null>(null);
  const [hasOverflow, setHasOverflow] = useState(false);

  useLayoutEffect(() => {
    const el = tabRefs.current[activeTab];
    if (el) setIndicator({ left: el.offsetLeft, width: el.offsetWidth });
  }, [activeTab, visibleTabs.length]);

  // A quick nudge-and-settle on first load — the clearest possible
  // signal that this row scrolls, so "only 3 tabs" is never the
  // takeaway when there are really 5 or 6.
  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const overflowing = bar.scrollWidth - bar.clientWidth > 4;
    setHasOverflow(overflowing);
    if (!overflowing) return;
    bar.scrollTo({ left: 36, behavior: "smooth" });
    const t = setTimeout(() => bar.scrollTo({ left: 0, behavior: "smooth" }), 480);
    return () => clearTimeout(t);
  }, [visibleTabs.length]);

  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const onScroll = () => setHasOverflow(bar.scrollWidth - bar.scrollLeft - bar.clientWidth > 4);
    const onResize = () => {
      onScroll();
      const el = tabRefs.current[activeTab];
      if (el) setIndicator({ left: el.offsetLeft, width: el.offsetWidth });
    };
    bar.addEventListener("scroll", onScroll);
    window.addEventListener("resize", onResize);
    return () => {
      bar.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onResize);
    };
  }, [activeTab]);

  return (
    <SportLook.Provider value={isCricketSport ? "cricket" : isBasketballSport ? "basketball" : null}>
    <div className={isBasketballSport ? "ev2-bb" : undefined}>
      <div className="ev2-tabbar-wrap">
        <div className="ev2-tabbar" ref={barRef}>
          {indicator && <div className="ev2-tab-indicator" style={{ transform: `translateX(${indicator.left}px)`, width: indicator.width }} />}
          {visibleTabs.map((t) => {
            // cricket and basketball draw the bracket with their own icon set
            const Icon = t === "Knockout" && (isCricketSport || isBasketballSport) ? BracketIcon : TAB_ICON[t];
            return (
              <button
                key={t} ref={(el) => { if (el) tabRefs.current[t] = el; }}
                className={`ev2-tab ${activeTab === t ? "on" : ""}`} onClick={() => selectTab(t)}
              >
                <Icon size={15} /> {tabLabel(t)}
              </button>
            );
          })}
        </div>
        {hasOverflow && (
          <div className="ev2-tabbar-fade" aria-hidden="true">
            <ChevronRight size={14} className="ev2-tabbar-more-icon" />
          </div>
        )}
      </div>

      {activeTab === "Match centre" && (
        <MatchCentreTab matches={matches} teams={teams} intel={intel} highlights={highlights} tournamentId={tournament.id} cricket={isCricketSport} canScore={canScore} />
      )}
      {activeTab === "Overview" && (
        <OverviewTab tournament={tournament} teams={teams} matches={matches} awards={awards}
          sportBoard={isBasketballSport || isCricketSport ? (
            <SportBoard basketball={isBasketballSport} leaders={leaders} cricket={cricket} matches={matches} teams={teams}
              highlights={highlights} tournamentId={tournament.id} onAll={() => selectTab("Player Stats")} />
          ) : null} />
      )}
      {activeTab === "Register" && (
        <TournamentRegisterTab
          tournament={tournament}
          initialTeam={myTeam}
          loggedIn={loggedIn}
          confirmedCount={confirmedTeams.length}
        />
      )}
      {activeTab === "Table" && (isCricketSport
        ? <CricketTablePublic table={cricketRulesOf(tournament.scoring_rules).table} logo={(id) => teams.find((t) => t.id === id)?.logo_url ?? null}
            groups={Object.keys(standingsByGroup).sort().filter((g) => standingsByGroup[g].length).map((g) => ({ name: tournament.format === "group_knockout" ? g : null, rows: standingsByGroup[g] as CricketStanding[] }))} />
        : <TableTab tournament={tournament} standingsByGroup={standingsByGroup} teams={teams} />)}
      {activeTab === "Knockout" && <KnockoutTab matches={matches} teams={teams} intel={intel} tournamentId={tournament.id} />}
      {activeTab === "Fixtures" && (
        <FixturesPublicTab tournamentId={tournament.id} matches={matches} teams={teams} intel={intel} highlights={highlights} scorers={scorers}
          basePath={tournamentPath(tournament)} stacked={isCricketSport || isBasketballSport || isVolleyball(tournament.sport)} filterable={isVolleyball(tournament.sport)} />
      )}
      {activeTab === "Player Stats" && (
        authLoading ? null : !user ? <SignInGate what="the player stats" pathname={pathname} />
          : isBasketballSport ? <BasketballLeadersTab leaders={leaders} />
          : isVolleyball(tournament.sport) ? <VolleyballLeadersTab initial={leaders} tournamentId={tournament.id} live={tournament.status === "live"} />
          : isCricketSport ? (cricket?.players.length ? <CricketLeaders data={cricket} /> : <div className="ev2-empty">Player stats appear here once match figures are entered.</div>)
          : <PlayerStatsTab rows={playerStats} teams={teams} basePath={tournamentPath(tournament)} />
      )}
      {activeTab === "Results" && <ResultsTab tournamentId={tournament.id} />}
      {activeTab === "Teams" && (
        authLoading ? null : user ? <TeamsTab teams={confirmedTeams} playerStats={isBasketballSport || isCricketSport || isVolleyball(tournament.sport) ? [] : playerStats} teamHref={isVolleyball(tournament.sport) ? (id) => `${tournamentPath(tournament)}/teams/${id}` : undefined} /> : <SignInGate what="the teams and squads" pathname={pathname} />
      )}

      {/* Rules only matter while you're deciding whether to register or
          getting oriented — once you're checking the table, fixtures, or
          your bracket match, they're just noise below the fold. */}
      {(activeTab === "Overview" || activeTab === "Register") && <RulesPanel tournament={tournament} />}
    </div>
    </SportLook.Provider>
  );
}

function RulesPanel({ tournament }: { tournament: Tournament }) {
  if (!tournament.rules_text && !tournament.equipment_notes && !tournament.venue_rules) return null;
  return (
    <div className="bk-panel">
      <h3>Rules</h3>
      {tournament.rules_text && <FormattedText text={tournament.rules_text} style={{ fontSize: 13.5 }} />}
      {tournament.equipment_notes && <p style={{ fontSize: 13.5, opacity: 0.8, lineHeight: 1.6 }}><b>Equipment:</b> {tournament.equipment_notes}</p>}
      {tournament.venue_rules && <p style={{ fontSize: 13.5, opacity: 0.8, lineHeight: 1.6 }}><b>Venue rules:</b> {tournament.venue_rules}</p>}
    </div>
  );
}

// ── Sign-in wall for Player Stats / Teams — everything else on this
// page stays public. ──────────────────────────────────────────────
function SignInGate({ what, pathname }: { what: string; pathname: string }) {
  return (
    <div className="ev2-empty" style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 12, padding: "40px 20px" }}>
      <LogIn size={22} style={{ opacity: 0.5 }} />
      <div>Sign in to view {what} for this tournament.</div>
      <Link
        href={`/login?redirect=${encodeURIComponent(pathname)}`}
        style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13.5, fontWeight: 700, color: "#00875a", textDecoration: "none" }}
      >
        <LogIn size={14} /> Sign in
      </Link>
    </div>
  );
}

// ── Overview ─────────────────────────────────────────────────────
function OverviewTab({ tournament, teams, matches, awards, sportBoard = null }: {
  tournament: Tournament; teams: TournamentTeam[]; matches: TournamentMatch[]; awards: TournamentAwards;
  // basketball / cricket: leaders and latest results, from what was scored
  sportBoard?: React.ReactNode;
}) {
  const confirmed = teams.filter((t) => t.status === "confirmed");
  const groups = [...new Set(teams.map((t) => t.group_name).filter((g): g is string => !!g))].sort();
  const st = statusInfo(tournament.status, tournament.starts_at);
  const hasAwards = awards.winner || awards.runnerUp || awards.semifinalists.length > 0;

  return (
    <div>
      <div className="ev2-stats">
        <div className="ev2-stat"><div className="ev2-stat-v">{confirmed.length}</div><div className="ev2-stat-l">Teams</div></div>
        <div className="ev2-stat"><div className="ev2-stat-v">{matches.length}</div><div className="ev2-stat-l">Matches</div></div>
        {groups.length > 0 && <div className="ev2-stat"><div className="ev2-stat-v">{groups.length}</div><div className="ev2-stat-l">Groups</div></div>}
        <div className="ev2-stat"><div className="ev2-stat-v" style={{ fontSize: 15 }}>{FORMAT_LABELS[tournament.format]}</div><div className="ev2-stat-l">Format</div></div>
      </div>

      <div className="ev2-card">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: tournament.description ? 14 : 0 }}>
          <div className="ev2-card-t" style={{ marginBottom: 0 }}>Tournament</div>
          <span className={`ev2-status-pill ${st.cls}`}>{st.label}</span>
        </div>
        {tournament.description && <FormattedText text={tournament.description} />}
        {tournament.organizer_name && (
          <div style={{ marginTop: 14, fontSize: 12.5, opacity: 0.8 }}>Organised by <b style={{ opacity: 1 }}>{tournament.organizer_name}</b></div>
        )}
      </div>

      {sportBoard}

      {hasAwards && (
        <div className="ev2-card">
          <div className="ev2-card-t">Awards</div>
          <div className="ev2-awards">
            {/* Glossy 3D medal/trophy renders (Microsoft Fluent Emoji, MIT
                licensed — github.com/microsoft/fluentui-emoji) instead of
                flat line icons here: genuinely distinct per tier (trophy
                vs. an actual silver vs. an actual bronze medal, not the
                same glyph recoloured) and a deliberate one-section accent,
                not a site-wide style change. */}
            {awards.winner && (
              <div className="ev2-award gold">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img className="ev2-award-badge" src="/awards/trophy.png" alt="" />
                <div className="ev2-award-l">Winner</div>
                <div className="ev2-award-v">{awards.winner}</div>
              </div>
            )}
            {awards.runnerUp && (
              <div className="ev2-award silver">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img className="ev2-award-badge" src="/awards/runner-up.png" alt="" />
                <div className="ev2-award-l">Runner-up</div>
                <div className="ev2-award-v">{awards.runnerUp}</div>
              </div>
            )}
            {awards.semifinalists.map((name) => (
              <div className="ev2-award bronze" key={name}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img className="ev2-award-badge" src="/awards/semifinalist.png" alt="" />
                <div className="ev2-award-l">Semi-finalist</div>
                <div className="ev2-award-v">{name}</div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ── Table ────────────────────────────────────────────────────────
// Rank, crest, name, then the four stats a casual viewer actually scans
// for (Points, Won, Lost, Drawn) as their own chips — Played/GF/GA/GD
// are still in the data (TournamentStanding), just not worth the row
// width for a glance-and-go standings list. One rounded card per team
// instead of a dense spreadsheet table.
function TableTab({
  tournament, standingsByGroup, teams,
}: {
  tournament: Tournament;
  standingsByGroup: Record<string, TournamentStanding[]>;
  teams: TournamentTeam[];
}) {
  const look = useContext(SportLook);
  const groups = Object.keys(standingsByGroup).sort();
  if (groups.length === 0 || groups.every((g) => standingsByGroup[g].length === 0)) {
    return <div className="ev2-empty">No results yet.</div>;
  }
  const teamLogo = (id: string) => teams.find((t) => t.id === id)?.logo_url ?? null;
  const scheme = standingsScheme(tournament.sport, tournament.scoring_rules);
  const vb = isVolleyball(tournament.sport);
  // One compact row per team, like a league table: played, won, drawn (where the sport has
  // draws), lost, scored for and against, difference and points. The top 2
  // of each group are marked, the usual qualifying places.
  return (
    <div>
      {groups.map((g) => {
        const rows = standingsByGroup[g];
        if (rows.length === 0) return null;
        return (
          <section key={g} className="ev2-st-block">
            {tournament.format === "group_knockout" && <div className="ev2-card-t">Group {g}</div>}
            <table className="ev2-st" aria-label={tournament.format === "group_knockout" ? `Group ${g} standings` : "Standings"}>
              <thead>
                <tr>
                  <th className="rk" scope="col">#</th>
                  <th className="tm" scope="col">Team</th>
                  <th scope="col" title="Played">P</th>
                  <th scope="col" title="Won">W</th>
                  {scheme.draws ? <th scope="col" title="Drawn">D</th> : null}
                  <th scope="col" title="Lost">L</th>
                  <th className="wide" scope="col" title={scheme.forName}>{scheme.forLabel}</th>
                  <th className="wide" scope="col" title={scheme.againstName}>{scheme.againstLabel}</th>
                  {vb ? <th scope="col" title="Set ratio">SR</th> : <th scope="col" title={scheme.diffName}>{scheme.diffLabel}</th>}
                  {vb ? <th className="wide" scope="col" title="Points for">PF</th> : null}
                  {vb ? <th className="wide" scope="col" title="Points against">PA</th> : null}
                  {vb ? <th className="wide" scope="col" title="Point ratio">PR</th> : null}
                  <th className="pts" scope="col" title="Points">Pts</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => {
                  const logo = teamLogo(r.team_id);
                  return (
                    <tr key={r.team_id} className={i < 2 ? "in" : undefined}>
                      <td className="rk">{i + 1}</td>
                      <td className="tm">
                        <span className="ev2-st-team">
                          <span className="ev2-st-badge">
                            {logo
                              // eslint-disable-next-line @next/next/no-img-element
                              ? <img src={logo} alt="" />
                              : look ? <SportCrest name={r.team_name} px={24} /> : r.team_name.charAt(0).toUpperCase()}
                          </span>
                          <span className="ev2-st-name">{r.team_name}</span>
                        </span>
                      </td>
                      <td>{r.played}</td>
                      <td>{r.won}</td>
                      {scheme.draws ? <td>{r.drawn}</td> : null}
                      <td>{r.lost}</td>
                      <td className="wide">{r.goals_for}</td>
                      <td className="wide">{r.goals_against}</td>
                      {vb ? <td>{ratioText((r as VolleyballStanding).set_ratio, r.goals_for)}</td> : <td>{diffText(scheme, r.goal_diff)}</td>}
                      {vb ? <td className="wide">{(r as VolleyballStanding).points_for}</td> : null}
                      {vb ? <td className="wide">{(r as VolleyballStanding).points_against}</td> : null}
                      {vb ? <td className="wide">{ratioText((r as VolleyballStanding).point_ratio, (r as VolleyballStanding).points_for)}</td> : null}
                      <td className="pts">{r.points}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </section>
        );
      })}
    </div>
  );
}

// ── Knockout — premium multi-round bracket board ────────────────────
function matchStatusPill(m: TournamentMatch): { label: string; cls: string; live?: boolean } | null {
  if (m.status === "live") return { label: "Live", cls: "live", live: true };
  if (m.status === "scheduled") return { label: "Scheduled", cls: "scheduled" };
  if (m.status === "postponed") return { label: "Postponed", cls: "postponed" };
  if (m.status === "cancelled") return { label: "Cancelled", cls: "cancelled" };
  return null;
}

function matchWhen(m: TournamentMatch): string {
  const when = m.starts_at
    ? new Date(m.starts_at).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: KTM })
    : "Date TBD";
  return m.court_label ? `${when} · ${m.court_label}` : when;
}

function KnockoutTab({ matches, teams, intel, tournamentId }: { matches: TournamentMatch[]; teams: TournamentTeam[]; intel: Record<string, MatchIntel>; tournamentId: string }) {
  const [selected, setSelected] = useState<TournamentMatch | null>(null);
  const team = (id: string | null) => (id ? teams.find((t) => t.id === id) : undefined);

  return (
    <div>
      <BracketBoard matches={matches} team={team} onMatchClick={setSelected} emptyLabel="No knockout matches added yet." />
      {selected && <MatchDetailModal match={selected} team={team} onClose={() => setSelected(null)} intel={intel[selected.id]} tournamentId={tournamentId} />}
    </div>
  );
}

// Same glassy crest badge as the standings/teams/fixtures cards — a
// bracket used to be the one place still using a plain flat-colour
// initial avatar and no real team logo. Once a match is decided, the
// loser dims instead of just the winner going bold — a clearer "this
// one's out" signal than weight alone.
function BracketSlot({ team, fallback, winner, decided, score }: {
  team: TournamentTeam | undefined; fallback: string; winner: boolean; decided: boolean; score: string | null;
}) {
  const name = team?.name ?? fallback;
  const tbd = name === "TBD" || name === "Bye";
  const loser = decided && !winner && !tbd;
  return (
    <div className={`ev2-bracket-slot ${winner ? "winner" : ""} ${loser ? "loser" : ""} ${tbd ? "tbd" : ""}`}>
      <span className="ev2-bracket-team">
        <TeamCrest name={tbd ? "?" : name} logoUrl={team?.logo_url} size="sm" />
        <span className="ev2-bracket-name">{name}</span>
      </span>
      {score != null && <span className="ev2-bracket-score">{score}</span>}
    </div>
  );
}

function MatchDetailModal({ match: m, team, onClose, intel: si, tournamentId }: {
  match: TournamentMatch; team: (id: string | null) => TournamentTeam | undefined; onClose: () => void;
  intel?: MatchIntel; tournamentId?: string;
}) {
  const pill = matchStatusPill(m);
  const decided = m.winner_team_id != null;
  return (
    <div className="ev2-scrim" onClick={onClose}>
      <div className="ev2-modal" onClick={(e) => e.stopPropagation()}>
        <div className="ev2-modal-head" style={{ alignItems: "center" }}>
          <div>
            <div className="ev2-bracket-round-label" style={{ marginBottom: 4, textAlign: "left" }}>{m.round_label}</div>
            {pill && <span className={`ev2-bracket-pill ${pill.cls}`}>{pill.live && <i className="ev2-live-dot" />}{pill.label}</span>}
          </div>
          <button aria-label="Close" className="ev2-modal-close" onClick={onClose}><X size={16} /></button>
        </div>

        <div style={{ border: "1px solid rgba(242,237,230,0.1)", borderRadius: 12, overflow: "hidden" }}>
          <BracketSlot team={team(m.team_a_id)} fallback="TBD"
            winner={decided && m.winner_team_id === m.team_a_id} decided={decided} score={sideScore(m, "a")} />
          <BracketSlot team={team(m.team_b_id)} fallback={m.team_b_id ? "TBD" : m.status === "completed" ? "Bye" : "TBD"}
            winner={decided && m.winner_team_id === m.team_b_id} decided={decided} score={sideScore(m, "b")} />
        </div>
        {(m.overs_a != null || m.overs_b != null) && (
          <div style={{ opacity: 0.65, fontSize: 12.5, marginTop: 8 }}>Overs: {m.overs_a ?? "–"} – {m.overs_b ?? "–"}{m.target_runs ? ` · target ${m.target_runs}` : ""}</div>
        )}

        {m.status === "walkover" && (
          <div className="ev2-empty" style={{ padding: "10px 0 0", textAlign: "left" }}>Walkover: {team(m.winner_team_id)?.name ?? "Unknown"}</div>
        )}
        {si && (
          <div style={{ fontSize: 13, marginTop: 10 }}>
            <div style={{ fontWeight: 700 }}>{si.a || "0"} – {si.b || "0"}{si.status === "live" ? ` · ${si.period}` : ""}</div>
            {si.brief && <div style={{ opacity: 0.7, marginTop: 2 }}>{si.brief}</div>}
            {si.result && <div style={{ opacity: 0.7, marginTop: 2 }}>{si.result}</div>}
            {tournamentId && <Link href={`/tournaments/${tournamentId}/live/${si.contestId}`} style={{ color: "#00875a", fontWeight: 700, display: "inline-block", marginTop: 6 }}>Open match centre ›</Link>}
          </div>
        )}
        {(m.score_a_et != null && m.score_b_et != null) && (
          <div style={{ opacity: 0.65, fontSize: 12.5, marginTop: 8 }}>Extra time: {m.score_a_et} – {m.score_b_et}</div>
        )}
        {(m.score_a_pens != null && m.score_b_pens != null) && (
          <div style={{ opacity: 0.65, fontSize: 12.5, marginTop: 4 }}>Penalties: {m.score_a_pens} – {m.score_b_pens}</div>
        )}

        <div style={{ opacity: 0.65, fontSize: 12.5, marginTop: 14 }}>{matchWhen(m)}</div>
        {m.notes && <div style={{ opacity: 0.65, fontSize: 12.5, marginTop: 6 }}>{m.notes}</div>}
      </div>
    </div>
  );
}

// ── Fixtures (public, read-only, by date) ──────────────────────────
type TPRow = { id: string; name: string; team: string; shown: string; sub?: string };
type TPGroup = { k: string; title: string; unit: string; major: boolean; rows: TPRow[] };
const BB_SHORT: Record<string, string> = { pts: "Pts", reb: "Reb", ast: "Ast", stl: "Stl", blk: "Blk", tpm: "3PM" };

/**
 * Each category's leader featured (avatar in team colours, crest, the
 * figure with its unit and, for the headline row, its context), then
 * second and third. The headline categories share one row; the rest share
 * the next, so the grid is always complete.
 */
function TopPerformers({ groups, sport }: { groups: TPGroup[]; sport: "cricket" | "basketball" }) {
  const majors = groups.filter((g) => g.major).length || 1;
  return (
    <div className={`ev2-tp ${sport === "basketball" ? "bb" : "ck"}`}>
      {groups.map((g) => {
        const [lead, ...rest] = g.rows;
        return (
          <section key={g.k} className={`ev2-tp-cat ${g.major ? "major" : "minor"}`} style={{ gridColumn: `span ${g.major ? 6 / majors : 2}` }}>
            <div className="ev2-tp-t">{g.title}</div>
            <div className="ev2-tp-lead">
              <PlayerAvatar sport={sport} team={lead.team} size={g.major ? 52 : 40} />
              <div className="ev2-tp-who">
                <b>{lead.name}</b>
                <span>{sport === "cricket" ? <CricketCrest name={lead.team} size={14} /> : <BasketballCrest name={lead.team} size={14} />}{lead.team}</span>
              </div>
              <div className="ev2-tp-val"><b>{lead.shown}</b><small>{g.unit}</small></div>
            </div>
            {g.major && lead.sub && lead.sub !== lead.team ? <div className="ev2-tp-sub">{lead.sub}</div> : null}
            {rest.length ? (
              <ol className="ev2-tp-rest">
                {rest.map((r, i) => <li key={r.id}><span className="r">{i + 2}</span><span className="n">{r.name}<small>{r.team}</small></span><b>{r.shown}</b></li>)}
              </ol>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}

// the unit under a top performer's figure
const TP_UNIT: Record<string, string> = { runs: "runs", wickets: "wickets", sr: "strike rate", econ: "economy", sixes: "sixes" };

// cricket and basketball tournaments draw their teams as crests (CricketArt,
// BasketballArt) instead of letters; other sports keep the letter circle
const SportLook = createContext<"cricket" | "basketball" | null>(null);

/** A team's crest in its sport's artwork, or null where the sport has none (or the slot is empty). */
function SportCrest({ name, px }: { name: string; px: number }) {
  const look = useContext(SportLook);
  if (!look || ["?", "TBD", "Bye"].includes(name)) return null;
  return look === "cricket" ? <CricketCrest name={name} size={px} /> : <BasketballCrest name={name} size={px} />;
}

function TeamCrest({ name, logoUrl, size = "md" }: { name: string; logoUrl?: string | null; size?: "sm" | "md" }) {
  const look = useContext(SportLook);
  if (look && !logoUrl && !["?", "TBD", "Bye"].includes(name)) {
    return <span className={`ev2-crest ck${size === "sm" ? " sm" : ""}`}><SportCrest name={name} px={size === "sm" ? 26 : 40} /></span>;
  }
  return (
    <span className={`ev2-crest${size === "sm" ? " sm" : ""}`}>
      {logoUrl
        // eslint-disable-next-line @next/next/no-img-element
        ? <img src={logoUrl} alt="" />
        : name.charAt(0).toUpperCase()}
    </span>
  );
}

const FIXTURE_STATUS = ["All", "Live", "Upcoming", "Completed"] as const;

// A fixture's round without its pool prefix ("A · Round 1" -> "Round 1"),
// so one chip covers that round in every pool. Knockout rounds keep their
// own names ("Semi Final", "Final").
function fixtureRound(m: TournamentMatch): { key: string; label: string } {
  const raw = m.round_label || `Round ${m.round}`;
  const prefix = m.group_name ? `${m.group_name} · ` : "";
  const label = prefix && raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
  return { key: `${m.stage}:${label}`, label };
}

function FilterChips({ label, options, value, onChange }: {
  label: string;
  options: { key: string; label: string; title?: string; count: number }[];
  value: string | null;
  onChange: (v: string | null) => void;
}) {
  return (
    <div className="ev2-chiprow" role="group" aria-label={label}>
      <span className="ev2-chiprow-lbl">{label}</span>
      <div className="ev2-chips">
        <button type="button" className={`ev2-chip${value === null ? " on" : ""}`} aria-pressed={value === null} onClick={() => onChange(null)}>All</button>
        {options.map((o) => (
          <button key={o.key} type="button" title={o.title} aria-pressed={value === o.key}
            className={`ev2-chip${value === o.key ? " on" : ""}${o.count === 0 ? " empty" : ""}`}
            onClick={() => onChange(value === o.key ? null : o.key)}>
            {o.label}<span className="ev2-chip-n">{o.count}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function FixturesPublicTab({ tournamentId, matches: allMatches, teams, intel, highlights = {}, scorers = {}, basePath, stacked = false, filterable = false }: {
  tournamentId: string; matches: TournamentMatch[]; teams: TournamentTeam[]; intel: Record<string, MatchIntel>;
  highlights?: Record<string, MatchHighlight>;
  scorers?: Record<string, MatchScorer[]>;
  basePath: string;
  // cricket's and basketball's scores ("180/4 – 156/2", "114 – 113") are too wide to share a phone's line with two names, and volleyball's set scores need the width: there the teams stack
  stacked?: boolean;
  // volleyball: filter by status, pool and round
  filterable?: boolean;
}) {
  const [statusFilter, setStatusFilter] = useState<(typeof FIXTURE_STATUS)[number]>("All");
  const [poolFilter, setPoolFilter] = useState<string | null>(null);
  const [roundFilter, setRoundFilter] = useState<string | null>(null);
  const byStatus = (m: TournamentMatch) => {
    const done = m.status === "completed" || m.status === "walkover";
    if (statusFilter === "Live") return m.status === "live";
    if (statusFilter === "Upcoming") return !done && m.status !== "live" && m.status !== "cancelled";
    if (statusFilter === "Completed") return done;
    return true;
  };
  const byPool = (m: TournamentMatch) => !poolFilter || m.group_name === poolFilter;
  const byRound = (m: TournamentMatch) => !roundFilter || fixtureRound(m).key === roundFilter;
  const pools = [...new Set(allMatches.map((m) => m.group_name).filter((g): g is string => !!g))].sort();
  const rounds = [...new Map([...allMatches].sort(compareStageRound).map((m) => [fixtureRound(m).key, fixtureRound(m).label])).entries()];
  // each chip counts what it would show alongside the other filters
  const poolCount = (g: string) => allMatches.filter((m) => m.group_name === g && byStatus(m) && byRound(m)).length;
  const roundCount = (k: string) => allMatches.filter((m) => fixtureRound(m).key === k && byStatus(m) && byPool(m)).length;
  const matches = !filterable ? allMatches : allMatches.filter((m) => byStatus(m) && byPool(m) && byRound(m));
  // a played game's detail (innings, result, top performers) opens on tap, one game at a time or several
  const [open, setOpen] = useState<Set<string>>(new Set());
  const toggle = (id: string) => setOpen((cur) => { const next = new Set(cur); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  if (allMatches.length === 0) return <div className="ev2-empty">Fixtures haven&apos;t been generated yet.</div>;
  const team = (id: string | null) => (id ? teams.find((t) => t.id === id) : undefined);
  const teamName = (id: string | null) => team(id)?.name ?? "Unknown";

  // Day by day; within a day, round by round (Phase 1 before Round of
  // 32), then by kick-off time. Unscheduled matches go last.
  const day = (m: TournamentMatch) => (m.starts_at ? new Date(m.starts_at).toLocaleDateString("en-CA", { timeZone: KTM }) : null);
  const sorted = [...matches].sort((a, b) => {
    const da = day(a), db = day(b);
    if (!da && !db) return compareStageRound(a, b) || a.created_at.localeCompare(b.created_at);
    if (!da) return 1;
    if (!db) return -1;
    return da.localeCompare(db) || compareStageRound(a, b) || a.starts_at!.localeCompare(b.starts_at!);
  });

  // Grouped by the ISO calendar date (KTM) so each group's "Share this
  // day" button can ask the card route for exactly that date — the
  // display label above is just for the header, not what's queried on.
  const groups = new Map<string, { label: string; matches: TournamentMatch[] }>();
  for (const m of sorted) {
    const key = day(m) ?? "tbd";
    const label = m.starts_at
      ? new Date(m.starts_at).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: KTM })
      : "Date to be announced";
    if (!groups.has(key)) groups.set(key, { label, matches: [] });
    groups.get(key)!.matches.push(m);
  }

  return (
    <div className="ev2-card">
      {filterable ? (
        <div className="ev2-fixture-filters">
          <div className="ev2-subtabs">
            {FIXTURE_STATUS.map((f) => <button key={f} className={`ev2-subtab ${statusFilter === f ? "on" : ""}`} onClick={() => setStatusFilter(f)}>{f}</button>)}
          </div>
          {pools.length > 1 ? (
            <FilterChips label="Pool" value={poolFilter} onChange={setPoolFilter}
              options={pools.map((g) => ({ key: g, label: g, count: poolCount(g) }))} />
          ) : null}
          {rounds.length > 1 ? (
            <FilterChips label="Round" value={roundFilter} onChange={setRoundFilter}
              options={rounds.map(([k, label]) => ({ key: k, label: label.replace(/^Round /, ""), title: label, count: roundCount(k) }))} />
          ) : null}
        </div>
      ) : null}
      {matches.length === 0 ? <div className="ev2-empty">No matches here.</div> : null}
      {[...groups.entries()].map(([key, { label, matches: ms }]) => (
        <div key={key}>
          <div className="ev2-fixture-date">
            <span>{label}</span>
            {key !== "tbd" && <DayFixturesShareButton tournamentId={tournamentId} date={key} dateLabel={label} />}
          </div>
          {ms.map((m) => {
            const teamAName = m.team_a_id ? teamName(m.team_a_id) : "TBD";
            const teamBName = m.team_b_id ? teamName(m.team_b_id) : m.status === "completed" ? "Bye" : "TBD";
            const live = m.status === "live";
            const si = intel[m.id];
            const h = highlights[m.id];
            const sc = m.status === "completed" || live ? scorers[m.id] : undefined;
            const canOpen = (!!h && (!!h.periods || !!h.stars.length || !!h.result)) || !!sc?.length;
            const isOpen = canOpen && open.has(m.id);
            return (
              <div key={m.id} className={`ev2-fixture${stacked ? " stack" : ""}${canOpen ? " expandable" : ""}${isOpen ? " open" : ""}`}
                {...(canOpen ? {
                  role: "button", tabIndex: 0, "aria-expanded": isOpen, onClick: () => toggle(m.id),
                  onKeyDown: (e: React.KeyboardEvent) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(m.id); } },
                } : {})}>
                <div className="ev2-fixture-time">
                  {m.starts_at ? new Date(m.starts_at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: KTM }) : "TBD"}
                </div>
                <span className="ev2-fixture-team ev2-fixture-team-left">
                  <TeamCrest name={teamAName} logoUrl={team(m.team_a_id)?.logo_url} size="sm" />
                  <span className="ev2-fixture-name">{teamAName}</span>
                </span>
                <span className="ev2-fixture-mid">
                  {m.status === "walkover" ? (
                    <span className="score wo">W/O</span>
                  ) : si && (live || m.status === "completed") ? (
                    // scored event by event: the score as that sport writes it
                    <span className={live ? "live" : "score"} title={si.brief || undefined}>
                      {live && <i className="ev2-live-dot" />}
                      {si.a || "0"} – {si.b || "0"}
                    </span>
                  ) : m.status === "completed" && m.score_a !== null && m.score_b !== null ? (
                    <span className="score">{sideScore(m, "a")} – {sideScore(m, "b")}</span>
                  ) : live ? (
                    <span className="live">
                      <i className="ev2-live-dot" />
                      {m.score_a !== null && m.score_b !== null ? `${sideScore(m, "a")} – ${sideScore(m, "b")}` : "Live"}
                    </span>
                  ) : <span className="vs">vs</span>}
                </span>
                <span className="ev2-fixture-team ev2-fixture-team-right">
                  <span className="ev2-fixture-name">{teamBName}</span>
                  <TeamCrest name={teamBName} logoUrl={team(m.team_b_id)?.logo_url} size="sm" />
                </span>
                <div className="ev2-fixture-round">
                  {si && live ? (
                    <Link href={`/tournaments/${tournamentId}/live/${si.contestId}`} style={{ color: "inherit", fontWeight: 700 }} onClick={(e) => e.stopPropagation()}>
                      {si.period} ›
                    </Link>
                  ) : canOpen ? (
                    <span className="ev2-fixture-more">{m.round_label ? <span className="lbl">{m.round_label}</span> : null}<i aria-hidden="true">▾</i></span>
                  ) : si ? (
                    <Link href={`/tournaments/${tournamentId}/live/${si.contestId}`} style={{ color: "inherit", fontWeight: 700 }} onClick={(e) => e.stopPropagation()}>Match centre ›</Link>
                  ) : m.round_label}
                </div>
                {filterable && !isOpen && h?.periods ? (
                  <div className="ev2-fixture-sets">{h.periods.map((p) => `${p.a}–${p.b}`).join(" | ")}</div>
                ) : null}
                {isOpen ? (h ? <GameDetail h={h} tournamentId={tournamentId} names={[teamAName, teamBName]} />
                  : <ScorersDetail rows={sc!} teamA={m.team_a_id} basePath={basePath} />) : null}
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

// ── Player stats leaderboard ────────────────────────────────────
// One stat at a time behind its own sub-tab (Goals / Assists / Yellow
// cards / Red cards), each a plain ranked list — rather than every
// stat squeezed into chips on one row. Ranked and filtered to players
// with a non-zero value for whichever stat is active.
const STAT_TABS = [
  { key: "goals", label: "Goals" },
  { key: "assists", label: "Assists" },
  { key: "yellow_cards", label: "Yellow cards" },
  { key: "red_cards", label: "Red cards" },
] as const;
type StatKey = (typeof STAT_TABS)[number]["key"];

function PlayerStatsTab({ rows, teams, basePath }: { rows: TournamentPlayerStatRow[]; teams: TournamentTeam[]; basePath: string }) {
  const [stat, setStat] = useState<StatKey>("goals");
  if (rows.length === 0) return <div className="ev2-empty">No player stats recorded yet.</div>;

  const activeLabel = STAT_TABS.find((t) => t.key === stat)!.label;
  const sorted = rows.filter((r) => r[stat] > 0).sort((a, b) => b[stat] - a[stat]);

  return (
    <div>
      <div className="ev2-subtabs">
        {STAT_TABS.map((t) => (
          <button key={t.key} className={`ev2-subtab ${stat === t.key ? "on" : ""}`} onClick={() => setStat(t.key)}>
            {t.label}
          </button>
        ))}
      </div>
      {sorted.length === 0 ? (
        <div className="ev2-empty">No {activeLabel.toLowerCase()} recorded yet.</div>
      ) : (
        <div className="ev2-standings">
          <div className="ev2-srow-head">
            <span className="ev2-srow-head-rank" />
            <span className="ev2-srow-head-badge" />
            <span>Player</span>
            <span className="ev2-srow-head-stat">{activeLabel}</span>
          </div>
          {sorted.map((r, i) => {
            const logo = teams.find((t) => t.id === r.team_id)?.logo_url;
            return (
              <Link key={r.team_player_id} href={`${basePath}/players/${r.team_player_id}`} className={`ev2-srow${i < 2 ? " top3" : ""}`}
                style={{ color: "inherit", textDecoration: "none" }}>
                <span className="ev2-srow-rank">{i + 1}</span>
                <TeamCrest name={r.player_name} logoUrl={logo} />
                <div className="ev2-prow-id">
                  <span className="ev2-srow-name">{r.player_name}</span>
                  <span className="ev2-prow-team">{r.team_name}</span>
                </div>
                <span className="ev2-srow-stat">{r[stat]}</span>
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Under a goals-sport result, as a match report writes it: each side's scorers under its own name, then bookings and player of the match. */
function ScorersDetail({ rows, teamA, basePath }: { rows: MatchScorer[]; teamA: string | null; basePath: string }) {
  const card = (r: MatchScorer) => `${basePath}/players/${r.team_player_id}`;
  const side = (a: boolean) => rows.filter((r) => r.goals > 0 && (r.team_id === teamA) === a);
  const booked = rows.filter((r) => r.yellow_cards > 0 || r.red_card);
  const mom = rows.find((r) => r.is_mom);
  const goalList = (list: MatchScorer[]) => list.map((r) => (
    <Link key={r.team_player_id} href={card(r)} onClick={(e) => e.stopPropagation()}>
      {r.player_name} <span className="ev2-balls" aria-label={`${r.goals} goal${r.goals !== 1 ? "s" : ""}`}>{"⚽".repeat(Math.min(r.goals, 5))}{r.goals > 5 ? ` ×${r.goals}` : ""}</span>
    </Link>
  ));
  const [a, b] = [side(true), side(false)];
  return (
    <div className="ev2-fixture-extra">
      {a.length || b.length ? (
        <div className="ev2-scorers">
          <div className="side-a">{goalList(a)}</div>
          <div className="side-b">{goalList(b)}</div>
        </div>
      ) : null}
      {booked.length ? (
        <div className="ev2-bookings">
          {booked.map((r) => (
            <span key={r.team_player_id}>
              {r.red_card ? <i className="ev2-bk-card red" aria-label="Red card" /> : <i className="ev2-bk-card yellow" aria-label="Yellow card" />}
              {r.player_name}{r.yellow_cards > 1 ? ` ×${r.yellow_cards}` : ""}
            </span>
          ))}
        </div>
      ) : null}
      {mom ? (
        <div className="ev2-mom"><Star size={12} fill="currentColor" /> Player of the match: <Link href={card(mom)} onClick={(e) => e.stopPropagation()}>{mom.player_name}</Link></div>
      ) : null}
    </div>
  );
}

/** Under a game card: the period scores, the result and the top performers, then the full box score. */
function GameDetail({ h, tournamentId, names }: { h: MatchHighlight; tournamentId: string; names?: [string, string] }) {
  if (!h.periods && !h.stars.length && !h.result) return null;
  return (
    <div className="ev2-fixture-extra">
      {h.periods ? (
        <div className="ev2-periods">
          {/* a quarter has both sides' points; an innings only the batting side's runs, so it names the side */}
          {h.periods.map((p) => (
            <span key={p.label}><b>{p.label}</b> {p.a && p.b ? `${p.a}–${p.b}` : `${names ? `${names[p.a ? 0 : 1]} ` : ""}${p.a || p.b}`}</span>
          ))}
        </div>
      ) : null}
      {h.result ? <div className="ev2-game-result">{h.result}</div> : null}
      {h.stars.length ? (
        <div className="ev2-stars">
          {h.stars.map((st, i) => <span key={i} className={`side-${st.side}`}>{st.text}</span>)}
        </div>
      ) : null}
      {/* the link opens the scorecard; tapping anywhere else closes the detail again */}
      <Link className="ev2-game-link" href={`/tournaments/${tournamentId}/live/${h.contestId}`} onClick={(e) => e.stopPropagation()}>{h.sport === "cricket" ? "Scorecard" : h.sport === "futsal" ? "Match centre" : "Box score"} ›</Link>
    </div>
  );
}

/** Overview for basketball and cricket: who leads the tournament, and the latest results. */
function SportBoard({ basketball, leaders, cricket, matches, teams, highlights, tournamentId, onAll }: {
  basketball: boolean; leaders: TournamentLeaders | null; cricket: CricketTournamentData | null;
  matches: TournamentMatch[]; teams: TournamentTeam[]; highlights: Record<string, MatchHighlight>; tournamentId: string; onAll: () => void;
}) {
  const num = (v: unknown) => (typeof v === "number" ? v : 0);
  const name = (id: string | null) => teams.find((t) => t.id === id)?.name ?? "TBD";
  // the categories each sport leads with, the first ones as the headline row
  const performers: TPGroup[] = basketball
    ? BB_STATS.map((st, i) => ({
        k: st.total, title: st.label, unit: `${BB_SHORT[st.total]} / game`, major: i < 3,
        rows: [...(leaders?.rows ?? [])].filter((r) => num(r.values[st.avg]) > 0)
          .sort((a, b) => num(b.values[st.avg]) - num(a.values[st.avg])).slice(0, 3)
          .map((r) => ({ id: r.subjectKey, name: r.name, team: r.teamName, shown: num(r.values[st.avg]).toFixed(1),
            sub: `${num(r.values[st.total])} ${BB_SHORT[st.total].toLowerCase()} · ${r.contests} game${r.contests === 1 ? "" : "s"}` })),
      })).filter((g) => g.rows.length)
    : cricket ? ([
        ["runs", "Top run scorers"], ["wickets", "Top wicket takers"], ["sr", "Best strike rate"], ["econ", "Best economy"], ["sixes", "Most sixes"],
      ] as const).map(([k, title], i) => ({
        k, title, unit: TP_UNIT[k], major: i < 2,
        rows: rankPlayers(cricket.players, k).slice(0, 3).map(({ p, shown, sub }) => ({ id: p.id, name: p.name, team: p.team, shown, sub })),
      })).filter((g) => g.rows.length) : [];
  const latest = matches.filter((m) => m.status === "completed" && m.team_a_id && m.team_b_id)
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 3);
  if (!performers.length && !latest.length) return null;
  return (
    <>
      {performers.length ? (
        <div className="ev2-card">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
            <div className="ev2-card-t">Top performers</div>
            <button className="ev2-game-link" onClick={onAll}>All ›</button>
          </div>
          <TopPerformers groups={performers} sport={basketball ? "basketball" : "cricket"} />
        </div>
      ) : null}
      {latest.length ? (
        <div className="ev2-card">
          <div className="ev2-card-t">Latest results</div>
          {latest.map((m) => {
            const h = highlights[m.id];
            const line = <><b>{name(m.team_a_id)}</b> {sideScore(m, "a")} – {sideScore(m, "b")} <b>{name(m.team_b_id)}</b></>;
            return (
              <div key={m.id} className="ev2-latest">
                {h ? <Link href={`/tournaments/${tournamentId}/live/${h.contestId}`}>{line} ›</Link> : <span>{line}</span>}
                {h?.stars.length ? <div className="ev2-stars">{h.stars.slice(0, 2).map((st, i) => <span key={i} className={`side-${st.side}`}>{st.text}</span>)}</div> : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </>
  );
}

// Basketball leaders: one stat at a time, the game total with the per-game average beside it.
const BB_STATS = [
  { total: "pts", avg: "ppg", label: "Points" },
  { total: "reb", avg: "rpg", label: "Rebounds" },
  { total: "ast", avg: "apg", label: "Assists" },
  { total: "stl", avg: "spg", label: "Steals" },
  { total: "blk", avg: "bpg", label: "Blocks" },
  { total: "tpm", avg: "tpmPg", label: "3-pointers" },
] as const;

// Volleyball leaders: one award at a time, each with how it is worked out.
function VolleyballLeadersTab({ initial, tournamentId, live }: { initial: TournamentLeaders | null; tournamentId: string; live: boolean }) {
  const [board, setBoard] = useState(VOLLEYBALL_LEADERBOARDS[0]);
  const [leaders, setLeaders] = useState(initial);
  // only this tab, only while someone is looking at it, only while there is something to follow
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      getTournamentLeaders(tournamentId).then((res) => { if (!isActionError(res)) setLeaders(res); }).catch(() => { /* the next tick tries again */ });
    }, 20_000);
    return () => clearInterval(timer);
  }, [live, tournamentId]);
  if (!leaders?.rows.length) return <div className="ev2-empty">Player stats appear here once matches have player figures. Results entered without them don&apos;t count towards these.</div>;
  const raw = (r: (typeof leaders.rows)[number]) => r.values as Record<string, number | null>;
  const sorted = leaders.rows
    .filter((r) => { const v = board.value(raw(r)); return v !== null && (v > 0 || board.key === "attacker") && (!board.minKey || (raw(r)[board.minKey] ?? 0) >= (board.min ?? 0)); })
    .sort((x, y) => (board.value(raw(y))! - board.value(raw(x))!) || ((board.then?.(raw(y)) ?? 0) - (board.then?.(raw(x)) ?? 0)));
  const shown = (r: (typeof leaders.rows)[number]) => {
    const v = board.value(raw(r))!;
    return board.format === "pct" ? `${v.toFixed(1)}%` : board.format === "dec1" ? v.toFixed(1) : v;
  };
  return (
    <div>
      <div className="ev2-subtabs">
        {VOLLEYBALL_LEADERBOARDS.map((b) => <button key={b.key} className={`ev2-subtab ${board.key === b.key ? "on" : ""}`} onClick={() => setBoard(b)}>{b.title}</button>)}
      </div>
      <p className="ev2-prow-team" style={{ margin: "0 0 10px" }}>{board.how}</p>
      {sorted.length === 0 ? <div className="ev2-empty">Nothing recorded for this yet.</div> : (
        <div className="ev2-standings">
          {sorted.map((r, i) => (
            <div key={r.subjectKey} className={`ev2-srow${i < 2 ? " top3" : ""}`}>
              <span className="ev2-srow-rank">{i + 1}</span>
              <div className="ev2-prow-id">
                <span className="ev2-srow-name">{r.name}</span>
                <span className="ev2-prow-team">{r.teamName} · {r.contests} match{r.contests === 1 ? "" : "es"}</span>
              </div>
              <span className="ev2-srow-stat">{shown(r)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function BasketballLeadersTab({ leaders }: { leaders: TournamentLeaders | null }) {
  const [stat, setStat] = useState<(typeof BB_STATS)[number]>(BB_STATS[0]);
  if (!leaders?.rows.length) return <div className="ev2-empty">Player stats appear here once games are scored.</div>;
  const num = (v: unknown) => (typeof v === "number" ? v : 0);
  const sorted = leaders.rows.filter((r) => num(r.values[stat.total]) > 0).sort((a, b) => num(b.values[stat.total]) - num(a.values[stat.total]));
  return (
    <div>
      <div className="ev2-subtabs">
        {BB_STATS.map((t) => (
          <button key={t.total} className={`ev2-subtab ${stat.total === t.total ? "on" : ""}`} onClick={() => setStat(t)}>{t.label}</button>
        ))}
      </div>
      {sorted.length === 0 ? <div className="ev2-empty">No {stat.label.toLowerCase()} recorded yet.</div> : (
        <div className="ev2-standings">
          <div className="ev2-srow-head">
            <span className="ev2-srow-head-rank" />
            <span className="ev2-srow-head-badge" />
            <span>Player</span>
            <span className="ev2-srow-head-stat">{stat.label}</span>
          </div>
          {sorted.map((r, i) => (
            <div key={r.subjectKey} className={`ev2-srow${i < 2 ? " top3" : ""}`}>
              <span className="ev2-srow-rank">{i + 1}</span>
              {/* a player, not a team: an athlete in their team's colours */}
              <span className="ev2-crest ck"><PlayerAvatar sport="basketball" team={r.teamName} size={40} /></span>
              <div className="ev2-prow-id">
                <span className="ev2-srow-name">{r.name}</span>
                <span className="ev2-prow-team">{r.teamName} · {r.contests} game{r.contests === 1 ? "" : "s"} · {num(r.values[stat.avg]).toFixed(1)} per game</span>
              </div>
              <span className="ev2-srow-stat">{num(r.values[stat.total])}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ── Results (Running — ranked leaderboard per category) ────────────
function fmtFinishTime(t: string | null): string {
  if (!t) return "—";
  const m = t.match(/(\d+):(\d{2}):(\d{2})/);
  return m ? `${m[1].padStart(2, "0")}:${m[2]}:${m[3]}` : t;
}

function ResultsTab({ tournamentId }: { tournamentId: string }) {
  const [loading, setLoading] = useState(true);
  const [rows, setRows] = useState<RaceResultRow[]>([]);

  useEffect(() => {
    let cancelled = false;
    getRaceResults(tournamentId).then((res) => {
      if (cancelled) return;
      if (!isActionError(res)) setRows(res);
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [tournamentId]);

  if (loading) return <div className="ev2-empty">Loading results…</div>;
  if (rows.length === 0) return <div className="ev2-empty">No results recorded yet.</div>;

  const byCategory = new Map<string, RaceResultRow[]>();
  for (const r of rows) {
    if (!byCategory.has(r.category_name)) byCategory.set(r.category_name, []);
    byCategory.get(r.category_name)!.push(r);
  }

  return (
    <div>
      {[...byCategory.entries()].map(([category, catRows]) => (
        <div key={category} className="ev2-standings">
          <div className="ev2-card-t">{category}</div>
          {catRows.map((r) => (
            <div key={r.team_id} className={`ev2-srow${r.rank <= 2 && r.status === "finished" ? " top3" : ""}`}>
              <span className="ev2-srow-rank">{r.status === "finished" ? r.rank : "—"}</span>
              <TeamCrest name={r.runner_name} />
              <div className="ev2-prow-id">
                <span className="ev2-srow-name">{r.runner_name}</span>
                {r.bib_number && <span className="ev2-prow-team">Bib #{r.bib_number}</span>}
              </div>
              <div className="ev2-srow-stats">
                <div className="ev2-schip">
                  <span className="l">{r.status === "finished" ? "Time" : "Status"}</span>
                  <span className="v">{r.status === "finished" ? fmtFinishTime(r.finish_time) : r.status.toUpperCase()}</span>
                </div>
              </div>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

// ── Teams + squad viewer ────────────────────────────────────────
type RosterPlayer = { id: string; role: string; name: string; is_linked: boolean };

function TeamsTab({ teams, playerStats, teamHref }: { teams: TournamentTeam[]; playerStats: TournamentPlayerStatRow[]; teamHref?: (id: string) => string }) {
  const [open, setOpen] = useState<TournamentTeam | null>(null);
  if (teams.length === 0) return <div className="ev2-empty">No confirmed teams yet.</div>;

  // Total yellow cards across the whole team, not per player — a quick
  // "this team's picked up a lot of cards" signal right on the crest,
  // same spot the Player Stats tab shows an individual's card count.
  const teamYellows = new Map<string, number>();
  for (const r of playerStats) teamYellows.set(r.team_id, (teamYellows.get(r.team_id) ?? 0) + r.yellow_cards);

  return (
    <div>
      <div className="ev2-team-grid">
        {teams.map((t, i) => {
          const yellows = teamYellows.get(t.id) ?? 0;
          const body = (
          <>
            <div className="ev2-team-card-head">
              <span className="ev2-team-card-rank">{i + 1}</span>
              <span className="ev2-team-card-badge-wrap">
                <span className="ev2-team-card-badge">
                  {t.logo_url
                    // eslint-disable-next-line @next/next/no-img-element
                    ? <img src={t.logo_url} alt="" />
                    : t.name.charAt(0).toUpperCase()}
                </span>
                {yellows > 0 && <span className="ev2-team-card-yellow" title={`${yellows} yellow card${yellows === 1 ? "" : "s"}`}>{yellows}</span>}
              </span>
              <div className="ev2-team-card-name">{t.name}</div>
            </div>
            {t.manager_name && (
              <div className="ev2-team-card-sub" style={{ display: "flex", alignItems: "center", gap: 5 }}>
                <Phone size={11} /> {t.manager_name}{t.manager_phone ? ` · ${t.manager_phone}` : ""}
              </div>
            )}
            {t.coach_name && (
              <div className="ev2-team-card-sub" style={{ display: "flex", alignItems: "center", gap: 5 }}>
                <Phone size={11} /> Coach: {t.coach_name}{t.coach_phone ? ` · ${t.coach_phone}` : ""}
              </div>
            )}
            <div className="ev2-team-card-sub">{teamHref ? "View team" : "Tap to view squad"}</div>
          </>
          );
          // volleyball teams have their own page; the others open the squad here
          return teamHref
            ? <Link key={t.id} href={teamHref(t.id)} className="ev2-team-card" style={{ color: "inherit", textDecoration: "none" }}>{body}</Link>
            : <button key={t.id} className="ev2-team-card" onClick={() => setOpen(t)}>{body}</button>;
        })}
      </div>
      {open && <SquadModal team={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

function SquadModal({ team, onClose }: { team: TournamentTeam; onClose: () => void }) {
  const [loading, setLoading] = useState(true);
  const [roster, setRoster] = useState<RosterPlayer[]>([]);
  const { user } = useProfile();
  const pathname = usePathname();
  const hasUnlinked = roster.some((p) => !p.is_linked);

  useEffect(() => {
    let cancelled = false;
    getTeamRosterPublic(team.id).then((res) => {
      if (cancelled) return;
      if (!isActionError(res)) setRoster(res);
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [team.id]);

  return (
    <div className="ev2-scrim" onClick={onClose}>
      <div className="ev2-modal" onClick={(e) => e.stopPropagation()}>
        <div className="ev2-modal-head">
          <div className="ev2-modal-id">
            <span className="ev2-team-card-badge">
              {team.logo_url
                // eslint-disable-next-line @next/next/no-img-element
                ? <img src={team.logo_url} alt="" />
                : team.name.charAt(0).toUpperCase()}
            </span>
            <div style={{ minWidth: 0 }}>
              <h3 style={{ margin: 0, fontFamily: "'Inter',sans-serif", fontSize: 17, fontWeight: 800 }}>{team.name}</h3>
              {team.manager_name && (
                <div style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 12.5, opacity: 0.65, marginTop: 4 }}>
                  <Phone size={12} /> {team.manager_name}{team.manager_phone ? ` · ${team.manager_phone}` : ""}
                </div>
              )}
              {team.coach_name && (
                <div style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 12.5, opacity: 0.65, marginTop: 2 }}>
                  <Phone size={12} /> Coach: {team.coach_name}{team.coach_phone ? ` · ${team.coach_phone}` : ""}
                </div>
              )}
            </div>
          </div>
          <button aria-label="Close" className="ev2-modal-close" onClick={onClose}><X size={16} /></button>
        </div>
        {loading ? (
          <div className="ev2-empty">Loading squad…</div>
        ) : roster.length === 0 ? (
          <div className="ev2-empty">No roster on file yet.</div>
        ) : (
          <>
            {roster.map((p) => (
              <div key={p.id} className="ev2-squad-row">
                <span className="ev2-squad-av">{p.name.charAt(0).toUpperCase()}</span>
                <span style={{ flex: 1, fontSize: 13.5 }}>{p.name}</span>
                {p.role === "captain" && <Star size={13} className="ev2-squad-star" fill="currentColor" />}
                {p.role === "substitute" && <span className="ev2-squad-sub">Sub</span>}
                {!p.is_linked && !user && (
                  <span className="ev2-squad-unlinked">Not linked</span>
                )}
              </div>
            ))}
            {hasUnlinked && !user && (
              <div style={{ marginTop: 14, paddingTop: 14, borderTop: "1px solid rgba(242,237,230,0.1)" }}>
                <p style={{ fontSize: 12, opacity: 0.65, marginBottom: 8 }}>
                  Played on this team but registered without an account? Sign in with the same email or phone you
                  registered with. Sportonica links your stats to your player card automatically.
                </p>
                <Link
                  href={`/login?redirect=${encodeURIComponent(pathname)}`}
                  style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, fontWeight: 700, color: "#00875a", textDecoration: "none" }}
                >
                  <LogIn size={14} /> Sign in to claim your stats
                </Link>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

// ── Match centre: what is on now, what is next, how the last games ended ──
function MatchCentreTab({ matches, teams, intel, highlights, tournamentId, cricket, canScore }: {
  matches: TournamentMatch[]; teams: TournamentTeam[]; intel: Record<string, MatchIntel>; highlights: Record<string, MatchHighlight>;
  tournamentId: string; cricket: boolean; canScore: boolean;
}) {
  const [allResults, setAllResults] = useState(false);
  const look = useContext(SportLook);
  const name = (id: string | null) => teams.find((t) => t.id === id)?.name ?? "TBD";
  const at = (m: TournamentMatch) => m.starts_at ?? m.updated_at;
  const games = matches.filter((m) => m.team_a_id && m.team_b_id);
  const live = games.filter((m) => m.status === "live" || intel[m.id]?.status === "live" || intel[m.id]?.status === "paused");
  const next = games.filter((m) => m.status === "scheduled" && !live.includes(m)).sort((a, b) => at(a).localeCompare(at(b))).slice(0, 4);
  const finished = games.filter((m) => m.status === "completed" || m.status === "walkover").sort((a, b) => at(b).localeCompare(at(a)));
  const done = allResults ? finished : finished.slice(0, 8);
  const centre = (m: TournamentMatch) => intel[m.id]?.contestId ?? highlights[m.id]?.contestId ?? null;
  const score = (m: TournamentMatch, side: "a" | "b") => intel[m.id]?.[side] || sideScore(m, side) || "";

  const Row = ({ m, kind }: { m: TournamentMatch; kind: "live" | "next" | "done" }) => {
    const id = centre(m);
    const mi = intel[m.id];
    const result = kind === "done" ? (highlights[m.id]?.result ?? mi?.result ?? (m.winner_team_id ? `${name(m.winner_team_id)} won` : null)) : null;
    return (
      <div className={`ev2-mc-row ${kind}`}>
        <div className="ev2-mc-meta">
          {look ? (
            <span className="ev2-mc-status">
              {look === "cricket" ? <CricketStatus kind={kind === "live" ? "live" : kind === "next" ? "upcoming" : "completed"} /> : <BasketballStatus kind={kind === "live" ? "live" : kind === "next" ? "upcoming" : "completed"} />}
              {kind === "live" && mi?.period ? mi.period : null}
            </span>
          ) : kind === "live" ? <span className="ev2-mc-live">● Live{mi?.period ? ` · ${mi.period}` : ""}</span> : <span>{matchWhen(m)}</span>}
          {m.round_label ? <span>{m.round_label}</span> : null}
        </div>
        {look && kind !== "live" ? <div className="ev2-mc-when">{matchWhen(m)}</div> : null}
        {(["a", "b"] as const).map((side) => {
          const team = side === "a" ? m.team_a_id : m.team_b_id;
          return (
            <div key={side} className={`ev2-mc-side${kind === "done" && m.winner_team_id === team ? " won" : ""}`}>
              <span className="ev2-mc-team"><TeamCrest name={name(team)} logoUrl={teams.find((t) => t.id === team)?.logo_url} size="sm" />{name(team)}</span>
              {kind !== "next" ? <b>{score(m, side)}</b> : null}
            </div>
          );
        })}
        {kind === "live" && mi?.brief ? <div className="ev2-mc-brief">{mi.brief}</div> : null}
        {result ? <div className="ev2-mc-brief">{result}</div> : null}
        {id ? (
          <Link className="ev2-game-link" href={`/tournaments/${tournamentId}/live/${id}`}>
            {kind === "live" ? "Follow live ›" : kind === "done" ? (cricket ? "Scorecard ›" : "Box score ›") : "Match page ›"}
          </Link>
        ) : null}
      </div>
    );
  };

  return (
    <div className="ev2-mc">
      <div className="ev2-card">
        <div className="ev2-mc-head">
          <div className="ev2-card-t">Live now</div>
          {canScore ? <Link className="ev2-mc-score" href={`/tournaments/${tournamentId}/score`}><ClipboardIcon size={16} color="#fff" accent="#fff" /> Live scoring</Link> : null}
        </div>
        {live.length ? <div className="ev2-mc-grid">{live.map((m) => <Row key={m.id} m={m} kind="live" />)}</div>
          : <div className="ev2-mc-none">{look === "cricket" ? <StumpsIcon size={22} /> : look === "basketball" ? <HoopIcon size={22} /> : null}<span>No game in progress right now.{next[0] ? ` Next: ${name(next[0].team_a_id)} v ${name(next[0].team_b_id)}, ${matchWhen(next[0])}.` : ""}</span></div>}
      </div>
      {next.length ? (
        <div className="ev2-card">
          <div className="ev2-card-t">Up next</div>
          <div className="ev2-mc-grid">{next.map((m) => <Row key={m.id} m={m} kind="next" />)}</div>
        </div>
      ) : null}
      {done.length ? (
        <div className="ev2-card">
          <div className="ev2-card-t">{allResults || finished.length <= 8 ? `All results (${finished.length})` : "Latest results"}</div>
          <div className="ev2-mc-grid">{done.map((m) => <Row key={m.id} m={m} kind="done" />)}</div>
          {finished.length > 8 ? (
            <button className="ev2-mc-more" onClick={() => setAllResults((v) => !v)}>{allResults ? "Show the latest only" : `Show all ${finished.length} results`}</button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
