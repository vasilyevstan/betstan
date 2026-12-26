# Application Processes

BetStan is a message-driven betting simulation. A user action may begin as an
HTTP request, but durable state changes are coordinated through service-owned
databases and RabbitMQ events. This page follows the main application
processes from account creation through match settlement.

For the service map and message catalog, see [[Architecture]] and
[[Message Flows]]. For the live-match state model, see
[[Live Betting Production]].

## Responsibility map

| Process | Primary owner | Supporting services |
| --- | --- | --- |
| Account creation and login | Auth | Client |
| Private profile name | Auth | Client |
| Personal betting statistics | Bet | Client |
| Scheduled event creation | Event | Gamemaster, Backoffice |
| Manual event creation and control | Backoffice | Event, Gamemaster |
| Pre-match product generation | Event | Client |
| Reusable markets | Backoffice, Event | Slip, Moderation, Resulting, Bet, Client |
| Live simulation and pricing | Gamemaster | Event, Moderation, Resulting |
| Draft slip maintenance | Slip | Event, Client |
| Placement and moderation | Slip, Moderation | Bet, Resulting |
| Settlement and payout | Resulting | Bet, Event, Gamemaster |
| Cash back (deployment-gated) | Resulting | Bet, Backoffice, Gamemaster, Client |
| Public event projection | Event | Client |
| Public operational summaries | Telemetry | Client, Event, Auth, Slip, Resulting, Gamemaster |

## User creation and login sessions

```mermaid
sequenceDiagram
    actor User
    participant Client
    participant Auth
    participant AuthDB as Auth database

    User->>Client: Submit username/email and password
    Client->>Auth: POST /api/auth/new
    Auth->>Auth: Validate and normalize identifier
    Auth->>AuthDB: Create USER with salted password hash
    Auth-->>Client: Session cookie containing signed JWT
    Client->>Auth: GET /api/auth/currentuser
    Auth->>AuthDB: Reload current user
    Auth->>Auth: Verify signature, age, and current role
    Auth-->>Client: Current user or anonymous state
```

### Creating an account

The `/login` page carries **Log in** and **Create account** tabs; `/signup`
opens the same page on the second tab.

1. The signup form accepts either a username or an email address in the same
   identifier field and validates the password before sending the request.
2. Auth trims and normalizes the identifier for case-insensitive uniqueness.
3. The password is never stored directly. A random salt and `scrypt` produce
   the persisted hash.
4. New accounts receive the ordinary `USER` role.
5. Auth immediately issues the same session used by login, so a successful
   signup signs the user in.

### Forgot password

`/forgot-password` asks for a username or email and calls the unauthenticated
`POST /api/auth/forgot-password` with `{email}`. Auth normalizes the
identifier, resets the matching account's password to a fixed, public value
and always answers `200` with the same body, whether or not an account
matched. There is no email, token, rate limit or lockout, and existing
sessions stay valid until their 12-hour expiry. This is a deliberate product
decision with serious consequences; see [[Security]].

### Keeping a session active

The signed JWT is stored in the application's cookie-backed session and is
sent automatically with subsequent browser requests. The token contains the
user ID, public identifier, role, issue time, and a 12-hour expiry.

On application load and after login or logout, the Client calls
`/api/auth/currentuser`. Auth does not trust the cookie alone: it reloads the
persisted user and clears the session if the user no longer exists, the signed
timestamp is stale, or the persisted role differs from the role in the token.
Logout explicitly clears the session. This keeps normal navigation and page
reloads signed in while ensuring that account and role changes take effect.

## Private player profile

Auth owns the optional persisted `displayName`. New accounts initialize it
from their login; existing accounts without the field read their stored login
as the effective name without a backfill. `GET /api/auth/currentuser` returns
the effective name from Mongo, not a mutable name claim in the signed JWT.
Existing login/signup response contracts remain unchanged.

`PATCH /api/auth/profile` accepts only `{ displayName }`. Auth validates the
signed session against the persisted account and role, derives the owner
from that session, and atomically updates only the name with the observed
role still matching. Unknown fields and query selectors are rejected.
Names are trimmed, nonempty single-line text up to 254 characters, with
Unicode and spaces supported and no uniqueness requirement. A name edit
does not change credentials, role, public leaderboard names, or existing
`Bet.userName` snapshots.

Bet owns `GET /api/bet/me/stats`. It requires a verified, fresh signed session
and always scopes the aggregate to that session's user ID. Caller-supplied
owner selectors are rejected. Both private endpoints and the current-user
response use `Cache-Control: no-store`.

The statistics endpoint accepts no range parameters for all time, or both
`from` and `toExclusive` as canonical UTC ISO instants. It matches placement
timestamps in the half-open interval `[from, toExclusive)`, parsing legacy
timestamp strings as instants rather than comparing their spelling.
The Client converts inclusive local From/To calendar dates to these bounds
using the start of the first day and the start of the day after the last.
Incomplete, malformed, repeated, and reversed ranges return `400`; invalid
sessions return `401`.

The response contains the effective range, accepted-bet count, wins, losses,
open bets, voided bets, full cash-back tickets, pending submissions, declined
submissions, and a decimal-string `totalStaked`. Each stored ticket is counted
once, including accumulators, across pre-match, live, and compatible legacy
records. The accepted count is open + wins + losses + voids + full cash back.
Pending and declined submissions remain outside it. Win/loss uses the current
ticket result, not selection counts or net profitability.

The response also contains additive betting-style fields: `preMatchBets`,
`liveBets`, `singleBets`, `accumulatorBets`, and `favouriteMarket`. They cover
every submitted ticket in the range, including pending and declined ones, so
pre-match plus live and single plus accumulator each equal the displayed
**Bets** total. Legacy tickets without a bet kind count as pre-match; a ticket
with more than one selection counts as an accumulator. `favouriteMarket` is
`{ name, selections }` for the most frequently selected nonblank market name,
counting each selection and breaking ties alphabetically, or `null` when
there is none. An unknown bet kind makes the response unavailable rather than
miscounted. Older clients ignore the new fields; the Client tolerates
responses without them.

