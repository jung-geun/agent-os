import {describe,expect,it,vi} from 'vitest';
import {GuestCooldown,guestDecision,guestSessionKey,guestSettingRows,routeIncoming} from '../../apps/control/src/channel-guest.ts';

const base={isAllowedUser:false,isManager:false,mentioned:false};
describe('guestDecision',()=>{
 it('off ignores strangers, keeps allowed roles',()=>{
  expect(guestDecision({...base,access:'off',mentioned:true})).toBe('ignore');
  expect(guestDecision({...base,access:'off',isAllowedUser:true})).toBe('member');
  expect(guestDecision({...base,access:'off',isAllowedUser:true,isManager:true})).toBe('manager');
 });
 it('mention / open',()=>{
  expect(guestDecision({...base,access:'mention'})).toBe('ignore');
  expect(guestDecision({...base,access:'mention',mentioned:true})).toBe('guest');
  expect(guestDecision({...base,access:'open'})).toBe('guest');
 });
 it('channel override and cooldown',()=>{
  expect(guestDecision({...base,access:'off',channelGuest:'open'})).toBe('guest');
  expect(guestDecision({...base,access:'open',channelGuest:'off'})).toBe('ignore');
  expect(guestDecision({...base,access:'open',cooldownUntil:2000,now:1000})).toBe('ignore');
  expect(guestDecision({...base,access:'open',cooldownUntil:500,now:1000})).toBe('guest');
  expect(guestDecision({...base,access:'open',cooldownUntil:2000,now:1000,isAllowedUser:true})).toBe('member');
 });
});
describe('GuestCooldown',()=>{
 it('3 blocks in 10 minutes trip and notify once',()=>{
  const trip=vi.fn();const c=new GuestCooldown(()=>30,trip);
  expect(c.recordBlock('u',0)).toBeUndefined();
  expect(c.recordBlock('u',60_000)).toBeUndefined();
  expect(c.recordBlock('u',120_000)).toBe(120_000+30*60_000);
  expect(trip).toHaveBeenCalledTimes(1);
  expect(c.until('u',200_000)).toBeDefined();
  expect(c.recordBlock('u',300_000)).toBeUndefined();
  expect(trip).toHaveBeenCalledTimes(1);
  expect(c.until('u',120_000+30*60_000)).toBeUndefined();
 });
 it('slow blocks do not trip; 0 minutes disables',()=>{
  const c=new GuestCooldown(()=>30);
  for(let i=0;i<5;i++)expect(c.recordBlock('u',i*11*60_000)).toBeUndefined();
  const off=new GuestCooldown(()=>0);
  for(let i=0;i<5;i++)expect(off.recordBlock('u',i)).toBeUndefined();
 });
});
describe('sessions and routing (§7-6)',()=>{
 it('guest session key is per user',()=>{
  expect(guestSessionKey('discord:1','7')).not.toBe(guestSessionKey('discord:1','8'));
  expect(guestSessionKey('discord:1','7')).not.toBe('discord:1');
 });
 it('lower roles never steer into higher runs',()=>{
  expect(routeIncoming({runningRunRole:'owner',incomingRole:'guest'})).toBe('queue-separate');
  expect(routeIncoming({runningRunRole:'manager',incomingRole:'member'})).toBe('queue-separate');
  expect(routeIncoming({runningRunRole:'member',incomingRole:'manager'})).toBe('steer');
  expect(routeIncoming({runningRunRole:'guest',incomingRole:'guest'})).toBe('steer');
  expect(routeIncoming({runningRunRole:null,incomingRole:'guest'})).toBe('steer');
 });
});
describe('settings rows',()=>{
 it('three channels',()=>{
  expect(guestSettingRows.map(r=>r.key)).toContain('slack.guestAccess');
  expect(guestSettingRows.find(r=>r.key==='discord.guestAccess')).toMatchObject({default:'off',approvalToEnable:true});
  expect(guestSettingRows.find(r=>r.key==='telegram.guestCooldownMinutes')).toMatchObject({default:30,min:0,max:1440});
 });
});
