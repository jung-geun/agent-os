import {test,vi} from 'vitest';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createServer as tcpServer} from 'node:net';
import {once} from 'node:events';
import type {Socket} from 'node:net';
import type {Server} from 'node:http';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {hashPassword} from 'better-auth/crypto';
import {inspectService} from '../../scripts/services.ts';
import {sendLocalProof,sendRecovery} from '../../scripts/reset-password.ts';
import {createAuth} from '../../apps/control/src/auth.ts';
import type {AppConfig} from '../../apps/control/src/config.ts';
import {integrationFixture} from './fixtures.ts';

// Only the process record authority is controlled. TCP sockets, lsof ownership,
// HTTP transport, database recovery and Better Auth credential checks are real.
vi.mock('../../scripts/services.ts',()=>({inspectService:vi.fn()}));
const inspection=vi.mocked(inspectService);
const record=(pid:number)=>({pid,started:'fixture-start',command:'fixture-control',home:'/fixture',entry:'/fixture/control',executable:process.execPath});
const credentials={username:'console_owner',password:'Replacement-console-password-123!',secret:'synthetic-proof'};

test('recovery refuses an unrecorded service without contacting its listener',async()=>{
 let connections=0;const server=tcpServer(socket=>{connections++;socket.destroy();});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 try{const address=server.address();assert.ok(address&&typeof address!=='string');inspection.mockResolvedValue(undefined);
  await assert.rejects(sendRecovery({controlPort:address.port} as AppConfig,credentials),/No verified running Control/);
  assert.equal(connections,0);
 }finally{server.close();inspection.mockReset();}
});

// These socket-ownership cases exercise the macOS implementation using /usr/sbin/lsof.
test.skipIf(process.platform!=='darwin')('a rogue port listener receives zero recovery proof or password bytes',async()=>{
 let received=0;const sockets=new Set<Socket>();
 const server=tcpServer(socket=>{sockets.add(socket);socket.on('data',chunk=>{received+=chunk.length;});socket.on('close',()=>sockets.delete(socket));});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 try{const address=server.address();assert.ok(address&&typeof address!=='string');
  // A verified Control identity different from the real port owner.
  inspection.mockResolvedValue(record(process.ppid));
  await assert.rejects(sendRecovery({controlPort:address.port} as AppConfig,credentials),/not owned by the verified Control/);
  assert.equal(received,0);
 }finally{for(const socket of sockets)socket.destroy();server.close();inspection.mockReset();}
});

test.skipIf(process.platform!=='darwin')('verified connected Control performs recovery, invalidates old login and consumes proof',async()=>{
 const f=await integrationFixture();let server:Server|undefined;
 try{
  const auth=await createAuth(f.config,f.db);
  const owner='console_owner',previous='Previous-console-password-123!';
  const invoke=(path:string,body:unknown)=>{const origin=path==='/api/owner/recover'||path==='/api/owner/bootstrap'?'http://127.0.0.1:'+f.config.controlPort:f.config.origin;return auth.handler(new Request(origin+path,{method:'POST',headers:{host:new URL(origin).host,origin,'content-type':'application/json'},body:JSON.stringify(body)}),{remoteAddress:'127.0.0.1'});};
  await f.db.sql`UPDATE auth_user SET username=${owner},email=NULL WHERE id=${f.ownerId}`;
  await f.db.sql`INSERT INTO auth_account(id,user_id,account_id,provider_id,password) VALUES(${randomUUID()},${f.ownerId},${f.ownerId},'credential',${await hashPassword(previous)})`;
  assert.equal((await invoke('/api/auth/sign-in/username',{username:owner,password:previous})).status,200);
  const proof=(await f.store.get('recovery-secret'))!;
  server=createServer(async(req,res)=>{
   try{const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
    const reply=await auth.handler(new Request('http://127.0.0.1:'+f.config.controlPort+req.url,{method:'POST',headers:req.headers as Record<string,string>,body:Buffer.concat(chunks).toString('utf8')}),{remoteAddress:req.socket.remoteAddress});
    res.writeHead(reply.status,{'content-type':'application/json'});res.end(await reply.text());
   }catch{res.writeHead(500);res.end();}
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');const address=server.address();assert.ok(address&&typeof address!=='string');
  f.config.controlPort=address.port;inspection.mockResolvedValue(record(process.pid));
  await sendRecovery(f.config,{...credentials,secret:proof});
  assert.equal((await f.db.sql`SELECT id FROM auth_session`).length,0);
  assert.notEqual(await f.store.get('recovery-secret'),proof);
  assert.equal((await invoke('/api/auth/sign-in/username',{username:owner,password:previous})).status,401);
  assert.equal((await invoke('/api/auth/sign-in/username',{username:owner,password:credentials.password})).status,200);
  await assert.rejects(sendRecovery(f.config,{...credentials,secret:proof}),/HTTP 403/);
  const currentProof=(await f.store.get('recovery-secret'))!;
  await sendRecovery(f.config,{newUsername:'Chosen.Console',password:credentials.password,secret:currentProof});
  assert.equal((await invoke('/api/auth/sign-in/username',{username:owner,password:credentials.password})).status,401);
  assert.equal((await invoke('/api/auth/sign-in/username',{username:'chosen.console',password:credentials.password})).status,200);
  assert.equal((await f.db.sql`SELECT username FROM auth_user`)[0]!.username,'chosen.console');
 }finally{server?.closeAllConnections();server?.close();inspection.mockReset();await f.close();}
});

test.skipIf(process.platform!=='darwin')('behind the router of zero-downtime updates the proof goes straight to the active Control, never to the router',async()=>{
 const privateDir=await mkdtemp(join(tmpdir(),'tarsus-recovery-'));let routed=0,host:string|undefined;
 const router=tcpServer(socket=>{routed++;socket.destroy();}),control=createServer((req,res)=>{host=req.headers.host;req.resume();res.end('{}');});
 router.listen(0,'127.0.0.1');control.listen(0,'127.0.0.1');await Promise.all([once(router,'listening'),once(control,'listening')]);
 try{
  const publicSide=router.address(),inner=control.address();assert.ok(publicSide&&typeof publicSide!=='string'&&inner&&typeof inner!=='string');
  const config={controlPort:publicSide.port,privateDir} as AppConfig;inspection.mockResolvedValue(record(process.pid));
  const generations=(pid:number)=>writeFile(join(privateDir,'generations.json'),JSON.stringify({format:1,active:{id:'g-fixture',version:'1.0.0',root:'/fixture',port:inner.port,pid},draining:[],updatedAt:new Date().toISOString()}));
  await generations(process.pid);
  assert.equal((await sendLocalProof(config,'/api/owner/recover-login',{})).status,200);
  assert.equal(routed,0);assert.equal(host,'127.0.0.1:'+publicSide.port);
  // A record of another process is not followed.
  host=undefined;await generations(process.ppid);
  await assert.rejects(sendLocalProof(config,'/api/owner/recover-login',{}));assert.equal(host,undefined);
 }finally{router.close();control.closeAllConnections();control.close();inspection.mockReset();await rm(privateDir,{recursive:true,force:true});}
});