Four further additive insight fields follow the same compatibility rule:

- `favouriteTeam` is `{ name, selections }` or `null`. Event names have the
  form `Home - Away`; a selection backs a team when its live side is `HOME`
  or `AWAY`, or when a side-less pick names one of the two teams. Draws,
  other outcomes, and next yellow/red card picks do not count. A team needs at least two selections in the
  range; ties break alphabetically.
- `bestWinningPick` is `{ odds, eventName, pick, market }` or `null`: the
  highest finite odds above 1 among `WIN` selections, including accumulator
  legs, on tickets that are not pending or declined.
- `recentResults` lists up to five `WIN` or `LOSS` tickets in the range,
  newest placement first, as `{ result, placedAt, selections, eventName,
  pick }`. `placedAt` is a UTC ISO instant or `null` for an unparseable
  legacy timestamp; `eventName` and `pick` are only set for singles.
- `scoreboardRank` is `{ position, players }` or `null` when the player has
  no bets. It uses exactly the grouping and ordering of
  `GET /api/bet/stats/v2` (bet count, then wager total, then user ID)
  across all players and all time, ignoring the requested range, and is not
  limited to the scoreboard's top 100.

None of these fields reveal another player's identity, ticket, or slip
identifiers.

The Client's displayed **Bets** total adds `acceptedBets`,
`pendingSubmissions`, and `declinedSubmissions`. This includes every status,
matching the public scoreboard's counting rule for all-time activity while
retaining the private endpoint's placement-date filtering. The endpoint's
accepted-bet field and separate status counts keep their existing meanings.

Total staked includes the original wager only for `CONFIRMED`, `WIN`, `LOSS`,
and `CASH_BACK`. It excludes `PENDING`, `DECLINED`, and fully `VOID` tickets,
does not subtract returns, and does not change after a partial cash-back
unless the ticket becomes fully void. Decimal aggregation preserves supported
historical precision rather than imposing cash-back's whole-cent admission
rule. This is nominal activity, not wallet accounting.

Statistics are computed from stored Bet history on request with an
owner-scoped history index, not public leaderboard rows or a client-side
history sum. Empty activity returns zeros; failed reads or invalid records
that prevent an accurate calculation return an explicit `503` unavailable
response. No bet writer, settlement rule, public statistics contract, shared
message schema, or production feature flag changes.

## Event creation

Events can enter the system from the scheduler or from the public Backoffice.
Both paths persist intent before relying on message delivery.

### Scheduled events

```mermaid
sequenceDiagram
    participant Scheduler as Event scheduler
    participant EventDB as Event database
    participant Bus as RabbitMQ
    participant GM as Gamemaster
    participant BO as Backoffice

    Scheduler->>Scheduler: Calculate missing future slots
    Scheduler->>Scheduler: Generate home and away city names
    Scheduler->>EventDB: Insert event and pre-match products
    Scheduler->>EventDB: Claim pending publication
    Scheduler->>Bus: event:new
    Bus-->>GM: Register future match
    Bus-->>BO: Project operation/catalog state
    Scheduler->>EventDB: Confirm publication
```

The scheduler maintains a configurable pool of future start slots. Slot
identity is deterministic, so retries do not create a second logical event.
For a newly inserted football slot, two independently generated Faker city names become
the home and away teams. `EventTemplate` then builds the public event name,
start time, and pre-match products once.

Publication uses persisted claim and confirmation state. If a publish attempt
fails, the stored event remains eligible for replay rather than disappearing.

With tennis creation enabled, the default nine scheduled fixtures are shared
between football and tennis, not nine of each. After the existing football
horizon, pairs can start together; a singleton alternates sport across cycles.
The pre-match shelf alternates football and tennis while both are available,
keeps start-time order within each sport and shows all remaining fixtures.
Manually created fixtures are additional. Turning off new tennis creation
does not convert or cancel matches that were already issued.

### Event projection retention

Event keeps its normal catalog tidy without a separate cron workload. When an
accepted pre-match handoff retires the previously completed live event, the
same code path removes Event-service projections whose kickoff is more than
seven days old and which are already resulted or offline.

Future/current events and an anomalous old event that is still online and
unresulted are preserved for investigation. Cleanup failure is propagated so
message redelivery retries it; it is not treated as a successful silent
cleanup. This policy applies to the Event read-model database only. Other
services retain their own data according to their domain responsibilities.

### Backoffice-created events

Choose **Football** or **Tennis** in public Backoffice. Football is the legacy
default. Tennis requires two different players and uses the same visibility,
live and cash-back controls. A tennis card offers **Who will win?**, **Correct
score (sets)** and **Opening game winner**. Set scores name the winner first:
`Alex Rowan 2–1` means Alex Rowan wins two sets to one, not two games to one.
The pre-match card, live card, Slip, My Bets and Risk Centre use the same wording;
Backoffice market templates say `First player` or `Second player`.

Gamecenter simulates best-of-three singles with advantage games and a
seven-point, win-by-two tiebreak at 6–6. Its live slot lasts up to ten minutes;
a match can finish sooner. The scoreboard shows sets, games, points and the
server. Predefined live markets cover match winner, correct set score,
current set, current and next game, next point, next rally out and deuce.
Prices reopen every 30 seconds. While the next points are played, the card keeps
the last markets visible as **Prices paused** and disabled until the next prices
arrive. The card marks each price as the last quote, not an open offer.
Reloading the page in that pause shows the list of tennis market types.
**Who hits the next rally ball out?** grades the player who hits the ball out,
so the point goes to the opponent; a double fault does not count. The Slip,
My Bets and cash-back offers use the same question, including for older picks.
Risk Centre calls this market **Next rally out (hitter)**.
**Deuce** grades the first 40–40 in the specified ordinary game; there
is no deuce market in a tiebreak. An unresolved occurrence that never takes
place is void, not a losing pick.

