import { zodResolver } from '@hookform/resolvers/zod'
import { MailPlus, Send } from 'lucide-react'
import { useState } from 'react'
import { useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { z } from 'zod'
import { SelectDropdown } from '@/components/select-dropdown'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { useCreateSignupInvite, type TenantUserRole } from '@/features/tenants/api'
import { roles, type UserRoleOption } from '../data/data'

const formSchema = z.object({
  email: z.email({
    error: (iss) => (iss.input === '' ? 'Please enter an email to invite.' : undefined),
  }),
  role: z.string().min(1, 'Role is required.'),
  desc: z.string().optional(),
})

type UserInviteForm = z.infer<typeof formSchema>

type UserInviteDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  roleOptions?: readonly UserRoleOption[]
  tenantSlug?: string
}

export function UsersInviteDialog({
  open,
  onOpenChange,
  roleOptions = roles,
  tenantSlug,
}: UserInviteDialogProps) {
  const createInvite = useCreateSignupInvite()
  // R35 P2-9: single-use path shown when clipboard copy fails.
  const [createdPath, setCreatedPath] = useState<string | null>(null)
  const form = useForm<UserInviteForm>({
    resolver: zodResolver(formSchema),
    defaultValues: { email: '', role: '', desc: '' },
  })

  const onSubmit = async (values: UserInviteForm) => {
    if (!tenantSlug) {
      toast.error('Invites are only available in tenant context')
      return
    }

    try {
      const result = await createInvite.mutateAsync({
        email: values.email,
        tenantSlug,
        tenantRole: values.role as TenantUserRole,
      })
      // R35 P2-9: track clipboard success honestly — on failure keep the
      // dialog open and show the single-use path instead of discarding it
      // behind a false "copied" toast.
      let copyFailed = false
      if (!result.emailed) {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          try {
            await navigator.clipboard.writeText(result.signUpPath)
          } catch {
            copyFailed = true
          }
        } else {
          copyFailed = true
        }
      }
      if (!result.emailed && copyFailed) {
        setCreatedPath(result.signUpPath)
        toast.success(
          `Invite created for ${values.email} — copy the sign-up path before closing`
        )
        return
      }
      toast.success(
        result.emailed
          ? `Invite emailed to ${values.email}`
          : `Invite created for ${values.email} — sign-up path copied`
      )
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : 'Failed to invite user')
      return
    }
    form.reset()
    onOpenChange(false)
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(state) => {
        form.reset()
        onOpenChange(state)
      }}
    >
      <DialogContent className='sm:max-w-md'>
        <DialogHeader className='text-start'>
          <DialogTitle className='flex items-center gap-2'>
            <MailPlus /> Invite User
          </DialogTitle>
          <DialogDescription>
            Invite new user to join your team by sending them an email invitation. Assign a role to
            define their access level.
          </DialogDescription>
        </DialogHeader>
        <Form {...form}>
          <form
            id='user-invite-form'
            onSubmit={form.handleSubmit((values) => void onSubmit(values))}
            className='space-y-4'
          >
            <FormField
              control={form.control}
              name='email'
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Email</FormLabel>
                  <FormControl>
                    <Input type='email' placeholder='eg: john.doe@gmail.com' {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name='role'
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Role</FormLabel>
                  <SelectDropdown
                    defaultValue={field.value}
                    onValueChange={field.onChange}
                    placeholder='Select a role'
                    items={roleOptions.map(({ label, value }) => ({
                      label,
                      value,
                    }))}
                  />
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name='desc'
              render={({ field }) => (
                <FormItem className=''>
                  <FormLabel>Description (optional)</FormLabel>
                  <FormControl>
                    <Textarea
                      className='resize-none'
                      placeholder='Add a personal note to your invitation (optional)'
                      {...field}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          </form>
        </Form>
        {createdPath ? (
          <div className='space-y-2 rounded-md border p-3 text-sm'>
            <p className='font-medium'>Sign-up path (single use — copy it now):</p>
            <code className='block break-all'>{createdPath}</code>
            <Button
              type='button'
              variant='outline'
              onClick={() => {
                if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
                  void navigator.clipboard.writeText(createdPath).catch(() => undefined)
                }
              }}
            >
              Copy path
            </Button>
          </div>
        ) : null}
        <DialogFooter className='gap-y-2'>
          <DialogClose asChild>
            <Button variant='outline'>Cancel</Button>
          </DialogClose>
          <Button type='submit' form='user-invite-form' disabled={createInvite.isPending}>
            Invite <Send />
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
