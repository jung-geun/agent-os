import {describe,expect,it} from 'vitest';
import {isMobileShell,mobileShellMaxWidth,mobileShellQuery} from '../../apps/web/src/mobile-shell.ts';
import {originDetails,originLabel} from '../../apps/web/src/agent-chat-model.ts';

describe('mobile shell breakpoint',()=>{
 it('puts phones and tablets up to 1024px on the mobile shell and wider screens on the desktop',()=>{
  expect(mobileShellMaxWidth).toBe(1024);
  expect(mobileShellQuery).toBe('(max-width:1024px)');
  for(const width of [320,390,450,768,820,1024])expect(isMobileShell(width)).toBe(true);
  for(const width of [1025,1099,1280,1440])expect(isMobileShell(width)).toBe(false);
 });
});

describe('chat channel line under the conversation title',()=>{
 it('names the platform of Telegram and Slack conversations, Discord otherwise',()=>{
  expect(originLabel({kind:'guild',channelId:'50000002',channelName:'agent-os',guildId:'31313131',guildName:"Example's 서버"})).toBe("Discord · Example's 서버 #agent-os");
  expect(originLabel({kind:'dm',channelId:'1',userName:'알렉스'})).toBe('Discord DM · 알렉스');
  expect(originLabel({kind:'dm',channelId:'1',userName:'알렉스',platform:'telegram'})).toBe('Telegram DM · 알렉스');
  expect(originLabel({kind:'guild',channelId:'C0123',channelName:'ops',guildId:'T0456',guildName:'Acme',platform:'slack'})).toBe('Slack · Acme #ops');
  expect(originDetails({kind:'guild',channelId:'C0123',channelName:'ops',guildId:'T0456',guildName:'Acme',platform:'slack'}).split('\n')).toEqual(['Slack 채널','워크스페이스: Acme (T0456)','채널: #ops (C0123)']);
 });
});
