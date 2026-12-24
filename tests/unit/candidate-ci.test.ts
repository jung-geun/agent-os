import {execFileSync,spawnSync} from 'node:child_process';
import {chmodSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {describe,expect,it} from 'vitest';
import {parse} from 'yaml';
import config from '../../vitest.config.ts';
import {splitByTime,TimedSequencer} from '../ci-shards.ts';
import {auditPart} from '../integration/ui-audit-split.ts';
import {auditWindows} from '../integration/ui-window-audit-fixtures.ts';

/* The candidate CI is split into lanes: every test file and every audit window and theme must still be run exactly once. */
const root=resolve(import.meta.dirname,'../..');
const AUDIT='tests/integration/ui-window-audit.test.ts';
const lanes=[1,2,3,4,5];
const testFiles=(dir:string):string[]=>readdirSync(join(root,dir),{withFileTypes:true}).flatMap(entry=>
 entry.name==='node_modules'?[]:entry.isDirectory()?testFiles(dir+'/'+entry.name):entry.name.endsWith('.test.ts')?[dir+'/'+entry.name]:[]);
const files=[...testFiles('tests'),...testFiles('packages')];
const seconds=JSON.parse(readFileSync(join(root,'tests/ci-timings.json'),'utf8')) as Record<string,number>;
const workflow=parse(readFileSync(join(root,'infra/github/workflows/candidate-ci.yml'),'utf8')) as {jobs:Record<string,{needs?:string;strategy:{matrix:Record<string,unknown[]>};steps:{run?:string;if?:string;uses?:string;with?:Record<string,string>}[]}>};
const dryRun=execFileSync('/bin/bash',[join(root,'scripts/candidate-suite.sh'),'full','--dry-run'],{encoding:'utf8',env:{PATH:'/usr/bin:/bin',CANDIDATE_PNPM:'true'}}).trim().split('\n');

describe('candidate CI coverage',()=>{
 it('splits every test file into exactly one of the lanes, listed in the timings or not',()=>{
  const all=[...files.filter(file=>file!==AUDIT),'tests/unit/not-timed-yet.test.ts'];
  const parts=splitByTime(all,lanes.length,seconds);
  expect(parts.flat().sort()).toEqual([...all].sort());
  const load=parts.map(part=>part.reduce((sum,file)=>sum+(seconds[file]??4),0));
  expect(Math.max(...load)-Math.min(...load)).toBeLessThan(120);
  // The same split whatever order the files are found in: each lane computes it on its own machine.
  expect(splitByTime([...all].reverse(),lanes.length,seconds)).toEqual(parts);
 });
 it('is what vitest --shard uses',async()=>{
  expect(config.test?.sequence?.sequencer).toBe(TimedSequencer);
  const names=files.filter(file=>file!==AUDIT);
  const shard=async(index:number)=>(await new TimedSequencer({config:{root,shard:{index,count:lanes.length}}} as never)
   .shard(names.map(file=>({moduleId:join(root,file)})) as never)).map(spec=>spec.moduleId.slice(root.length+1));
  const parts=await Promise.all(lanes.map(shard));
  expect(parts.flat().sort()).toEqual([...names].sort());
  expect(parts.map(part=>[...part].sort())).toEqual(splitByTime(names,lanes.length,seconds).map(part=>[...part].sort()));
 });
 it('audits every window exactly once in each theme, then compares all of them',()=>{
  const ids=auditWindows.map(spec=>spec.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(lanes.flatMap(lane=>auditPart(ids,lane,lanes.length)).sort()).toEqual([...ids].sort());
 });
 it('runs each lane\'s checks once in the full suite',()=>{
  const lines=(part:string)=>dryRun.filter(line=>line.includes(part));
  expect(lines('run typecheck')).toHaveLength(1);
  expect(lines('run build:web')).toHaveLength(1);
  expect(lines('--shard=').map(line=>/--shard=(\S+) --exclude (\S+)/.exec(line)!.slice(1).join(' '))).toEqual(lanes.map(lane=>`${lane}/5 ${AUDIT}`));
  expect(lines('UI_AUDIT_COLLECT=1').map(line=>/UI_AUDIT_SCHEME=(\S+) UI_AUDIT_PART=(\S+)/.exec(line)!.slice(1).join(' ')).sort()).toEqual(['dark','light'].flatMap(scheme=>lanes.map(lane=>`${scheme} ${lane}/5`)));
  for(const scheme of ['light','dark']){
   const [line,...more]=lines(`UI_AUDIT_SCHEME=${scheme} UI_AUDIT_MERGE=`);
   expect(more).toEqual([]);
   expect(/UI_AUDIT_MERGE=(\S+)/.exec(line!)![1]!.split(',')).toEqual(lanes.map(lane=>`/reports/${scheme}-${lane}`));
  }
  expect(dryRun).toHaveLength(2+5+10+2);
 });
 it('fails the full suite on any failed step, also an audit that still wrote its report, and goes on to the rest',()=>{
  const dir=mkdtempSync(join(tmpdir(),'candidate-suite-'));
  try{
   const pnpm=join(dir,'pnpm');
   writeFileSync(pnpm,'#!/bin/bash\n[ -z "${UI_AUDIT_DIR:-}" ] && exit 0\nmkdir -p "$UI_AUDIT_DIR"; echo "[]" > "$UI_AUDIT_DIR/report.json"; exit 1\n');chmodSync(pnpm,0o755);
   const result=spawnSync('/bin/bash',[join(root,'scripts/candidate-suite.sh'),'full-here',join(dir,'reports')],{encoding:'utf8',env:{PATH:'/usr/bin:/bin',CANDIDATE_PNPM:pnpm,CANDIDATE_CHROME:'/bin/ls'}});
   expect(result.status).toBe(1);
   expect(result.stderr.split('\n').filter(line=>line.startsWith('candidate-suite: FAILED:'))).toHaveLength(12);
  }finally{rmSync(dir,{recursive:true,force:true});}
 });
 it('refuses to run the full suite on a Node older than AgentOS accepts',()=>{
  const dir=mkdtempSync(join(tmpdir(),'candidate-suite-'));
  try{
   // A node that reports an old 24 release: it fails the version probe, and HOME has no AgentOS runtime to take another from.
   writeFileSync(join(dir,'node'),'#!/bin/bash\n[ "$1" = -v ] && { echo v24.14.0; exit 0; }\nexit 1\n');chmodSync(join(dir,'node'),0o755);
   const result=spawnSync('/bin/bash',[join(root,'scripts/candidate-suite.sh'),'full'],{encoding:'utf8',env:{PATH:dir+':/usr/bin:/bin',HOME:dir,CANDIDATE_PNPM:'true',CANDIDATE_CHROME:'/bin/ls'}});
   expect(result.status).toBe(2);
   expect(result.stderr).toContain('full needs Node 24.22.1 or later');
   expect(result.stderr).toContain('found v24.14.0');
  }finally{rmSync(dir,{recursive:true,force:true});}
 });
 it('refuses to run browser checks without Chrome instead of skipping them',()=>{
  const result=spawnSync('/bin/bash',[join(root,'scripts/candidate-suite.sh'),'verify','1'],{encoding:'utf8',env:{PATH:'/usr/bin:/bin',CANDIDATE_PNPM:'true',CANDIDATE_CHROME:'/nonexistent'}});
  expect(result.status).toBe(2);
  expect(result.stderr).toContain('Google Chrome is missing');
 });
 it('GitHub runs the same checks: five lanes, each with its tests and both themes, and the comparison of each theme',()=>{
  const {suite,'ui-audit-compare':compare}=workflow.jobs;
  expect(Object.keys(workflow.jobs)).toEqual(['suite','ui-audit-compare']);
  expect(suite!.strategy.matrix).toEqual({lane:lanes});
  expect(suite!.steps.map(step=>step.run).filter(run=>run?.includes('candidate-suite.sh'))).toEqual(['typecheck','build','verify ${{ matrix.lane }}',
   'audit light ${{ matrix.lane }} "$RUNNER_TEMP/audit-light"','audit dark ${{ matrix.lane }} "$RUNNER_TEMP/audit-dark"'].map(args=>'bash scripts/candidate-suite.sh '+args));
  expect(suite!.steps.filter(step=>step.uses?.startsWith('actions/upload-artifact')).map(step=>step.with!.name)).toEqual(['light','dark'].map(scheme=>`ui-audit-report-${scheme}-\${{ matrix.lane }}`));
  expect(compare!.needs).toBe('suite');
  expect(compare!.strategy.matrix).toEqual({scheme:['light','dark']});
  expect(compare!.steps.some(step=>step.run?.startsWith('bash scripts/candidate-suite.sh compare ${{ matrix.scheme }}'))).toBe(true);
 });
});
