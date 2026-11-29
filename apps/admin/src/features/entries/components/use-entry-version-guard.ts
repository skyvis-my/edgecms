import { useEffect, useRef, useState } from 'react'

export function useEntryVersionGuard(args: {
  entryId?: string
  entryVersion?: number
  isDirty: boolean
}) {
  const { entryId, entryVersion, isDirty } = args

  const currentVersionRef = useRef(entryVersion ?? 1)
  const prevEntryIdRef = useRef(entryId)
  const [hasConflict, setHasConflict] = useState(false)

  useEffect(() => {
    if (entryId !== prevEntryIdRef.current) {
      prevEntryIdRef.current = entryId
      currentVersionRef.current = entryVersion ?? 1
      setHasConflict(false)
      return
    }

    if (entryVersion == null) return
    if (entryVersion <= currentVersionRef.current) return

    if (isDirty) {
      setHasConflict(true)
    } else {
      currentVersionRef.current = entryVersion
      setHasConflict(false)
    }
  }, [entryId, entryVersion, isDirty])

  return { currentVersionRef, hasConflict, setHasConflict }
}
