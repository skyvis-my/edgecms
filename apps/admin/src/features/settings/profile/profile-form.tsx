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

const profileFormSchema = z.object({
  name: z
    .string('Please enter your name.')
    .min(2, 'Name must be at least 2 characters.')
    .max(30, 'Name must not be longer than 30 characters.'),
})

type ProfileFormValues = z.infer<typeof profileFormSchema>

// R38 P1-8: display name persists via better-auth update-user. The demo
// email/bio/URL controls had no backend and faked saves, so they are gone.
export function ProfileForm() {
  const { data: session, refetch } = useSession()
  const form = useForm<ProfileFormValues>({
    resolver: zodResolver(profileFormSchema),
    defaultValues: { name: '' },
  })

  useEffect(() => {
    const name = session?.user?.name
    // Seed once from the session; never clobber an in-progress edit on refetch.
    if (name && !form.formState.isDirty) form.reset({ name })
  }, [form, session?.user?.name])

  async function onSubmit(data: ProfileFormValues) {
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
                This is your public display name. It can be your real name or a pseudonym.
              </FormDescription>
              <FormMessage />
            </FormItem>
          )}
        />
        <Button type='submit'>Update profile</Button>
      </form>
    </Form>
  )
}
