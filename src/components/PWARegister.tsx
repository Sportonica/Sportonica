"use client";

import { useEffect, useState } from "react";
import { Download, X, Share } from "lucide-react";
import { Capacitor } from "@capacitor/core";

// Android visitors get the real app from Google Play instead of a
// home-screen shortcut. iPhone visitors get the App Store link once
// NEXT_PUBLIC_APP_STORE_URL is set in Vercel (after App Review approves
// the app); until then Safari keeps the "Add to Home Screen" instruction.
const PLAY_URL = "https://play.google.com/store/apps/details?id=com.sportonica.app";
const APP_STORE_URL = process.env.NEXT_PUBLIC_APP_STORE_URL || "";

// Never on sign-in pages: those can open inside the iOS app's Safari
// sign-in sheet, where an install banner makes no sense.
const QUIET_PATHS = ["/login", "/signup", "/auth", "/forgot-password", "/reset-password", "/consent", "/welcome"];

// A new key, so people who closed the old "add to home screen" banner
// still see the Play Store one once.
const DISMISS_KEY = "sportonica-play-dismissed";
const SNOOZE_DAYS = 7;

function isSnoozed() {
  const raw = localStorage.getItem(DISMISS_KEY);
  if (!raw) return false;
  const at = Number(raw);
  // Older versions stored "1" — treat anything unparseable as expired.
  if (!Number.isFinite(at)) return false;
  return Date.now() - at < SNOOZE_DAYS * 864e5;
}

