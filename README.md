# Sportonica

Everything sport in one place: book courts, find players, join games and compete
in tournaments across Nepal. Live at [www.sportonica.com](https://www.sportonica.com).

## Where things live

| Repo | What it holds |
|---|---|
| `Sportonica` (this one) | The web app. Merging to `main` puts it live through Vercel |
| `sportonica-android` | Android app shell (private) |
| `sportonica-ios` | iOS app shell (private) |
| `sportonica-changes` | Database scripts, changelog and project docs (private) |

The phone apps are [Capacitor](https://capacitorjs.com) shells that load the live
website, so web changes reach them without a store update. This repo still carries
its own copies in `android/` and `ios/`.

## Built with

Next.js (App Router), React, TypeScript and Tailwind CSS on Vercel. Supabase
provides the database, sign-in, storage and live updates. Exact versions are in
`package.json`.

This Next.js version differs from older ones. Read the guides in
`node_modules/next/dist/docs/` before writing code.

## Run it on your computer

You need Node 22 or newer.

```bash
npm ci
cp .env.example .env.local   # then fill in the values
npm run dev                  # http://localhost:3000
```

**There is no test database yet.** With the live Supabase keys, anything you save
locally is saved for real users.

## Code map

| Folder | What's inside |
|---|---|
| `src/app` | Pages and API routes. `admin` is for venue owners, `platform` for super admins, `organize` for tournament organizers |
| `src/components` | Shared interface parts |
| `src/lib` | Data access and rules, one folder per area |
| `src/lib/intelligence` | Live scoring engine, one file per sport |
| `src/proxy.ts` | Runs before each request (sign-in and security headers) |
| `db` | Some database scripts. The rest are in `sportonica-changes` |
| `docs/sports-intelligence` | How live scoring works and how to add a sport |

## Checks

Every pull request runs these. All must pass, and one person must approve, before
it can merge to `main`.

```bash
npm run lint
npm run typecheck
npm run build
npm run test:intelligence   # scoring rules for every sport
npm run test:validation     # sign-up details such as email and phone
npm run test:bulk           # team sorting, bulk mark-paid and delete
npm run test:daily-news     # daily push message
```

## Database changes

SQL is run by hand in the Supabase SQL editor after review. Merging a pull request
does not run it. If a change needs SQL, say so in the pull request, and whether it
must run before or after merging.
