import { logger } from './logger'
import { isValidTenantSlug } from './tenant-slug'

const ACTIVE_TENANT_STORAGE_KEY = 'edgecms:active-tenant'
const TENANT_SWITCH_EVENT = 'edgecms:tenant-switch'

function getStorage(): Storage | null {
  try {
    if (typeof localStorage !== 'undefined') {
      return localStorage
    }
  } catch {
    // Access denied or not available
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage
    }
  } catch {
    // Access denied or not available
  }
  return null
}

export function getCurrentTenantSlug(): string | null {
  const storage = getStorage()
  if (!storage) return null
  try {
    return storage.getItem(ACTIVE_TENANT_STORAGE_KEY)
  } catch {
    return null
  }
}

/**
 * Persists the active tenant slug. The slug is interpolated into request paths
 * and headers downstream, so anything outside `TENANT_SLUG_PATTERN` (a decoded
 * route param can carry `/`, `..`, or newlines) is rejected: the stored value is
 * cleared and the switch event broadcasts `null` so every consumer drops the
 * poisoned scope. Returns true only when a valid slug was persisted.
 */
export function setCurrentTenantSlug(slug: string | null): boolean {
  let next: string | null = slug

  if (next !== null && !isValidTenantSlug(next)) {
    // Length only: the rejected value is attacker-controlled and may carry
    // newlines that would forge log lines if echoed.
    logger.warn('invalid_tenant_slug_rejected', { length: String(slug).length })
    next = null
  }

  const storage = getStorage()
  if (storage) {
    try {
      if (next) {
        storage.setItem(ACTIVE_TENANT_STORAGE_KEY, next)
      } else {
        storage.removeItem(ACTIVE_TENANT_STORAGE_KEY)
      }
    } catch {
      // Storage write failed
    }
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(TENANT_SWITCH_EVENT, { detail: { slug: next } }))
  }

  return next !== null
}

export { ACTIVE_TENANT_STORAGE_KEY, TENANT_SWITCH_EVENT }