export default function PWARegister() {
  const [showPlay, setShowPlay] = useState(false);
  const [showIOS, setShowIOS] = useState(false);
  const [showAppStore, setShowAppStore] = useState(false);
  const [hidden, setHidden] = useState(true);

  useEffect(() => {
    // The native app IS the installed app — "add to home screen" is
    // meaningless (and its own giveaway that this used to be a wrapped
    // website) once you're already running inside it.
    if (Capacitor.isNativePlatform()) return;

    // 1. Register the service worker — production only. In dev, Turbopack
    // reuses chunk URLs across edits, so the SW's asset cache serves a
    // stale JS/CSS chunk and the app looks broken until you clear storage.
    // Actively tear down any SW/cache a previous prod-like run left behind.
    if ("serviceWorker" in navigator) {
      if (process.env.NODE_ENV === "production") {
        navigator.serviceWorker.register("/sw.js").catch((e) =>
          console.error("[pwa] service worker failed:", e)
        );
      } else {
        navigator.serviceWorker.getRegistrations()
          .then((regs) => regs.forEach((r) => r.unregister()))
          .catch(() => {});
        window.caches?.keys()
          .then((keys) => keys.forEach((k) => caches.delete(k)))
          .catch(() => {});
      }
    }

    // Already installed, or dismissed before → stay quiet.
    const standalone =
      window.matchMedia("(display-mode: standalone)").matches ||
      (window.navigator as Navigator & { standalone?: boolean }).standalone === true;
    if (standalone || isSnoozed()) return;
    if (QUIET_PATHS.some((p) => window.location.pathname.startsWith(p))) return;

    // 2. Never offer the website as an installable app — on Android the
    // Play Store app replaces it. Swallowing the event stops Chrome's own
    // "Install app" prompt from competing with the Play banner.
    const onPrompt = (e: Event) => e.preventDefault();
    window.addEventListener("beforeinstallprompt", onPrompt);

    const ua = window.navigator.userAgent;
    const isAndroid = /Android/i.test(ua);
    const isIOS = /iPad|iPhone|iPod/.test(ua);
    const isSafari = /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS/.test(ua);

    // Give people a moment to look around before asking.
    let t: ReturnType<typeof setTimeout> | undefined;
    if (isAndroid) {
      // 3. Android: point to the Play Store listing.
      t = setTimeout(() => { setShowPlay(true); setHidden(false); }, 6000);
    } else if (isIOS && APP_STORE_URL) {
      // 4. iPhone with the App Store app live: point to it.
      t = setTimeout(() => { setShowAppStore(true); setHidden(false); }, 6000);
    } else if (isIOS && isSafari) {
      // 5. No App Store link yet: Safari needs a manual instruction.
      t = setTimeout(() => { setShowIOS(true); setHidden(false); }, 12000);
    }

    return () => { clearTimeout(t); window.removeEventListener("beforeinstallprompt", onPrompt); };
  }, []);

  function dismiss() {
    // Snooze rather than silence forever — people often want this later.
    setHidden(true);
    localStorage.setItem(DISMISS_KEY, String(Date.now()));
  }

  if (hidden || (!showPlay && !showIOS && !showAppStore)) return null;

  return (
    <div className="pwa-bar">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/icons/mark.png" alt="" className="pwa-mark" />
      <div className="pwa-copy">
        <b>{showIOS ? "Add Sportonica to your home screen" : "Get the Sportonica app"}</b>
        {showIOS ? (
          <small>
            Tap <Share size={12} style={{ verticalAlign: -2, color: "#006241" }} /> below,
            then <b style={{ opacity: .9 }}>Add to Home Screen</b>
          </small>
        ) : (
          <small>{showAppStore ? "Free on the App Store." : "Free on Google Play."} Faster, with match alerts.</small>
        )}
      </div>
      {showPlay && (
        <a className="pwa-go" href={PLAY_URL} target="_blank" rel="noopener" onClick={dismiss}>
          <Download size={14} /> Google Play
        </a>
      )}
      {showAppStore && (
        <a className="pwa-go" href={APP_STORE_URL} target="_blank" rel="noopener" onClick={dismiss}>
          <Download size={14} /> App Store
        </a>
      )}
      <button className="pwa-x" onClick={dismiss} aria-label="Dismiss"><X size={16} /></button>
      {showIOS && <span className="pwa-point" aria-hidden>▾</span>}

      <style>{`
        .pwa-bar {
          position: fixed; left: 50%; transform: translateX(-50%);
          bottom: calc(18px + env(safe-area-inset-bottom, 0px));
          z-index: 340; width: calc(100% - 32px); max-width: 440px;
          display: flex; align-items: center; gap: 12px;
          padding: 12px 14px; border-radius: 16px;
          background: #171B22; color: #F2EDE6;
          border: 1px solid rgba(255,255,255,0.12);
          box-shadow: 0 18px 44px -16px rgba(0,0,0,0.85);
          animation: pwaUp .45s cubic-bezier(.22,1,.36,1) both;
        }
        [data-theme="paper"] .pwa-bar {
          background: #fff; color: #14171E; border-color: rgba(20,23,30,0.12);
          box-shadow: 0 18px 44px -18px rgba(20,23,30,0.35);
        }
        @keyframes pwaUp { from { opacity: 0; transform: translate(-50%, 16px); } to { opacity: 1; transform: translate(-50%, 0); } }
        .pwa-mark {
          width: 40px; height: 40px; flex-shrink: 0;
          object-fit: contain;
        }
        .pwa-copy { flex: 1; min-width: 0; }
        .pwa-copy b { display: block; font-size: 13.5px; font-weight: 700; }
        .pwa-copy small { display: block; font-size: 11.5px; opacity: 0.65; margin-top: 2px; }
        .pwa-go {
          display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0;
          background: #006241; color: #ffffff; border: none; border-radius: 10px;
          padding: 9px 14px; font-size: 13px; font-weight: 700; cursor: pointer;
          font-family: inherit; text-decoration: none;
        }
        .pwa-x { background: none; border: none; color: inherit; opacity: .5; cursor: pointer; flex-shrink: 0; }
        /* points down at Safari's own share button */
        .pwa-point {
          position: absolute; left: 50%; bottom: -13px; transform: translateX(-50%);
          color: #006241; font-size: 18px; line-height: 1;
          animation: pwaNudge 1.4s ease-in-out infinite;
        }
        @keyframes pwaNudge { 0%,100% { transform: translate(-50%, 0); } 50% { transform: translate(-50%, 5px); } }
        .pwa-x:hover { opacity: 1; }
        @media (max-width: 780px) { .pwa-bar { bottom: calc(80px + env(safe-area-inset-bottom, 0px)); } }
      `}</style>
    </div>
  );
}