Simulated tennis matches record their own results. For a manual finish, choose
each set score on the Backoffice card and select **Save final result**.
The card loads confirmed sets as you start editing and keeps them read-only.
If a recorded set differs from your draft, re-enter the remaining sets.
Set three appears only after split sets. For 7–6 or 6–7, enter the losing
player's tiebreak points; the winner's points follow from the win-by-two rule.
The form shows pending, accepted, stale or rejected separately from the
recorded final. Gamecenter cannot accept
a result before the start or one that contradicts confirmed play. With a
manual finish, markets grade on what the final and confirmed play establish;
unproved point, game or opening-game outcomes are void. My Bets keeps the
frozen selection, actual winner when known and recorded return even after the
event leaves the catalogue.

The Backoffice form accepts bounded home-team and away-team inputs. The server
schedules the event 15 minutes after creation, normalizes the team names,
creates a durable operation with a stable request identity, persists the
event, and publishes `event:new`. Repeating the same accepted request returns
the same operation instead of creating duplicate matches. The API retains a
bounded explicit-delay option for controlled automated validation.

Creation optionally sets `liveEnabled` and `cashBackEnabled`; absent fields
mean true, preserving scheduled and historical events. The creation identity
binds both choices. Live mode is immutable: false keeps the event pre-match
until kickoff, then uses Gamemaster's existing completed-simulation path to
publish its final score, without countdown or live-market updates. Event
selection and Moderation's current-source verification also deny live bets
for this mode; hiding a UI control is not the enforcement boundary.

Backoffice-created and scheduled events use the same downstream registration,
simulation, projection, and settlement paths. The origin changes; the betting
model does not.

### How team names are selected

| Creation path | Team-name source |
| --- | --- |
| Scheduler | Two independently generated city names |
| Backoffice | Trimmed, length-bounded operator input |
| Existing event | Persisted names are retained |

Team names are display identity, not a hidden source of strength. New
pre-match expected-goal values and live team profiles are sampled from bounded
models. They are not looked up from a real football-club database.

## Pre-match odds calculation

Each event is priced from one coherent expected-goals model rather than
generating independent random numbers for every button.

```mermaid
flowchart LR
    XG[Bounded home and away expected goals] --> POISSON[Joint Poisson score grid]
    POISSON --> WDL[Sum cells into Home / Draw / Away]
    POISSON --> CS[Select ten most probable exact scores]
    WDL --> MARGIN1[Apply market margin]
    CS --> MARGIN2[Apply market margin]
    MARGIN1 --> ODDS1[Bounded decimal 1X2 odds]
    MARGIN2 --> ODDS2[Bounded Correct Score odds]
```

1. A bounded expected-goals value is chosen for each team.
2. A normalized joint Poisson grid estimates the probability of each plausible
   home/away scoreline.
3. Home win, draw, and away win probabilities are sums over that same grid.
4. Correct Score selects the ten highest-probability scorelines from the grid.
5. A configured bookmaker margin is applied within each market.
6. Adjusted probabilities are inverted, rounded, and constrained to supported
   decimal-odds bounds.

Because 1X2 and Correct Score come from the same score distribution, their
prices remain numerically related. Correct Score selections are presented in
stable numeric score order, but the selection IDs and prices remain attached
to their original scorelines.

Prices are generated when an event is created, not randomly regenerated on
every read. Compatibility logic can derive deterministic expected goals from
an existing event ID when older stored data needs product completion.

## Reusable markets

Markets are designed once and reused. **Market designer**, at the top of the
Backoffice page, opens `/backoffice/markets`, where templates are created and
edited independently of any event. The **Markets** button beside the
visibility button on each compact Backoffice event opens
`/backoffice/events/:eventId/markets`, where the operator only picks which
templates the event offers; it does not expand the score controls. Authoring
remains public, consistent with the existing Backoffice.
Choose a sport in the designer. Tennis templates are separate from football,
including when their labels match. Tennis starters cover winner, exact set
score, sets won by either player, total sets, opening game and manual results.
Only templates for the fixture's sport can be attached. Same-match pre-match
Builders use one joint model price; manually graded and operator-priced picks
are singles. There is no live template authoring or same-match live Builder
for either sport.
`EXTENSIBLE_MARKETS_ENABLED` is on in the deployed Backoffice, Event, Slip and
Moderation manifests.

An event's Markets page puts the market count, Refresh and Add market in a
compact top toolbar. Existing markets form a horizontal selector below it; the
selected editor uses the full width. **Add market** lists **Your templates**
(the latest version of each saved, unarchived template) and **Built-in
templates** (1X2 and Correct Score, unless an unchanged copy is already saved).
Each choice shows a small preview of the block players will see on the match
card; the chosen one shows its settings and a live player preview. **Add to
event** creates the event's draft market; a retry reuses a built-in template
that was already saved, so nothing is created twice. On a legacy event without
a pricing model, automatic-result templates are shown but disabled with the
reason, and a banner explains that a copy set to **Manual** in **Result** can
be used instead. One banner explains why authoring is unavailable (feature
off, kickoff passed, resulted, or load failure).

The Market designer starts new templates from **Free draw**, **1X2**,
**Correct Score** or the other built-in designs. Built-in sources stay
unchanged; **Use template** opens an independent copy that can be renamed and
given new layouts, outcomes and rules. Saved templates offer **Copy** for an
independent template, **New version** for a revision, **Archive** or
**Restore**, and **Delete**. Delete asks for confirmation, then permanently
removes the template from the library. Markets already added to events keep
their own copy of the template, so they still show, publish, accept bets and
settle. Library rows and the template editor show the same player preview
using default values. Outcome and parameter keys are derived from their labels
unless edited. The guided rule editor supports full-time score conditions or
explicit operator-declared outcomes, not executable formulas. Correct Score
starts with ten listed scores and partial coverage: an unlisted final score
wins none of the listed outcomes. Score-based designs include totals, both
teams to score, double chance, match result & both teams to score, winning
margin and total-goals bands. Only facts supported by the full-time score
model settle automatically; player awards or other externally declared results
remain manual. Existing standard products are not modified.

