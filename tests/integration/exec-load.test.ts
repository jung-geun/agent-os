import {effectiveMemoryBytes} from '../../apps/control/src/machine-profile.ts';
import {workerAdvice} from '../../apps/control/src/exec-worker-advice.ts';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import {expect,it} from 'vitest';
import {execLoadEnv,execNiceness,execWorkers} from '../../apps/control/src/exec-load.ts';
import {containerLimits} from '../../apps/control/src/native-exec-docker.ts';
import {workspaceTools} from '../../apps/control/src/native-agent-tools.ts';

const gb=1024**3;
it('uses the smaller OS constraint or physical RAM; zero means no limit',()=>{
 expect(effectiveMemoryBytes(128*gb,8*gb)).toBe(8*gb);expect(effectiveMemoryBytes(8*gb,128*gb)).toBe(8*gb);expect(effectiveMemoryBytes(8*gb,0)).toBe(8*gb);
});
it('sizes the workers of a command for the computer: cores and memory, never none',()=>{
 expect(execWorkers(8,8*gb)).toBe(2);expect(execWorkers(4,64*gb)).toBe(2);expect(execWorkers(32,128*gb)).toBe(16);expect(execWorkers(1,1*gb)).toBe(1);
});
it('runs a command, and what it starts, below AgentOS itself; its own worker count wins',async()=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),'agentos-load-')));
 try{
  const exec=workspaceTools({scope:'host',root,protectedRoots:[],audit:async()=>{}}).find(tool=>tool.name==='exec') as AgentTool;
  // A moment first: the priority is set right after the start.
  const result=await exec.execute('load-1',{command:"sleep 0.3; '"+process.execPath+"' -p '\"nice=\"+os.getPriority()' 2>/dev/null; echo \"workers=$VITEST_MAX_WORKERS\"; VITEST_MAX_WORKERS=7 bash -c 'echo own=$VITEST_MAX_WORKERS'"});
  const text=result.content.map(part=>part.type==='text'?part.text:'').join('');
  // Where commands run in a container (no sandbox of the system), its CPU limit and share hold them back instead of the priority.
  const container=/ran in (docker|Apple container)/.test(text);
  if(!container)expect(text).toMatch(new RegExp('^nice='+execNiceness+'$','m'));
  expect(text).toContain('workers='+execLoadEnv(container?Math.min(execWorkers(),containerLimits.cpus):undefined).VITEST_MAX_WORKERS);expect(text).toContain('own=7');
 }finally{await rm(root,{recursive:true,force:true});}
});

it('advises once on explicit oversized worker numbers without changing defaults',()=>{
 const line='\nLocal budget: 2 workers; use a connected development computer (dev_hosts) for whole suites.';
 expect(workerAdvice('uv run pytest -n 4 && vitest run --maxWorkers=4',2)).toBe(line);expect(workerAdvice('vitest run --maxWorkers 4',2)).toBe(line);
 expect(workerAdvice('pytest -n auto; vitest run --maxWorkers=2',2)).toBe('');
 expect(workerAdvice('head -n 4 file && echo "pytest -n 4"; grep -n 4 file',2)).toBe('');
 expect(workerAdvice('uv run --with pytest-xdist python -m pytest -n4',2)).toBe(line);
 expect(workerAdvice('pnpm exec vitest run "--maxWorkers=4"',2)).toBe(line);
 expect(workerAdvice('vitest run -- --maxWorkers=4',2)).toBe('');
});
