import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { cn } from '@/lib/utils'
import type { ServiceRow } from '../dashboard-model'

export interface ServiceMatrixCardProps {
  serviceRows: ServiceRow[]
  degradedServicesCount: number
  healthLoading: boolean
  telemetryAvailable: boolean
  getStatusTone: (status: string) => string
  getStatusBadgeVariant: (status: string) => 'default' | 'secondary' | 'destructive'
  getServiceAction: (status: string) => string
}

export function ServiceMatrixCard({
  serviceRows,
  degradedServicesCount,
  healthLoading,
  telemetryAvailable,
  getStatusTone,
  getStatusBadgeVariant,
  getServiceAction,
}: ServiceMatrixCardProps) {
  return (
    <Card id='dashboard-services' tabIndex={-1} className='min-w-0 scroll-mt-20'>
      <CardHeader className='flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between'>
        <div>
          <CardTitle className='text-base'>Service Matrix</CardTitle>
          <p className='text-sm text-foreground/80'>Live health from the Worker runtime probes.</p>
        </div>
        {!telemetryAvailable ? (
          <Badge variant='secondary'>Telemetry unavailable</Badge>
        ) : (
          <Badge variant={degradedServicesCount === 0 ? 'default' : 'destructive'}>
            {degradedServicesCount === 0 ? 'All clear' : `${degradedServicesCount} flagged`}
          </Badge>
        )}
      </CardHeader>
      <CardContent>
        {healthLoading ? (
          <div className='space-y-3'>
            {Array.from({ length: 6 }).map((_, index) => (
              <Skeleton key={index} className='h-10 w-full' />
            ))}
          </div>
        ) : (
          <div className='@container/matrix rounded-lg border'>
            <Table className='table-fixed [&_td]:whitespace-normal @max-lg/matrix:block @max-lg/matrix:[&_tbody]:block @max-lg/matrix:[&_td]:block'>
              <TableHeader className='@max-lg/matrix:sr-only'>
                <TableRow>
                  <TableHead className='w-[40%]'>Service</TableHead>
                  <TableHead className='w-[18%]'>Status</TableHead>
                  <TableHead className='w-[17%]'>Latency</TableHead>
                  <TableHead>Action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {serviceRows.map((service) => {
                  const Icon = service.icon
                  // A stale/unavailable sample must not render green ok rows
                  // under the unavailable header: demote ok to unknown until
                  // a fresh probe lands.
                  const displayStatus =
                    !telemetryAvailable && service.status === 'ok' ? 'unknown' : service.status
                  return (
                    <TableRow
                      key={service.key}
                      className='@max-lg/matrix:grid @max-lg/matrix:grid-cols-2 @max-lg/matrix:items-center @max-lg/matrix:py-2'
                    >
                      <TableCell className='@max-lg/matrix:col-span-2'>
                        <div className='flex items-start gap-3'>
                          <Icon
                            className={cn('mt-0.5 size-4 shrink-0', getStatusTone(displayStatus))}
                          />
                          <div className='min-w-0'>
                            <div className='flex flex-wrap items-center gap-x-2 gap-y-1 font-medium'>
                              {service.name}
                              <code className='rounded bg-muted px-1.5 py-0.5 text-xs wrap-anywhere'>
                                <span className='sr-only'>Binding </span>
                                {service.binding}
                              </code>
                            </div>
                            <div className='text-sm text-foreground/80'>
                              {service.owner} - {service.detail}
                            </div>
                          </div>
                        </div>
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant={getStatusBadgeVariant(displayStatus)}
                          className={cn(
                            'capitalize',
                            displayStatus === 'ok' &&
                              'bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200'
                          )}
                        >
                          {displayStatus}
                        </Badge>
                      </TableCell>
                      <TableCell className='text-sm tabular-nums'>
                        {telemetryAvailable
                          ? (service.latencyLabel ?? 'Probe only')
                          : 'Probe only'}
                      </TableCell>
                      <TableCell className='@max-lg/matrix:col-span-2 text-sm font-medium text-foreground'>
                        {getServiceAction(displayStatus)}
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
