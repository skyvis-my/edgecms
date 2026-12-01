import { Link, useSearch } from '@tanstack/react-router'
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { AuthLayout } from '../auth-layout'
import { UserAuthForm } from './components/user-auth-form'

type SignInProps = {
  /**
   * True when the bootstrap status probe could not complete (offline, 5xx,
   * aborted). The sign-in page stays usable; this only adds an honest notice
   * so a first-run operator is not stranded when the auto-redirect to
   * onboarding was (correctly) suppressed.
   */
  bootstrapUnavailable?: boolean
}

export function SignIn({ bootstrapUnavailable = false }: SignInProps) {
  const { redirect } = useSearch({ from: '/(auth)/sign-in' })

  return (
    <AuthLayout>
      <Card className='gap-4'>
        <CardHeader>
          <CardTitle className='text-lg tracking-tight'>Sign in</CardTitle>
          <CardDescription>
            Enter your email and password below to <br />
            log into your account, or continue with a social provider
          </CardDescription>
        </CardHeader>
        <CardContent className='grid gap-4'>
          {bootstrapUnavailable && (
            <div
              role='status'
              className='rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900'
            >
              <p>
                Could not reach this instance to confirm whether it still needs setup. You can
                still sign in normally.
              </p>
              <div className='mt-2 flex items-center gap-2'>
                <Button type='button' variant='outline' size='sm' onClick={() => window.location.reload()}>
                  Retry
                </Button>
                <Button asChild variant='link' size='sm' className='px-0'>
                  <Link to='/sign-up' search={{ onboarding: true }}>
                    Set up this instance
                  </Link>
                </Button>
              </div>
            </div>
          )}
          <UserAuthForm redirectTo={redirect} />
        </CardContent>
        <CardFooter>
          <p className='px-8 text-center text-sm text-muted-foreground'>
            By clicking sign in, you agree to our{' '}
            <a href='/terms' className='underline underline-offset-4 hover:text-primary'>
              Terms of Service
            </a>{' '}
            and{' '}
            <a href='/privacy' className='underline underline-offset-4 hover:text-primary'>
              Privacy Policy
            </a>
            .
          </p>
        </CardFooter>
      </Card>
    </AuthLayout>
  )
}
