import { useEffect, useRef, useState } from 'react'

export function useEntryVersionGuard(args: {
  entryId?: string
  entryVersion?: number
  isDirty: boolean
  /** R9 P1-20: invoked when clean-branch adoption ratchets the ref so the
   * form can reset to the fresh server values (no silent lost update). */
  onAdopt?: () => void
}) {
  const { entryId, entryVersion, isDirty, onAdopt } = args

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
      onAdopt?.()
      setHasConflict(false)
    }
  }, [entryId, entryVersion, isDirty])

  return { currentVersionRef, hasConflict, setHasConflict }
}
