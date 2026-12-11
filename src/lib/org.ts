import type { MiddlewareHandler } from 'hono'
import { credentialKey } from '@baseworks/auth/principal'
import { serviceCallers, serviceNotAllowed } from '@baseworks/auth/service-callers'
import { serviceIdentity, type ServiceTokens } from '@baseworks/auth/service-token'
import { can, type PermissionSet } from '@baseworks/core/permissions'
import { createOrgClient, permissionReader } from '@baseworks/org'

/**
 * What pay-service asks org-service, beyond "which organization is this".
 *
 * This service does not decide who may do what and names no role. It tells
 * org-service what its own actions ask for (`register()`, once at boot, as the
 * app `pay`), and for each request asks, **with the person's own token**,
 * which of those actions they may do in the organization. `can()` reads the
 * answer (workspace ADR 0003 §5a).
 *
 * Until the registration has succeeded org-service answers with no
 * permissions, so a person is refused everything. Closed, not open.
 *
 *   ORG_SERVICE_URL                  org-service's own address (not a gateway's)
 *   AUTH_URL                         auth-service's API, for this service's own tokens
 *   PAY_SERVICE_CLIENT_ID      default `pay`: the name it registers as, its client id at auth
 *   SERVICE_PRIVATE_KEY        its key pair's private half (method B, ADR 0013 D4); with it the
 *                              secret below is not used. Needs AUTH_ISSUER.
 *   PAY_SERVICE_CLIENT_SECRET  its secret at auth-service (method A, AUTH_SERVICE_CLIENTS)
 *   PAY_PERMISSION_CACHE_SECONDS  how long an answer is kept; default 15
 *
 * A service calling as itself is checked against `PAY_ACTIONS[action].services`
 * here, with no question to org-service (ADR 0013 D6); see `permit()`.
 *
 *   SERVICE_CALLERS            `<name>:<client id>,…` when a caller's client id in this realm is not its
 *                              name (or `<name>-service`); shared name, the same value in every service
 *   ENFORCE_SERVICE_ACTIONS    `1`: refuse a service call the manifest does not list (403). Unset (1.4.0's
 *                              default): allow it and log `service_call_not_listed`
 */

/** The app pay-service is, to org-service's decision point. */
export const PAY_APP = 'pay'

/**
 * What each action asks for. Registered at boot; org-service decides with it for
 * people. `services` names who may call the action as themselves (ADR 0013 D6),
 * and this service decides that locally (`permit()`); found in the callers' code
 * on 2026-12-11:
 *
 * - stripe (stripe-service, `webhook.ts` and `lib/refunds.ts`): reads a payment
 *   and the customer's payments, records a charge's outcome, links it to its
 *   invoice, records the provider's refunds.
 * - `product`: the realm's product backend, a role and not a name. pay serves
 *   every product, so no product is named here; the realm maps the role to its
 *   clients, `SERVICE_CALLERS=product:driptab` (several: repeat the entry), and
 *   without a mapping it matches nobody. Today: driptab's api (`app.ts`, the
 *   billing page and its refund check) lists a customer's payments.
 */
export const PAY_ACTIONS = {
  // Listing and reading payments.
  'payment.read': { min_role: 'viewer', access: 'read', services: ['stripe', 'product'] },
  // Charging: records money collected. Idempotent by key, but it writes.
  'payment.charge': { min_role: 'member', access: 'write', services: ['stripe'] },
  // Saying which invoice a payment settles, when it was recorded before the invoice was known. Once.
  'payment.link_invoice': { min_role: 'member', access: 'write', services: ['stripe'] },
  // Recording a refund (1.3.0). Idempotent by refund id, but it writes. The provider's connector calls it as itself;
  // a person needs this, as an admin, and records only `manual:` refunds on payments no provider collected.
  'payment.refund_record': { min_role: 'admin', access: 'write', services: ['stripe'] },
} as const

export type PayAction = keyof typeof PAY_ACTIONS

export interface OrgAccess {
  /**
   * What this caller may do with this service's actions in one organization.
   * `credential` says whose answer it is (`credentialKey(principal)`): a
   * session and a read-only token of the same person must not share one.
   */
  permissions(bearer: string, orgId: string, credential: string): Promise<PermissionSet>
  /** Tell org-service what the actions ask for. Throws when it is refused. */
  register(): Promise<void>
  /** This service's own realm token, for the calls it makes as itself (registering with org). null: no identity configured. */
  ownToken(): Promise<string | null>
  /** Its one credential at auth (ADR 0013 D5), shared with the foldbase token source; null when none is configured. */
  tokens: ServiceTokens | null
}

type Env = Record<string, string | undefined>

