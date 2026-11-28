
export const EntryStatus = {
  DRAFT: 'draft',
  SCHEDULED: 'scheduled',
  PUBLISHED: 'published',
  ARCHIVED: 'archived',
} as const

export type EntryStatusValue = (typeof EntryStatus)[keyof typeof EntryStatus]

export const VALID_TRANSITIONS: Record<EntryStatusValue, EntryStatusValue[]> = {
  [EntryStatus.DRAFT]: [EntryStatus.SCHEDULED, EntryStatus.PUBLISHED],
  [EntryStatus.SCHEDULED]: [EntryStatus.PUBLISHED, EntryStatus.DRAFT],
  [EntryStatus.PUBLISHED]: [EntryStatus.ARCHIVED, EntryStatus.DRAFT],
  [EntryStatus.ARCHIVED]: [EntryStatus.DRAFT],
}

export type TransitionResult = { valid: true } | { valid: false; error: string }

export function validateTransition(currentStatus: string, targetStatus: string): TransitionResult {
  if (!Object.values(EntryStatus).includes(currentStatus as EntryStatusValue)) {
    return {
      valid: false,
      error: `Invalid current status: '${currentStatus}'`,
    }
  }

  if (!Object.values(EntryStatus).includes(targetStatus as EntryStatusValue)) {
    return {
      valid: false,
      error: `Invalid target status: '${targetStatus}'`,
    }
  }

  if (currentStatus === targetStatus) {
    return {
      valid: false,
      error: `Entry is already in '${targetStatus}' status`,
    }
  }

  const allowedTransitions = VALID_TRANSITIONS[currentStatus as EntryStatusValue]
  if (!allowedTransitions.includes(targetStatus as EntryStatusValue)) {
    return {
      valid: false,
      error: `Cannot transition from '${currentStatus}' to '${targetStatus}'`,
    }
  }

  return { valid: true }
}

export function getAllowedTransitions(currentStatus: string): EntryStatusValue[] {
  if (!Object.values(EntryStatus).includes(currentStatus as EntryStatusValue)) {
    return []
  }
  return VALID_TRANSITIONS[currentStatus as EntryStatusValue]
}
