import axios, { type AxiosError } from 'axios'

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
