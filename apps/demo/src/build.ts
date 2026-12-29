import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {demoDist,demoFiles,readDemoBundle,scanDemoBundle,type DemoBundle} from './bundle.ts';
import {renderDemo} from './page.tsx';

const webCss=['style.css','layout.css','mac-app/mac-app.css','projects.css','agent-chat.css','activity.css'];
export function buildDemo(dir=demoDist){
 const css=[...webCss.map(name=>new URL('../../web/src/'+name,import.meta.url)),new URL('./demo.css',import.meta.url)]
  .map(file=>readFileSync(file,'utf8')).join('\n')
  // These embedded UI icons aren't used by the snapshot. No CSS resource URLs are needed at all.
  .replace(/url\("data:image\/svg\+xml,[^"\r\n]*"\)/g,'none').replace(/\/\*[\s\S]*?\*\//g,'');
 const bundle:DemoBundle={'index.html':renderDemo(),'demo.css':css};
 scanDemoBundle(bundle);
 mkdirSync(dir,{recursive:true});
 for(const file of demoFiles)writeFileSync(join(dir,file),bundle[file],{flag:'w'});
 return readDemoBundle(dir);
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 buildDemo();
 console.log('AgentOS demo: index.html, demo.css');
}
