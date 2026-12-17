"use client";

import { useState, useEffect, useRef, useTransition } from "react";
import ProfileLink from "@/components/ProfileLink";
import { Send, Lock, Ban } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { sendSquadMessage } from "@/lib/squads/actions";
import { isActionError } from "@/lib/actionError";
import ReportButton from "@/components/ReportButton";
import { blockUser } from "@/lib/blocking/actions";
import type { ChatMessage } from "@/lib/squads/queries";

export default function SquadChat({
  squadId, initialMessages, isMember, meId, blockedIds = [],
}: {
  squadId: string;
  initialMessages: ChatMessage[];
  isMember: boolean;
  meId: string | null;
  blockedIds?: string[];
}) {
  const sb = createClient();
  const [messages, setMessages] = useState<ChatMessage[]>(initialMessages);
  const [text, setText] = useState("");
  const [sendError, setSendError] = useState<string | null>(null);
  // People I've blocked: their messages stay hidden, live ones included.
  const blockedRef = useRef<Set<string>>(new Set(blockedIds));
  const [, startTransition] = useTransition();
  const bottomRef = useRef<HTMLDivElement>(null);
  // cache of user profiles so realtime messages can show a name/avatar
  const profileCache = useRef<Map<string, { name: string; username: string | null; avatar_url: string | null }>>(
    new Map(initialMessages.map((m) => [m.user_id, { name: m.name, username: m.username, avatar_url: m.avatar_url }]))
  );

  useEffect(() => {
    if (!isMember) return;

    // Subscribe to new messages for this squad only.
    const channel = sb
      .channel(`squad_${squadId}`)
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "squad_messages", filter: `squad_id=eq.${squadId}` },
        async (payload) => {
          const row = payload.new as { id: string; squad_id: string; user_id: string; body: string; created_at: string };
          if (blockedRef.current.has(row.user_id)) return;
          // resolve sender profile (from cache, or fetch once)
          let prof = profileCache.current.get(row.user_id);
          if (!prof) {
            const { data } = await sb.from("profiles")
              .select("full_name, name, username, avatar_url").eq("id", row.user_id).maybeSingle();
            prof = {
              name: data?.full_name ?? data?.name ?? data?.username ?? "Player",
              username: data?.username ?? null,
              avatar_url: data?.avatar_url ?? null,
            };
            profileCache.current.set(row.user_id, prof);
          }
          setMessages((prev) =>
            prev.some((m) => m.id === row.id) ? prev : [...prev, { ...row, ...prof! }]
          );
        }
      )
      .subscribe();

    return () => { sb.removeChannel(channel); };
  }, [sb, squadId, isMember]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  function block(userId: string, name: string) {
    if (!window.confirm(`Block ${name}? You won't see their messages, and they can't message or add you as a friend.`)) return;
    startTransition(async () => {
      const res = await blockUser(userId);
      if (isActionError(res)) { setSendError(res.message); return; }
      blockedRef.current.add(userId);
      setMessages((prev) => prev.filter((x) => x.user_id !== userId));
    });
  }

  function send() {
    const body = text.trim();
    if (!body) return;
    setText("");
    setSendError(null);
    startTransition(async () => {
      try {
        const res = await sendSquadMessage(squadId, body);
        if (isActionError(res)) {
          if (res.message === "UNAUTHORIZED") {
            window.location.href = `/login?redirect=/league/${squadId}`;
            return;
          }
          setText(body); // restore on other failures
          setSendError(res.message);
        }
      }
      catch {
        setText(body); // restore on other failures
      }
    });
  }

  if (!isMember) {
    return (
      <div className="sq-box" style={{ textAlign: "center", padding: "40px 20px", border: "1px solid var(--line)", borderRadius: 16, color: "var(--dim)" }}>
        <Lock size={22} style={{ opacity: 0.5, marginBottom: 10 }} />
        <div style={{ fontSize: 14 }}>Join the squad to see and join the chat.</div>
      </div>
    );
  }

  return (
    <div className="sq-box sq-chat" style={{ border: "1px solid var(--line)", borderRadius: 16, overflow: "hidden", display: "flex", flexDirection: "column", height: 460 }}>
      <div style={{ flex: 1, overflowY: "auto", padding: "16px 16px 8px", display: "flex", flexDirection: "column", gap: 12 }}>
        {messages.length === 0 ? (
          <div style={{ margin: "auto", color: "var(--faint)", fontSize: 13.5 }}>No messages yet. Say hi 👋</div>
        ) : messages.map((m) => {
          const mine = m.user_id === meId;
          return (
            <div key={m.id} style={{ display: "flex", gap: 9, flexDirection: mine ? "row-reverse" : "row" }}>
              <ProfileLink username={m.username} label={`${m.name}'s profile`} style={{ flexShrink: 0 }}>
                <div style={{ width: 30, height: 30, borderRadius: "50%", overflow: "hidden", background: "linear-gradient(150deg,#006241,#1e3932)", display: "grid", placeItems: "center", fontSize: 12, fontWeight: 800, color: "#ffffff" }}>
                  {m.avatar_url && /\.(jpe?g|png|gif|webp)$/i.test(m.avatar_url)
                    // eslint-disable-next-line @next/next/no-img-element
                    ? <img src={m.avatar_url} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                    : m.name.charAt(0).toUpperCase()}
                </div>
              </ProfileLink>
              <div style={{ maxWidth: "72%", textAlign: mine ? "right" : "left" }}>
                {!mine && <div style={{ fontSize: 11, color: "var(--faint)", marginBottom: 2 }}>{m.name}</div>}
                <div className="msg-row" style={{ display: "inline-flex", alignItems: "center", gap: 6, flexDirection: mine ? "row-reverse" : "row" }}>
                  <div style={{
                    display: "inline-block", padding: "8px 12px", borderRadius: 13, fontSize: 13.5, lineHeight: 1.4,
                    background: mine ? "#006241" : "var(--ink-3, rgba(255,255,255,0.06))",
                    color: mine ? "#0B0D11" : "inherit",
                    borderTopRightRadius: mine ? 3 : 13, borderTopLeftRadius: mine ? 13 : 3,
                  }}>
                    {m.body}
                  </div>
                  {/* Report appears on hover, like Discord/Slack message actions */}
                  {!mine && (
                    <span className="msg-actions">
                      <ReportButton targetType="message" targetId={m.id} label="" />
                      <button
                        type="button" onClick={() => block(m.user_id, m.name)} aria-label={`Block ${m.name}`} title="Block"
                        style={{ background: "none", border: 0, padding: 4, cursor: "pointer", color: "inherit", opacity: 0.7, display: "inline-grid", placeItems: "center" }}
                      >
                        <Ban size={14} />
                      </button>
                    </span>
                  )}
                </div>
              </div>
            </div>
          );
        })}
        <div ref={bottomRef} />
      </div>

      <style>{`
        .msg-actions { opacity: 0; transition: opacity 0.15s ease; }
        .msg-row:hover .msg-actions { opacity: 1; }
        @media (hover: none) { .msg-actions { opacity: 0.45; } }
      `}</style>

      <div className="sq-compose" style={{ display: "flex", gap: 8, padding: 12, borderTop: "1px solid var(--line)" }}>
        <input
          className="sq-in"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && send()}
          placeholder="Message your squad…"
          style={{ flex: 1, background: "transparent", border: "1px solid rgba(128,128,128,0.28)", borderRadius: 10, padding: "13px 14px", color: "inherit", fontFamily: "inherit", fontSize: 14, outline: "none" }}
        />
        <button className="sq-send" aria-label="Send" onClick={send} style={{ background: "#006241", color: "#ffffff", border: "none", borderRadius: 10, width: 46, minHeight: 44, flexShrink: 0, cursor: "pointer", display: "grid", placeItems: "center" }}>
          <Send size={16} />
        </button>
      </div>
      {sendError && (
        <div role="alert" style={{ padding: "0 12px 10px", fontSize: 12.5, color: "#ef4444" }}>{sendError}</div>
      )}
    </div>
  );
}
