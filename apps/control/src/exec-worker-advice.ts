import {basename} from 'node:path';
import {execWorkers} from './exec-load.ts';
import {parseShell} from './tool-permissions.ts';

/** Only a hint: recognise simple suite invocations and common package launchers. Never evaluate shell syntax. */
export function workerAdvice(command:string,limit=execWorkers()):string{
 if(!/--maxWorkers|--numprocesses|-n/.test(command))return '';
 const parsed=parseShell(command);if(!parsed.ok)return '';
 for(const segment of parsed.segments){
  const words=segment.words.map(w=>w.text),exe=basename(words[0]??'');let i=0;
  if(exe==='uv'&&words[1]==='run'){
   i=2;while(words[i]==='--with'&&words[i+1])i+=2;
  }else if(['pnpm','npm','yarn','bun','npx'].includes(exe))i=['exec','run','dlx','x'].includes(words[1]??'')?2:1;
  if(/^python(?:\d+(?:\.\d+)*)?$/.test(basename(words[i]??''))&&words[i+1]==='-m')i+=2;
  const suite=basename(words[i++]??'');if(suite!=='vitest'&&suite!=='pytest'&&suite!=='py.test')continue;
  for(;i<words.length&&words[i]!=='--';i++){
   const word=words[i]!,value=suite==='vitest'?/^--maxWorkers(?:=(\d+))?$/.exec(word):/^(?:-n(\d+)?|--numprocesses(?:=(\d+))?)$/.exec(word);
   const count=value&&(value[1]??value[2]??words[i+1]);
   if(count&&/^\d+$/.test(count)&&Number(count)>limit)return '\nLocal budget: '+limit+' workers; use a connected development computer (dev_hosts) for whole suites.';
  }
 }
 return '';
}
