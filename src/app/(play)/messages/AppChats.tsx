"use client";

import Link from "next/link";
import { useState } from "react";
import { Search, Users, PencilLine } from "lucide-react";

export type AppChatRow = {
  id: string; name: string; username: string | null; avatarUrl: string | null;
  at: string | null; unread: boolean;
};
export type AppSquadRow = { id: string; name: string; sport: string };

const TONES = ["#D9B99B", "#9DB8AA", "#C9C2B6", "#B7C9A8"];

function initials(name: string) {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("") || "?";
}

function timeAgo(iso: string | null) {
  if (!iso) return "";
  const s = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** Native app only: the Chats screen from the app design — title with
    Players and new-message buttons, search, squads, then direct messages. */
export default function AppChats({ chats, squads }: { chats: AppChatRow[]; squads: AppSquadRow[] }) {
  const [q, setQ] = useState("");
  const t = q.trim().toLowerCase();
  const shownSquads = t ? squads.filter((s) => s.name.toLowerCase().includes(t)) : squads;
  const shownChats = t
    ? chats.filter((c) => c.name.toLowerCase().includes(t) || (c.username ?? "").toLowerCase().includes(t))
    : chats;

  return (
    <div className="app-only app-chats">
      <div className="ac-canopy">
      <div className="ac-head">
        <h1>Chats</h1>
        <Link href="/players" className="ac-btn" aria-label="Find players"><Users size={19} /></Link>
        <Link href="/players" className="ac-btn dark" aria-label="New message"><PencilLine size={19} /></Link>
      </div>

      <label className="app-search-box ac-search">
        <Search size={17} />
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search people and squads" aria-label="Search people and squads" />
      </label>
      </div>

      <div className="ac-card">

      <div className="ac-sec">
        <span>Squads</span>
        <Link href="/league">All groups</Link>
      </div>
      {shownSquads.length === 0 ? (
        <p className="ac-empty">{t ? "No squads match." : <>You&apos;re not in a squad yet. <Link href="/league">Find one</Link></>}</p>
      ) : shownSquads.map((s, i) => (
        <Link key={s.id} href={`/league/${s.id}`} className="ac-row">
          <span className={`ac-av sq${i % 2 ? " g" : ""}`}>{initials(s.name)}</span>
          <span className="ac-txt"><b>{s.name}</b><small>{s.sport} squad</small></span>
        </Link>
      ))}
      </div>

      <div className="ac-card">
      <div className="ac-sec"><span>Messages</span></div>
      {shownChats.length === 0 ? (
        <p className="ac-empty">{t ? "No one matches." : "No conversations yet. Message a friend from their player card."}</p>
      ) : shownChats.map((c, i) => (
        <Link key={c.id} href={`/messages/${c.id}`} className={`ac-row${c.unread ? " unread" : ""}`}>
          <span className="ac-av" style={{ background: TONES[i % TONES.length] }}>
            {c.avatarUrl
              // eslint-disable-next-line @next/next/no-img-element
              ? <img src={c.avatarUrl} alt="" />
              : initials(c.name)}
          </span>
          <span className="ac-txt"><b>{c.name}</b><small>{c.unread ? "New message" : c.username ? `@${c.username}` : ""}</small></span>
          <span className="ac-meta">
            <small>{timeAgo(c.at)}</small>
            {c.unread && <i className="ac-dot" aria-label="Unread" />}
          </span>
        </Link>
      ))}
      </div>
    </div>
  );
}