**Design the player view** arranges outcome tiles on a responsive grid of
1-4 columns. Drag a tile, or select it and tap an empty cell; Up/Down/Left/Right
also work with keyboard and touch and are disabled at the grid edge. Moving a
tile onto another swaps them; when sizes differ, the covered tiles move to the
nearest free cells and the status line names what moved. Width, height and
corner shape control the tile's appearance. Empty cells create spacing.
Changing the column count or choosing **Arrange evenly** explicitly reflows
all tiles. Every outcome must appear exactly once; overlapping tiles, off-grid
positions, arbitrary HTML, CSS and executable content are rejected. The canvas
supports up to 64 rows and tiles up to four rows tall.

Template versions already used by events and accepted bets never follow later
designer edits. The layout is frozen on the event instance, so designer edits
or archival cannot change already-created markets. Preview and player card use
the same layout renderer. When presentation cannot load, the player gets a
visible standard-layout notice; quote and settlement authority never comes
from layout.

**Generate odds** previews retained-model prices for score rules, or explicit
equal-chance, probability and relative-weight assumptions for manual markets.
Probabilities use 0-1, not percentages. Partial weight distributions include
the unlisted-result weight. Manual odds can be edited; score-price overrides
lose Builder eligibility. The editor's player preview shows the current
odds. **Save draft** does not publish and keeps the
previous odds when manual odds are incomplete. **Publish market** is disabled
with a stated reason until the market is publishable, then shows pending,
available or rejected status; pricing confirmation is required
before new acceptance. After **Refresh** shows the market as published, the
page confirms that it now appears on the match card. A concurrent revision preserves the operator's unsaved
inputs and requires an explicit reload instead of silently discarding them.

Published manual markets expose a separate result review. The operator chooses
winning outcomes or void, reviews the consequences, then confirms one immutable
decision. A final match score does not settle a manual market. Pending result
publication retries automatically, including when new-market writers are off.

Markets are authored only in the Backoffice. There is no player-side market
page or Bet Builder; old `/events/:eventId/markets` links fall back to the
event list. Published, open markets of an online pre-kickoff event appear on
its pre-match card below 1X2 and Correct Score, in the same button style.
Suspended markets show disabled buttons.

One click on an outcome requests an authoritative single quote with a short
expiry and adds it to the pre-match slip with the current board
revision/fingerprint. Clicking the same outcome again refreshes its quote. If
the slip already holds another selection from that match, the card asks
**Replace with …** or **Keep current**; custom markets cannot be combined with
other selections from the same match. Signed-out visitors can add these
standard picks as guest drafts (see below) but cannot add a custom-market
selection, which requires login. A slip under review,
a changed board and unavailable markets get an inline message; a conflict
refreshes the slip. The player must still enter a wager and place the slip
before quote expiry.

Slip and My Bets retain grouped selection details. Accepted total odds remain
historical; a void custom exposure contributes one to effective return. For
example, a 10-Stanbuck accumulator with a void row originally priced at 5 and
a winning row at 3 retains accepted total odds 15 but reports nominal return
30, not 150. Cash back is explicitly unavailable for these new exposures.

| API owner | Paths |
| --- | --- |
| Backoffice | GET/POST `/api/backoffice/market-templates`; PUT/DELETE `/api/backoffice/market-templates/:templateId` |
| Backoffice | GET/POST `/api/backoffice/events/:eventId/markets`; PUT `/api/backoffice/events/:eventId/markets/:marketId`; POST `.../:marketId/result` |
| Backoffice | POST `/api/backoffice/events/:eventId/markets/validate` for exact current source revisions |
| Event | GET `/api/event/events/:eventId/markets`; POST `.../markets/preview`; POST `/api/event/events/:eventId/market-quotes` |
| Event | GET `/api/event/market-quotes/:quoteId`; POST `.../:quoteId/validate` for authoritative owner/snapshot validation |
| Slip | POST `/api/slip/market-selection` with quote identity and reviewed board state |

These are source capabilities, not proof of activation. Writers default off.
Legacy events without retained pricing models do not support automatic new
markets, but may support manual markets. There is no automatic
live/player-statistics provider or event-cancellation feed in this slice.
See [[Architecture]] for lifecycle, replay budgets and compatible rollback.

## Live simulation and live odds

Gamemaster registers every `event:new` message and keeps deterministic
simulation state for that event. A seed, simulation version, configuration,
and persisted progress allow the same match to resume without inventing a
different history after a restart.

The simulated football clock covers two halves and added time in a compressed
real-time window. Incident rates are sampled over the football timeline for
goals, cards, corner kicks, notable free kicks, throw-ins, goal kicks, and
penalties. A single match may be quiet; realism is evaluated across many
deterministic simulations rather than by forcing every incident type into
every match.

Live prices are recalculated from current match authority:

- remaining simulated football time;
- configured incident rates;
- sampled home/away attack and discipline factors;
- the current score and phase;
- whether a market is active, suspended, closed, or settled;
- the configured margin and minimum/maximum odds.

Next-card, Next Corner Kick, Next Free Kick, Next Throw-In, Next Goal Kick,
and Next Penalty markets estimate whether another incident will occur before
full time and which side is more likely to receive it. Four next-incident
products rotate alongside Half Time Result and Second Half Score during the
first half; after Second Half Score closes at the second-half kickoff, up to
six next-incident products occupy the visible rotation. Half-time-result
pricing projects remaining first-half goals from the current score. Second
Half Score prices ten exact outcomes and settles at full-time from the score
delta after half-time. Kickoff Team and Goal in First Minute are offered only
in their pre-kickoff window.

