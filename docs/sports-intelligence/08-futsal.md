# Sports Intelligence: futsal

Futsal (and old tournaments that still say "Football") is scored event by event, like basketball and volleyball. Engine: `src/lib/intelligence/sports/futsal.ts`. Pad: `src/components/intelligence/pads/FutsalPad.tsx`. SQL: `db/sports_intelligence_futsal.sql` (adds `futsal` to the `si_contests.sport` check).

## Two scoring modes, one event

| Mode | What the scorer does | Event sent |
|---|---|---|
| Basic | Taps the big Goal button for a team | `GOAL { side }` |
| Detailed | Picks team, scorer, assist, goal type and minute | `GOAL { side, player?, assist?, kind, minute }` |

Both are the same event, so the score, timeline, player figures and public match centre never disagree. A basic goal can be given its scorer later from the goal list (an edit, which replaces the event in its place). The mode is remembered on the device.

## Events

| Event | Payload | Notes |
|---|---|---|
| `PERIOD_START` / `PERIOD_END` | | 1st half, 2nd half, then extra time halves. Starting a period starts the clock. |
| `CLOCK_STOP` / `CLOCK_START` / `CLOCK_SET` | `seconds` for SET | The pad's Pause and Resume clock. The core's match pause is hidden for futsal. |
| `GOAL` | `side`, `player`, `assist`, `kind`, `minute` | `kind`: normal, penalty, free_kick, own_goal, ten_metre. An own goal counts for `side`; its `player` is from the other team. |
| `PENALTY_MISS` | `side`, `player`, `kind`, `outcome` | A scored penalty is a `GOAL` with kind penalty. |
| `FOUL` | `side`, `player` | Team fouls count per half; extra time continues the 2nd half. From foul limit + 1, each foul is a 10 m kick. |
| `CARD` | `side`, `player`, `card` yellow or red | A second yellow is worked out as `second_yellow` and sends the player off. |
| `LINEUP` | `side`, `players` | Up to `playersOnCourt`. Refused once that team has substituted. |
| `SUBSTITUTION` | `side`, `in`, `out` | Unlimited, rolling. |
| `TIMEOUT` | `side` | `timeoutsPerHalf` in each half, none in extra time. Stops the clock. |
| `SCORE_ADJUST` | `side`, `delta` ±1, `reason` | Manual change; the reason is required and shows in the timeline. |
| `SHOOTOUT_KICK` | `side`, `player`, `scored` | Five each, then sudden death. Either team may kick first; then they alternate. |

The minute is taken from `payload.minute` when the scorer gives one, otherwise from the clock at the event's time. An edit keeps the original's time, so its minute does not move.

## Rules

`halfMinutes` (20), `extraTimeMinutes` (5; 0 = straight to penalties), `accumulatedFoulLimit` (5), `playersOnCourt` (5), `timeoutsPerHalf` (1), `knockout`. `knockout` is set when the match is opened, by the same test `record_match_result()` uses (not a league tournament and not a group match): a level knockout match cannot be completed until extra time or a shoot-out settles it.

## Edits, deletes and history

Corrections are the core's: an edit replaces the event in its place, a delete reverses it, undo reverses the last event. Each needs a reason and records who and when. Score and player figures are recomputed from the events, never adjusted.

## Reaching the rest of the app

- While live, the fixture row's score is mirrored on every event (home rail, fixtures, bracket).
- On completion `record_match_result()` gets the score after the two halves, the score after extra time (cumulative, as "aet" is written) and the shoot-out, so brackets and standings behave as for a typed score.
- Each player's goals, assists and cards are written with `record_match_player_stats()`, so the goals leaderboard, player cards, fines and the scorers under a result read them unchanged. Player of the match is kept as the organiser picked it in the fixture's Player stats form. A player whose figures a correction removed is written back to zero.
- Matches not scored live keep the Fixtures tab's final-score entry and Player stats form. Opening the live scorer does not take those away; starting the match there does.
