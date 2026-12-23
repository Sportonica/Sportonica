import "server-only";
import { createPrivateKey, sign } from "node:crypto";

// Sign in with Apple: revoke the user's Apple tokens when they delete their
// account (App Store Review Guideline 5.1.1(v)).
// https://developer.apple.com/documentation/sign_in_with_apple/revoke_tokens
//
// Needs, in the server environment (never NEXT_PUBLIC_):
//   APPLE_TEAM_ID       e.g. MF6T93YS83
//   APPLE_KEY_ID        the Sign in with Apple key's ID
//   APPLE_SERVICES_ID   the client_id Supabase uses for web sign-in
//   APPLE_PRIVATE_KEY   the .p8 key's contents (real newlines or \n)

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** Short-lived ES256 client secret, built the way Apple's docs describe. */
export function appleClientSecret(env = process.env): string | null {
  const team = env.APPLE_TEAM_ID, kid = env.APPLE_KEY_ID, sub = env.APPLE_SERVICES_ID;
  const pem = env.APPLE_PRIVATE_KEY?.replace(/\\n/g, "\n");
  if (!team || !kid || !sub || !pem) return null;
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: "ES256", kid }));
  const body = b64url(JSON.stringify({ iss: team, iat: now, exp: now + 300, aud: "https://appleid.apple.com", sub }));
  const sig = sign("sha256", Buffer.from(`${head}.${body}`), { key: createPrivateKey(pem), dsaEncoding: "ieee-p1363" });
  return `${head}.${body}.${b64url(sig)}`;
}

/** Best effort: never throws, returns whether Apple accepted the request. */
export async function revokeAppleToken(refreshToken: string): Promise<boolean> {
  try {
    const secret = appleClientSecret();
    if (!secret) {
      console.warn("[appleRevoke] APPLE_* env not set; skipping revocation");
      return false;
    }
    const res = await fetch("https://appleid.apple.com/auth/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: process.env.APPLE_SERVICES_ID!,
        client_secret: secret,
        token: refreshToken,
        token_type_hint: "refresh_token",
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) console.error("[appleRevoke] Apple answered", res.status, (await res.text()).slice(0, 200));
    return res.ok;
  } catch (e) {
    console.error("[appleRevoke] failed:", e instanceof Error ? e.message : e);
    return false;
  }
}
