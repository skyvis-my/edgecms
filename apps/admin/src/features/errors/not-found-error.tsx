import { ErrorPageLayout } from './error-page-layout'

export function NotFoundError() {
  return (
    <ErrorPageLayout
      code='404'
      title='Oops! Page Not Found!'
      description={
        <>
          It seems like the page you're looking for <br />
          does not exist or might have been removed.
        </>
      }
    />
  )
}
