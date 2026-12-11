# pay-service

The **payment-collection** capability service (ADR-010). Foldbase-backed, org-scoped
(tenant = org id). Who may do what is org-service's to say (permissions); charges reference a customer, resolved
+ validated against customers-service.

- **Client / CLI / MCP tools**: [`@baseworks/pay`](./clients/ts) (npm).
- **Runtime**: Hono + `@baseworks/sdk` over the shared foldbase.

**In the local realm:** port 3011, published by the gateway at `/v1/pay`.
From the workspace root: `just start pay` · `just logs pay` · `just restart pay`.
See the workspace [README](../../README.md) for the whole map and
[AGENTS.md](../../AGENTS.md) for the rules every service here follows.

## Model

A **payment** is a charge against a **provider**:

- `manual` — money collected out-of-band; recorded as `succeeded`.
- `mock` — a simulated gateway for local/testing.
- `stripe` — the charge already happened off-band; the caller (stripe-service) supplies the outcome, which is recorded as given.

A charge resolves synchronously to `succeeded | failed`. Money is **integer cents**.

## The document date (1.2.0)

Every payment has one business date, `document_date`, a calendar day `YYYY-MM-DD`
(workspace ADR 0010). `POST /payments` takes it; absent it is today in **UTC**
(still yesterday in Türkiye between 00:00 and 03:00, so UIs send the day), and a
future day is refused. Lists are filtered by it (`from` / `to`, both included)
and ordered newest first by `(document_date, created_at, id)`. `created_at` is
audit and the order inside one day; no rule reads it
(`src/__tests__/d6-source-scan.test.ts`). A payment recorded before 1.2.0 has no
stored day and reads as the UTC day of its `created_at`; nothing is written back.

> **No rollback below 1.2.0 once payments carry `document_date`.**

Ingest is **idempotent**: the payment stream id is `sha256(payment:<idempotency_key>)`,
so re-charging with the same key returns the existing payment — never a double charge
(the same guarantee as usage metering, ADR-011).

## Surfaces

The mounts follow workspace ADR 0003:

| Mount | What | Published |
|---|---|---|
| `/api` | the API | at `/v1/pay`; the gateway replaces the prefix |
| `/healthz` | liveness: 200 while the process runs; `ready: true\|false` (1.4.0) | never; internal network only |
| `/readyz` | readiness (1.4.0): 200 once the projections are registered with foldbase, else `503 not_ready` with `Retry-After`. Until then the API answers the same 503 | never; internal network only |

`/ui` (pages) and `/_` (service to service) are the other two mounts; this
service has neither. The API is also still mounted at the **root and under
`/v1`**, as legacy aliases, for direct callers that have not moved to `/api`
(stripe-service, the published `@baseworks/pay` client, a gateway that strips
`/v1/pay` without adding `/api`). The same gates travel with them. They will be
removed.

All routes require `Authorization: Bearer <realm token or bwt_ API token>` +
`X-Org-Id: <org>` (an id, a slug or a short id).

| Method | Path (under `/api`) | Permission | |
|---|---|---|---|
| `GET` | `/payments` | `payment.read` | list, newest `document_date` first (`?from`, `?to`, `?status`, `?refund_status`, `?customer_id` or `?customer`, `?invoice_id`, `?limit`, `?offset`) |
| `GET` | `/payments/:ref` | `payment.read` | one payment (id / short_id / idempotency_key), with its `invoice` embedded (1.1.0) and its `refunds` (1.3.0) |
| `POST` | `/payments` | `payment.charge` | charge a customer (resolves the customer, idempotent; optional `document_date`) |
| `PATCH` | `/payments/:ref/invoice` | `payment.link_invoice` | say which invoice a payment settles: once, idempotent, 409 `already_linked` (1.1.0) |
| `PUT` | `/payments/:ref/refunds/:refund_id` | `payment.refund_record` | record a refund made at the provider: an idempotent upsert by refund id (1.3.0) |
| `GET` | `/.well-known/service` · `/openapi.yaml` | none | as every service |

## Who may (workspace ADR 0004)

This service decides nothing by role. `requireAuth` (from `@baseworks/auth`)
proves who is calling and `requireOrg` (from `@baseworks/org`) resolves
`X-Org-Id` to the organization and checks membership. Then each route names the
**permission** it needs, and org-service says whether this caller has it.

- At boot the service registers its **manifest** with org-service
  (`POST /_/apps/register`, as the service `pay`), in the background, retrying
  while org-service is not up. Until that has succeeded nobody is allowed
  anything: closed, not open. If org-service cannot be asked the answer is
  `502 authz_unavailable`, never yes.
