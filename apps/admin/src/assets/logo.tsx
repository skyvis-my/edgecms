import type { SVGProps } from 'react'
import { cn } from '@/lib/utils'

export function Logo({ className, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg
      id='edgecms-logo'
      viewBox='0 0 64 64'
      xmlns='http://www.w3.org/2000/svg'
      height='24'
      width='24'
      fill='currentColor'
      className={cn('size-6', className)}
      {...props}
    >
      <title>EdgeCMS</title>
      <polygon points='18,14 52,14 46,23 12,23' />
      <polygon points='18,27.5 39,27.5 33,36.5 12,36.5' />
      <polygon points='18,41 52,41 46,50 12,50' />
    </svg>
  )
}
