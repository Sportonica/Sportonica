import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { safeRedirect } from "@/lib/validation/redirect";

// Supabase redirects here after Google sign-in. We swap the one-time code
// for a session, then decide where to send them.
export async function GET(request: Request) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  // `next` is attacker-controllable (it rides on the OAuth redirect URL) —
  // clamp it to a same-origin path so it can't become an open redirect.
  const next = safeRedirect(url.searchParams.get("next"));
  const origin = url.origin;

  // iOS app sign-in (GoogleButton / AppleButton add app=ios). This page
  // is meant to reopen the app as a Universal Link, but iOS only does
  // that after a tap: Apple's form-post redirect lands here inside the
  // Safari sheet instead, where the PKCE verifier cookie (stored in the
  // app's WebView) is missing, so the exchange would fail. Don't try:
  // hand the untouched query back to the app via sportonica://, and
  // CapacitorBridge.tsx loads /auth/callback in the WebView without
  // app=ios, where the exchange works.
  if (url.searchParams.get("app") === "ios") {
    const params = new URLSearchParams(url.searchParams);
    params.delete("app");
    return appHandoff(`sportonica://auth/callback?${params.toString()}`);
  }

  // A broken or expired reset link lands on "Forgot password" with an
  // explanation rather than on the login page.
  const failed = (reason: string) =>
    NextResponse.redirect(next === "/reset-password"
      ? `${origin}/forgot-password?error=reset_link`
      : `${origin}/login?error=${reason}`);

  if (!code) {
    // The provider sends ?error=access_denied when the user backs out.
    return failed(url.searchParams.get("error") === "access_denied" ? "cancelled" : "missing_code");
  }

  const sb = await createClient();
  const { data: exchanged, error } = await sb.auth.exchangeCodeForSession(code);
  if (error) {
    console.error("[auth/callback] exchange failed:", error.message);
    return failed("signin_failed");
  }

  // Sign in with Apple: keep Apple's refresh token so deleting the account
  // can revoke it (db/apple_signin_tokens.sql). Supabase only shows it now.
  const appleToken = exchanged.session?.provider_refresh_token;
  if (appleToken && exchanged.user?.app_metadata?.provider === "apple") {
    const { error: saveErr } = await sb.rpc("save_my_apple_token", { p_token: appleToken });
    if (saveErr) console.error("[auth/callback] apple token not saved:", saveErr.message);
  }

  const { data: { user } } = await sb.auth.getUser();
  if (!user) return NextResponse.redirect(`${origin}/login`);

  // Password-recovery links come through here too. The session is now set;
  // send them straight to the reset form — skip the profile/role dance,
  // which would otherwise divert a mid-onboarding user to /welcome.
  if (next === "/reset-password") {
    return NextResponse.redirect(`${origin}/reset-password`);
  }

  // Make sure a profile row exists — the signup trigger only fires for
  // email signups on some setups, so create one here if it's missing.
  const { data: profile } = await sb
    .from("profiles")
    .select("id, role, full_name")
    .eq("id", user.id)
    .maybeSingle();

  if (!profile) {
    const name =
      (user.user_metadata?.full_name as string | undefined) ??
      (user.user_metadata?.name as string | undefined) ??
      user.email?.split("@")[0] ??
      "Player";

    await sb.from("profiles").insert({
      id: user.id,
      full_name: name,
      avatar_url: (user.user_metadata?.avatar_url as string | undefined) ?? null,
      role: null,                    // unset — they pick on the next screen
      trust_score: 50,
    });
    return NextResponse.redirect(`${origin}/welcome?next=${encodeURIComponent(next)}`);
  }

  // Existing user who never chose a role → ask now.
  if (!profile.role) {
    return NextResponse.redirect(`${origin}/welcome?next=${encodeURIComponent(next)}`);
  }

  return NextResponse.redirect(`${origin}${next}`);
}

// A plain page (no scripts: the CSP allows none inline) that sends the
// Safari sheet to the app's sportonica:// scheme straight away, with a
// button for when iOS asks first or the redirect is blocked.
function appHandoff(target: string) {
  const href = target.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="0;url=${href}">
<title>Back to Sportonica</title>
<style>
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    background: #F2EDE6; color: #15201B; font: 16px/1.5 -apple-system, system-ui, sans-serif; }
  main { text-align: center; padding: 32px 24px; max-width: 360px; }
  h1 { font-size: 22px; margin: 0 0 8px; }
  p { margin: 0 0 24px; color: #5b6660; }
  a { display: inline-block; background: #0F6B45; color: #fff; text-decoration: none;
    font-weight: 600; padding: 14px 28px; border-radius: 999px; }
</style>
</head>
<body>
<main>
  <h1>Back to the app</h1>
  <p>Finishing sign-in in Sportonica.</p>
  <a href="${href}">Open Sportonica</a>
</main>
</body>
</html>`;
  return new NextResponse(html, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}