Every changed quote receives a new quote version. Lifecycle changes use market
versions. These identities let Event and Moderation reject a price that has
moved, expired, closed, or been superseded.

## Selecting odds and building a draft slip

```mermaid
sequenceDiagram
    actor User
    participant Client
    participant Event
    participant Bus as RabbitMQ
    participant Slip
    participant SlipDB as Slip database

    User->>Client: Select odds
    Client->>Event: POST /api/event/odds
    Event->>Event: Validate event, market, quote, selection
    Event->>Bus: event:odds:selected
    Bus-->>Slip: Selection with user and bet kind
    Slip->>SlipDB: Upsert row into matching draft (user or guest)
    Client->>Slip: Refresh current boards
    Slip-->>Client: PRE_MATCH and LIVE drafts
```

Event is the first authority check. For pre-match selections it verifies the
stored event, product, and odds identity. For live selections it additionally
checks phase, market status, market and quote versions, quote expiry, and the
selection inside the current market.

Event resolves the principal for each click. A signed-in user is published as
their user ID. A visitor without a session is published as
`guest:<sha256 of the cookie>`: Event reuses a valid `betstan_guest` cookie or
generates a new 32-hex id, and sets the cookie only once the click is
accepted. The raw cookie value is never published, logged or stored. The cookie is `HttpOnly`,
`SameSite=Lax`, lasts 30 days and is `Secure` behind HTTPS.

Slip upserts the selection into the draft whose kind matches the selection:
`PRE_MATCH` or `LIVE`. The two kinds are independent drafts, shown as tabs of
one Slip window. A row keeps the original event, market/product, selection, quote,
price, and authority metadata needed for later validation.

Repeated delivery updates the same logical row instead of appending duplicate
selections. Removing a row or clearing a board changes only that draft.

### Guest drafts

Guest drafts live in the same Slip collection under the guest principal.

- A guest draft holds at most 50 rows; further new rows are not added.
- Each guest write refreshes a 30-day expiry, enforced by the TTL index
  `slip_guest_expiry_ttl`.
- Guest drafts do not emit `SLIP_CREATED`.
- The cookie is a bearer credential held in an HttpOnly cookie. The guest
  principal is a SHA-256 of it, and Slip never returns the principal or the
  expiry to the browser.
- Guests can add, remove and clear picks but cannot place bets or add
  custom-market selections.

When a signed-in user calls `GET /api/slip/boards` carrying the guest cookie,
Slip merges each guest draft into the user's draft of the same kind and then
always deletes the merged guest draft; for the same market the guest's newer
live pick replaces the user's, and a row the user's board refuses is dropped. A kind where the user has a `SUBMITTED` slip is skipped and
retried on a later load. The claim does not clear the cookie; the TTL removes
any leftover guest drafts. A failed merge never blocks loading the boards.

## Submitting a slip

1. The user enters the wager on one draft board and selects **Place bet**.
   A guest sees **Log in to bet**, which opens `/login`.
2. Client sends the board kind, slip identity, current revision, content
   fingerprint, wager, and placement-attempt identity.
3. Slip verifies ownership, kind, supported wager, revision, and fingerprint.
   Stale browser state cannot silently submit a different board.
4. Slip atomically changes the draft into a pending placement and persists the
   publication state.
5. Slip publishes `slip:bet`. A retry with the same attempt identity reuses
   the existing placement instead of charging or creating a second bet.
6. Bet creates the user-facing betting ledger entry, while Resulting registers
   the rows it may later settle.

The board remains visibly live or pre-match throughout the process (its tab
stays selected). Mixed-kind
rows are not accepted merely because a client labels the request as one kind.

## Moderation

Moderation is the acceptance authority for a submitted placement. It checks
the persisted facts available at placement time, including:

- every row has the same bet kind as the slip;
- no live and pre-match selections are mixed;
- event visibility, phase, and final-result state;
- product, market, and selection identity;
- current market status;
- market and quote versions;
- quote validity and expiry;
- whether historical authority is sufficient to make a safe decision.

It publishes `moderation:result` with an accepted or rejected decision and
reason. Slip applies the decision to placement state, Bet applies it to the
user-visible record, and Resulting activates or rejects its settlement state.
All three consumers use idempotent processing so redelivery cannot apply the
same decision twice.

The deployment-gated [[Risk Centre]] extends this authority with public,
versioned policy management, durable acceptance delays and accounting-backed
limits. It pins policy at first durable receipt, while rechecking current
safety and accounting before the terminal decision. Save/reset affects new
receipts and never clears historical usage or reprices pending bets.

## Resulting and settlement

Resulting tracks accepted rows until the authoritative outcome is known.

- Pre-match 1X2 and Correct Score rows settle from the final event score.
- Live incident markets settle when Gamemaster publishes the corresponding
  market outcome.
- Unreachable or explicitly closed outcomes can be voided according to the
  market result.
- Normal settlement finalizes the slip after all of its rows are terminal.

Resulting publishes row-level and slip-level settlement messages. Bet records
the final row outcomes, aggregate result, and payout in the history shown on
**My Bets**. Delivery ledgers, parked updates, and replay workers handle
duplicates and the case where a settlement message reaches a consumer before
the related placement is visible there.

## Cash back - deployment-gated

Availability depends on a verified, enabled deployed generation; see
[[Release Orchestration]]. This process closes all or part of a confirmed bet's
remaining exposure; it does not cancel the placement or transfer money.

### Eligibility and quote lifetime

The authenticated owner may request cash-back on a confirmed single or
accumulator. Resulting retains the complete original accepted selection/odds
manifest and checks every original leg. A resolved leg, including a removed
void leg, makes the whole bet ineligible; a partial never removes a leg.
Missing or incomplete historical authority is unavailable, not presumed safe.

