import { ErrorPageLayout } from './error-page-layout'

export function UnauthorisedError() {
  return (
    <ErrorPageLayout
      code='401'
      title='Unauthorized Access'
      description={
        <>
          Please log in with the appropriate credentials <br /> to access this resource.
        </>
      }
    />
  )
}
