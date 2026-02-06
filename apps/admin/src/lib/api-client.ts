import axios, { type AxiosError, type InternalAxiosRequestConfig } from 'axios'
import { getCurrentTenantSlug } from '@/features/tenants/api'
import { prefixTenantPath } from './tenant-path'

/**
 * API response envelope structure from the server
 */
type ApiResponse<T> =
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

/**
 * Axios instance configured for EdgeCMS API calls
 * - Base URL: /api (same-origin)
 * - Auth: Automatic via same-origin cookies (better-auth session)
 * - Tenant routing: Automatically prefixes admin routes with tenant context
 * - Response unwrapping: Automatically extracts data from success envelope
 */
export const apiClient = axios.create({
  baseURL: '/api',
  headers: {
    'Content-Type': 'application/json',
  },
  withCredentials: true,
})

/**
 * Request interceptor to handle tenant-scoped routing
 * - If an active tenant is set, prefix /admin/* routes with /tenants/:tenantSlug/
 * - Global admin routes (/admin/tenants/*) and auth routes are not affected
 */
apiClient.interceptors.request.use((config: InternalAxiosRequestConfig) => {
  const url = config.url || ''
  config.url = prefixTenantPath(url, getCurrentTenantSlug())
  return config
})

/**
 * Response interceptor to unwrap the API envelope
 * - On success response: return the `data` field
 * - On error response: throw a structured error with the error envelope
 */
apiClient.interceptors.response.use(
  (response) => {
    const envelope = response.data as ApiResponse<unknown>
    if (envelope.success) {
      // Return the response with data unwrapped
      return { ...response, data: envelope.data }
    }
    // If success is false but we got a 2xx status, treat as error
    throw new Error(envelope.error.message)
  },
  (error: AxiosError<ApiResponse<never>>) => {
    // If the server returned an error envelope in the response body, extract it
    if (error.response?.data && !error.response.data.success) {
      const apiError = new Error(error.response.data.error.message)
      ;(apiError as AxiosError).response = error.response
      throw apiError
    }
    // Otherwise, re-throw the original error
    throw error
  }
)