export function orgAccess(baseUrl: string, env: Env = process.env, fetchImpl?: typeof fetch): OrgAccess {
  const ttl = Number(env['PAY_PERMISSION_CACHE_SECONDS'] ?? 15)
  const remembered = permissionReader({ ttl_seconds: Number.isFinite(ttl) ? ttl : 15 })
  const client = (token: string) => createOrgClient({ base_url: baseUrl, token, ...(fetchImpl ? { fetch: fetchImpl } : {}) })
  // One credential, any audience: the realm token here, the foldbase one in index.ts.
  const tokens = payIdentity(env, fetchImpl)

  /** This service's own identity, for the one call it makes as itself. */
  async function ownToken(): Promise<string | null> {
    return tokens ? tokens() : null
  }

  return {
    permissions(bearer, orgId, credential) {
      return remembered.read(`${credential}\u0000${orgId}`, () =>
        client(bearer).permissions({ app: PAY_APP, scope_id: orgId }))
    },
    async register() {
      const token = await ownToken()
      if (!token) throw new Error('pay-service has no service identity')
      await client(token).registerApp({
        name: PAY_APP,
        origin: env['APP_PUBLIC_URL'] || 'pay-service',
        actions: PAY_ACTIONS,
      } as never)
    },
    ownToken,
    tokens,
  }
}

/**
 * pay's identity at auth: `SERVICE_PRIVATE_KEY` (a key pair) when set, else
 * `PAY_SERVICE_CLIENT_SECRET`; null with neither, or without `AUTH_URL`.
 */
export function payIdentity(env: Env = process.env, fetchImpl?: typeof fetch): ServiceTokens | null {
  return serviceIdentity({
    client_id: env['PAY_SERVICE_CLIENT_ID'] || PAY_APP,
    client_secret: env['PAY_SERVICE_CLIENT_SECRET'],
    env,
    expires_in: 300,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  })
}

/** Which services may call which action as themselves: `PAY_ACTIONS[…].services`, decided here. */
export const payServiceCallers = (env: Env = process.env, log?: (line: string) => void) =>
  serviceCallers({ service: PAY_APP, actions: PAY_ACTIONS, env, ...(log ? { log } : {}) })

/**
 * The gate on one route: may this caller do `action` in the request's
 * organization? Runs after `requireAuth` and `requireOrg`.
 *
 * A service token is a plane caller acting as itself: `requireOrg` let it
 * through without a membership, and there is no person to ask org-service
 * about. It may do `action` only if `PAY_ACTIONS[action].services` names it
 * (ADR 0013 D6), checked here from the constant. In 1.4.0 a call the list does
 * not name is still allowed and logged (`service_call_not_listed`);
 * `ENFORCE_SERVICE_ACTIONS=1` refuses it with 403 `service_not_allowed`.
 */
export function permit(org: OrgAccess, action: PayAction, callers = payServiceCallers()): MiddlewareHandler {
  return async (c, next) => {
    if (c.get('org_role') === 'service') {
      const decision = callers.check({
        caller: (c.get('principal') as { id: string }).id,
        action,
        route: `${c.req.method} ${c.req.path}`,
        org_id: c.get('org_id'),
      })
      return decision.allowed ? next() : c.json(serviceNotAllowed(action), 403)
    }
    const auth = c.get('auth') as { principal: Parameters<typeof credentialKey>[0] }
    let set: PermissionSet
    try {
      // The memory is the credential's, not the person's.
      set = await org.permissions(c.get('bearer'), c.get('org_id'), credentialKey(auth.principal))
    } catch (e) {
      // Cannot ask is not "yes".
      return c.json({ error: 'authz_unavailable', message: (e as Error).message }, 502)
    }
    if (!can(set, action)) {
      return c.json({ error: 'forbidden', message: `Missing permission ${action}`, permission: action }, 403)
    }
    return next()
  }
}

/**
 * Register the actions with org-service, retrying while it is not up yet (a
 * realm starts in no fixed order). Never throws and never blocks the boot.
 */
export async function registerWithOrg(access: OrgAccess, opts: { attempts?: number; delay_ms?: number; log?: (m: string) => void } = {}): Promise<boolean> {
  const attempts = opts.attempts ?? 10
  const log = opts.log ?? ((m) => console.log(m))
  let last = ''
  for (let i = 1; i <= attempts; i++) {
    try {
      await access.register()
      log(`pay-service: registered its actions with org-service (${Object.keys(PAY_ACTIONS).length})`)
      return true
    } catch (err) {
      last = err instanceof Error ? err.message : String(err)
    }
    if (i < attempts) await new Promise((r) => setTimeout(r, opts.delay_ms ?? 3_000))
  }
  log(`pay-service: NOT registered with org-service after ${attempts} attempts (${last}); people are refused until a later start succeeds`)
  return false
}
