import { Outlet, createFileRoute, redirect } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/admin')({
  beforeLoad: ({ context }) => {
    const ctx = context as { user?: { role?: string } }
    if (!ctx.user || ctx.user.role !== 'admin') {
      throw redirect({ to: '/403' })
    }
  },
  component: () => <Outlet />,
})
