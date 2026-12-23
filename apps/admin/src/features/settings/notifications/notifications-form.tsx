import { zodResolver } from '@hookform/resolvers/zod'
import { Link } from '@tanstack/react-router'
import { useForm } from 'react-hook-form'
import { z } from 'zod'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Switch } from '@/components/ui/switch'
import { useCurrentTenantSlug } from '@/features/tenants/api'

const notificationsFormSchema = z.object({
  type: z.enum(['all', 'mentions', 'none'], {
    error: (iss) => (iss.input === undefined ? 'Please select a notification type.' : undefined),
  }),
  mobile: z.boolean().default(false).optional(),
  communication_emails: z.boolean().default(false).optional(),
  social_emails: z.boolean().default(false).optional(),
  marketing_emails: z.boolean().default(false).optional(),
  security_emails: z.boolean(),
})

type NotificationsFormValues = z.infer<typeof notificationsFormSchema>

type EmailNotificationsField =
  | 'communication_emails'
  | 'marketing_emails'
  | 'social_emails'
  | 'security_emails'

type EmailNotificationsRow = {
  name: EmailNotificationsField
  label: string
  description: string
  locked?: boolean
}

const defaultValues: Partial<NotificationsFormValues> = {
  communication_emails: false,
  marketing_emails: false,
  social_emails: true,
  security_emails: true,
}

const emailNotificationsRows: EmailNotificationsRow[] = [
  {
    name: 'communication_emails',
    label: 'Communication emails',
    description: 'Receive emails about your account activity.',
  },
  {
    name: 'marketing_emails',
    label: 'Marketing emails',
    description: 'Receive emails about new products, features, and more.',
  },
  {
    name: 'social_emails',
    label: 'Social emails',
    description: 'Receive emails for friend requests, follows, and more.',
  },
  {
    name: 'security_emails',
    label: 'Security emails',
    description: 'Receive emails about your account activity and security.',
    locked: true,
  },
]

export function NotificationsForm() {
  const { data: tenantSlug } = useCurrentTenantSlug()
  const settingsPath = tenantSlug ? `/tenants/${tenantSlug}/settings` : '/settings'
  const form = useForm<NotificationsFormValues>({
    resolver: zodResolver(notificationsFormSchema),
    defaultValues,
  })

  return (
    <Form {...form}>
      {/* R38 P1-8: no per-user notification-preferences backend exists, so
          the demo controls are honestly disabled instead of fake-saving. */}
      <form onSubmit={(event) => event.preventDefault()} className='space-y-8'>
        <p className='text-sm text-muted-foreground'>
          Per-user notification preferences are not available yet, so these controls are disabled
          and nothing is saved.
        </p>
        <fieldset disabled className='space-y-8'>
        <FormField
          control={form.control}
          name='type'
          render={({ field }) => (
            <FormItem className='relative space-y-3'>
              <FormLabel>Notify me about...</FormLabel>
              <FormControl>
                <RadioGroup
                  onValueChange={field.onChange}
                  defaultValue={field.value}
                  className='flex flex-col gap-2'
                >
                  <FormItem className='flex items-center'>
                    <FormControl>
                      <RadioGroupItem value='all' />
                    </FormControl>
                    <FormLabel className='font-normal'>All new messages</FormLabel>
                  </FormItem>
                  <FormItem className='flex items-center'>
                    <FormControl>
                      <RadioGroupItem value='mentions' />
                    </FormControl>
                    <FormLabel className='font-normal'>Direct messages and mentions</FormLabel>
                  </FormItem>
                  <FormItem className='flex items-center'>
                    <FormControl>
                      <RadioGroupItem value='none' />
                    </FormControl>
                    <FormLabel className='font-normal'>Nothing</FormLabel>
                  </FormItem>
                </RadioGroup>
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <div className='relative'>
          <h3 className='mb-4 text-lg font-medium'>Email Notifications</h3>
          <div className='space-y-4'>
            {emailNotificationsRows.map((row) => (
              <FormField
                key={row.name}
                control={form.control}
                name={row.name}
                render={({ field }) => (
                  <FormItem className='flex flex-row items-center justify-between rounded-lg border p-4'>
                    <div className='space-y-0.5'>
                      <FormLabel className='text-base'>{row.label}</FormLabel>
                      <FormDescription>{row.description}</FormDescription>
                    </div>
                    <FormControl>
                      <Switch
                        checked={field.value}
                        onCheckedChange={field.onChange}
                        disabled={row.locked || undefined}
                        aria-readonly={row.locked || undefined}
                      />
                    </FormControl>
                  </FormItem>
                )}
              />
            ))}
          </div>
        </div>
        <FormField
          control={form.control}
          name='mobile'
          render={({ field }) => (
            <FormItem className='relative flex flex-row items-start'>
              <FormControl>
                <Checkbox checked={field.value} onCheckedChange={field.onChange} />
              </FormControl>
              <div className='space-y-1 leading-none'>
                <FormLabel>Use different settings for my mobile devices</FormLabel>
                <FormDescription>
                  You can manage your mobile notifications in the{' '}
                  <Link
                    to={settingsPath}
                    className='underline decoration-dashed underline-offset-4 hover:decoration-solid'
                  >
                    mobile settings
                  </Link>{' '}
                  page.
                </FormDescription>
              </div>
            </FormItem>
          )}
        />
        </fieldset>
      </form>
    </Form>
  )
}
