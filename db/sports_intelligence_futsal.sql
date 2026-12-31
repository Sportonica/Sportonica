-- ────────────────────────────────────────────────────────────────
-- Sports Intelligence: allow futsal contests.
--
-- si_contests.sport is checked against the list of sports that have a
-- scoring engine. Futsal now has one (src/lib/intelligence/sports/futsal.ts):
-- goals with scorer, assist, kind and minute, cards, accumulated fouls,
-- line-ups and substitutions, halves, extra time and a shoot-out. It
-- uses the same tables, functions and row security as every other
-- sport; nothing else changes.
--
-- A finished futsal match still reaches the fixture through
-- record_match_result() and its player figures through
-- record_match_player_stats(), so standings, brackets, the goals
-- leaderboard, player cards and fines keep working as before.
--
-- Requires db/sports_intelligence.sql (and the tennis script, whose
-- list this repeats). Apply once in the Supabase SQL editor. Re-runnable.
-- ────────────────────────────────────────────────────────────────

alter table public.si_contests drop constraint if exists si_contests_sport_check;
alter table public.si_contests add constraint si_contests_sport_check
  check (sport in ('basketball','pickleball','cricket','volleyball','badminton','swimming','tennis','futsal'));
