import {describe, expect, it} from 'vitest';
import {Election, leaderLeaseMs, priority, voteHoldMs, type Ballot, type Voter} from '../../apps/control/src/cluster/election.ts';

const voters = (...weights: number[]): Voter[] => weights.map((weight, i) => ({id: String.fromCharCode(97 + i), weight, joined: i, failures: 0, performance: 0, boot: 0}));

function fixture(roster: Voter[]) {
  let now = 0;
  const nodes = new Map<string, Election>();
  const bypass = new Set<string>();
  const terms = new Map<string, number>();
  const fail = new Set<string>();
  const revoked = new Set<string>();
  const ball = (id: string): Ballot => ({term: () => terms.get(id) ?? 0, advance: term => {
    if (fail.has(id)) throw Error('write failed');
    if (term <= (terms.get(id) ?? 0)) return false;
    terms.set(id, term); return true;
  }});
  const get = (id: string) => nodes.get(id)!;
  const can = (from: string, to: string) => {
    if (bypass.has(`${from}:${to}`)) throw Error('not reachable');
    return get(to);
  };
  const replace = (v: Voter) => nodes.set(v.id, new Election(v, roster, ball(v.id), {
    heartbeat: async p => can(v.id, p.id).heartbeat(), vote: async (p, term) => can(v.id, p.id).vote(v.id, term),
  }, () => now, () => !revoked.has(v.id)));
  roster.forEach(replace);
  return {get, bypass, fail, revoked, replace, add: (ms: number) => { now += ms; },
    tick: () => Promise.all([...nodes.values()].map(n => n.tick())), leaders: () => [...nodes].filter(([, n]) => n.status().state === 'leader').map(([id]) => id)};
}

describe('fixed-roster cluster election', () => {
  it('breaks ties by join order, failures, performance, boot, then stable ID', () => {
    const [a0, b0] = voters(1, 1);
    const a = {...a0, joined: 1, failures: 5};
    const b = {...b0, joined: 1, failures: 5};
    expect(priority(a, b)).toBeLessThan(0);
    expect(priority({...a, boot: 5}, b)).toBeLessThan(0);
    expect(priority({...a, performance: 1}, {...b, boot: 5})).toBeLessThan(0);
    expect(priority({...a, failures: 0}, {...b, performance: 5})).toBeLessThan(0);
    expect(priority({...a, joined: 0}, {...b, failures: 0})).toBeLessThan(0);
  });

  it('requires both two-node voters through a partition and monotonically re-elects on healing', async () => {
    const f = fixture(voters(1, 1));
    await f.tick();
    expect(f.leaders()).toEqual([]);
    f.add(voteHoldMs);
    await f.tick();
    expect(f.leaders()).toEqual(['a']);
    const previous = f.get('a').status().token!;
    f.add(1000);
    await f.tick();
    expect(f.get('a').status().token).toBeGreaterThan(previous);
    f.bypass.add('a:b'); f.bypass.add('b:a');
    f.add(leaderLeaseMs - 1); await f.tick();
    expect(f.leaders()).toEqual(['a']);
    f.add(1); await f.tick();
    expect(f.leaders()).toEqual([]);
    f.bypass.clear(); await f.tick();
    expect(f.leaders()).toEqual(['a']);
    expect(f.get('a').status().token).toBeGreaterThan(previous);
  });

  it('weights fixed voters and refuses takeover while an intersecting vote is held after asymmetric partition', async () => {
    const f = fixture(voters(2, 1, 1));
    f.add(voteHoldMs); await f.tick();
    expect(f.leaders()).toEqual(['a']);
    const old = f.get('a').status().token!;
    f.bypass.add('a:b'); f.bypass.add('a:c'); f.bypass.add('b:a');
    // c can still reach a. b+c cannot renew (half the total weight).
    f.add(leaderLeaseMs); await f.tick();
    expect(f.leaders()).toEqual([]);
    f.bypass.delete('b:a'); f.bypass.add('b:c');
    f.add(voteHoldMs); await f.tick();
    expect(f.leaders()).toEqual([]);
    f.bypass.clear(); await f.tick();
    expect(f.get('a').status().token).toBeGreaterThan(old);
  });

  it('allows majority-side failover only after the vote hold, then fences the earlier term', async () => {
    const f = fixture(voters(1, 1, 1));
    f.add(voteHoldMs); await f.tick();
    const old = f.get('a').status().token!;
    for (const link of ['a:b', 'a:c', 'b:a', 'c:a']) f.bypass.add(link);
    f.add(leaderLeaseMs); await f.tick();
    expect(f.leaders()).toEqual([]);
    f.add(voteHoldMs - leaderLeaseMs); await f.tick();
    expect(f.leaders()).toEqual(['b']);
    expect(f.get('b').status().token).toBeGreaterThan(old);
    f.bypass.clear(); await f.tick();
    expect(f.leaders()).toEqual(['b']);
  });

  it('waits after restart, rejects replayed durable terms, and stops on storage or clock failure', async () => {
    const roster = voters(1, 1), f = fixture(roster);
    f.add(voteHoldMs); await f.tick();
    const token = f.get('a').status().token!;
    f.replace(roster[1]);
    expect(f.get('b').vote('b', token + 1)).toBe(false);
    f.add(voteHoldMs); expect(f.get('b').vote('a', token)).toBe(false);
    f.fail.add('b'); await f.tick();
    expect(f.get('b').status().state).toBe('halted');
    expect(f.leaders()).toEqual([]);
    f.add(-1);
    expect(f.get('a').status().state).toBe('halted');
  });

  it('discards grants received after the shorter candidate deadline', async () => {
    const [a, b] = voters(1, 1);
    let time = 0, term = 0;
    const node = new Election(a, [a, b], {term: () => term, advance: next => { term = next; return true; }}, {
      heartbeat: async () => ({ready: true, term: 0}), vote: async () => { time += leaderLeaseMs; return true; },
    }, () => time);
    time += voteHoldMs;
    await node.tick();
    expect(node.status().token).toBeNull();
  });
});
