import { zodResolver } from '@hookform/resolvers/zod'
import { useEffect } from 'react'
import { useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { z } from 'zod'
import { Button } from '@/components/ui/button'
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { authClient, useSession } from '@/lib/auth-client'

const accountFormSchema = z.object({
  name: z
    .string()
    .min(1, 'Please enter your name.')
    .min(2, 'Name must be at least 2 characters.')
    .max(30, 'Name must not be longer than 30 characters.'),
})

type AccountFormValues = z.infer<typeof accountFormSchema>

// R38 P1-8: the name is the only account field with a backend (better-auth
// update-user). The shadcn-demo dob/language controls faked saves against
// hardcoded defaults, so they are gone; the remaining field persists.
export function AccountForm() {
  const { data: session, refetch } = useSession()
  const form = useForm<AccountFormValues>({
    resolver: zodResolver(accountFormSchema),
    defaultValues: { name: '' },
  })

  useEffect(() => {
    const name = session?.user?.name
    // Seed once from the session; never clobber an in-progress edit on refetch.
    if (name && !form.formState.isDirty) form.reset({ name })
  }, [form, session?.user?.name])

  async function onSubmit(data: AccountFormValues) {
    const result = await authClient.updateUser({ name: data.name })
    if (result.error) {
      toast.error('Could not save changes.', {
        description: result.error.message ?? undefined,
      })
      return
    }
    await refetch()
    toast.success('Changes saved.')
  }

  return (
    <Form {...form}>
      <form onSubmit={form.handleSubmit(onSubmit)} className='space-y-8'>
        <FormField
          control={form.control}
          name='name'
          render={({ field }) => (
            <FormItem>
              <FormLabel>Name</FormLabel>
              <FormControl>
                <Input placeholder='Your name' {...field} />
              </FormControl>
              <FormDescription>
                This is the name that will be displayed on your profile and in emails.
              </FormDescription>
              <FormMessage />
            </FormItem>
          )}
        />
        <Button type='submit'>Update account</Button>
      </form>
    </Form>
  )
}
