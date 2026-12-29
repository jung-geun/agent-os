import {createServer} from 'node:http';
import type {DemoBundle} from './bundle.ts';

const headers={
 'content-security-policy':"default-src 'none'; style-src 'self' 'unsafe-inline'; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
 'x-content-type-options':'nosniff',
 'referrer-policy':'no-referrer',
 'cache-control':'no-store',
};

/** Exact request-target matching: no file resolution, URL normalization, fallback or API. */
export function demoResponse(bundle:DemoBundle,method:string|undefined,target:string|undefined){
 const file=target==='/'?'index.html':target==='/demo.css'?'demo.css':null;
 const readable=method==='GET'||method==='HEAD';
 const status=!file?404:!readable?405:200;
 const text=status===200&&file?bundle[file]:status===405?'Method Not Allowed\n':'Not Found\n';
 const mime=status!==200?'text/plain':file==='index.html'?'text/html':'text/css';
 return {status,headers:{...headers,'content-type':mime+'; charset=utf-8','content-length':Buffer.byteLength(text),...(status===405?{allow:'GET, HEAD'}:{})},body:method==='HEAD'?'':text};
}

export function createDemoServer(bundle:DemoBundle){
 return createServer((request,response)=>{
  const {status,headers,body}=demoResponse(bundle,request.method,request.url);
  response.writeHead(status,headers).end(body);
 });
}
