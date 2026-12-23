import type { Metadata, Viewport } from 'next'
import { headers } from 'next/headers'
import './globals.css'
import './arc.css'
import NavWrapper from '@/components/NavWrapper'
import DeferredChrome from '@/components/DeferredChrome'
import NavProgress from '@/components/NavProgress'

// Every page is rendered per request, never prerendered: the
// Content-Security-Policy only lets inline scripts run if they carry that
// request's nonce (src/proxy.ts, src/lib/security/csp.ts), and a page built
// ahead of time can't have one — its scripts would be blocked and the page
// would never become interactive.
export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  // Social bots need absolute URLs for og:image. In production set
  // NEXT_PUBLIC_SITE_URL to your real domain (e.g. https://sportonica.com).
  metadataBase: new URL(
    process.env.NEXT_PUBLIC_SITE_URL || 'http://localhost:3000'
  ),
  title: 'Sportonica — Find your game',
  description: 'Book courts, join pickup games, and find your regular crew across Kathmandu.',
  applicationName: 'Sportonica',
  manifest: '/manifest.webmanifest',
  icons: {
    icon: [
      { url: '/icons/favicon-32.png', sizes: '32x32', type: 'image/png' },
      { url: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
    ],
    apple: '/icons/apple-touch-icon.png',
  },
  // iOS ignores the manifest — these tell Safari it's an installable app.
  appleWebApp: {
    capable: true,
    title: 'Sportonica',
    statusBarStyle: 'default',
  },
}

export const viewport: Viewport = {
  themeColor: '#F2EDE6',
  width: 'device-width',
  initialScale: 1,
  // Let the app fill the notch area on phones.
  viewportFit: 'cover',
}

// Function region is set via vercel.json's "regions" field (bom1 —
// Mumbai, closest to Nepal), not here: `preferredRegion` only applies to
// Edge Runtime functions, and this app runs standard Node.js serverless
// functions (needed for the cookie-based Supabase auth in lib/supabase/
// server.ts). Confirmed via x-vercel-id header before/after which one
// actually takes effect for this project.

// Puts the app look's classes on <html> while the page is still parsing, so
// a full load paints in the app look straight away instead of drawing the
// website first and switching once React runs (the blink). CapacitorBridge
// still applies the same classes after hydration; this only moves them
// before the first paint. Capacitor's bridge is injected at document start,
// so window.Capacitor is there already inside the app.
const LOOK_SCRIPT = `(function(){try{var d=document.documentElement,C=window.Capacitor,n=!!(C&&C.isNativePlatform&&C.isNativePlatform());${
  process.env.NODE_ENV === 'development'
    ? "var q=new URLSearchParams(location.search),p=q.get('app');if(p==='1')sessionStorage.setItem('dev-app-look','1');if(p==='0')sessionStorage.removeItem('dev-app-look');if(sessionStorage.getItem('dev-app-look')==='1')n=true;"
    : ''
}if(n){d.classList.add('capacitor-native');d.classList.add('look-arc');if(C&&C.getPlatform&&C.getPlatform()==='ios'&&!sessionStorage.getItem('sportonica:intro')){sessionStorage.setItem('sportonica:intro','1');d.classList.add('intro-on')}}}catch(e){}})()`

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const nonce = (await headers()).get('x-nonce') ?? undefined
  return (
    <html lang="en" data-theme="paper" suppressHydrationWarning>
      <head>
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: LOOK_SCRIPT }} />
        {/* Inter is self-hosted (globals.css): fetch it alongside the CSS, not after it */}
        <link rel="preload" href="/fonts/inter-latin.woff2" as="font" type="font/woff2" crossOrigin="anonymous" />
      </head>
      {/* Extensions inject attributes into body before React hydrates. */}
      <body suppressHydrationWarning>
        <a href="#main-content" className="skip-link">Skip to content</a>
        <NavProgress />
        <NavWrapper />
        <main id="main-content" tabIndex={-1}>{children}</main>
        {/* App-open intro (iOS app, once per launch). Hidden unless
            LOOK_SCRIPT set html.intro-on; CapacitorBridge starts it
            (intro-go) as the native splash lifts. See globals.css. */}
        <div className="app-intro" aria-hidden="true">
          <div className="app-intro-lanes"><i /><i /><i /><i /><i /><i /><i /></div>
          <div className="app-intro-stage">
            <div className="app-intro-mark">
              {/* eslint-disable @next/next/no-img-element */}
              <img src="/splash/runner-1.png" alt="" />
              <img src="/splash/runner-2.png" alt="" />
              <img src="/splash/runner-3.png" alt="" />
              <img src="/splash/runner-4.png" alt="" />
              <img className="app-intro-lap" src="/splash/runner-white.png" alt="" />
              {/* eslint-enable @next/next/no-img-element */}
            </div>
          </div>
        </div>
        <DeferredChrome />
      </body>
    </html>
  )
}
