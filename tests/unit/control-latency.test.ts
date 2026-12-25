import {expect,it,vi} from 'vitest';
import {LatencyWindow} from '../../apps/control/src/control-latency.ts';
it('retains only fixed operation labels, rotates maxima and rate-limits stalls',()=>{
 const stats=new LatencyWindow(),warn=vi.fn();stats.request('POST','/api/native-agent/sessions/:id/messages',12);stats.request('POST','/api/native-agent/sessions/:id/messages',2);stats.request('GET','/sensitive?content=data',999);
 stats.sample(0,22,250,warn);expect(warn).not.toHaveBeenCalled();expect(stats.summary()).toContain('message 12ms');expect(stats.summary()).not.toMatch(/sensitive|999/);
 stats.sample(5000,21,251,warn);stats.sample(64000,21,400,warn);expect(warn.mock.calls).toEqual([[251]]);expect(stats.summary()).not.toContain('message');stats.sample(65000,21,300,warn);expect(warn.mock.calls).toEqual([[251],[300]]);
});
