"use client";

import { useState, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { ArrowUpRight, ImageIcon, Check, MapPin, Navigation, CalendarPlus, Tag, Loader2, Map as MapIcon } from "lucide-react";

// Eight accent pairs, cycled so a wall of grounds never looks flat.
const HUES = [
  { a: "#006241", b: "#F0872A" },  // amber
  { a: "#4ADE80", b: "#16A34A" },  // green
  { a: "#60A5FA", b: "#2563EB" },  // blue
  { a: "#5f756d", b: "#1e3932" },  // slate
  { a: "#3d8a68", b: "#004a31" },  // deep green
  { a: "#2DD4BF", b: "#0D9488" },  // teal
  { a: "#FB923C", b: "#EA580C" },  // orange
  { a: "#F87171", b: "#DC2626" },  // red
];
import BookFilters, { NO_BOOK_FILTERS, bookActiveCount, timeLabel, type BookQuery } from "./BookFilters";
import DateStrip from "@/components/shared/DateStrip";
import LocationPicker from "@/components/shared/LocationPicker";
import NotificationBell from "@/components/NotificationBell";
import { useCity, inCity, kmFrom } from "@/lib/city";
import { distanceLabel, isCoarseFix, isWithinKm } from "@/lib/distance";
import { normalizeSport, SPORT_NAMES } from "@/lib/sports";
import { useTheme } from "@/lib/hooks/useTheme";
import { getDaySlots } from "@/lib/play/availability";
import type { Venue, Court } from "@/lib/admin/types";

type VenueWithCourts = Venue & { courts: Court[] };

export default function MosaicGrid({ venues, offers = {}, initialSport = null, initialText = "", initialDate }: { venues: VenueWithCourts[]; offers?: Record<string, { label: string; amount: number }>; initialSport?: string | null; initialText?: string; initialDate?: string }) {
  const router = useRouter();
  const [theme] = useTheme();
  const { city, area } = useCity();
  const [q, setQ] = useState<BookQuery>(() => ({ ...NO_BOOK_FILTERS, sport: initialSport, text: initialText }));
  // ?date= (from the Arc home sentence) picks the day; never a past one.
  const [pickDate, setPickDate] = useState(() => {
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kathmandu" });
    return initialDate && initialDate >= today ? initialDate : today;
  });
  const [myCoords, setMyCoords] = useState<[number, number] | null>(null);
  const [coarse, setCoarse] = useState(false);
  // Cards show how far each ground is. Only read GPS when the user has
  // already allowed it — never pop a permission prompt just for browsing.
  useEffect(() => {
    if (!navigator.geolocation || !navigator.permissions) return;
    navigator.permissions.query({ name: "geolocation" }).then((st) => {
      if (st.state !== "granted") return;
      navigator.geolocation.getCurrentPosition(
        (p) => { setMyCoords([p.coords.latitude, p.coords.longitude]); setCoarse(isCoarseFix(p.coords.accuracy)); },
        () => {},
        { timeout: 8000 }
      );
    }).catch(() => {});
  }, []);
  const venueTypes = [...new Set(venues.map((v) => v.venue_type).filter(Boolean))];

  // Sport is the one filter that lives in the URL too — a shared/refreshed
  // /create?sport=Futsal link should land pre-filtered, and back/forward
  // between "Pick your game" and Book should behave like real navigation.
  function setSport(sp: string | null) {
    setQ((cur) => ({ ...cur, sport: sp }));
    router.replace(sp ? `/create?sport=${encodeURIComponent(sp)}` : "/create", { scroll: false });
  }

  function clearFilters() {
    setQ(NO_BOOK_FILTERS);
    router.replace("/create", { scroll: false });
  }

  // ── Filter the venues before laying out the mosaic ──────────────
  const R = 6371;
  const toRad = (v: number) => (v * Math.PI) / 180;
  const kmTo = (lat: number, lng: number) => {
    if (!myCoords) return null;
    const dLat = toRad(lat - myCoords[0]), dLng = toRad(lng - myCoords[1]);
    const a = Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(myCoords[0])) * Math.cos(toRad(lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  };

  const needle = q.text.trim().toLowerCase();
  const preShown = venues.filter((v) => {
    // The header already asked which city — don't make them say it twice.
    if (!inCity(v.lat, v.lng, city, area)) return false;
    if (needle) {
      const hay = [v.name, v.venue_type, ...v.sports].join(" ").toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    if (q.sport) {
      const list = (v.sports ?? []).map(normalizeSport);
      if (!list.includes(q.sport)) return false;
    }
    if (q.venueType && v.venue_type !== q.venueType) return false;
    if (q.maxKm != null) {
      if (!myCoords || v.lat == null || v.lng == null) return false;
      const km = kmTo(v.lat, v.lng);
      if (km == null || !isWithinKm(km, q.maxKm, coarse)) return false;
    }
    if (q.minPrice != null || q.maxPrice != null) {
      const rates = v.courts.map((c) => Number(c.base_price)).filter((n) => n > 0);
      const from = rates.length ? Math.min(...rates) : Infinity;
      if (q.maxPrice != null && from > q.maxPrice) return false;
      if (q.minPrice != null && from < q.minPrice) return false;
    }
    return true;
  });

  // "Search by time" needs live availability, unlike the other filters
  // above — so it runs as a separate async pass over whatever the
  // synchronous filters already narrowed down, instead of blocking them.
  const preShownIds = preShown.map((v) => v.id).join(",");
  const [availAt, setAvailAt] = useState<{ key: string; ids: Set<string> } | null>(null);
  const [checkingTime, setCheckingTime] = useState(false);

  useEffect(() => {
    if (q.time == null) { setAvailAt(null); setCheckingTime(false); return; }
    const key = `${q.time}|${pickDate}|${preShownIds}`;
    if (availAt?.key === key) return;

    let cancelled = false;
    setCheckingTime(true);
    // The stepper fires on every click — wait for the user to settle on a
    // time instead of firing a full round of court queries per click.
    const timer = setTimeout(() => {
      (async () => {
        const hits = await Promise.all(
          preShown.map(async (v) => {
            for (const c of v.courts) {
              try {
                const slots = await getDaySlots(c.id, pickDate, 60);
                if (slots.some((s) => s.mins === q.time && s.available)) return v.id;
              } catch { /* one court failing shouldn't sink the whole venue */ }
            }
            return null;
          })
        );
        if (cancelled) return;
        setAvailAt({ key, ids: new Set(hits.filter((x): x is string => x != null)) });
        setCheckingTime(false);
      })();
    }, 350);
    return () => { cancelled = true; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q.time, pickDate, preShownIds]);

  const shown = q.time == null
    ? preShown
    : preShown.filter((v) => availAt?.ids.has(v.id));

  const cells: { kind: "venue"; v: VenueWithCourts }[] =
    shown.map((v) => ({ kind: "venue" as const, v }));

  function cellTap(e: React.MouseEvent, id: string, href: string) {
    // Details are always visible now, so a tap goes straight to the venue.
    e.preventDefault();
    router.push(href);
  }

  // Touch devices have no hover, so the drawer opens for whichever card
  // is nearest the middle of the screen as you scroll.
  const gridRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (window.matchMedia("(hover: hover)").matches) return;   // desktop keeps :hover
    const root = gridRef.current;
    if (!root) return;

    const cards = Array.from(root.querySelectorAll<HTMLElement>(".fcard"));
    if (!cards.length) return;

    let raf = 0;
    const score = () => {
      raf = 0;
      const mid = window.innerHeight * 0.45;
      let best: HTMLElement | null = null;
      let bestDist = Infinity;
      for (const c of cards) {
        const r = c.getBoundingClientRect();
        if (r.bottom < 0 || r.top > window.innerHeight) { c.classList.remove("is-open"); continue; }
        const d = Math.abs(r.top + r.height / 2 - mid);
        if (d < bestDist) { bestDist = d; best = c; }
      }
      for (const c of cards) c.classList.toggle("is-open", c === best);
    };
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(score); };

    score();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [shown.length]);

  return (
    <div className={`mz ${theme}`}>
      <div className="mz-wrap">
        <div className="mz-head">
          <div>
            <h1><span className="web-only">Book your <em>venue.</em></span><span className="app-only">Book a ground</span></h1>
            {/* App only: the area picker sits under the title, as in the app design. */}
            <div className="app-only mz-app-loc"><LocationPicker /></div>
            <p>Every ground, every open slot. Lock a court, split the cost, and if you&apos;re short, open your game to the city.</p>
          </div>
          {/* App only: the page has no top header there, so the bell and a
              map button (grounds near you) sit beside the title. */}
          <div className="app-only app-head-act">
            <NotificationBell inline />
            <button className="app-head-btn" aria-label="Grounds near you on the map"
              onClick={() => window.dispatchEvent(new Event("open-nearby"))}>
              <MapIcon size={19} />
            </button>
          </div>
        </div>

        <DateStrip value={pickDate} onPick={setPickDate} />

        {/* App only: sports as one row of chips under the days. */}
        <div className="app-only app-chips" role="group" aria-label="Sport">
          <button className={!q.sport ? "on" : ""} onClick={() => setSport(null)}>All</button>
          {SPORT_NAMES.map((sp) => (
            <button key={sp} className={q.sport === sp ? "on" : ""} onClick={() => setSport(sp)}>{sp}</button>
          ))}
        </div>

        {/* Sport, area, ground type, price, distance — the Play bar's shape,
            asking about a ground instead of a game. */}
        <BookFilters
          sport={q.sport}
          setSport={setSport}
          sports={SPORT_NAMES}
          venueTypes={venueTypes}
          value={q}
          onChange={setQ}
          count={shown.length}
          onNeedLocation={() => {
            if (myCoords || !navigator.geolocation) return;
            navigator.geolocation.getCurrentPosition(
              (p) => { setMyCoords([p.coords.latitude, p.coords.longitude]); setCoarse(isCoarseFix(p.coords.accuracy)); },
              () => setQ((cur) => ({ ...cur, maxKm: null })),
              { timeout: 8000 }
            );
          }}
        />

        {checkingTime && q.time != null ? (
          <div style={{ textAlign: "center", padding: "80px 20px", opacity: 0.65 }}>
            <Loader2 size={20} style={{ animation: "spin-slow 1s linear infinite" }} />
            <p style={{ fontSize: 14, marginTop: 12 }}>Checking what&apos;s free at {timeLabel(q.time)}…</p>
          </div>
        ) : shown.length === 0 ? (
          <div style={{ textAlign: "center", padding: "80px 20px", opacity: 0.65 }}>
            <h3 style={{ fontFamily: "'Inter',sans-serif", fontSize: 22 }}>
              {venues.length === 0
                ? "No venues listed yet"
                : q.time != null
                  ? "Nothing free at that time"
                  : q.sport
                    ? `No ${q.sport} grounds available`
                    : "No grounds match that"}
            </h3>
            <p style={{ fontSize: 14 }}>
              {venues.length === 0
                ? "Once owners list their grounds, they'll appear here ready to book."
                : q.time != null
                  ? "Try a different time, or another day."
                  : q.sport
                    ? "We couldn't find any available grounds for this sport right now."
                    : "Try another sport, or widen the distance."}
            </p>
            {venues.length > 0 && (
              <button onClick={clearFilters}
                style={{ marginTop: 14, background: "none", border: "none", color: "#006241", fontWeight: 700, fontSize: 14, cursor: "pointer", fontFamily: "inherit" }}>
                {q.sport && bookActiveCount(q) === 0 && q.time == null ? "Browse all grounds →" : "Clear filters →"}
              </button>
            )}
          </div>
        ) : (
          <div className="mz-grid" ref={gridRef}>
            {cells.map((cell, i) => {
              const delay = `${0.08 + i * 0.07}s`;

              const v = cell.v;
              const photo = v.photos?.[0];
              const from = v.courts.length
                ? Math.min(...v.courts.map((c) => Number(c.base_price)).filter((n) => n > 0))
                : null;
              const sports = v.sports.length ? v.sports : [v.venue_type];
              const shown = sports.slice(0, 3);
              const extra = sports.length - shown.length;
              // Real position if we have it, else the area picked in the header.
              const km = v.lat == null || v.lng == null ? null
                : myCoords ? kmTo(v.lat, v.lng)
                : area ? kmFrom(area.lat, area.lng, v.lat, v.lng)
                : null;
              const href = `/create/${v.id}?date=${pickDate}${q.time ? `&time=${q.time}` : ""}${q.sport ? `&sport=${encodeURIComponent(q.sport)}` : ""}`;
              // Cards cycle through three skins so a row never looks flat.
              const skin = ["indigo", "chalk", "ink"][i % 3];

              return (
                <a
                  key={v.id}
                  href={href}
                  className="fcard"
                  data-skin={skin}
                  style={{ animationDelay: delay }}
                  onClick={(e) => cellTap(e, v.id, href)}
                >
                  <div className="fcard-media">
                    {photo ? (
                      <>
                        {/* Blurred copy fills the frame so the real photo
                            can be shown whole, never cropped. */}
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img className="fcard-blur" src={photo} alt="" aria-hidden="true" loading="lazy" />
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img className="fcard-photo" src={photo} alt="" loading="lazy" />
                      </>
                    ) : (
                      <div className="fcard-noimg"><ImageIcon size={26} /></div>
                    )}
                  </div>

                  {v.verification_status === "verified" && (
                    <span className="fcard-verified"><Check size={11} /> Verified</span>
                  )}
                  {offers[v.id] && (
                    <span className="fcard-offer" title={offers[v.id].label}>
                      <Tag size={11} /> {offers[v.id].amount}% OFF
                    </span>
                  )}

                  {/* tab — price steps up over the photo */}
                  <div className="fcard-tab">
                    <span className="fcard-price">
                      {from ? <>Rs {from}<small>/hr</small></> : <>Ask</>}
                    </span>
                    <span className="fcard-arrow"><ArrowUpRight size={18} /></span>
                  </div>

                  <div className="fcard-panel">
                    <div className="fcard-top">
                      <h3 className="fcard-name">{v.name}</h3>
                      {v.address && (
                        <p className="fcard-where">
                          <MapPin size={11} />
                          {v.address.split(",")[0]}
                        </p>
                      )}
                      <div className="fcard-meta">
                        <span>{v.courts.length} court{v.courts.length === 1 ? "" : "s"}</span>
                        {v.amenities?.length > 0 && <span>· {v.amenities.length} amenities</span>}
                      </div>
                      <div className="fcard-sports">
                        {shown.map((sp) => <span key={sp}>{sp}</span>)}
                        {extra > 0 && <span className="more">+{extra}</span>}
                      </div>
                    </div>

                    <div className="fcard-actions">
                      <span className="fcard-book"><CalendarPlus size={14} /> Book</span>
                      {km != null && (
                        <span className="fcard-km">
                          <Navigation size={13} /> {distanceLabel(km, coarse)}{coarse && km < 2 ? "" : " away"}
                        </span>
                      )}
                    </div>
                  </div>
                </a>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
