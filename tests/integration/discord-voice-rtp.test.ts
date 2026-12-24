import {access,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe,expect,it} from 'vitest';
import {chooseMode,hchacha20,ipDiscoveryRequest,ipDiscoveryResponse,readIpDiscovery,readRtpHeader,rtpHeader,sequenceDelta,VoiceCrypto,xchachaOpen,xchachaSeal} from '../../apps/control/src/discord-voice-rtp.ts';
import {cafPackets,isSilentOpus,LocalOpusEncoder,oggOpus,oggPackets,opusPacketSamples} from '../../apps/control/src/discord-voice-opus.ts';
import {JitterBuffer,parseVoiceCallCommand} from '../../apps/control/src/discord-voice-call.ts';
import {applicationCommands,commandMessage,CommandInteraction} from '../../apps/control/src/discord-commands.ts';
import {sniffAudio} from '../../apps/control/src/native-voice.ts';
import {opusFrame} from './fake-discord-voice.ts';

const hex=(value:string)=>Buffer.from(value.replace(/[^0-9a-f]/gi,''),'hex');

describe('Discord voice transport encryption (RTP size AEAD modes)',()=>{
 it('derives HChaCha20 and seals AEAD_XChaCha20_Poly1305 exactly as draft-irtf-cfrg-xchacha-03 says',()=>{
  // §2.2.1 and §A.3.1 test vectors.
  expect(hchacha20(hex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f'),hex('000000090000004a0000000031415927')).toString('hex'))
   .toBe('82413b4227b27bfed30e42508a877d73a0f9e4d58a74a853c12ec41326d3ecdc');
  const key=hex('808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f'),nonce=hex('404142434445464748494a4b4c4d4e4f5051525354555657'),aad=hex('50515253c0c1c2c3c4c5c6c7');
  const plaintext=Buffer.from("Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.");
  const sealed=xchachaSeal(key,nonce,plaintext,aad);
  expect(sealed.ciphertext.toString('hex')).toBe('bd6d179d3e83d43b9576579493c0e939572a1700252bfaccbed2902c21396cbb731c7f1b0b4aa6440bf3a82f4eda7e39ae64c6708c54c216cb96b72e1213b4522f8c9ba40db5d945b11b69b982c1bb9e3f3fac2bc369488f76b2383565d3fff921f9664c97637da9768812f615c68b13b52e');
  expect(sealed.tag.toString('hex')).toBe('c0875924c1c7987947deafd8780acf49');
  expect(xchachaOpen(key,nonce,sealed.ciphertext,sealed.tag,aad).equals(plaintext)).toBe(true);
 });

 it('prefers AES-256-GCM and falls back to XChaCha20; deprecated modes are not chosen',()=>{
  expect(chooseMode(['aead_xchacha20_poly1305_rtpsize','aead_aes256_gcm_rtpsize','xsalsa20_poly1305'])).toBe('aead_aes256_gcm_rtpsize');
  expect(chooseMode(['aead_xchacha20_poly1305_rtpsize'])).toBe('aead_xchacha20_poly1305_rtpsize');
  expect(chooseMode(['xsalsa20_poly1305','aead_aes256_gcm'])).toBeNull();
 });

 for(const mode of ['aead_aes256_gcm_rtpsize','aead_xchacha20_poly1305_rtpsize'] as const){
  it('round-trips a voice packet in '+mode+' with the 32-bit nonce counter appended (header readable, payload sealed)',()=>{
   const key=Buffer.alloc(32,7),sender=new VoiceCrypto(mode,key),receiver=new VoiceCrypto(mode,key);
   const header=rtpHeader(65535,0xfffffff0,0x01020304),opus=opusFrame(9);
   sender.nextNonce=0xfffffffe;
   const first=sender.seal(header,opus),second=sender.seal(rtpHeader(0,0,0x01020304),opus),third=sender.seal(header,opus);
   // Layout: 12-byte header | ciphertext | 16-byte tag | 4-byte big-endian counter, the counter wrapping at 2^32.
   expect(first.length).toBe(12+opus.length+16+4);
   expect(first.subarray(0,12).equals(header)).toBe(true);
   expect(first.readUInt32BE(first.length-4)).toBe(0xfffffffe);
   expect(second.readUInt32BE(second.length-4)).toBe(0xffffffff);
   expect(third.readUInt32BE(third.length-4)).toBe(0);
   expect(first.subarray(12,12+opus.length).equals(opus)).toBe(false);
   const opened=receiver.open(first)!;
   expect(opened.payload.equals(opus)).toBe(true);
   expect(opened.header).toMatchObject({sequence:65535,timestamp:0xfffffff0,ssrc:0x01020304,payloadType:0x78,length:12});
   // The header is authenticated: a changed SSRC, a changed nonce or a wrong key is refused.
   const tampered=Buffer.from(first);tampered[11]^=1;
   expect(receiver.open(tampered)).toBeNull();
   const nonce=Buffer.from(first);nonce[nonce.length-1]^=1;
   expect(receiver.open(nonce)).toBeNull();
   expect(new VoiceCrypto(mode,Buffer.alloc(32,8)).open(first)).toBeNull();
  });
 }

 it('reads packets with CSRCs and a header extension: the preamble is additional data, the extension body is removed after opening',async()=>{
  const key=Buffer.alloc(32,3),mode='aead_aes256_gcm_rtpsize';
  // X bit, one CSRC, extension profile 0xBEDE with 1 word; the extension body (4 bytes) is encrypted with the payload, as Discord's clients send it.
  const header=Buffer.alloc(12+4+4);header[0]=0x80|0x10|0x01;header[1]=0x78;header.writeUInt16BE(5,2);header.writeUInt32BE(960,4);header.writeUInt32BE(77,8);header.writeUInt32BE(1234,12);header.writeUInt16BE(0xbede,16);header.writeUInt16BE(1,18);
  const opus=opusFrame(3),extensionBody=Buffer.from([0x10,0xff,0,0]);
  const {createCipheriv}=await import('node:crypto');
  const nonce=Buffer.alloc(12);nonce.writeUInt32BE(42,0);
  const cipher=createCipheriv('aes-256-gcm',key,nonce);cipher.setAAD(header);
  const body=Buffer.concat([cipher.update(Buffer.concat([extensionBody,opus])),cipher.final()]);
  const packet=Buffer.concat([header,body,cipher.getAuthTag(),nonce.subarray(0,4)]);
  expect(readRtpHeader(packet)).toMatchObject({length:20,extensionWords:1,ssrc:77,sequence:5});
  expect(new VoiceCrypto(mode,key).open(packet)!.payload.equals(opus)).toBe(true);
  // RTCP on the same port is not voice.
  const rtcp=Buffer.alloc(28);rtcp[0]=0x80;rtcp[1]=200;
  expect(readRtpHeader(rtcp)).toBeNull();
 });

 it('builds and reads IP discovery packets (74 bytes, big endian)',()=>{
  const request=ipDiscoveryRequest(0xdeadbeef);
  expect(request.length).toBe(74);
  expect([request.readUInt16BE(0),request.readUInt16BE(2),request.readUInt32BE(4)]).toEqual([1,70,0xdeadbeef]);
  expect(readIpDiscovery(request)).toBeNull();
  expect(readIpDiscovery(ipDiscoveryResponse(1,'203.0.113.9',50004))).toEqual({address:'203.0.113.9',port:50004});
  expect(sequenceDelta(65530,3)).toBe(9);
  expect(sequenceDelta(3,65530)).toBe(-9);
 });
});

describe('Opus without a codec library',()=>{
 it('reads packet durations from the TOC byte and knows silence frames',()=>{
  expect(opusPacketSamples(opusFrame(1))).toBe(960);
  expect(opusPacketSamples(Buffer.from([0xf8,0xff,0xfe]))).toBe(960);
  expect(opusPacketSamples(Buffer.from([(1<<3)|0]))).toBe(960);// SILK 20 ms
  expect(opusPacketSamples(Buffer.from([(3<<3)|1]))).toBe(2*2880);// SILK 60 ms, two frames
  expect(opusPacketSamples(Buffer.from([(16<<3)|3,4]))).toBe(4*120);// CELT 2.5 ms, four frames
  expect(isSilentOpus(Buffer.from([0xf8,0xff,0xfe]))).toBe(true);
  expect(isSilentOpus(opusFrame(1))).toBe(false);
 });

 it('wraps received packets in an Ogg Opus file that reads back the same and that native-voice recognises',()=>{
  const packets=Array.from({length:300},(_,index)=>index%7===0?Buffer.concat([Buffer.from([0xfc]),Buffer.alloc(299,index)]):opusFrame(index));// lacing over 255 bytes and several pages
  const file=oggOpus(packets);
  const back=oggPackets(file);
  expect(back.length).toBe(300);
  expect(back.every((packet,index)=>packet.equals(packets[index]!))).toBe(true);
  expect(sniffAudio(file)).toMatchObject({mimeType:'audio/ogg',seconds:6});
 });

 it('reads the packets of a CAF file by its packet table',()=>{
  // A minimal CAF as afconvert writes it: desc (opus, 960 frames per packet), pakt (variable sizes), data (edit count + packets).
  const packets=[opusFrame(1),Buffer.alloc(200,2),opusFrame(3)];
  const chunk=(type:string,body:Buffer)=>{const head=Buffer.alloc(12);head.write(type,0,'latin1');head.writeBigInt64BE(BigInt(body.length),4);return Buffer.concat([head,body]);};
  const desc=Buffer.alloc(32);desc.writeDoubleBE(48000,0);desc.write('opus',8,'latin1');desc.writeUInt32BE(0,16);desc.writeUInt32BE(960,20);desc.writeUInt32BE(2,24);
  const varint=(value:number)=>value<128?[value]:[0x80|(value>>7),value&0x7f];
  const table=Buffer.concat([Buffer.alloc(24),Buffer.from(packets.flatMap(packet=>varint(packet.length)))]);table.writeBigInt64BE(3n,0);
  const caf=Buffer.concat([Buffer.from('caff\u0000\u0001\u0000\u0000','latin1'),chunk('desc',desc),chunk('pakt',table),chunk('data',Buffer.concat([Buffer.alloc(4),...packets]))]);
  const read=cafPackets(caf);
  expect(read.map(packet=>packet.length)).toEqual([5,200,5]);
  expect(read[1]!.equals(packets[1]!)).toBe(true);
 });

 it('encodes audio to 20 ms stereo Opus packets with the local tool (afconvert on macOS, ffmpeg elsewhere), or says it has none',async()=>{
  expect(await new LocalOpusEncoder({path:'/nonexistent',platform:'linux'}).tool()).toBeNull();
  await expect(new LocalOpusEncoder({path:'/nonexistent',platform:'linux'}).encode({data:Buffer.alloc(10),name:'a.wav'})).rejects.toThrow(/ffmpeg/);
  const encoder=new LocalOpusEncoder();
  const tool=await encoder.tool();
  if(!tool)return;// Neither ffmpeg nor afconvert here: only the refusal above is checked.
  const directory=await mkdtemp(join(tmpdir(),'opus-'));
  try{
   // One second of a 440 Hz tone, 24 kHz mono 16-bit WAV.
   const rate=24000,samples=Buffer.alloc(rate*2);
   for(let index=0;index<rate;index++)samples.writeInt16LE(Math.round(8000*Math.sin(2*Math.PI*440*index/rate)),index*2);
   const header=Buffer.alloc(44);header.write('RIFF',0);header.writeUInt32LE(36+samples.length,4);header.write('WAVEfmt ',8);header.writeUInt32LE(16,16);header.writeUInt16LE(1,20);header.writeUInt16LE(1,22);header.writeUInt32LE(rate,24);header.writeUInt32LE(rate*2,28);header.writeUInt16LE(2,32);header.writeUInt16LE(16,34);header.write('data',36);header.writeUInt32LE(samples.length,40);
   const wav=join(directory,'tone.wav');await writeFile(wav,Buffer.concat([header,samples]));
   const packets=await encoder.encode({data:await readFile(wav),name:'tone.wav'});
   const total=packets.reduce((sum,packet)=>sum+opusPacketSamples(packet),0);
   expect(total).toBeGreaterThanOrEqual(48000);
   expect(total).toBeLessThan(48000+3*960);
   expect(packets.every(packet=>opusPacketSamples(packet)===960)).toBe(true);
   // Stereo: the TOC's s bit.
   expect(packets.every(packet=>(packet[0]!&0x04)!==0)).toBe(true);
   // What was encoded is decodable again by the same tool when it is afconvert (Ogg written by oggOpus).
   if(tool.kind==='afconvert'){
    const ogg=join(directory,'back.ogg'),out=join(directory,'back.wav');
    await writeFile(ogg,oggOpus(packets));
    const {execFileSync}=await import('node:child_process');
    execFileSync(tool.file,['-f','WAVE','-d','LEI16@48000',ogg,out]);
    await access(out);
    expect((await readFile(out)).length).toBeGreaterThan(48000*2*2);
   }
  }finally{await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});}
 },60000);
});

