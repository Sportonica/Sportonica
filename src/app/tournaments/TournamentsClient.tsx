"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { MapPin, Star, Check, Trophy, Users, Search } from "lucide-react";
import NotificationBell from "@/components/NotificationBell";
import type { TournamentBrowseItem } from "@/lib/play/tournaments";
import { tournamentPath } from "@/lib/tournaments/types";
import CardShareButton from "@/components/tournaments/CardShareButton";
import "./tournament-cards.css";

const KTM = "Asia/Kathmandu";

function when(iso: string | null) {
  if (!iso) return "Date TBD";
  const d = new Date(iso);
  const key = (x: Date) => x.toLocaleDateString("en-CA", { timeZone: KTM });
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: KTM });
  if (key(d) === key(new Date())) return `Tonight · ${time}`;
  if (key(d) === key(new Date(Date.now() + 864e5))) return `Tomorrow · ${time}`;
  return `${d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: KTM })} · ${time}`;
}

// Which day of a live tournament it is, counted in Kathmandu calendar
// days — "Day 2" says more on a running event than its start date does.
function liveDay(iso: string | null) {
  if (!iso) return null;
  const day = (x: Date) => Date.parse(x.toLocaleDateString("en-CA", { timeZone: KTM }));
  const n = Math.round((day(new Date()) - day(new Date(iso))) / 864e5) + 1;
  return n >= 1 ? n : null;
}