For `PRE_MATCH`, eligibility ends strictly before the earliest trusted kickoff
and cannot reopen as `LIVE`. For `LIVE`, every exact selected market version
and selection must remain unresolved and available. Backoffice and Gamemaster
both participate for every selected event.

Backoffice owns each event's cash-back permission. Disabling it denies new
source snapshots and reservations with `SUSPENDED`. Changing this permission
compares the expected value, requires an unresolved event without a held
reservation, and increments the source-authority revision. Previously quoted
evidence stays invalid even after re-enabling. An unchanged value is a no-op.
Exact granted-operation replay and release remain available; an operator
cannot remove a hold or undo accepted cash-back by switching the setting.

A quote expires strictly before or at the earliest of its seven-second
lifetime, relevant price validity, and authority cutoffs: acceptance requires
decision time **strictly before** `expiresAt`. Equality is too late. A changed
quote version invalidates the offer even when the displayed odds are unchanged.
An offer observes authority without reserving it; explicit confirmation starts
the reservation and decision process.

### Authenticated HTTP contract

The browser talks only to Bet for this feature; Resulting has no cash-back
business HTTP endpoint. Each route is owner-scoped and returns `no-store`
responses.

| Purpose | Method and route | Request or result |
|---|---|---|
| Request an offer | `POST /api/bet/:slipId/cash-back/quote` | `{ action: "QUOTE", clientOperationId, portion }` |
| Confirm the stored offer | `POST /api/bet/:slipId/cash-back/accept` | `{ action: "CONFIRM", clientOperationId, quoteId }` |
| Reconcile an operation | `GET /api/bet/:slipId/cash-back/operations/:operationId` | Current operation state and available quote, receipt, or reason |
| Read accepted portions | `GET /api/bet/:slipId/cash-back/history?cursor=...` | `{ items, nextCursor }`, at most 20 receipts per page |

`portion` is exactly `{ "mode": "FULL" }` or an explicit
`{ "mode": "PARTIAL", "stakeMinor": 4000 }`; the latter closes `40.00` nominal
Stanbucks. Full means the exact quoted remainder. Confirmation cannot supply a
replacement amount, price, owner, or revision.

The public operation states are `QUOTE_PENDING`, `QUOTED`, `UNAVAILABLE`,
`CONFIRM_PENDING`, `ACCEPTED`, and `REJECTED`. `202` means a durable pending
request, **not** accepted cash-back. A `200` response still requires inspecting
the state: an offer or rejection is not success. Only `ACCEPTED` with its
immutable receipt records a completed closure. Public serialization excludes
internal source evidence and authority proofs.

Bet persists request identity and content before asynchronous delivery. An
exact retry reuses the same `clientOperationId` and body; changed content under
that identity conflicts with `409`. A genuinely new offer needs a new identity
and fresh explicit confirmation. Authentication, ownership, malformed input,
and unavailable service failures remain explicit errors, not successful empty
responses.

After an uncertain confirmation, retry or look up that same operation rather
than submit another closure. Browser expiry does not settle the uncertainty:
the original request may already have a durable decision, or the exact saved
confirmation may still need delivery. Server decision time, not click time or
HTTP arrival time, controls acceptance.

### Deterministic nominal pricing

One minor unit is `0.01` nominal Stanbucks. The server uses bounded fixed-point
integer/decimal arithmetic, not binary-float rounding. For closed principal
`C`, accepted combined odds `Oa`, and current combined odds `Oc` for the same
original selections:

```text
nominalReturn = floorToMinorUnits(min(C * Oa / Oc, C * Oa))
```

Only the final offer is rounded down; individual legs are not rounded along
the way. Closed stake and return must each be at least `0.01`, and a partial
must leave at least `0.01`. Unrepresentable legacy wagers, overflow, or invalid
evidence are rejected as unavailable rather than rounded into eligibility.
Repeated partials have no count cap, but splitting an unchanged-price offer
cannot create a rounding gain and can return less than one full operation.

| Closed stake | Accepted odds | Current odds | Recorded nominal return |
|---|---|---|---|
| `40.00` | `3` | `6` | `20.00` |
| `40.00` | `3` | `1.5` | `80.00` |

With an original `100.00` stake, either example leaves `60.00` and a possible
remainder return of `180.00` at the accepted odds of `3`. There is no extra
fee or time haircut. Unchanged static pre-match prices return the closed stake;
approaching kickoff changes eligibility, not that price. Accumulators retain
the existing product-of-odds simulation convention, including same-event
selections, not a new correlation-aware valuation engine. None of these
amounts is a wallet credit, balance, or payment.

### Closure, settlement, and retained history

A full accepted closure sets `CASH_BACK`, reduces the remainder to zero, and
freezes the closed exposure against moderation, settlement, and later row
winner metadata. A partial keeps the parent `CONFIRMED`; normal settlement
uses only the uncashed remainder. `ISettleSlipEvent.data.cashBack` supplies the
revisioned snapshot and `settlementBasisStakeMinor`, not a second settlement
of the original stake.

The original wager and accepted selection identity remain unchanged, so
cash-back neither creates extra placed bets nor changes original-wager
statistics. After normal settlement the recorded remainder is the historical
settlement basis; active exposure is zero for terminal parents.

Accepted receipts are retained without an expiry, newest decision first,
with bounded cursor pagination. They remain discoverable after full closure
or remainder settlement. A late receipt may add history but cannot rewind a
newer financial revision, double-count cumulative return, or reopen terminal
exposure. `nextCursor: null` ends the available page sequence; it is not a new
history-completeness attestation.

