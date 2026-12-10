import { describe, expect, it } from 'vitest';
import { requireGroup, assertProfile } from './scope';

/**
 * Isolation is the second-ranked guarantee in the plan. These are the failures
 * it exists to prevent, tested directly.
 */
describe('scope enforcement', () => {
  it('lets a denylist-free key reach every group', () => {
    expect(() =>
      requireGroup({ tenantId: 't1', profileIds: null, groups: [] }, 'messages')
    ).not.toThrow();
  });

  it('refuses a group the key has disabled', () => {
    expect(() =>
      requireGroup({ tenantId: 't1', profileIds: null, groups: ['messages'] }, 'publishing')
    ).toThrow(/publishing/);
  });

  it('lets a tenant-wide key reach any profile', () => {
    expect(() =>
      assertProfile({ tenantId: 't1', profileIds: null, groups: [] }, 'p_anything')
    ).not.toThrow();
  });

  it('refuses a profile outside the key allow-list', () => {
    // A scoped key must not be able to name a neighbour's profile.
    expect(() =>
      assertProfile({ tenantId: 't1', profileIds: ['p_mine'], groups: [] }, 'p_theirs')
    ).toThrow();
  });

  it('allows a profile inside the allow-list', () => {
    expect(() =>
      assertProfile({ tenantId: 't1', profileIds: ['p_mine'], groups: [] }, 'p_mine')
    ).not.toThrow();
  });
});
