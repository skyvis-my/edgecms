import { Component, type ErrorInfo, type ReactNode } from 'react'
import { logger } from '@/lib/logger'

type AppErrorBoundaryProps = {
  children: ReactNode
}

type AppErrorBoundaryState = {
  error: Error | null
}

/**
 * Top-level error boundary wrapping the provider tree in `main.tsx`.
 *
 * Catches render/lifecycle errors that escape route-level error components
 * (e.g. a provider crash or a failed lazy chunk render) so the app shows a
 * recovery UI instead of a blank page. Lives outside the router, so it uses
 * plain navigation (reload / home link) rather than router hooks.
 */
export class AppErrorBoundary extends Component<AppErrorBoundaryProps, AppErrorBoundaryState> {
  state: AppErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): AppErrorBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    logger.error({ error, componentStack: errorInfo.componentStack }, 'App error boundary caught')
  }

  private handleReload = () => {
    window.location.reload()
  }

  render() {
    if (this.state.error) {
      return (
        <div className='flex h-svh w-full flex-col items-center justify-center gap-4 p-6 text-center'>
          <h1 className='text-2xl font-bold'>Something went wrong</h1>
          <p className='max-w-md text-muted-foreground'>
            The admin dashboard hit an unexpected error. Reload the page to try again.
          </p>
          <div className='flex gap-3'>
            <button
              type='button'
              onClick={this.handleReload}
              className='bg-primary text-primary-foreground hover:bg-primary/90 rounded-md px-4 py-2 text-sm font-medium'
            >
              Reload page
            </button>
            <a
              href='/'
              className='border-input bg-background hover:bg-accent rounded-md border px-4 py-2 text-sm font-medium'
            >
              Back to home
            </a>
          </div>
        </div>
      )
    }

    return this.props.children
  }
}