export default function TournamentsClient({ items }: { items: TournamentBrowseItem[] }) {
  const [sport, setSport] = useState<string | null>(null);

  // Only offer sports that actually have something on right now — a
  // filter row full of empty options is worse than no filter at all.
  const sports = useMemo(
    () => Array.from(new Set(items.map((e) => e.sport))).sort(),
    [items]
  );
  // App only: the search box under the title filters by name or venue.
  const [q, setQ] = useState("");
  const t = q.trim().toLowerCase();
  const shown = items.filter((e) =>
    (!sport || e.sport === sport) &&
    (!t || e.title.toLowerCase().includes(t) || e.venue.toLowerCase().includes(t))
  );

  // Arc look: the organizers' banners lead the page, one at a time.
  // Live first, then upcoming, then finished ones; those with a banner first.
  const featured = shown
    .map((e) => ({
      e,
      score: (e.kind === "tournament" && e.live ? 4 : 0)
        + (e.kind === "tournament" && e.completed ? 0 : 2)
        + (e.bannerUrl && /^https?:\/\//i.test(e.bannerUrl) ? 1 : 0),
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map((x) => x.e);
  const [slide, setSlide] = useState(0);
  const [findOpen, setFindOpen] = useState(false);

  return (
    <div className="play tourn-page">
      <div className="play-wrap">
        {/* App only: title row (bell, organize) and search, as on Book and Chats. */}
        <div className="app-only ev-app">
          <div className="ac-head">
            <h1>Tournaments</h1>
            {/* Arc look: search is a round button that opens the search box. */}
            <button type="button" className={`arc-only ac-btn arc-search-btn${findOpen ? " on" : ""}`}
              aria-label="Search tournaments" aria-expanded={findOpen} onClick={() => setFindOpen((v) => !v)}>
              <Search size={19} />
            </button>
            <NotificationBell inline />
            <Link href="/organize" className="ac-btn dark" aria-label="Organize a tournament"><Trophy size={19} /><span className="arc-only">Organize</span></Link>
          </div>
          <label className={`app-search-box${findOpen || q ? " arc-open" : ""}`}>
            <Search size={17} />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search tournaments or venues" aria-label="Search tournaments or venues" />
          </label>
        </div>

        <div className="play-hero">
          <h1>Tournaments <em>& Events.</em></h1>
          <p>
            Register a team or book a spot, and pay online
            with eSewa, Khalti or bank transfer.
          </p>
        </div>

        {sports.length > 1 && (
          <div className="tourn-filters">
            <button
              className={`tourn-chip ${sport === null ? "on" : ""}`}
              onClick={() => setSport(null)}
            >
              All sports
            </button>
            {sports.map((s) => (
              <button
                key={s}
                className={`tourn-chip ${sport === s ? "on" : ""}`}
                onClick={() => setSport(s)}
              >
                {s}
              </button>
            ))}
          </div>
        )}

        {featured.length > 0 && (
          <div className="arc-only arc-feat">
            <div
              className="arc-feat-rail"
              onScroll={(e) => {
                const el = e.currentTarget;
                setSlide(Math.round(el.scrollLeft / Math.max(1, el.clientWidth)));
              }}
            >
              {featured.map((item) => {
                const href = item.kind === "tournament" ? tournamentPath(item) : `/game/${item.id}`;
                const live = item.kind === "tournament" && item.live;
                const img = item.bannerUrl && /^https?:\/\//i.test(item.bannerUrl) ? item.bannerUrl : null;
                return (
                  <Link key={`f-${item.kind}-${item.id}`} href={href} className="arc-feat-card">
                    <div className="arc-feat-media">
                      {img ? (
                        <>
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img className="arc-feat-bg" src={img} alt="" aria-hidden="true" />
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img className="arc-feat-fg" src={img} alt={`${item.title} banner`} />
                        </>
                      ) : (
                        <span className="arc-feat-empty"><Trophy size={34} /></span>
                      )}
                      {live && <span className="arc-feat-live"><i />Live now</span>}
                    </div>
                    <div className="arc-feat-body">
                      <div className="arc-feat-txt">
                        <span className="arc-feat-k">{[item.sport, when(item.when).split(" · ")[0]].join(" · ")}</span>
                        <b>{item.title}</b>
                        {item.venue && <small>{item.venue}</small>}
                      </div>
                      <span className="arc-feat-go">{live ? "Watch" : item.kind === "event" ? "Join" : item.completed ? "Results" : "Enter team"}</span>
                    </div>
                  </Link>
                );
              })}
            </div>
            {featured.length > 1 && (
              <div className="arc-feat-dots" aria-hidden="true">
                {featured.map((x, i) => <i key={`d-${x.id}`} className={i === slide ? "on" : ""} />)}
              </div>
            )}
          </div>
        )}

        {shown.length === 0 ? (
          <div className="play-empty">
            <Trophy size={32} style={{ opacity: 0.4, marginBottom: 12 }} />
            <h3>{items.length === 0 ? "No tournaments right now" : t ? "Nothing matches that search" : "No tournaments in that sport"}</h3>
            <p>
              {items.length === 0
                ? "Once a venue or Sportonica lists one, it'll show up here."
                : "Try a different sport, or check back soon."}
            </p>
          </div>
        ) : (
          <div className="tourn-grid">
            {shown.map((item) => {
              const href = item.kind === "tournament" ? tournamentPath(item) : `/game/${item.id}`;
              const completed = item.kind === "tournament" && item.completed;
              const live = item.kind === "tournament" && item.live;
              const day = live ? liveDay(item.when) : null;
              const hasImg = item.bannerUrl && /^https?:\/\//i.test(item.bannerUrl);
              // The "Completed" chip above already says the status — repeating
              // the word here instead of the actual date it happened is just
              // noise. Showing when it happened is more useful either way.
              const dateLabel = when(item.when);
              return (
                <Link
                  key={`${item.kind}-${item.id}`} href={href} className="tc-card"
                  data-completed={completed} data-live={live} style={{ ["--tc-accent" as string]: item.sportColor }}
                >
                  <div className="tc-media">
                    {hasImg ? (
                      <>
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img className="tc-media-bg" src={item.bannerUrl!} alt="" aria-hidden="true" />
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img className="tc-media-fg" src={item.bannerUrl!} alt="" loading="lazy" />
                      </>
                    ) : (
                      <div className="tc-media-empty"><Trophy size={30} /></div>
                    )}
                    <span className={`tc-status${completed ? " done" : live ? " live" : ""}`}>
                      {completed
                        ? <><Check size={11} /> Completed</>
                        : live
                        ? <><span className="tc-live-dot" aria-hidden="true" /> Live{day && <span className="tc-live-day">Day {day}</span>}</>
                        : item.kind === "tournament"
                        ? <><Trophy size={11} /> Tournament</>
                        : item.badge === "platform" ? <><Star size={11} /> Sportonica</> : <><Check size={11} /> Official</>}
                    </span>
                    <CardShareButton href={href} title={`${item.title} · Sportonica`} />
                  </div>

                  <div className="tc-body">
                    <span className="tc-sport">{item.sport}</span>
                    <h3 className="tc-title">{item.title}</h3>
                    {item.organizerName && <div className="tc-org">By {item.organizerName}</div>}

                    <div className="tc-loc"><MapPin size={13} /><span>{item.venue}</span></div>
                    {live ? (
                      <div className="tc-date tc-date-live">
                        <span className="tc-eq" aria-hidden="true"><i /><i /><i /></span>
                        Happening now
                        {item.when && <span className="tc-date-since">since {dateLabel.split(" · ")[0]}</span>}
                      </div>
                    ) : (
                      <div className={`tc-date${!item.when ? " tbd" : ""}`}>{dateLabel}</div>
                    )}

                    <div className="tc-foot">
                      {item.kind === "tournament"
                        ? <span className="tc-foot-meta"><Users size={13} /> {item.maxTeams == null ? "Unlimited teams" : `Up to ${item.maxTeams} teams`}</span>
                        : <span className="tc-foot-meta"><Users size={13} /> {item.slotsRemaining} spots left</span>}
                      {/* no fee: nothing shown (not "Free": it may be collected outside Sportonica) */}
                      {item.fee > 0 ? <span className="tc-foot-price">Rs {item.fee}</span> : null}
                    </div>
                  </div>
                </Link>
              );
            })}
          </div>
        )}
      </div>

      <style>{`
        .tourn-filters { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 28px; }
        .tourn-chip {
          padding: 9px 16px; border-radius: 999px; border: 1px solid var(--line);
          background: transparent; color: var(--dim); font-family: inherit; font-size: 13px;
          font-weight: 700; cursor: pointer; transition: all 0.2s ease;
        }
        .tourn-chip:hover { border-color: rgba(0,98,65,0.4); color: var(--paper); }
        .tourn-chip.on { border-color: #006241; color: #006241; background: rgba(0,98,65,0.12); }
      `}</style>
    </div>
  );
}
