import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {VoiceConnection,type VoiceAudio} from '../../apps/control/src/discord-voice-gateway.ts';
import {parseFrame} from '../../apps/control/src/discord-dave-frame.ts';
import * as M from '../../apps/control/src/discord-dave-mls.ts';
import {decode,TlsReader} from '../../apps/control/src/discord-dave-tls.ts';
import {FakeDaveVoiceServer} from './fake-discord-dave.ts';
import {opusFrame} from './fake-discord-voice.ts';

/*
 * End to end against a fake DAVE voice gateway + SFU (fake-discord-dave.ts): two (then three) AgentOS voice connections in one
 * voice channel negotiate the MLS group through the gateway's external sender (key packages → external Add proposals → commit
 * and Welcome → ready → execute), then hear each other's Opus through the SFU, which only ever sees DAVE frames.
 * A member leaving makes the gateway propose its Remove; the remaining members commit with an UpdatePath and move on.
 */
const GUILD='31313131',CHANNEL='1234567890123456789';
const A='111111111111111111',B='222222222222222222',C='333333333333333333';
const until=async(check:()=>boolean,what:string,limit=400)=>{for(let attempt=0;attempt<limit;attempt++){if(check())return;await new Promise(resolve=>setTimeout(resolve,15));}throw new Error('timed out waiting for '+what);};

