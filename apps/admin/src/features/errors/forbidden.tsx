import { ErrorPageLayout } from './error-page-layout'

export function ForbiddenError() {
  return (
    <ErrorPageLayout
      code='403'
      title='Access Forbidden'
      description={
        <>
          You don't have necessary permission <br />
          to view this resource.
        </>
      }
    />
  )
}