describe('voice call pieces',()=>{
 it('orders one speaker\'s packets by sequence across the 16-bit wrap and counts gaps and duplicates',()=>{
  const buffer=new JitterBuffer();
  for(const sequence of [65534,0,65535,2,1,1])buffer.push(sequence,Buffer.from([sequence&0xff]));
  expect(buffer.duplicates).toBe(1);
  const {packets,missing}=buffer.drain();
  expect(packets.map(packet=>packet[0])).toEqual([0xfe,0xff,0,1,2]);
  expect(missing).toBe(0);
  buffer.push(10,Buffer.from([10]));buffer.push(13,Buffer.from([13]));
  expect(buffer.drain().missing).toBe(2);
 });

 it('reads /voice join, leave and a bare channel; on/off/status stay with the spoken-answer switch',()=>{
  expect(parseVoiceCallCommand('/voice join')).toEqual({action:'join',channelId:null});
  expect(parseVoiceCallCommand('/voice join 1234567890')).toEqual({action:'join',channelId:'1234567890'});
  expect(parseVoiceCallCommand('/voice 1234567890')).toEqual({action:'join',channelId:'1234567890'});
  expect(parseVoiceCallCommand('/voice 참여 <#1234567890>')).toEqual({action:'join',channelId:'1234567890'});
  expect(parseVoiceCallCommand('/voice leave')).toEqual({action:'leave'});
  expect(parseVoiceCallCommand('/voice on')).toBeNull();
  expect(parseVoiceCallCommand('/voice')).toBeNull();
  // The slash command offers join/leave and a voice or Stage channel; its options read back as "/voice join <id>".
  const voice=(applicationCommands() as {name:string;options?:{name:string;type:number;choices?:{value:string}[];channel_types?:number[]}[]}[]).find(item=>item.name==='voice')!;
  expect(voice.options!.find(option=>option.name==='value')!.choices!.map(choice=>choice.value)).toEqual(['on','off','join','leave','consent','withdraw']);
  expect(voice.options!.find(option=>option.name==='channel')).toMatchObject({type:7,channel_types:[2,13]});
  const interaction=CommandInteraction.parse({id:'11111111',token:'t',type:2,channel_id:'22222222',guild_id:'33333333',user:{id:'44444444'},data:{name:'voice',options:[{name:'value',type:3,value:'join'},{name:'channel',type:7,value:'55555555'}]}});
  expect(commandMessage(interaction)).toBe('/voice join 55555555');
 });
});
