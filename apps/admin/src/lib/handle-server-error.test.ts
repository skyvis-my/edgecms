import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { ApiClientError } from './api-error'

const toastError = vi.fn()
vi.mock('sonner', () => ({
  toast: { error: toastError },
}))

const { handleServerError } = await import(`./handle-server-error?_t=${Date.now()}`)

describe('handleServerError', () => {
  beforeEach(() => {
    toastError.mockClear()
  })

  it('shows a generic error message for unknown errors', () => {
    handleServerError('something unexpected')
    expect(toastError).toHaveBeenCalledWith('Something went wrong!')
  })

  it('shows a generic error message for null', () => {
    handleServerError(null)
    expect(toastError).toHaveBeenCalledWith('Something went wrong!')
  })

  it('shows a generic error message for undefined', () => {
    handleServerError(undefined)
    expect(toastError).toHaveBeenCalledWith('Something went wrong!')
  })

  it('shows "Content not found." for plain object with status 204', () => {
    handleServerError({ status: 204 })
    expect(toastError).toHaveBeenCalledWith('Content not found.')
  })

  it('shows "Content not found." for ApiClientError with status 204', () => {
    const error = new ApiClientError({ message: 'No content', status: 204 })
    handleServerError(error)
    expect(toastError).toHaveBeenCalledWith('Content not found.')
  })

  it('uses the ApiClientError message for non-204 status', () => {
    const error = new ApiClientError({ message: 'Validation failed', status: 422 })
    handleServerError(error)
    expect(toastError).toHaveBeenCalledWith('Validation failed')
  })

  it('uses the ApiClientError message for 400 status', () => {
    const error = new ApiClientError({ message: 'Bad request', status: 400 })
    handleServerError(error)
    expect(toastError).toHaveBeenCalledWith('Bad request')
  })

  it('uses the ApiClientError message for 500 status', () => {
    const error = new ApiClientError({ message: 'Internal server error', status: 500 })
    handleServerError(error)
    expect(toastError).toHaveBeenCalledWith('Internal server error')
  })

  it('uses the ApiClientError message for 401 unauthorized', () => {
    const error = new ApiClientError({ message: 'Unauthorized', status: 401 })
    handleServerError(error)
    expect(toastError).toHaveBeenCalledWith('Unauthorized')
  })

  it('uses the ApiClientError message for 403 forbidden', () => {
    const error = new ApiClientError({ message: 'Forbidden', status: 403 })
    handleServerError(error)
    expect(toastError).toHaveBeenCalledWith('Forbidden')
  })

  it('uses the ApiClientError message for 404 not found', () => {
    const error = new ApiClientError({ message: 'Not found', status: 404 })
    handleServerError(error)
    expect(toastError).toHaveBeenCalledWith('Not found')
  })

  it('falls back to generic message for ApiClientError with empty message', () => {
    const error = new ApiClientError({ message: '', status: 500 })
    handleServerError(error)
    expect(toastError).toHaveBeenCalledWith('Something went wrong!')
  })

  it('shows generic message for a plain Error', () => {
    handleServerError(new Error('network failure'))
    expect(toastError).toHaveBeenCalledWith('Something went wrong!')
  })

  it('shows generic message for a number', () => {
    handleServerError(42)
    expect(toastError).toHaveBeenCalledWith('Something went wrong!')
  })

  it('shows "Content not found." for object with string status "204"', () => {
    handleServerError({ status: '204' })
    expect(toastError).toHaveBeenCalledWith('Content not found.')
  })

  it('shows generic message for object with non-204 status', () => {
    handleServerError({ status: 500, message: 'ignored' })
    expect(toastError).toHaveBeenCalledWith('Something went wrong!')
  })

  it('calls toast.error exactly once per invocation', () => {
    handleServerError(new ApiClientError({ message: 'test', status: 400 }))
    expect(toastError).toHaveBeenCalledTimes(1)
  })
})

