import { useNavigate, useRouter } from '@tanstack/react-router'
import { Button } from '@/components/ui/button'

type ErrorPageLayoutProps = {
  code: string
  title: string
  description: React.ReactNode
}

export function ErrorPageLayout({ code, title, description }: ErrorPageLayoutProps) {
  const navigate = useNavigate()
  const { history } = useRouter()
  return (
    <div className='h-svh'>
      <div className='m-auto flex h-full w-full flex-col items-center justify-center gap-2'>
        <h1 className='text-[7rem] leading-tight font-bold'>{code}</h1>
        <span className='font-medium'>{title}</span>
        <p className='text-center text-muted-foreground'>{description}</p>
        <div className='mt-6 flex gap-4'>
          <Button variant='outline' onClick={() => history.go(-1)}>
            Go Back
          </Button>
          <Button onClick={() => navigate({ to: '/' })}>Back to Home</Button>
        </div>
      </div>
    </div>
  )
}
