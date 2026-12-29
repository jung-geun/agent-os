import {lstatSync,readdirSync,readFileSync} from 'node:fs';
import {isIP} from 'node:net';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

export const demoDist=fileURLToPath(new URL('../dist/',import.meta.url));
export const demoFiles=['index.html','demo.css'] as const;
export type DemoBundle=Record<(typeof demoFiles)[number],string>;

/** Guard against accidental leaks, not a substitute for reviewing the small, literal fixtures. */
export function scanDemoBundle(bundle:DemoBundle){
 const html=bundle['index.html'],css=bundle['demo.css'];
 const fail=(reason:string):never=>{throw new Error('Unsafe demo bundle: '+reason);};
 if(/<(?:script|style|form|iframe|frame|object|embed|base|img|image|video|audio|source|track)\b|\s(?:on[a-z]+|src|srcset|ping|action|formaction|http-equiv)\s*=/i.test(html))fail('active markup');
 for(const tag of html.matchAll(/<([a-z][\w-]*)\b[^>]*>/gi)){
  const name=tag[1]!.toLowerCase();
  if(name==='link'&&tag[0]!=='<link rel="stylesheet" href="/demo.css"/>')fail('unexpected resource');
  for(const link of tag[0].matchAll(/\s(?:[\w-]+:)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)){
   if(name==='link'&&link[0]===' href="/demo.css"')continue;
   if(name!=='a'||!/^#[a-z][\w-]*$/.test(link[1]??link[2]??link[3]??''))fail('non-local link');
  }
  if(/^(?:button|textarea|input|select)$/.test(name)&&(!/\sdisabled=""(?=[\s/>])/.test(tag[0])||!tag[0].includes(' aria-describedby="demo-notice"')))fail('enabled or unlabelled control');
 }
 if(/\\|@\s*import\b|\b(?:url|(?:-webkit-)?image-set|image|src)\s*\(/i.test(css))fail('CSS resource reference');
 const text=html.replace(/<[^>]*>/g,' ').replaceAll('&quot;','"').replaceAll('&#x27;',"'");
 const all=html+'\n'+css;
 // Inspect rendered text for plain FQDNs, and all bytes for URL-like values, private namespaces and common secret formats.
 if(/\b(?:[a-z0-9-]+\.)+[a-z]{2,63}\b|\blocalhost\b/i.test(text)
  || /(?:[a-z][\w+.-]*:)?\/\/[a-z0-9.\[]|\b(?:[a-z0-9-]+\.)+(?:local|lan|internal|corp|test|example|invalid|com|net|org|io|dev|kr)\b/i.test(all))fail('host or URL');
 if(/\b(?:\d{1,3}\.){3}\d{1,3}\b/.test(all)||[...all.matchAll(/(?<![\w:])[\da-f:]{2,}(?![\w:-])/gi)].some(([value])=>value.includes(':')&&isIP(value)===6))fail('IP address');
 if(/(?:~\/|\/(?:Users|home|root|private|var\/folders|mnt)\/|[a-z]:[\\/]|\\\\[\w-]+\\)/i.test(all))fail('user path');
 if(/\b(?:bearer\s+[\w.+/=-]+|sk-[\w-]{8,}|gh[pousr]_[\w-]{8,}|github_pat_[\w-]{8,}|xox[baprs]-[\w-]{8,}|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:api[-_ ]?key|token|secret|password)\s*[:=]\s*["']?[a-z0-9_+/=-]{8,}|\b[a-z0-9_+/=-]{32,}\b/i.test(text)||/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{8,}/i.test(all))fail('credential-like text');
 if(/\/api(?:[/?#]|\b)|sourceMappingURL/i.test(all))fail('API or source map reference');
}

export function readDemoBundle(dir=demoDist):DemoBundle{
 const files=readdirSync(dir).sort();
 if(files.join('\0')!==[...demoFiles].sort().join('\0'))throw new Error('Expected only index.html and demo.css in the demo output directory');
 for(const file of demoFiles)if(!lstatSync(join(dir,file)).isFile())throw new Error('Demo output must contain regular files');
 const bundle={'index.html':readFileSync(join(dir,'index.html'),'utf8'),'demo.css':readFileSync(join(dir,'demo.css'),'utf8')};
 scanDemoBundle(bundle);
 return bundle;
}