describe('handleServerError limit errors (HS-06/07)', () => {
  beforeEach(() => {
    toastError.mockClear()
  })

  const limitError = (
    code: string,
    details: Record<string, unknown>,
    message = 'Quota exceeded for media_bytes'
  ) =>
    new ApiClientError({
      status: code === 'RATE_LIMITED' ? 429 : 402,
      code,
      message,
      body: { success: false, error: { code, message, details } },
    })

  const firstToast = () => toastError.mock.calls[0] as [string, Record<string, unknown>]

  it('shows a quota error with an Upgrade action that opens the host link', () => {
    const open = vi.fn()
    const originalOpen = window.open
    window.open = open as unknown as typeof window.open
    handleServerError(
      limitError('QUOTA_EXCEEDED', {
        dimension: 'media_bytes',
        kind: 'quota',
        upgradeUrl: 'https://host.example/upgrade',
      })
    )
    const [title, options] = toastError.mock.calls[0] as [
      string,
      { description: string; action: { label: string; onClick: () => void } },
    ]
    expect(title).toBe('Plan limit reached for media storage')
    expect(options.action.label).toBe('Upgrade')
    options.action.onClick()
    expect(open).toHaveBeenCalledWith('https://host.example/upgrade', '_blank', 'noopener,noreferrer')
    window.open = originalOpen
  })

  it('drops unsafe upgrade links and shows the retry delay for rate limits', () => {
    handleServerError(
      limitError('RATE_LIMITED', {
        dimension: 'public_read',
        kind: 'rate',
        retryAfterSeconds: 12,
        upgradeUrl: 'javascript:alert(1)',
      })
    )
    const [title, options] = toastError.mock.calls[0] as [string, Record<string, unknown>]
    expect(title).toBe('Too many requests (public read)')
    expect(options.description).toBe('Try again in 12s.')
    expect(options.action).toBeUndefined()
  })

  it.each([
    ['commands', 'content changes'],
    ['entries', 'entries'],
    ['media_bytes', 'media storage'],
    ['ai_tokens', 'AI usage'],
    ['tenants', 'workspaces'],
    ['unmapped_dimension', 'unmapped dimension'],
  ])('labels a quota toast for the %s dimension', (dimension, label) => {
    handleServerError(limitError('QUOTA_EXCEEDED', { dimension }))
    expect(toastError).toHaveBeenCalledTimes(1)
    expect(toastError).toHaveBeenCalledWith(`Plan limit reached for ${label}`, {
      description: 'Quota exceeded for media_bytes',
    })
  })

  it('omits the upgrade action and the label when details are empty', () => {
    handleServerError(limitError('QUOTA_EXCEEDED', {}))
    expect(toastError).toHaveBeenCalledTimes(1)
    const [title, options] = firstToast()
    expect(title).toBe('Plan limit reached')
    expect(options.description).toBe('Quota exceeded for media_bytes')
    expect('action' in options).toBe(false)
  })

  it('omits the label from a rate toast when the dimension is missing', () => {
    handleServerError(limitError('RATE_LIMITED', {}, 'Slow down'))
    expect(firstToast()[0]).toBe('Too many requests')
  })

  it('falls back to the error message when a rate limit has no retry delay', () => {
    handleServerError(limitError('RATE_LIMITED', { dimension: 'tenants' }, 'Slow down'))
    expect(firstToast()[1].description).toBe('Slow down')
  })

  it('ignores a non-positive retry delay', () => {
    handleServerError(limitError('RATE_LIMITED', { retryAfterSeconds: 0 }, 'Slow down'))
    expect(firstToast()[1].description).toBe('Slow down')
  })

  it('keeps the error message for quota even when a retry delay is present', () => {
    handleServerError(
      limitError('QUOTA_EXCEEDED', { dimension: 'ai_tokens', retryAfterSeconds: 30 }, 'Out of credits')
    )
    const [title, options] = firstToast()
    expect(title).toBe('Plan limit reached for AI usage')
    expect(options.description).toBe('Out of credits')
  })

  it('lets the limit toast win over the 204 branch', () => {
    handleServerError(
      new ApiClientError({
        status: 204,
        code: 'QUOTA_EXCEEDED',
        message: 'Plan limit hit',
        body: {
          success: false,
          error: { code: 'QUOTA_EXCEEDED', message: 'Plan limit hit', details: {} },
        },
      })
    )
    expect(toastError).toHaveBeenCalledTimes(1)
    expect(firstToast()[0]).toBe('Plan limit reached')
  })

  it('ignores limit-shaped details when the code is not a limit error', () => {
    handleServerError(
      limitError('INTERNAL', { dimension: 'commands', upgradeUrl: 'https://host.example/upgrade' }, 'Boom')
    )
    expect(toastError).toHaveBeenCalledTimes(1)
    expect(toastError).toHaveBeenCalledWith('Boom')
  })
})
