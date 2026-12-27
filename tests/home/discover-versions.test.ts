import { describe, expect, test } from 'bun:test';
import { groupVersions, otherShared, sharedWhen, sharingWords, sortFamilies, type HeardApp } from '../../extension/home/discover-versions.js';

const app = (id: string, peopleSharing?: number | null, parent?: string): HeardApp => ({
  dwapp_id: id, name: id, peopleSharing, publisher: `did:${id}`,
  basedOn: parent ? { dwappId: parent, publisher: `did:${parent}`, versionId: null } : null,
});

describe('Discover versions', () => {
  test('keeps the original and uses the largest count across the chain', () => {
    const root = app('root', 4);
    const child = app('child', 7, 'root');
    const next = app('next', 10, 'child');
    const tie = app('first', 10, 'root');
    const heard = [next, root, child, tie];
    expect(groupVersions(heard)).toEqual([{
      lead: root, others: [tie, next, child], bestSharing: 10, busiest: { app: tie, count: 10 },
    }]);
    expect(heard).toEqual([next, root, child, tie]);
  });

  test('chooses the busiest version when the original is missing, and never joins on an unseen original', () => {
    const a = app('a', null, 'missing');
    const b = app('b', 0, 'missing');
    const c = app('c', 3, 'a');
    expect(groupVersions([a, b, c])).toEqual([
      { lead: b, others: [], bestSharing: 0, busiest: null },
      { lead: c, others: [a], bestSharing: 3, busiest: null },
    ]);
  });

  test('joins a version only to the app that the named publisher signed', () => {
    const original = app('root', 1);
    const claim = { ...app('fake', 9), basedOn: { dwappId: 'root', publisher: 'did:someone-else', versionId: null } };
    expect(groupVersions([original, claim]).map(f => f.lead.name)).toEqual(['root', 'fake']);
  });

  test('keeps missing counts distinct from zero and never guesses a comparison', () => {
    const legacy = { dwapp_id: 'old' };
    expect(groupVersions([legacy])[0]?.bestSharing).toBeNull();
    expect(groupVersions([legacy, app('v', 1, 'old')])[0]?.busiest).toBeNull();
    expect(groupVersions([app('a', 0), app('b', 0, 'a')])[0]?.busiest).toBeNull();
    expect(groupVersions([])).toEqual([]);
  });

  test('stops on a loop, including a link to the same app', () => {
    const cycle = [app('c', 2, 'b'), app('a', 1, 'b'), app('b', 4, 'a'), app('d', 0, 'd')];
    expect(groupVersions(cycle).map(f => [f.lead.name, ...f.others.map(a => a.name)])).toEqual([['b', 'c', 'a'], ['d']]);
  });

  test('follows eight links at most', () => {
    const chain = Array.from({ length: 10 }, (_, i) => app(String(i), i, i ? String(i - 1) : undefined));
    const groups = groupVersions(chain);
    expect(groups[0]?.others).toHaveLength(8);
    expect(groups[0]?.bestSharing).toBe(8);
    expect(groups[1]?.lead).toBe(chain[9]!);
  });

  test('orders families by their best count and keeps the explore order of tied leads', () => {
    const families = groupVersions([app('child', 7, 'a'), app('c', 7), app('a', 1), app('b', 6), app('unknown')]);
    expect(sortFamilies(families).map(f => f.lead.name)).toEqual(['c', 'a', 'b', 'unknown']);
    expect(sortFamilies(families, 'sharing', false).map(f => f.lead.name)).toEqual(['b', 'c', 'a', 'unknown']);
  });

  test('sorts by lead name, size and date, with missing values last', () => {
    const families = groupVersions([app('c'), { ...app('b'), size: 1, sharedAt: 20 }, { ...app('a'), size: 2, sharedAt: 10 }]);
    expect(sortFamilies(families, 'name', false).map(f => f.lead.name)).toEqual(['a', 'b', 'c']);
    expect(sortFamilies(families, 'size', false).map(f => f.lead.name)).toEqual(['b', 'a', 'c']);
    expect(sortFamilies(families, 'updated', true).map(f => f.lead.name)).toEqual(['b', 'a', 'c']);
    expect(sortFamilies(families, 'updated', false).map(f => f.lead.name)).toEqual(['a', 'b', 'c']);
  });

  test('sorts by maker: saved names first, then keys, with an unknown maker last', () => {
    const families = groupVersions([app('d'), app('c'), app('b'), app('a')]);
    const labels: Record<string, { name: string | null, key: string } | null> = {
      a: { name: null, key: 'k2' }, b: { name: 'Zed', key: 'k9' }, c: { name: 'Amy', key: 'k5' }, d: null,
    };
    const makerOf = (lead: HeardApp) => labels[lead.name ?? ''] ?? null;
    expect(sortFamilies(families, 'maker', false, makerOf).map(f => f.lead.name)).toEqual(['c', 'b', 'a', 'd']);
    expect(sortFamilies(families, 'maker', true, makerOf).map(f => f.lead.name)).toEqual(['a', 'b', 'c', 'd']);
    // The same name: the key decides.
    const twins = groupVersions([app('y'), app('x')]);
    const twinOf = (lead: HeardApp) => ({ name: 'Amy', key: lead.name === 'x' ? 'k1' : 'k2' });
    expect(sortFamilies(twins, 'maker', false, twinOf).map(f => f.lead.name)).toEqual(['x', 'y']);
    // With no maker reader every maker is unknown, so the order stays.
    expect(sortFamilies(families, 'maker', false).map(f => f.lead.name)).toEqual(['d', 'c', 'b', 'a']);
  });

  test('words a People sharing cell: a number, checking, nobody, could not check and built in (never blank, 0, or Unavailable)', () => {
    expect(sharingWords({ count: 12 })).toBe('12');
    expect(sharingWords({ state: { kind: 'count', count: 12 } })).toBe('12');
    expect(sharingWords({ state: { kind: 'checking' } })).toBe('Checking');
    expect(sharingWords({ state: { kind: 'zero' } })).toBe('Nobody sharing now');
    expect(sharingWords({ count: 0 })).toBe('Nobody sharing now');
    expect(sharingWords({ state: { kind: 'failed' } })).toBe('Could not check');
    expect(sharingWords({ count: null })).toBe('Could not check');
    expect(sharingWords({})).toBe('Could not check');
    expect(sharingWords({ count: 4, builtIn: true })).toBe('Built in');
    expect(sharingWords({ builtIn: true })).toBe('Built in');
    for (const input of [{ count: 12 }, { state: { kind: 'checking' as const } }, { state: { kind: 'zero' as const } }, { state: { kind: 'failed' as const } }, { count: null }, {}]) {
      const text = sharingWords(input);
      expect(text).not.toBe('');
      expect(text).not.toBe('0');
      expect(text).not.toContain('Unavailable');
    }
  });

  test('uses calendar days for relative dates and omits unknown dates', () => {
    const now = new Date(2026, 3, 1, 0, 1).getTime();
    const ago = (days: number) => new Date(2026, 3, 1 - days).getTime();
    expect([0, 1, 3, 21, 90].map(days => sharedWhen(ago(days), now)))
      .toEqual(['Today', 'Yesterday', '3 days ago', '3 weeks ago', '3 months ago']);
    expect(sharedWhen(null, now)).toBeNull();
    expect(sharedWhen(undefined, now)).toBeNull();
    expect(sharedWhen(now + 1, now)).toBeNull();
  });
});

test('another version counts as shared only when it is not this one and people share it', () => {
  const root = app('root', 4);
  const child = app('child', 0, 'root');
  const quiet = app('quiet', undefined, 'root');
  const [family] = groupVersions([root, child, quiet]);
  expect(otherShared(family, child)).toBe(true);
  expect(otherShared(family, root)).toBe(false);
  expect(otherShared(null, root)).toBe(false);
  const [alone] = groupVersions([app('a', 0), app('b', 0, 'a')]);
  expect(otherShared(alone, alone.others[0])).toBe(false);
});
