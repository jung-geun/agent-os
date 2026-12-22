import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';
import { diagramFrameHtml } from './src/studio-diagram.ts';

/**
 * The viewers' page (viewer.html, docs/artifacts.md "Sharing") allows no inline script. Its diagram frame is a `srcdoc` document under the
 * same policy and needs two: its own script and Mermaid's file. Control reads their hashes from this meta tag (studio-viewer-routes.ts).
 */
const viewerScriptHashes=()=>{
  const own=/<script>([\s\S]*)<\/script>/.exec(diagramFrameHtml)![1]!;
  const library=readFileSync(createRequire(import.meta.url).resolve('@mermaid-js/tiny/dist/mermaid.tiny.js'),'utf8');
  return [own,library].map(text=>'sha256-'+createHash('sha256').update(text).digest('base64')).join(' ');
};
const page=(name:string)=>fileURLToPath(new URL(name,import.meta.url));
export default defineConfig({
  root:fileURLToPath(new URL('.',import.meta.url)),
  plugins:[{name:'agentos-viewer-script-hashes',transformIndexHtml:{order:'post',handler:(html,context)=>context.filename.endsWith('viewer.html')?html.replace('name="agentos-script-hashes" content=""','name="agentos-script-hashes" content="'+viewerScriptHashes()+'"'):html}}],
  build:{outDir:'dist',emptyOutDir:true,rollupOptions:{input:{index:page('index.html'),viewer:page('viewer.html')}}},
  server:{host:'127.0.0.1',port:4311,proxy:{'/api':'http://127.0.0.1:4310','/shared/api':'http://127.0.0.1:4310','/terminals':{target:'ws://127.0.0.1:4310',ws:true}}}
});
