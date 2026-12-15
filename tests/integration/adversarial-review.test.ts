import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {describe,expect,it} from 'vitest';
import {modelFamily,pickReviewers,type ReviewCandidate} from '../../apps/control/src/adversarial-review.ts';

const dir=join(import.meta.dirname,'../../apps/control/src/adversarial-review-skill');
const claude:ReviewCandidate={id:'claude-sonnet-4-5',providerId:'anthropic'};
const gpt:ReviewCandidate={id:'gpt-5.2',providerId:'openai-codex'};
const gemini:ReviewCandidate={id:'gemini-3-pro',providerId:'google-gemini-cli'};

describe('modelFamily',()=>{
 it.each([
  ['claude-opus-5-5','anthropic'],['claude-sonnet-4-5','anthropic'],['anthropic/claude-haiku-4','anthropic'],['openrouter/anthropic/claude-x','anthropic'],
  ['gpt-5.2','openai'],['gpt-5.1-codex-max','openai'],['codex-mini-latest','openai'],['o3','openai'],['o4-mini','openai'],['openai/gpt-5','openai'],
  ['gemini-2.5-pro','google'],['gemini-3-pro-preview','google'],['google/gemini-3-flash','google'],
  ['anthropic','anthropic'],['openai-codex','openai'],['google-gemini-cli','google'],
  ['llama-3','other'],['grok-4','other'],['','other'],['orange-1','other'],
 ])('%s -> %s',(id,family)=>expect(modelFamily(id)).toBe(family));
 it('handles undefined',()=>expect(modelFamily(undefined)).toBe('other'));
});

describe('pickReviewers',()=>{
 it('three families: author claude gets gpt and gemini',()=>{
  const plan=pickReviewers('claude-opus-5-5',[claude,gpt,gemini]);
  expect(plan.reviewers.map(r=>r.family).sort()).toEqual(['google','openai']);
  expect(plan.crossFamily).toBe(true);expect(plan.crossCount).toBe(2);
 });
 it('author gpt gets gemini and claude; author gemini gets claude and gpt',()=>{
  expect(pickReviewers('gpt-5.2',[claude,gpt,gemini]).reviewers.map(r=>r.family).sort()).toEqual(['anthropic','google']);
  expect(pickReviewers('gemini-3-pro',[claude,gpt,gemini]).reviewers.map(r=>r.family).sort()).toEqual(['anthropic','openai']);
 });
 it('two families: one cross reviewer plus another model of the author family, never the author model itself',()=>{
  const plan=pickReviewers('claude-opus-5-5',[claude,{id:'claude-opus-5-5',providerId:'anthropic'},gpt]);
  expect(plan.reviewers.map(r=>r.model)).toEqual(['gpt-5.2','claude-sonnet-4-5']);
  expect(plan.crossCount).toBe(1);expect(plan.note).toContain('부분');
 });
 it('one family: not cross-reviewable, flagged',()=>{
  const plan=pickReviewers('claude-opus-5-5',[claude,{id:'claude-haiku-4',providerId:'anthropic'},{id:'claude-opus-5-5',providerId:'anthropic'}]);
  expect(plan.crossFamily).toBe(false);expect(plan.note).toContain('교차 리뷰 불가');
  expect(plan.reviewers.map(r=>r.model).sort()).toEqual(['claude-haiku-4','claude-sonnet-4-5']);
 });
 it('no candidates at all',()=>{const plan=pickReviewers('gpt-5',[]);expect(plan.reviewers).toEqual([]);expect(plan.note).toContain('후보 없음');});
 it('drained quota goes last, unavailable connections are skipped',()=>{
  const plan=pickReviewers('claude-opus-5-5',[{...gpt,quotaLeft:0},gemini,{id:'gpt-5.1',providerId:'openai',quotaLeft:0.4}]);
  expect(plan.reviewers.map(r=>r.model)).toEqual(['gemini-3-pro','gpt-5.1']);
  const skipped=pickReviewers('claude-opus-5-5',[{...gpt,available:false},gemini]);
  expect(skipped.reviewers.map(r=>r.model)[0]).toBe('gemini-3-pro');
  expect(skipped.crossCount).toBe(1);
 });
 it('only a drained cross model left: still used rather than same family',()=>{
  const plan=pickReviewers('claude-opus-5-5',[claude,{...gpt,quotaLeft:0}]);
  expect(plan.reviewers.map(r=>r.model)).toEqual(['gpt-5.2','claude-sonnet-4-5']);
 });
 it('API key and subscription accounts of one family count as one family, more quota wins',()=>{
  const plan=pickReviewers('gemini-3-pro',[{id:'gpt-5.2',providerId:'openai',connectionId:'key',quotaLeft:0.2},{id:'gpt-5.2',providerId:'openai-codex',connectionId:'sub',quotaLeft:0.9},claude]);
  expect(plan.reviewers.map(r=>r.family).sort()).toEqual(['anthropic','openai']);
  expect(plan.reviewers.find(r=>r.family==='openai')!.connectionId).toBe('sub');
 });
});

describe('adversarial-review SKILL.md',()=>{
 it('has frontmatter, required sections and the read-only rule',async()=>{
  const text=await readFile(join(dir,'SKILL.md'),'utf8');
  const match=/^---\nname: ([a-z0-9-]+)\ndescription: (.+)\n---\n/.exec(text);
  expect(match?.[1]).toBe('adversarial-review');
  expect(match![2]!.length).toBeGreaterThan(40);
  for(const part of ['spawn_agent','high','CONFIRMED','SUSPECTED','교차 리뷰 불가','2 rounds','DO NOT modify','반영 / 반박 / 보류','pickReviewers'])expect(text).toContain(part);
  expect(text.length).toBeLessThan(60000);
 });
});
