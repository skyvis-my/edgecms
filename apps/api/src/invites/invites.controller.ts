import { env } from 'cloudflare:workers'
import { Elysia, t } from 'elysia'
import { resolveAuthPolicies } from '@/auth/auth-policies'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { superAdminRoute } from '@/tenants/tenants.controller'
import type { Env } from '@/env'
import { getRequestUrl } from '@/shared/utils/request-url'
import { toServiceResponse } from '@/shared/utils/service-response'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { MAX_INVITE_TTL_HOURS, inviteSignUpPath, invitesService } from './invites.service'

export const invitesController = new Elysia({ prefix: '/api/admin/invites' })
  .use(betterAuthPlugin)
  .use(withTenantBindings)

  .get('/', superAdminRoute, async ({ db, set }) => {
    return toServiceResponse(set, await invitesService.list(db))
  })

  .post(
    '/',
    {
      ...superAdminRoute,
      body: t.Object({
        email: t.String({ format: 'email', maxLength: 320 }),
        tenantSlug: t.Optional(t.String({ minLength: 1 })),
        tenantRole: t.Optional(
          t.Union([t.Literal('owner'), t.Literal('admin'), t.Literal('member')])
        ),
        expiresInHours: t.Optional(t.Number({ minimum: 1, maximum: MAX_INVITE_TTL_HOURS })),
      }, { additionalProperties: false } ),
    },
    async ({ db, body, set, user, request }) => {
      const result = await invitesService.create(db, { ...body, createdBy: user.id })
      if (!result.success) return toServiceResponse(set, result)

      const workerEnv = env as unknown as Env
      const emailed = await invitesService.sendInviteEmail({
        sender: resolveAuthPolicies(workerEnv).emailSender,
        invite: result.data.invite,
        token: result.data.token,
        origin: workerEnv.BASE_URL?.replace(/\/$/, '') || getRequestUrl(request).origin,
      })

      set.status = 201
      return {
        success: true as const,
        data: { ...result.data, signUpPath: inviteSignUpPath(result.data.token), emailed },
      }
    }
  )

  .delete(
    '/:inviteId',
    {
      ...superAdminRoute,
      params: t.Object({ inviteId: t.String({ minLength: 1 }) }),
    },
    async ({ db, params, set }) => {
      return toServiceResponse(set, await invitesService.revoke(db, params.inviteId))
    }
  )