The [Bet routes](https://github.com/vasilyevstan/betstan/blob/master/bet/src/route/CashBack.ts),
[public facade](https://github.com/vasilyevstan/betstan/blob/master/bet/src/service/CashBackFacade.ts),
and [Resulting pricing](https://github.com/vasilyevstan/betstan/blob/master/resulting/src/service/cashBackPricing.ts)
define these interfaces and calculations. See [[Message Flows]] for the
durable decision/release sequence.

## Live event propagation

```mermaid
sequenceDiagram
    participant GM as Gamemaster
    participant Bus as RabbitMQ
    participant Event
    participant EventDB as Event database
    participant Browser
    participant Mod as Moderation
    participant Resulting

    GM->>Bus: gamemaster:event:live
    Bus-->>Event: Clock, phase, score, incidents, markets
    Bus-->>Mod: Refresh live betting authority
    Bus-->>Resulting: Apply market outcomes
    Event->>EventDB: Persist ordered public projection
    Event-->>Browser: SSE live snapshot
    GM->>Bus: Final result at full time
    Bus-->>Event: Mark event RESULTED
    Bus-->>Resulting: Settle remaining rows
    Event-->>Browser: Final projection
```

Before kickoff, Gamemaster announces the next live event and publishes the
countdown-market projection. During play it advances the compressed clock and
publishes every authoritative phase, score, incident, and market transition.

Event stores an ordered public read model and fans it out over
server-sent events (SSE). SSE improves latency but is not the durable source of
truth: browser reconnects and terminal updates reconcile through the REST
projection. Moderation consumes the same live authority for placement checks,
and Resulting consumes market settlements.

At full time, the score is the result of the generated goal and penalty
transitions. Gamemaster publishes the terminal live snapshot and final result.
Event closes the event, Resulting settles remaining rows and slips, Bet updates
history, and Backoffice/Gamemaster reconcile the completed operation.

## Backoffice responsibilities

Backoffice is intentionally available to anonymous visitors and signed-in
users. It is the public control surface for the simulation, not a hidden
administrator-only screen.

Its current responsibilities are:

- list event catalog and durable operation state; resulted events leave the
  list 24 hours after kickoff unless a published manual market still awaits
  its result (they are hidden, not deleted, because bet history references them);
- show each event's scheduled kickoff time;
- create a bounded synthetic event;
- request an explicit online or offline visibility target;
- publish a final score once;
- expose pending, failed, and completed operation feedback;
- replay durable pending publications after transient failures.

The service uses no-store responses, bounded validation, atomic one-time result
settlement, idempotent visibility targets, explicit public serialization, and
persisted publication state. RabbitMQ delivery completes propagation, but the
accepted operation remains recoverable if delivery is interrupted.

An administrator-only scope still exists for explicitly named offline
acceptance events used during controlled validation. That narrow capability
does not gate the normal Backoffice catalog or controls.

### Fixed historical projection boundary

The pending release adds one fixed, one-time cleanup for the Backoffice event
projection. If the protected data phase is applied, it deletes only rows in
`gaming_backoffice.events` whose kickoff is a valid, explicitly zoned instant
strictly before `2026-09-01T00:00:00Z`. A row exactly at the cutoff or later is
retained. This is not rolling retention, and it does not delete Event,
Gamemaster, Slip, Bet, Moderation, Resulting, or other service-owned data.

The same release carries a permanent fixed-boundary `NEW_EVENT` replay guard.
A valid pre-cutoff message is acknowledged without recreating the deleted
Backoffice projection. A missing, malformed, or timezone-ambiguous kickoff
does not qualify for that guard and continues through the legacy listener path
rather than being silently dropped. Events at or after the cutoff keep their
existing projection behavior.

This cleanup has not been run in production. Its protected sequencing,
verification, and recovery boundaries are described in
[[Release Orchestration]].

## Public Telemetry summaries

Telemetry is an observer, not an account, betting, moderation, or settlement
authority. The browser reports entry to Events or Backoffice directly over
HTTP. Auth, Slip and Event send small activity reports through RabbitMQ; Telemetry
also consumes existing submission, final-slip settlement, and live-update
facts without changing their business consumers.

### Counter meanings and version compatibility

| Metric | Counted observation |
| --- | --- |
| `MAIN_PAGE_VISIT` | Client entry to `/`, not a unique visitor |
| `ADMIN_PAGE_VISIT` | Client entry to public `/backoffice`; the historical metric name does not imply administrator access |
| `SLIP_CREATED` | A new draft inserted while processing an authenticated odds selection, not every row added, draft read or guest draft |
| `BET_PLACED` | A distinct submitted slip observed on `slip:bet`, not proof that Moderation accepted it |
| `RESULTING_SETTLED` | A distinct complete-slip settlement observed on `resulting:slip:settle`, not each row, match result, win, or payout amount |
| `GAMECENTER_EVENT_EMITTED` | A distinct Gamemaster live-update sequence, not one match or one football incident |
| `USER_CREATED` | A successful Auth account creation |
| `USER_LOGGED_IN` | A successful explicit Auth login, not current-user lookup or session refresh |
| `MARKET_TEMPLATE_PAGE_VISIT` (v2) | Entry to `/backoffice/markets`, not an event-specific editor or preview |
| `RISK_CENTRE_PAGE_VISIT` (v2) | Entry to `/backoffice/risk-centre` |

The Client reports only the four allowlisted page categories. Changing theme or UI
query parameters on the same route does not add a visit; leaving and
re-entering does. Specific Template/Risk Centre entries and the independent
broad Backoffice stream overlap, rather than being additive unique visitors.
Reports contain no visitor identity, so counts cannot
measure unique people, sessions, or conversion. Reporting failures do not
block navigation, signup, login, or draft creation.

### Odds selections by login state

The separate **Odds selections** chart counts observed odds-selection requests
accepted by Event, including public pre-match and LIVE selections and the
existing tennis path. It is not a split of `SLIP_CREATED`: that counter still
excludes guest drafts and counts new authenticated draft inserts only.

Event classifies each accepted request as **Logged in** or **Anonymous** using
the authenticated user present at acceptance. A guest principal is not proof of
login. Later login or logout does not reclassify an earlier observation.
Rejected requests do not count; separate accepted requests count separately,
including repeated requests for the same selection or an existing draft.

The two internal metrics are `ODDS_SELECTED_LOGGED_IN` and
`ODDS_SELECTED_ANONYMOUS`. They do not extend either the eight-metric v1 or
ten-metric v2 inventory. Each emitted report contains only an immutable random
report ID, metric and captured server occurrence time. These records contain
no user or guest principal, cookie, session identifier, IP address or selection
payload. Redelivery of the same report ID cannot increment it again.

Reporting uses an optional, best-effort RabbitMQ channel and does not gate Event
readiness, request acceptance or business publication. Counts are not unique
people, conversion, submitted bets or complete traffic accounting. Historical
selections are not backfilled, and zero means no recorded observations, not
verified absence of activity. Records retain the existing 30-day TTL eligibility.

### Public API and dashboard

- `POST /api/telemetry/page-view` accepts JSON with exactly one `page` field:
  `main`, `admin`, `market-template` or `risk-centre`. The server supplies the observation ID and time and
  returns `202` with `{ "accepted": true }` after recording it.
- `GET /api/telemetry/summary` retains its default v1 response. It returns
  `generatedAt`, fourteen ascending UTC `dates`, eight ordered `metrics`
  entries with `metric` and fourteen integer `values`, and ten ordered
  `health` entries with `service` and `status`.
- Opting into `?metricsVersion=2` adds the two new page metrics, for ten ordered
  metrics. Verified v1 compatibility labels those metrics unavailable, never
  zero; genuine failures and malformed summaries remain errors.
- `GET /api/telemetry/odds-selections/summary` returns exactly `generatedAt`,
  fourteen ascending UTC `dates`, and `series`.
- `GET /api/telemetry/odds-selections/days/:date` returns exactly `generatedAt`,
  the canonical retained UTC `date`, twenty-four UTC `hours`, and `series`.
  Both odds-selection responses have exactly two ordered entries:
  `{ loginState: "logged_in", values: [...] }`, then
  `{ loginState: "anonymous", values: [...] }`. Counts are nonnegative safe
  integers aligned with the response's buckets; the Client computes their
  safe totals. Neither endpoint changes the legacy metric or health response.
- Missing daily observations are zero-filled. A successful all-zero summary
  is not an error or evidence that no business activity occurred.
- The public routes have bounded global, process-local request
  limits. Invalid input returns a sanitized `400`, rate limiting returns
  `429`, and recording or summary failure returns a sanitized `503`.
- A five-second server cache covers the complete summary, including health;
  concurrent cache misses share one refresh. The `/telemetry` UI loads on
  entry and on explicit **Refresh**, without polling, and retains the last
  successful snapshot when refresh fails.
- The odds-selection overview has independent five-second caching and
  coalescing. Its hourly reads share the existing overall eight-key in-flight
  ceiling and hourly rate limit, rather than creating a second capacity pool.
  Each accepted daily/hourly response has its own bucket inventory and
  generation time; independently read totals need not match.
- Daily and hourly MongoDB aggregations use a five-second driver deadline,
  including its server-side execution budget. A timed-out daily query releases
  the shared refresh and follows the existing sanitized `503` contract, so a
  later request can retry. No detached, uncancelled query is substituted.

Health uses concurrent, bounded HTTP checks, not successful TCP connections.
Backend `/health` responses require database connectivity and completed
startup; messaging-dependent services also track broker availability. The
client must serve an HTML document. Game master additionally requires a
successful worker tick within the last 30 seconds; failed or stopped ticks
are unavailable even when its HTTP listener remains reachable. Telemetry
checks its own database connection; consumer failure closes its listener.
Responses slower than 250 ms are degraded; failures or responses taking
at least one second are unavailable. These are point-in-time checks, not proof
of every queue's progress, settlement correctness, uptime or public kickoff.

`?metricsVersion=2&healthVersion=2` preserves the ten metrics and adds
`liveBettingEnabled` to the Game master health entry. This is the effective
kickoff switch, including the activation lease: `false` appears as **Live
betting off**, never green. `null` accompanies an unavailable Game master
when the switch could not be read. The legacy summary contracts keep their
exact shapes and report service readiness separately from activation.
When talking to an older service, the dashboard labels connectivity-only
results **Readiness unknown** rather than treating them as functional health.

### Current scope and limits

This is bounded operational observation, not accounting-grade analytics.
Reports may be lost, and anonymous page counts are not verified human
activity. Business-message deduplication reduces duplicate counts but does
not prove completeness. No arbitrary event ingestion, date-range query,
per-user drill-down, raw-record API, retained health history, alerting, or
distributed tracing is implemented by this service. Those would be separate
future changes, not implied capabilities or a committed roadmap. The
separately reserved CI coverage-telemetry foundation in [[Quality Gates]] is
not this application service.

Make the compatible Telemetry consumer and read APIs available before activating
the Event producer, then the Client. Older consumers reject unknown metrics.
An older backend leaves only the new chart unavailable; it does not hide legacy
graphs or health. Roll back the producer before the reader if necessary, without
deleting observations or changing the shared betting-event package.

See [[Architecture]] for storage and retention, [[Message Flows]] for
delivery and legacy timestamp rules, [[Security]] for the privacy boundary,
and [[User Interface]] for dashboard states and layouts.

## Cross-process invariants

- A service owns its database; consumers do not reach into another service's
  collections.
- Important business state is persisted before message delivery is treated as
  successful; best-effort Telemetry is not part of that business transaction.
- Message handlers expect duplicate and out-of-order delivery.
- Selection and quote IDs, not visible ordering, preserve betting identity.
- Live and pre-match rows remain separate from draft through history.
- SSE is a projection channel, not the settlement authority.
- Existing rows remain readable when additive fields are absent.
