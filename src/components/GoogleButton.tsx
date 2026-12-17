"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Capacitor } from "@capacitor/core";
import { App } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import { appLinksBlocked, openAppLinkSettings } from "@/lib/capacitor/appLinks";
import { createClient } from "@/lib/supabase/client";
import { safeRedirect } from "@/lib/validation/redirect";

// Google's own mark — required by their branding guidelines if you say
// "Sign in with Google".
function GoogleMark({ size = 17 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden>
      <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.9 29.3 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.2-.1-2.4-.4-3.5z" />
      <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4c-7.7 0-14.4 4.4-17.7 10.7z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.3 0-9.7-3.1-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z" />
      <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.1-4.1 5.6l6.2 5.2C39.7 35.9 44 30.6 44 24c0-1.2-.1-2.4-.4-3.5z" />
    </svg>
  );
}

export default function GoogleButton({
  next = "/discover",
  label = "Continue with Google",
  guard,
}: { next?: string; label?: string; guard?: () => boolean }) {
  const [pending, setPending] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Google URL held back while we ask the user to let the app open
  // sportonica.com links (see appLinks.ts) — without that, sign-in ends
  // in the browser instead of back here.
  const [heldUrl, setHeldUrl] = useState<string | null>(null);

  // Back from Settings: carry on with sign-in once links are allowed.
  useEffect(() => {
    if (!heldUrl) return;
    const sub = App.addListener("appStateChange", async ({ isActive }) => {
      if (!isActive || (await appLinksBlocked())) return;
      setHeldUrl(null);
      await Browser.open({ url: heldUrl });
    });
    return () => { sub.then((s) => s.remove()); };
  }, [heldUrl]);

  async function continueAnyway() {
    const url = heldUrl;
    setHeldUrl(null);
    if (url) await Browser.open({ url });
  }

  async function signIn() {
    if (guard && !guard()) return;
    const safeNext = safeRedirect(next);
    setPending(true); setErr(null);
    // The ?next= query param on redirectTo isn't reliably preserved
    // through the full Google → Supabase → app round trip (it's landed
    // back on the default /discover instead more than once) —
    // sessionStorage survives that trip in the same tab regardless of
    // what happens to the URL, so AppHeader.tsx picks this up once the
    // session actually appears and finishes the redirect from there.
    try {
      if (safeNext && safeNext !== "/discover") sessionStorage.setItem("post-login-redirect", safeNext);
    } catch { /* private mode / storage disabled — falls back to /discover, not fatal */ }
    const sb = createClient();
    const { data, error } = await sb.auth.signInWithOAuth({
      provider: "google",
      options: {
        // iOS app: the callback page may load inside the Safari sheet
        // instead of reopening the app (see /auth/callback), so tell it
        // to hand the code back through sportonica://.
        redirectTo: `${window.location.origin}/auth/callback?next=${encodeURIComponent(safeNext)}${Capacitor.getPlatform() === "ios" ? "&app=ios" : ""}`,
        // Left to itself, supabase-js navigates this page to Google straight
        // away — in the app that leaves the WebView and opens full Chrome
        // before the code below gets a say. We open it ourselves instead.
        skipBrowserRedirect: true,
      },
    });
    if (error) { setErr(error.message); setPending(false); return; }
    if (!data?.url) return;
    // Google blocks OAuth entirely inside an embedded/wrapped WebView
    // (Error 400: disallowed_useragent) — in the native app this has to
    // open in the system browser (Custom Tabs / SFSafariViewController)
    // instead of navigating the app's own WebView. CapacitorBridge.tsx
    // listens for the app being reopened via the Universal/App Link once
    // Google → /auth/callback finishes and brings the user back in.
    if (Capacitor.isNativePlatform()) {
      if (await appLinksBlocked()) { setHeldUrl(data.url); setPending(false); return; }
      await Browser.open({ url: data.url });
    } else {
      window.location.href = data.url;
    }
  }

  return (
    <>
      <button type="button" className="g-btn" onClick={signIn} disabled={pending}>
        <GoogleMark />
        {pending ? "Opening Google…" : label}
      </button>
      {err && <p className="g-err">{err}</p>}

      {/* Portalled: AuthCard's styling traps position:fixed inside the card. */}
      {heldUrl && createPortal(
        <div className="g-sheet-bg" role="dialog" aria-modal="true" aria-labelledby="g-sheet-title">
          <div className="g-sheet">
            <h2 id="g-sheet-title">One quick setting</h2>
            <p>
              To bring you back here after Google sign-in, Sportonica needs to open
              sportonica.com links. On the next screen, choose <b>In the app</b> (or turn
              on <b>Open supported links</b>), then come back.
            </p>
            <button type="button" className="g-sheet-go" onClick={() => openAppLinkSettings()}>Open settings</button>
            <button type="button" className="g-sheet-skip" onClick={continueAnyway}>Continue anyway</button>
          </div>
        </div>,
        document.body,
      )}

      <style>{`
        .g-btn {
          width: 100%; display: inline-flex; align-items: center; justify-content: center;
          gap: 10px; padding: 13px 18px; border-radius: 13px; cursor: pointer;
          background: rgba(255,255,255,0.96); color: #1F1F1F; border: 1px solid rgba(255,255,255,0.5);
          font-family: inherit; font-size: 14.5px; font-weight: 600;
          box-shadow: 0 6px 20px -10px rgba(0,0,0,0.5);
          transition: transform .2s cubic-bezier(.22,1,.36,1), box-shadow .2s;
        }
        .g-btn:hover:not(:disabled) { transform: translateY(-1px); box-shadow: 0 12px 30px -10px rgba(0,0,0,.55); }
        .g-btn:disabled { opacity: .65; cursor: default; }
        .g-err { color: #ef4444; font-size: 12.5px; margin: 8px 0 0; }
        .g-sheet-bg {
          position: fixed; inset: 0; z-index: 1000; display: flex; align-items: flex-end;
          justify-content: center; background: rgba(11,13,17,.45);
        }
        .g-sheet {
          width: 100%; max-width: 480px; background: #F2EDE6; color: #14261C;
          border-radius: 20px 20px 0 0; padding: 24px 20px calc(20px + env(safe-area-inset-bottom));
          text-align: left;
        }
        .g-sheet h2 { margin: 0 0 8px; font-size: 19px; font-weight: 800; }
        .g-sheet p { margin: 0 0 18px; font-size: 14.5px; line-height: 1.5; color: #3d4a42; }
        .g-sheet-go, .g-sheet-skip {
          width: 100%; padding: 13px 18px; border-radius: 13px; font: inherit;
          font-size: 14.5px; font-weight: 700; cursor: pointer;
        }
        .g-sheet-go { background: #006241; color: #fff; border: 0; }
        .g-sheet-skip { margin-top: 8px; background: transparent; color: #3d4a42; border: 0; font-weight: 600; }
      `}</style>
    </>
  );
}
