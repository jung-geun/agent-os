import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {describe,expect,it} from 'vitest';
import {oldWidths,readAllowed,shellFiles,stylesheets,widthConditions} from './ui-adaptive-css.ts';

/** docs/ui-tokens.md "적응형 레이아웃": width steps only, and no screen width inside a window. The document's table lists what is left to move. */
const root=fileURLToPath(new URL('../..',import.meta.url)),sheets=stylesheets(root+'apps/web/src'),allowed=readAllowed(readFileSync(root+'docs/ui-tokens.md','utf8'));
const panelFiles=['agent-chat-panel.css','agent-chat-work.css','agent-chat-changes.css','agent-chat-repos.css','agent-chat-questions.css','agent-chat-now.css','agent-chat-task-graph.css','agent-chat-task-board.css','agent-chat-worktree.css','agent-chat-resume.css','project-todos.css'];

describe('adaptive layout: the width steps of docs/ui-tokens.md',()=>{
 it('reads every way of writing a width condition, and only width conditions',()=>{
  expect(widthConditions('@container side-panel (max-width:359px) and (min-width: 320px){a{b:c}}@media(max-width:700px){a{b:c}}')).toEqual({container:['max 359','min 320'],screen:['max 700']});
  expect(widthConditions('@media (720px <= width <= 983px){a{b:c}}@container (width < 500px){a{b:c}}@container (inline-size > 40em){a{b:c}}')).toEqual({container:['max 500','min 40em'],screen:['max 983','min 720']});
  expect(widthConditions('/* @media(max-width:1px){} */@media(prefers-reduced-motion:reduce){a{max-width:5px}}@media(max-height:760px){a{b:c}}')).toEqual({container:[],screen:[]});
 });
 it('refuses a width off the steps and a screen width inside a window; the shell may ask the screen',()=>{
  expect(oldWidths('tarsus-new.css','@container pane (max-width:500px){a{b:c}}@media(max-width:719px){a{b:c}}')).toEqual({container:['max 500'],screen:['max 719']});
  expect(oldWidths('tarsus-new.css','@container pane (max-width:479px){a{b:c}}@media(pointer:coarse){a{b:c}}')).toEqual({container:[],screen:[]});
  expect(oldWidths('desktop.css','@media(max-width:719px){a{b:c}}@media(max-width:900px){a{b:c}}')).toEqual({container:[],screen:['max 900']});
 });
 it('finds no old width outside the table, and no row the table no longer needs',()=>{
  const wrong:string[]=[],found=new Map(sheets.map(({file,css})=>[file,oldWidths(file,css)] as const));
  for(const [file,old] of found)for(const side of ['container','screen'] as const){
   const may=allowed.get(file)?.[side]??[];
   for(const value of old[side])if(!may.includes(value))wrong.push(`${file}: ${side==='screen'?'@media':'@container'} ${value} — use a step of docs/ui-tokens.md 적응형 레이아웃${side==='screen'&&!shellFiles.has(file)?', and the nearest container instead of the screen':''}`);
   for(const value of may)if(!old[side].includes(value))wrong.push(`${file}: ${side} ${value} is gone — take it out of the table in docs/ui-tokens.md`);
  }
  for(const file of allowed.keys())if(!found.has(file))wrong.push(file+': no such file — take its row out of docs/ui-tokens.md');
  expect(wrong).toEqual([]);
 });
 // The list may only get shorter: lower these with it. A new file is written with the steps instead of being added.
 it('lets the table only shrink',()=>{
  expect(allowed.size).toBeGreaterThan(0);
  expect(allowed.size).toBeLessThanOrEqual(60);
  expect([...allowed.values()].reduce((sum,row)=>sum+row.container.length+row.screen.length,0)).toBeLessThanOrEqual(121);
 });
 it('keeps the side panel free of old widths',()=>{for(const file of panelFiles)expect(allowed.has(file),file).toBe(false);});
});
