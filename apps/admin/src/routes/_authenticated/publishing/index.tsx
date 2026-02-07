import { createFileRoute } from '@tanstack/react-router'
import { PublishingOverview } from '@/features/scheduling/pages/overview'

export const Route = createFileRoute('/_authenticated/publishing/')({
  component: PublishingOverviewPage,
})

function PublishingOverviewPage() {
  return <PublishingOverview />
}
