import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';
export default defineConfig({root:fileURLToPath(new URL('.',import.meta.url)),build:{outDir:'dist',emptyOutDir:true},server:{host:'127.0.0.1',port:4311,proxy:{'/api':'http://127.0.0.1:4310','/terminals':{target:'ws://127.0.0.1:4310',ws:true}}}});
