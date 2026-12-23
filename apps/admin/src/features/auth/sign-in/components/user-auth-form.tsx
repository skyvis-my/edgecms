import { zodResolver } from '@hookform/resolvers/zod'
import { Link, useNavigate } from '@tanstack/react-router'
import { Loader2, LogIn } from 'lucide-react'
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { z } from 'zod'
import { PasswordInput } from '@/components/password-input'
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
import { resolveApiBasePath } from '@/lib/api-base-path'
import { safeRedirectPath } from '@/lib/safe-redirect-path'
import { refreshSessionAfterLogin, signIn } from '@/lib/auth-client'
import { cn } from '@/lib/utils'

const formSchema = z.object({
  email: z.email({
    error: (iss) => (iss.input === '' ? 'Please enter your email' : undefined),
  }),
  password: z
    .string()
    .min(1, 'Please enter your password')
    .min(8, 'Password must be at least 8 characters long'),
})

interface UserAuthFormProps extends React.HTMLAttributes<HTMLFormElement> {
  redirectTo?: string
}

export function UserAuthForm({ className, redirectTo, ...props }: UserAuthFormProps) {
  const [isLoading, setIsLoading] = useState(false)
  const [isEntraLoading, setIsEntraLoading] = useState(false)
  const [isGoogleLoading, setIsGoogleLoading] = useState(false)
  const navigate = useNavigate()
  // Only render OAuth buttons the server actually configured (GET
  // /api/auth/providers mirrors the credential-presence wiring); on lookup
  // failure stay hidden rather than offer broken buttons. MAIN parity.
  const { data: socialProviders } = useQuery({
    queryKey: ['auth', 'social-providers'],
    queryFn: async ({ signal }) => {
      const response = await fetch(`${resolveApiBasePath()}/auth/providers`, {
        credentials: 'include',
        signal,
      })
      if (!response.ok) return [] as string[]
      const body = (await response.json()) as { providers?: unknown }
      return Array.isArray(body.providers)
        ? body.providers.filter((p): p is string => typeof p === 'string')
        : []
    },
    staleTime: 5 * 60 * 1000,
    retry: false,
  })
  const showMicrosoft = socialProviders?.includes('microsoft') ?? false
  const showGoogle = socialProviders?.includes('google') ?? false

  const form = useForm<z.infer<typeof formSchema>>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      email: '',
      password: '',
    },
  })

  async function onSubmit(data: z.infer<typeof formSchema>) {
    setIsLoading(true)

    const { data: result, error } = await signIn.email({
      email: data.email,
      password: data.password,
    })

    setIsLoading(false)

    if (error) {
      toast.error(
        error.code === 'EMAIL_NOT_VERIFIED'
          ? 'Verify your email first. We sent you a new link.'
          : (error.message ?? 'Sign in failed. Please check your credentials.')
      )
      return
    }

    if (result && 'twoFactorRedirect' in result && result.twoFactorRedirect) {
      navigate({ to: '/otp', search: { redirect: redirectTo }, replace: true })
      return
    }

    await refreshSessionAfterLogin()
    toast.success('Welcome back!')
    const targetPath = safeRedirectPath(redirectTo)
    navigate({ to: targetPath, replace: true })
  }

  async function onSignInWithEntra() {
    const socialSignIn = (signIn as unknown as {
      social?: (input: { provider: string; callbackURL?: string }) => Promise<{ error?: { message?: string } }>
    }).social

    if (!socialSignIn) {
      toast.error('Entra ID sign-in is not configured')
      return
    }

    setIsEntraLoading(true)
    const result = await socialSignIn({
      provider: 'microsoft',
      callbackURL: safeRedirectPath(redirectTo),
    })
    setIsEntraLoading(false)

    if (result?.error) {
      toast.error(result.error.message ?? 'Entra ID sign in failed')
    }
  }

  async function onSignInWithGoogle() {
    const socialSignIn = (signIn as unknown as {
      social?: (input: { provider: string; callbackURL?: string }) => Promise<{ error?: { message?: string } }>
    }).social

    if (!socialSignIn) {
      toast.error('Google sign-in is not configured')
      return
    }

    setIsGoogleLoading(true)
    const result = await socialSignIn({
      provider: 'google',
      callbackURL: safeRedirectPath(redirectTo),
    })
    setIsGoogleLoading(false)

    if (result?.error) {
      toast.error(result.error.message ?? 'Google sign in failed')
    }
  }

  return (
    <Form {...form}>
      <form
        onSubmit={form.handleSubmit(onSubmit)}
        className={cn('grid gap-3', className)}
        {...props}
      >
        <FormField
          control={form.control}
          name='email'
          render={({ field }) => (
            <FormItem>
              <FormLabel>Email</FormLabel>
              <FormControl>
                <Input placeholder='name@example.com' {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name='password'
          render={({ field }) => (
            <FormItem className='relative'>
              <FormLabel>Password</FormLabel>
              <FormControl>
                <PasswordInput placeholder='********' {...field} />
              </FormControl>
              <FormMessage />
              <Link
                to='/forgot-password'
                className='absolute end-0 -top-0.5 text-sm font-medium text-muted-foreground hover:opacity-75'
              >
                Forgot password?
              </Link>
            </FormItem>
          )}
        />
        <Button className='mt-2' disabled={isLoading}>
          {isLoading ? <Loader2 className='animate-spin' /> : <LogIn />}
          Sign in
        </Button>
        {showMicrosoft && (
          <Button
            type='button'
            variant='outline'
            disabled={isEntraLoading}
            onClick={onSignInWithEntra}
          >
            {isEntraLoading ? <Loader2 className='animate-spin' /> : <LogIn />}
            Sign in with Microsoft
          </Button>
        )}
        {showGoogle && (
          <Button
            type='button'
            variant='outline'
            disabled={isGoogleLoading}
            onClick={onSignInWithGoogle}
          >
            {isGoogleLoading ? <Loader2 className='animate-spin' /> : <LogIn />}
            Sign in with Google
          </Button>
        )}
      </form>
    </Form>
  )
}
