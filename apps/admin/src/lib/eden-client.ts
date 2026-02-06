import { treaty } from '@elysiajs/eden'
import type { App } from 'edgecms-api/contract'
import { ApiClientError, toApiClientError } from './api-error'
import { prefixTenantPath } from './tenant-path'

type EdenLikeSuccess<T> = {
  data: T
  error: null
}

type EdenLikeFailure = {
  data: null
  error: unknown
}

type ApiEnvelope<T> =
  | {
      success: true
      data: T
    }
  | {
      success: false
      error: {
        code: string
        message: string
      }
    }

export const eden = treaty<App>('/api')

function getCurrentTenantSlug(): string | null {
  if (typeof localStorage === 'undefined') {
    return null
  }
  return localStorage.getItem('edgecms:active-tenant')
}

export function normalizeEdenResponse<T>(result: EdenLikeSuccess<T> | EdenLikeFailure): T {
  if (result.error === null) {
    if (result.data === null) {
      throw new ApiClientError({ message: 'Eden response is missing data' })
    }
    return result.data
  }

  throw toApiClientError(result.error)
}

function isApiEnvelope(value: unknown): value is ApiEnvelope<unknown> {
  return typeof value === 'object' && value !== null && 'success' in value
}

async function request<T>(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown
): Promise<T> {
  const tenantPath = prefixTenantPath(path, getCurrentTenantSlug())
  const response = await fetch(`/api${tenantPath}`, {
    method,
    credentials: 'include',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })

  let payload: unknown = null
  if (response.status !== 204 && response.status !== 205) {
    const text = await response.text()
    payload = text ? (JSON.parse(text) as unknown) : null
  }

  if (!response.ok) {
    if (isApiEnvelope(payload) && !payload.success) {
      throw new ApiClientError({
        status: response.status,
        code: payload.error.code,
        message: payload.error.message,
        body: payload,
      })
    }

    throw new ApiClientError({
      status: response.status,
      message: response.statusText || 'Request failed',
      body: payload,
    })
  }

  if (isApiEnvelope(payload)) {
    if (payload.success) {
      return payload.data as T
    }

    throw new ApiClientError({
      status: response.status,
      code: payload.error.code,
      message: payload.error.message,
      body: payload,
    })
  }

  return payload as T
}

export const edenGet = <T>(path: string) => request<T>('GET', path)
export const edenPost = <T>(path: string, body?: unknown) => request<T>('POST', path, body)
export const edenPut = <T>(path: string, body?: unknown) => request<T>('PUT', path, body)
export const edenDelete = <T = void>(path: string) => request<T>('DELETE', path)
