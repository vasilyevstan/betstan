# Security

## Security model

BetStan is a public web application with a browser-facing edge, authenticated
player workflows, an intentionally public Backoffice, internal services, a
message broker, persistent data, and a protected delivery pipeline.

Security is divided into five boundaries:

1. browser and public HTTP edge;
2. identity and session trust;
3. service-to-service data and message integrity;
4. runtime network and secret isolation;
5. source, build, and deployment provenance.

## Reporting vulnerabilities

Use the repository's
[security policy](https://github.com/vasilyevstan/betstan/blob/master/SECURITY.md)
and GitHub private vulnerability reporting. Do not publish exploit details,
credentials, private data, or unredacted production evidence in an issue.

## Identity and sessions

- Passwords are derived with `scrypt` and a random per-password salt.
- Login creates a signed JWT carried in the application session cookie.
- Backend middleware verifies the JWT before attaching a current user.
- User-scoped slips and bet history are queried by the verified user ID.
- Visitors without a session may hold guest slip drafts, identified by an
  `HttpOnly`, `SameSite=Lax`, 30-day `betstan_guest` cookie (`Secure` behind
  HTTPS). The cookie is a bearer credential. The slip principal is
  `guest:<sha256 of the cookie>`; the raw cookie is never published, logged or
  stored, and neither it nor the principal is returned to the browser. Guest
  drafts are capped, expire, and cannot place bets or add custom-market
  selections.
- On login, guest rows merge into the user's board, a guest live pick replaces the user's
  pick on the same market, rows the user's board refuses are dropped, and the merged guest draft is deleted. The claim does not clear
  the cookie; the 30-day TTL removes leftovers.

Known risk: a guest pick without a cookie mints a new guest draft each time.
The only bounds are the 30-day TTL and the 50-row cap per draft; there is no
rate limit (ingress rate limiting is a follow-up). Two simultaneous first
picks without a cookie can also lose one pick.
- Session freshness and role changes are rechecked by Auth for privileged
  acceptance-only operations.
- Client-side visibility is never treated as an authorization boundary.

The shared JWT signing material is supplied from protected runtime secrets and
is not stored in source or documentation.

## Known risk: unauthenticated password reset

`POST /api/auth/forgot-password` with `{email}` (a username or an email) is a
deliberate product decision and a known security risk. The endpoint is
unauthenticated and resets **any** account, including `ADMIN` accounts, to a
public constant, `abcdef`, with no proof of ownership. It returns the same
`200` reply whether or not the account exists. There is no email, token, rate
limit or lockout, and sessions issued before the reset stay valid for up to 12
hours.

Anyone who knows or guesses an identifier can therefore take over that
account. Do not treat accounts, including administrator accounts, as protected
by their password in this product. The simulation uses nominal Stanbucks only.
Access controls in [[Risk Centre]] do not gate this endpoint.

## Public Backoffice boundary

Backoffice is intentionally public in the current product. Anonymous,
ordinary, roleless, and administrator sessions reach the same catalog and
event controls.

This means its safety model is not "hide the button" or "trust a role claim."
Instead, the service applies:

- strict input shape and length bounds;
- explicit validation of event identifiers, times, visibility, and scores;
- rejection of blank or malformed scores;
- atomic one-time terminal result writes;
- idempotent retries and conflict detection;
- durable publication markers and broker confirmation;
- replay after restart;
- explicit public response serialization;
- `Cache-Control: no-store`.

The separate administrator role is retained for narrow production-acceptance
access to explicitly scoped offline synthetic events. That path is
server-verified against current Auth state.

Risk Centre intentionally shares this public-write model for global
simulation rules. It is not regulated gambling administration or a
role-protected production risk desk. Anonymous changes have bounded
validation, expected-revision conflicts and stable operation receipts. History
shows **Unknown** for anonymous and older revisions. For new signed-in changes,
Backoffice verifies the session with Auth and sends only the account identity and
display name to Moderation's internal listener. The public history exposes only
the captured display name, not the account ID, session or other player records.
Caller-supplied identity headers cannot choose the author. A failed session lookup
blocks the save rather than silently discarding attribution; a confirmed invalid
session remains anonymous. Attribution grants no editing privilege and display
names are not verified real-world identities. Correctness safeguards and deployment capabilities are read-only;
the editor cannot enable unsupported wallets, identity checks or settlement
products. The same public model covers the Risk Centre switches that close
all betting and stop customer registration or sign-in. Auth enforces the
account switches from its own stored setting, exempts only accounts whose
stored role is administrator, and exposes the setting only on a
cluster-internal path that Backoffice forwards. See [[Risk Centre]].

## Public Telemetry boundary

Telemetry exposes only aggregate operational counts and coarse service states.
It does not expose user records or identifiers, private endpoints, logs, or
internal errors. These observations support presentation and operations; they
are not authority for accounts, bets, moderation, or settlement.

Public Telemetry POST and GET traffic is bounded by global, non-identifying,
process-local limits. Rejected requests return a fixed sanitized `429`
response. The summary uses a five-second cache with singleflight refresh, and
stored observations are eligible for TTL deletion after 30 days. Telemetry
does not derive or retain IP- or session-based identity. Random observation
IDs and hashed domain deduplication keys stay internal; raw business payloads
are not persisted or returned. This is data minimization, not a claim that
hashed keys are anonymous identities or that public counts verify human
activity. See [[Application Processes]] for the exact counter meanings.

Release recovery keeps raw Kubernetes objects, ingress patches, HTTP
headers/bodies, command output, and requested URLs in private temporary
storage. Those captures are removed after the operation and never enter
uploaded recovery evidence.

## Betting integrity

- Live and pre-match rows cannot be mixed in one submitted slip, even though
  both kinds appear as tabs of one Slip window.
- The server validates event phase, market status, market version, quote
  version, quote expiry, and selection identity.
- A board revision and fingerprint bind placement to the board the user saw.
- A placement attempt ID makes retries idempotent and exposes conflicting
  reuse.
- Settlement is driven by authoritative event and market outcomes, not client
  state.
- Sequence and terminal guards prevent stale updates from reopening or
  rewriting completed outcomes.

## Message and data integrity

- Critical publishers wait for RabbitMQ confirmation.
- Mutation state and pending-publication state are persisted together.
- Business consumers are duplicate-safe and persist before acknowledging;
  best-effort Telemetry may discard observations as described in
  [[Message Flows]].
- Services park valid out-of-order updates and replay them after the parent
  record appears.
- Each service owns a separate logical database even though production shares
  one MongoDB runtime.
- Backward-compatible optional fields allow old and new service versions to
  overlap safely during rollout.

## Runtime security

- Public traffic enters through TLS termination and ingress routing.
- MongoDB and RabbitMQ are internal-only services.
- The runtime pulls immutable application images by digest.
- Application images are publicly readable from GHCR, so the cluster does not
  need a long-lived registry credential.
- Cloud, cluster, signing, and deployment credentials are stored in protected
  GitHub secrets or environment-scoped controls.
- Imported cluster configuration is treated as untrusted input and reduced to
  the minimum required connection material before use.

## Software supply chain

- Production code reaches `master` only through the reviewed `dev` promotion
  path.
- Trusted checks bind review evidence to the exact pull-request head and merge
  snapshot.
- Builds and deployments use exact source SHAs and immutable image digests.
- A failed first-attempt release cannot become trusted by rerunning it when
  downstream provenance requires the first attempt.
- Deployment validates the digest actually running in each workload, not only
  a successful rollout command.
- Rollback uses a previously captured, matching baseline and runs readiness
  checks before mutation.

## Secure engineering controls

- Changed authentication, authorization, and other trust/state boundaries
  require independent verification by someone other than the author. Select
  specialist expertise for an evidenced gap, not a compulsory handoff.
- Shared contract changes retain service-boundary compatibility verification.
- User-facing changes require source-bound consistency evidence and rendered
  evidence when geometry or interaction is material; use UX expertise for
  evidenced design or interaction risk.
- Infrastructure changes run syntax, manifest, secret-pattern, routing,
  provenance, and rollback contract tests.
- Production acceptance checks public behavior, APIs, live updates,
  settlement, logs, queues, and workload health.

See [[Quality Gates]] and [[Agents]] for the complete review model.

## Public documentation policy

This wiki is public. It should make the design understandable without turning
operational safeguards into a bypass guide.

| Safe to publish | Keep private |
|---|---|
| Product behavior and supported user journeys | Passwords, tokens, cookies, private keys, kubeconfigs, or secret values |
| Service responsibilities and logical data ownership | Cloud account, tenant, resource, cluster, or private network identifiers |
| Logical message names and high-level data flow | Private approval records, authority files, dispatch payloads, or recovery state |
| Security properties and trust boundaries | Exact emergency commands or step-by-step control-bypass procedures |
| Test categories, coverage thresholds, and release phases | Live infrastructure addresses, internal-only endpoints, or unredacted logs |
| General failure lessons and safe design patterns | Operational timing windows, queue thresholds, or incident details that aid abuse |
| Public repository paths and reviewed source links | Local session paths, user-specific filesystem paths, or private artifacts |

Examples and diagrams must use synthetic labels. Screenshots must not contain
tokens, cookies, headers, private logs, personal information, or terminal
output with credentials.

## Related pages

- [[Architecture]]
- [[Infrastructure]]
- [[Quality Gates]]
- [[Release Orchestration]]
- [[Engineering Learnings]]
