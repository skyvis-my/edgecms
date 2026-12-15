function documentUrl(value?: string) {
  if (!value) return
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href
  } catch {
    // A malformed operator setting should never prevent sign-in.
  }
}

function documentLink(title: string, url?: string) {
  if (!url) return title
  return (
    <a
      href={url}
      target='_blank'
      rel='noopener noreferrer'
      className='font-medium underline underline-offset-4 hover:text-primary'
    >
      {title}
    </a>
  )
}

export function LegalDocuments({
  termsUrl = import.meta.env.VITE_TERMS_URL,
  privacyUrl = import.meta.env.VITE_PRIVACY_URL,
}: {
  termsUrl?: string
  privacyUrl?: string
}) {
  const terms = documentUrl(termsUrl)
  const privacy = documentUrl(privacyUrl)
  return (
    <>
      {documentLink('Terms of Service', terms)} and {documentLink('Privacy Policy', privacy)}.
      {(!terms || !privacy) && (
        <span className='mt-1 block'>Ask your administrator for a copy before agreeing.</span>
      )}
    </>
  )
}
