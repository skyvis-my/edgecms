type ActionControlProps = {
  actionKey: string
  onRefresh: () => void
  refreshing: boolean
}

export function ActionControl({ actionKey, onRefresh, refreshing }: ActionControlProps) {
  const style = 'inline-flex min-h-11 items-center text-sm font-medium underline underline-offset-4'
  switch (actionKey) {
    case 'telemetry-errors':
    case 'data-unavailable':
    case 'stale-health-sample':
      return (
        <button
          type='button'
          className={style}
          aria-disabled={refreshing}
          onClick={(event) => {
            if (refreshing) return
            // Retry disappears on success. Keep keyboard focus on a stable control.
            if (document.activeElement === event.currentTarget) {
              document.getElementById('dashboard-refresh')?.focus()
            }
            onRefresh()
          }}
        >
          {refreshing ? 'Checking…' : 'Retry checks'}
        </button>
      )
    case 'tenant-risk':
      return (
        <a className={style} href='#dashboard-workspaces'>
          Review workspaces
        </a>
      )
    case 'webhook-failures':
    case 'webhook-pending':
      return (
        <a className={style} href='#dashboard-delivery'>
          Review deliveries
        </a>
      )
    default:
      return (
        <a className={style} href='#dashboard-services'>
          Review service checks
        </a>
      )
  }
}
