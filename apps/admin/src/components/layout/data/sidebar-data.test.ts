import { describe, expect, it } from 'bun:test'
import { getSidebarNavGroups } from './sidebar-data'

describe('getSidebarNavGroups', () => {
  it('returns global-only management groups when no tenant is active', () => {
    const groups = getSidebarNavGroups(null)

    const allTitles = groups.flatMap((group) => group.items.map((item) => item.title))
    expect(allTitles).toContain('Tenants')
    expect(allTitles).not.toContain('Collections')
    expect(allTitles).not.toContain('Publishing')
    expect(allTitles).not.toContain('Users')
    expect(allTitles).not.toContain('Settings')
  })

  it('returns tenant CMS groups when tenant is active', () => {
    const groups = getSidebarNavGroups('acme')

    const allTitles = groups.flatMap((group) => group.items.map((item) => item.title))
    expect(allTitles).toContain('Collections')
    expect(allTitles).toContain('Publishing')
    expect(allTitles).toContain('Users')
    expect(allTitles).toContain('Tenants')
    expect(allTitles).toContain('Settings')
  })
})
