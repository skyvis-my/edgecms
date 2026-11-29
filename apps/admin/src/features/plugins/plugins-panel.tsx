import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Switch } from '@/components/ui/switch'
import { usePlugins, useTogglePlugin } from './api'

type PluginState = 'loaded' | 'disabled' | 'blocked'

function statusBadgeVariant(status: PluginState) {
  if (status === 'loaded') return 'default'
  if (status === 'disabled') return 'secondary'
  return 'destructive'
}

function statusBadgeLabel(status: PluginState) {
  if (status === 'loaded') return 'Loaded'
  if (status === 'disabled') return 'Disabled'
  return 'Blocked'
}

function joinList(items: string[]) {
  return items.length > 0 ? items.join(', ') : 'none'
}

function formatAdminMenuItems(items: { label: string; path: string }[]) {
  return items.map((item) => `${item.label} (${item.path})`).join(', ')
}

export function PluginsPanel() {
  const { data: plugins = [], isLoading } = usePlugins()
  const togglePlugin = useTogglePlugin()

  return (
    <div className='space-y-4'>
      <div>
        <h4 className='text-sm font-semibold uppercase tracking-wide text-muted-foreground'>
          Plugins
        </h4>
        <p className='text-sm text-muted-foreground'>
          Runtime plugin manifests loaded from worker configuration.
        </p>
      </div>

      {isLoading ? (
        <p className='text-sm text-muted-foreground'>Loading plugins...</p>
      ) : plugins.length === 0 ? (
        <p className='text-sm text-muted-foreground'>No plugins configured.</p>
      ) : (
        <div className='grid gap-3'>
          {plugins.map((plugin) => (
            <Card key={plugin.name}>
              <CardHeader className='pb-2'>
                <CardTitle className='flex items-center justify-between text-base'>
                  <span className='text-sm'>
                    {plugin.metadata?.displayName ?? plugin.name}
                  </span>
                  <div className='flex items-center gap-2'>
                    <Switch
                      checked={plugin.enabled}
                      onCheckedChange={(checked) =>
                        togglePlugin.mutate({
                          pluginName: plugin.name,
                          enabled: checked,
                        })
                      }
                      disabled={plugin.status === 'blocked' || togglePlugin.isPending}
                      aria-label={`Toggle ${plugin.name}`}
                    />
                    <Badge variant={statusBadgeVariant(plugin.status)}>
                      {statusBadgeLabel(plugin.status)}
                    </Badge>
                  </div>
                </CardTitle>
              </CardHeader>
              <CardContent className='pt-0'>
                {plugin.metadata ? (
                  <div className='mb-3 space-y-1 text-xs text-muted-foreground'>
                    <p>{plugin.metadata.description}</p>
                    <p>
                      Version {plugin.metadata.version}
                      {plugin.metadata.category ? ` • ${plugin.metadata.category}` : ''}
                    </p>
                  </div>
                ) : null}
                <p className='text-xs text-muted-foreground'>
                  Hooks: {joinList(plugin.hooks)}
                </p>
                <p className='mt-1 text-xs text-muted-foreground'>
                  AI tools: {joinList(plugin.aiTools)}
                </p>
                <p className='mt-1 text-xs text-muted-foreground'>
                  Routes: {joinList(plugin.routes)}
                </p>
                {plugin.adminMenu.length > 0 ? (
                  <p className='mt-1 text-xs text-muted-foreground'>
                    Admin menu: {formatAdminMenuItems(plugin.adminMenu)}
                  </p>
                ) : null}
                {plugin.reason ? (
                  <p className='mt-1 text-xs text-muted-foreground'>{plugin.reason}</p>
                ) : null}
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </div>
  )
}
