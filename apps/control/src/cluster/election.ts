/** Stage 1 only. No task dispatch or authorization consumer. */
export const voteHoldMs = 15_000;
export const leaderLeaseMs = 5_000;
export const heartbeatMs = 1_000;
export const rpcTimeoutMs = 750;

export interface Voter {
  id: string;
  weight: number;
  joined: number;
  failures: number;
  performance: number;
  boot: number;
}

export function priority(a: Voter, b: Voter): number {
  return a.joined - b.joined || a.failures - b.failures || b.performance - a.performance ||
    b.boot - a.boot || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export type Heartbeat = {term: number; ready: boolean};
export interface ElectionTransport {
  heartbeat(peer: Voter): Promise<Heartbeat>;
  vote(peer: Voter, term: number): Promise<boolean>;
}

export interface Ballot {
  term(): number;
  // Must commit durably, and throw on any uncertainty, before the grant reaches a caller.
  advance(term: number): boolean;
}

export class Election {
  private readonly start: number;
  private lastTime: number;
  private readonly total: number;
  private hold?: {candidate: string; until: number};
  private lease?: {token: number; until: number};
  private running = false;
  private stopped = false;
  private reachable = new Set<string>();

  constructor(private readonly self: Voter, private readonly roster: readonly Voter[],
    private readonly ballot: Ballot, private readonly transport: ElectionTransport,
    private readonly clock: () => number, private readonly allowed: () => boolean = () => true) {
    this.lastTime = this.start = clock();
    this.total = roster.reduce((sum, voter) => sum + voter.weight, 0);
  }

  stop() {
    this.stopped = true;
    this.lease = undefined;
  }

  private time(): number {
    try {
      const now = this.clock();
      if (!Number.isFinite(now) || now < this.lastTime) throw new Error('Invalid lease clock');
      this.lastTime = now;
      return now;
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  private ready(now: number) {
    if (!this.stopped && !this.allowed()) this.stop();
    // We cannot compare boot-relative deadlines across process/host restarts.
    return !this.stopped && now - this.start >= voteHoldMs;
  }

  heartbeat(): Heartbeat {
    try {
      return {term: this.ballot.term(), ready: this.ready(this.time())};
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  vote(candidate: string, term: number): boolean {
    try {
      const now = this.time();
      if (!this.ready(now) || !this.roster.some(v => v.id === candidate) ||
        !Number.isSafeInteger(term) || term < 1 ||
        (this.hold && this.hold.until > now && this.hold.candidate !== candidate)) return false;
      if (!this.ballot.advance(term)) return false;
      // Sample after durable commit; candidate starts its shorter timer BEFORE requesting votes.
      this.hold = {candidate, until: this.time() + voteHoldMs};
      return true;
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  async tick() {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      const answers = await Promise.all(this.roster.map(async v => {
        try {
          return {v, ...(v.id === this.self.id ? this.heartbeat() : await this.transport.heartbeat(v))};
        } catch { return undefined; }
      }));
      const live = answers.filter(answer => answer !== undefined);
      this.reachable = new Set(live.map(a => a.v.id));
      const eligible = live.filter(a => a.ready).sort((a, b) => priority(a.v, b.v));
      if (!this.ready(this.time()) || eligible[0]?.v.id !== this.self.id ||
        eligible.reduce((sum, a) => sum + a.v.weight, 0) <= this.total / 2) return;
      const term = Math.max(...live.map(a => a.term)) + 1;
      if (!Number.isSafeInteger(term)) { this.stop(); return; }
      const until = this.time() + leaderLeaseMs;
      if (!this.vote(this.self.id, term)) return;
      const grants = await Promise.all(eligible.filter(({v}) => v.id !== this.self.id).map(async ({v}) => {
        try {
          return (await this.transport.vote(v, term)) ? v.weight : 0;
        } catch { return 0; }
      }));
      const now = this.time();
      if (this.ready(now) && now < until && grants.reduce((sum, weight) => sum + weight, this.self.weight) > this.total / 2) {
        this.lease = {token: term, until};
      }
    } catch { this.stop(); }
    finally { this.running = false; }
  }

  status() {
    try {
      const now = this.time();
      const ready = this.ready(now);
      const lease = ready && this.lease && this.lease.until > now ? this.lease : undefined;
      return {state: this.stopped ? 'halted' : !ready ? 'warming-up' : lease ? 'leader' : 'no-local-lease',
        token: lease?.token ?? null, leaseRemainingMs: lease ? Math.floor(lease.until - now) : 0,
        reachable: [...this.reachable].sort()};
    } catch {
      return {state: 'halted', token: null, leaseRemainingMs: 0, reachable: []};
    }
  }
}
