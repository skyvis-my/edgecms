import '../../test-utils/setup'
import { describe, expect, it, vi } from 'bun:test'
import { fireEvent, render, screen } from '@testing-library/react'
import { QueryErrorState } from './query-error-state'

describe('QueryErrorState', () => {
  it('announces failure with role=alert and retries on click', () => {
    const onRetry = vi.fn()
    render(<QueryErrorState onRetry={onRetry} />)
    expect(screen.getByRole('alert')).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: /retry/i }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('omits the retry button when no handler is provided', () => {
    render(<QueryErrorState />)
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull()
  })
})
