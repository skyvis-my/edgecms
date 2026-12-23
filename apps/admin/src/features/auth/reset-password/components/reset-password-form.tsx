import { zodResolver } from '@hookform/resolvers/zod'
import { Link, useNavigate } from '@tanstack/react-router'
import { ArrowRight, Loader2 } from 'lucide-react'
import { useState } from 'react'
import { useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { z } from 'zod'
import { Button } from '@/components/ui/button'
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { authClient } from '@/lib/auth-client'
import { cn } from '@/lib/utils'

const formSchema = z
  .object({
    newPassword: z.string().min(8, 'Password must be at least 8 characters.').max(128),
    confirmPassword: z.string(),
  })
  .refine((data) => data.newPassword === data.confirmPassword, {
    path: ['confirmPassword'],
    message: 'Passwords do not match.',
  })

type ResetPasswordFormProps = React.HTMLAttributes<HTMLFormElement> & {
  token?: string
}

export function ResetPasswordForm({ token, className, ...props }: ResetPasswordFormProps) {
  const navigate = useNavigate()
  const [isLoading, setIsLoading] = useState(false)

  const form = useForm<z.infer<typeof formSchema>>({
    resolver: zodResolver(formSchema),
    defaultValues: { newPassword: '', confirmPassword: '' },
  })

  async function onSubmit(data: z.infer<typeof formSchema>) {
    if (!token) {
      toast.error('This reset link is missing its token. Request a new one.')
      return
    }
    setIsLoading(true)

    type ResetPasswordInput = { newPassword: string; token: string }
    type ResetPasswordResult = { error?: { message?: string } | null } | undefined
    const resetPassword = (
      authClient as unknown as {
        resetPassword?: (input: ResetPasswordInput) => Promise<ResetPasswordResult>
      }
    ).resetPassword

    if (!resetPassword) {
      setIsLoading(false)
      toast.error('Password reset is not configured. Contact your administrator.')
      return
    }

    const result = await resetPassword({ newPassword: data.newPassword, token })
    setIsLoading(false)

    if (result?.error) {
      toast.error(result.error.message ?? 'Password reset failed.')
      return
    }

    form.reset()
    toast.success('Password updated. Sign in with your new password.')
    navigate({ to: '/sign-in' })
  }

  if (!token) {
    return (
      <div className='space-y-4'>
        <p className='text-sm text-muted-foreground'>
          This reset link is missing its token or has expired. Request a new password reset link to
          continue.
        </p>
        <Button asChild className='w-full'>
          <Link to='/forgot-password'>Request a new reset link</Link>
        </Button>
      </div>
    )
  }

  return (
    <Form {...form}>
      <form
        onSubmit={form.handleSubmit(onSubmit)}
        className={cn('grid gap-2', className)}
        {...props}
      >
        <FormField
          control={form.control}
          name='newPassword'
          render={({ field }) => (
            <FormItem>
              <FormLabel>New Password</FormLabel>
              <FormControl>
                <Input type='password' autoComplete='new-password' placeholder='New password' {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name='confirmPassword'
          render={({ field }) => (
            <FormItem>
              <FormLabel>Confirm New Password</FormLabel>
              <FormControl>
                <Input
                  type='password'
                  autoComplete='new-password'
                  placeholder='Confirm new password'
                  {...field}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <Button className='mt-2' disabled={isLoading}>
          Reset Password
          {isLoading ? <Loader2 className='animate-spin' /> : <ArrowRight />}
        </Button>
      </form>
    </Form>
  )
}