describe('DAVE through the voice gateway (fake server)',()=>{
 let server:FakeDaveVoiceServer;const open:VoiceConnection[]=[];
 beforeEach(async()=>{server=new FakeDaveVoiceServer(CHANNEL);await server.listen();});
 afterEach(async()=>{for(const c of open.splice(0))c.close();await server.close();});
 const connect=async(userId:string,heard:VoiceAudio[])=>{
  const connection=new VoiceConnection({endpoint:server.endpoint,token:'t',guildId:GUILD,userId,sessionId:'s-'+userId,channelId:CHANNEL},{onAudio:audio=>heard.push(audio)},{url:endpoint=>'ws://'+endpoint+'/?v=8',handshakeMs:5000,daveWaitMs:3000});
  open.push(connection);
  await connection.connect();
  return connection;
 };
 // At `epoch` with the gateway's latest transition executed by everyone (senders switch keys only on execute_transition).
 const encryptingAt=(epoch:bigint,...connections:VoiceConnection[])=>()=>{
  const latest=server.transitions.at(-1);
  return !!latest?.executed&&connections.every(c=>c.dave?.encrypting&&c.dave.epoch===epoch&&c.dave.lastTransitionId===latest.id);
 };

 it('forms the group, encrypts both ways, adds a third member and survives a member leaving',async()=>{
  const heardA:VoiceAudio[]=[],heardB:VoiceAudio[]=[],heardC:VoiceAudio[]=[];
  const a=await connect(A,heardA);
  expect(server.received.find(m=>m.userId===A&&m.op===0)!.d.max_dave_protocol_version).toBe(1);
  const b=await connect(B,heardB);
  await until(encryptingAt(1n,a,b),'epoch 1 on A and B');

  // What went over the gateway: key packages with the user id credential, one winning commit with a Welcome, ready, execute.
  const kp=decode(server.received.find(m=>m.userId===A&&m.op===26)!.binary!,M.readKeyPackage);
  expect(M.userIdOf(kp.leafNode.credential)).toBe(A);
  expect(kp.leafNode.capabilities).toMatchObject({versions:[1],cipherSuites:[2],credentials:[1]});
  expect(server.received.some(m=>m.op===28)).toBe(true);
  expect(server.transitions[0]).toMatchObject({id:1,executed:true});
  expect(server.received.filter(m=>m.op===23).map(m=>m.userId).sort()).toEqual([A,B]);
  expect(server.received.some(m=>m.op===31)).toBe(false);
  expect(a.dave!.privacyCode).toMatch(/^\d{30}$/);
  expect(a.dave!.privacyCode).toBe(b.dave!.privacyCode);
  expect(a.dave!.members().sort()).toEqual([A,B]);

  // A speaks: B hears the exact Opus; the SFU forwarded only DAVE frames.
  const packets=Array.from({length:6},(_,i)=>opusFrame(10+i));
  expect(await a.play(packets)).toBe(true);
  await until(()=>heardB.filter(h=>h.userId===A).length>=6,'B hears A');
  const fromA=heardB.filter(h=>h.userId===A);
  expect(fromA.slice(0,6).map(h=>h.opus.toString('hex'))).toEqual(packets.map(p=>p.toString('hex')));
  const wire=server.forwarded.filter(f=>f.from===A);
  expect(wire.length).toBeGreaterThanOrEqual(6);
  expect(wire.every(f=>parseFrame(f.payload)!==null)).toBe(true);
  expect(wire.some(f=>f.payload.includes(packets[0]!))).toBe(false);
  // And B to A.
  expect(await b.play([opusFrame(77)])).toBe(true);
  await until(()=>heardA.some(h=>h.userId===B&&h.opus.equals(opusFrame(77))),'A hears B');

  // C joins the established group: the members commit an Add, C gets the Welcome.
  const c=await connect(C,heardC);
  await until(encryptingAt(2n,a,b,c),'epoch 2 on A, B and C');
  expect(c.dave!.privacyCode).toBe(a.dave!.privacyCode);
  expect(await a.play([opusFrame(201),opusFrame(202)])).toBe(true);
  await until(()=>heardC.filter(h=>h.userId===A).length>=2&&heardB.some(h=>h.opus.equals(opusFrame(202))),'C and B hear A in epoch 2');
  expect(heardC.find(h=>h.userId===A)!.opus.equals(opusFrame(201))).toBe(true);

  // B leaves: Remove proposal, commit with a path by A or C, epoch 3 for the two left.
  const bSession=b.dave!;
  b.close();
  await until(encryptingAt(3n,a,c),'epoch 3 on A and C');
  expect(a.dave!.members().sort()).toEqual([A,C]);
  // The removal commit carries an UpdatePath (Remove requires one).
  const removal=server.received.filter(m=>m.op===28).map(m=>{const r=TlsReader.of(m.binary!);return M.readMlsMessage(r);}).find(m=>m.publicMessage!.content.epoch===2n)!;
  expect(removal.publicMessage!.content.commit!.path).not.toBeNull();
  const before=server.forwarded.length;
  expect(await a.play([opusFrame(301)])).toBe(true);
  await until(()=>heardC.some(h=>h.opus.equals(opusFrame(301))),'C hears A in epoch 3');
  // B's state (still at epoch 2) cannot read A's epoch 3 frame.
  const late=server.forwarded.slice(before).find(f=>f.from===A&&f.to===C)!;
  expect(bSession.decrypt(A,late.payload)).toBeNull();
  expect(server.received.some(m=>m.op===31)).toBe(false);
 },20_000);

 it('stays unencrypted (passthrough) when the session is protocol version 0, as in a Stage channel',async()=>{
  server.daveVersion=0;
  const heardB:VoiceAudio[]=[];
  const a=await connect(A,[]);await connect(B,heardB);
  expect(a.dave!.protocolVersion).toBe(0);
  expect(await a.play([opusFrame(5)])).toBe(true);
  await until(()=>heardB.some(h=>h.opus.equals(opusFrame(5))),'B hears A in the clear');
  expect(server.forwarded.find(f=>f.from===A)!.payload.equals(opusFrame(5))).toBe(true);
 });

 it('the sole member left is reset to a new pending group and a newcomer forms a new group with it',async()=>{
  const heardA:VoiceAudio[]=[];
  const a=await connect(A,heardA),b=await connect(B,[]);
  await until(encryptingAt(1n,a,b),'epoch 1');
  b.close();
  await until(()=>a.dave!.group===null&&server.received.filter(m=>m.userId===A&&m.op===26).length>=2,'A reset and sent a new key package');
  const c=await connect(C,[]);
  await until(encryptingAt(1n,a,c),'new group of A and C');
  expect(await c.play([opusFrame(9)])).toBe(true);
  await until(()=>heardA.some(h=>h.userId===C&&h.opus.equals(opusFrame(9))),'A hears C');
 },15_000);
});