- The manifest's actions: `payment.read` (min role `viewer`, access `read`),
  `payment.charge` and `payment.link_invoice` (min role `member`, access `write`), `payment.refund_record` (min role
  `admin`, access `write`). Each also names the services that may call it as themselves (`services`, below). A read-only credential
  (a read API token, a read agent, a read organization key) can read and never
  charge; org-service answers for the credential, not only for the role.
- A permission answer is remembered for `PAY_PERMISSION_CACHE_SECONDS` (15)
  under `credentialKey(principal)`: a person's session, the same person's API
  token and their agent never share an answer.
- A **service** token is a realm caller acting as itself (1.4.0, workspace ADR 0013 D6). org-service is not asked
  about it; pay checks it against its own manifest, `PAY_ACTIONS[action].services`, locally
  (`@baseworks/auth/service-callers`):

  | Action | Services that may call it as themselves | Why (the callers' code, 2026-12-11) |
  |---|---|---|
  | `payment.read` | `stripe`, `product` | stripe reads a payment and a customer's payments (webhook, refunds); a product backend lists a customer's payments (today driptab's billing page and refund check) |
  | `payment.charge` | `stripe` | stripe records the outcome of a charge it saw |
  | `payment.link_invoice` | `stripe` | stripe links a payment to its invoice |
  | `payment.refund_record` | `stripe` | stripe records a refund made at Stripe |

  A name matches the caller's `sub` (its client id at auth) when it is the same, when it is the name with `-service`
  (`stripe-service`), or when the realm maps it: `SERVICE_CALLERS=stripe:<client id>,…`. **`product`** is a role, not
  a name: pay serves every product, so the realm says which clients are its product backends,
  `SERVICE_CALLERS=product:driptab` (several: repeat the entry); it matches nothing else, not even a client called
  `product` or `product-service`. **1.4.0 does not refuse**: a
  service call the list does not name is allowed and logged as one JSON line
  `{"level":"warn","event":"service_call_not_listed","service":"pay","caller":…,"action":…,"route":…,"org_id":…,"enforced":false}`,
  so a realm sees its real callers first. `ENFORCE_SERVICE_ACTIONS=1` makes it `403 { error: "forbidden", reason:
  "service_not_allowed", permission }`; pay 2.0 refuses by default. Rules about data are unchanged: only a service may
  assert a provider's outcome or record a provider's refund.
- Customers are resolved against customers-service with the **realm token** this
  request ran on (`c.get('realm_token')`), never the raw `Authorization`
  header: a `bwt_` token does not travel past this service.
- Every emit carries the audit envelope: `auditOf(c, { org_id })`. The stored
  event's `actor` is `user:<id>`, `agent:<name>@<handle>`,
  `machine:<key>@<org>` or `service:<name>`, and `metadata.audit` says who, how
  (session, token, key), for whom, through which surface and for which request.

## The invoice a payment settles (1.1.0)

The pay record is the **single source** of the payment→invoice link: `invoice_id`
on the payment, set when it is charged or once afterwards with
`PATCH /payments/:ref/invoice` (event `PaymentInvoiceLinked`). The same invoice
again is a no-op; another one is `409 already_linked`. pay does not check that
the invoice exists when linking.

`GET /payments/:ref` shows the invoice: `invoice: null` when there is none, else
`{ id, number, display_number, document_date, source, external_refs, total_cents,
currency, payment_status }`, read from invoice-service (`GET /invoices/:ref`,
through `@baseworks/invoice`, with this request's realm token) every time and
never stored here. `source`, `external_refs` and `payment_status` are null from an
invoice-service before 1.1.0, `display_number` and `document_date` before 2.0. If invoice-service cannot be read the
payment still answers, with `invoice: { id }` and `invoice_unavailable: true`.
The list does not embed invoices; filter it with `?invoice_id=`.

## Refunds (1.3.0)

**This service never moves money and never calls a provider.** A refund is made at
the provider (in Stripe's dashboard or API); pay-service only writes down that it
happened, the way it writes down a charge collected elsewhere. In practice the
provider's connector records it as a service: stripe-service 1.6.0 calls this
route from `charge.refunded`.

`PUT /payments/:ref/refunds/:refund_id` with `{ amount_cents, currency, status:
'succeeded' | 'pending' | 'failed' | 'canceled', document_date?, reason?, provider? }`.

**Who may record what.**

- A refund id with a provider prefix (`stripe:re_…`, anything that is not
  `manual:`) is a **provider's refund**: only a `type: 'service'` caller may create or
  change it. Anyone else gets `403 provider_refund`, also when `provider` is left out
  on an update of an existing provider refund.
- A person, agent or key records only **`manual:` refunds** (money given back some
  other way), needs `payment.refund_record`, which is **admin**, and only on a payment
  **no provider collected** (`409 provider_managed` on a provider's payment). So a
  manual refund never blocks or rewrites a provider's refund.

**Refund ids are unique per organization, serialized.** The id is claimed through
its own stream (`sha256(refund:<refund_id>)`, event `RefundIdClaimed`, written at
expected version 0, for good). Of two concurrent writes of one id on two payments,
one wins and the other gets `409 refund_on_other_payment`. The id is at most 200
characters (`400 invalid_refund_id`).

**One upsert rule** (the same in invoice-service):

- the amount never changes after the first write: another `amount_cents` is
  `409 refund_mismatch`;
- `pending` never overwrites a final status (`succeeded`, `failed`, `canceled`);
  between final statuses the last write wins (a succeeded refund that later fails at
  the provider stops counting);
- the same body again writes nothing. An absent `document_date` or `reason` keeps
  the stored one.

**The cap.** `pending` and `succeeded` refunds together may not exceed the payment
(`409 refund_exceeds_payment`), so an accepted pending refund can always become
succeeded. Only `succeeded` ones count towards `refunded_cents`.

Also refused: `404 not_found`, `409 not_refundable` (only a `succeeded` payment),
`400 currency_mismatch`, `400 date_before_payment`, and core's date refusals (a
future day, not a day). `document_date` (workspace ADR 0010): absent is today in UTC
for a new refund and the date it already has for a known one, never before the
payment's.

Each decision is made on the **payment stream**: its refunds are folded from its own
events and the change is appended at the version read, so two concurrent refunds
can never both count against the same amount (the loser reads again and decides
again). `provider`: absent, a `manual:` refund is `manual` and a provider's refund
is its payment's provider's.

Every payment answers `refunded_cents` (the sum of its `succeeded` refunds) and
`refund_status` (`none`, `partially_refunded`, `refunded`). **Its own `status` stays
`succeeded`**: the money was collected, and some or all of it was given back
afterwards. `GET /payments/:ref` adds `refunds: [{ id, amount_cents, status,
document_date, reason, created_at }]`, ordered by `(document_date, created_at, id)`; lists carry the two totals
only and filter with `?refund_status=` (`none` includes every payment recorded
before 1.3.0). The read model gains `refunded_cents` and `refund_status` on
`read_payments` and the table `read_payment_refunds` at boot; no rebuild.

Billing does nothing automatically with a refund, and there is no credit note yet.

> **No rollback below 1.3.0 once a `PaymentRefundRecorded` event is written.** An
> older service does not fold it: the payment would read as never refunded.
> **Deploy every instance of 1.3.0 together; an older instance does not fold refund events.**

## An outcome is asserted by whoever collected it

`status`, `provider_ref` and `failure_reason` say that money already changed hands
somewhere else. Only a **service** principal may set them (403 `forbidden`
otherwise). A person, an agent or a key that could would be writing a succeeded
payment into the ledger without collecting anything, so the console never sends
them and the service refuses them.

## snake_case

The wire, the code and the stored event payloads are snake_case (workspace ADR
0003): `customer_id`, `amount_cents`, `invoice_id`, `idempotency_key`,
`simulate_failure`, `provider_ref`, `failure_reason`, `short_id`, `document_date`,
`created_at`, `refunded_cents`, `refund_status`, `refund_id`.
Answers are snake_case only. Requests are still **read in their old camelCase
spelling** (`customerId`, `amountCents`, …) so a caller that has not moved keeps
working; the snake_case name wins when both are sent. `GET /payments` filters by
`?customer_id=` and, as before, `?customer=`.

Events written before 0.3.0 are camelCase and stay so in the log. foldbase
(0.5.1+) reads a snake_case path from a camelCase payload when the snake_case
key is absent, so the projection folds both; a payment charged by an older
release is found, listed and idempotent exactly like a new one.

> **A release that writes snake_case cannot be rolled back.** An older
> pay-service reads camelCase payloads only, and the snake_case ones it would
> meet read as empty. Deploy order of the realm: foldbase → org → iam →
> auth → customers → **pay** (→ stripe).

## The org is resolved, not taken at its word

`X-Org-Id` may name an organization by id, slug or short id (ADR-042 §3). The
org id is also the storage tenant, and idempotency keys are unique *per tenant*,
so taking the header verbatim would let one organization's key collide with
nothing and charge twice. `requireOrg` asks org-service and the canonical id it
answers with is what this service stores against. A service names the org by its
id.

## Env

| Variable | Meaning |
|---|---|
| `FOLDBASE_SERVICE_URL` | the shared foldbase (injected at deploy) |
| `FOLDBASE_TOKEN` | **deprecated (1.4.0), removed in 2.0.** A fixed foldbase token. Set: used as before, and the boot logs one deprecation line. Unset: pay asks auth for a token for audience `foldbase` with its own credential (below), renewed before it ends; auth must list pay in `AUTH_SERVICE_AUDIENCES=foldbase=…,pay` (auth-service 2.9.0 or later) and foldbase must verify through auth's JWKS (`FOLDBASE_JWKS_URI`, foldbase 0.6.0). Neither a token nor a credential: no token, for a foldbase without auth |
| `ORG_SERVICE_URL` | org-service's own address, not a gateway's: membership, permissions, registration |
| `CUSTOMERS_SERVICE_URL` | customers-service, to resolve the customer of a charge |
| `INVOICE_SERVICE_URL` | invoice-service, to show the invoice a payment settles (optional: unset, payments answer `invoice_unavailable`) |
| `AUTH_URL` | auth-service's API: accepts `bwt_` API tokens (the exchange) and issues this service's own token |
| `AUTH_JWKS_URI`, `AUTH_ISSUER`, `AUTH_AUDIENCE` | verify realm tokens (ES256 only since `@baseworks/auth` 3.0; `JWT_SECRET` is not read) |
| `PAY_SERVICE_CLIENT_ID` | its client id at auth: the name it registers as and calls as; default `pay` |
| `SERVICE_PRIVATE_KEY` | (1.4.0) its key pair's private half (method B, workspace ADR 0013 D4): EC P-256, PKCS#8 PEM or base64 of it, from `keygen service pay` in auth-service, whose public half goes in auth's `AUTH_SERVICE_KEYS`. Set, the secret below is not sent. Needs `AUTH_ISSUER` |
| `PAY_SERVICE_CLIENT_SECRET` | its secret at auth-service (method A); add `pay:<secret>` to `AUTH_SERVICE_CLIENTS` there. The one credential for every call pay makes as itself: org registration and its foldbase token |
| `SERVICE_CALLERS` | (1.4.0) `<name>:<client id>,…` when a calling service's client id in this realm is neither its name nor `<name>-service`; the same value in every service |
| `ENFORCE_SERVICE_ACTIONS` | (1.4.0) `1`: refuse a service call `PAY_ACTIONS` does not list (403). Unset: allow and log `service_call_not_listed` |
| `PAY_PERMISSION_CACHE_SECONDS` | how long a permission answer is kept; default 15 |
| `APP_PUBLIC_URL` | the origin reported at registration; default `pay-service` |
| `PORT` | default 3000 |

## Run

From the workspace root: `just start pay` (see the workspace
[README](../../README.md)). The image is built from the monorepo root with
`Dockerfile.workspace`:
`podman build -f projects/pay-service/Dockerfile.workspace -t pay-service:<tag> .`
(it copies every workspace package the service and its client depend on,
including `@baseworks/mcp` and `@baseworks/webhooks`, which `@baseworks/customers`
needs). `just build-docker <tag>` in this repo builds the standalone image
`ghcr.io/dotlabshq/pay-service:<tag>`; the local cluster manifests in
`deploy/local` do not carry this service yet.

## Tests

`pnpm test` here runs the unit suite (a foldbase Go sibling per file, org-service
and customers-service stood in for) and the **realm e2e**
(`src/__tests__/e2e/`): real auth, iam, org, customers and pay in one process
over one foldbase, with a person's session, a `bwt_` API token, an agent, an
organization key and a service calling pay through the real exchange. Since 1.4.0 that foldbase (the Go binary)
verifies through auth's JWKS only (`FOLDBASE_REQUIRE_JWKS=1`; auth is also served on a local port for it), and pay has
no `FOLDBASE_TOKEN`: it gets its foldbase token from auth, once with its client secret and once (a second pay) with a
key pair, and foldbase refuses a realm-audience token and an HS256 one. The unit suite verifies tokens through a local
JWKS (`@baseworks/auth/testing`); its foldbase still runs on its own HS256 secret (foldbase's standalone mode).

## Deferred

Credit notes for refunds, refunds that billing acts on, async provider webhooks for
charges (a `pending` charge), saved payment methods, real gateway adapters. None
change the model above.
