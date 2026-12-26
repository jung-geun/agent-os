/**
 * How long a job's output gets when the same masking runs over it again and again (docs/control-output-oom.md). Synthetic text only.
 *   node --max-old-space-size=1024 --import tsx tests/perf/mask-growth.ts [passes]
 */
import {SecretVault} from '../../apps/control/src/llm-redaction.ts';
import {hideSecrets} from '../../apps/control/src/native-safety.ts';
import {redactSecretPatterns} from '../../apps/control/src/secret-patterns.ts';

const vault=new SecretVault();
// Values that are also a part of every placeholder: what an example such as postgres://app:<word>@db leaves in a conversation's vault.
for(const word of [['sec','ret'],['pass','word'],['pa','ss'],['wo','rd']])vault.placeholderOf(word.join(''),word.join('')==='secret'?'secret':'password');
const mark=(n:number)=>'\u27e6'+['secret','pass'+'word',n].join(':')+'\u27e7';
let text='';
for(let i=0;text.length<16_000;i++)text+=(i+': export const 한글값'+i%3+' = '+mark(100+i%9)+'; ').repeat(12).slice(0,419)+'\n';
console.log('input',text.length);
for(let pass=1;pass<=Number(process.argv[2]??4);pass++){
 const start=performance.now();
 text=redactSecretPatterns(hideSecrets(vault.remask(text)).text).text;
 console.log(JSON.stringify({pass,chars:text.length,ms:Math.round(performance.now()-start),rssMB:Math.round(process.memoryUsage().rss/1e6)}));
}
