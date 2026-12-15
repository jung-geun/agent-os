import {describe,expect,it} from 'vitest';
import {isMediatedCredential} from './provider-auth.ts';

describe('OpenShell static credential admission',()=>{
 it('accepts only exact alias-bound unsigned revision handles',()=>{
  expect(isMediatedCredential('OPENAI_API_KEY','openshell:resolve:env:OPENAI_API_KEY')).toBe(true);
  expect(isMediatedCredential('OPENAI_API_KEY','openshell:resolve:env:v18446744073709551615_OPENAI_API_KEY')).toBe(true);
  expect(isMediatedCredential('OPENAI_API_KEY','openshell:resolve:env:v18446744073709551616_OPENAI_API_KEY')).toBe(false);
  expect(isMediatedCredential('OPENAI_API_KEY','openshell:resolve:env:v12_ANTHROPIC_API_KEY')).toBe(false);
 });
 it('rejects real credentials, undeclared stable grants and unknown environment names',()=>{
  expect(isMediatedCredential('OPENAI_API_KEY','sk-not-a-real-key')).toBe(false);
  expect(isMediatedCredential('OPENAI_API_KEY','openshell:resolve:env:sstable_OPENAI_API_KEY')).toBe(false);
  expect(isMediatedCredential('NODE_OPTIONS','openshell:resolve:env:v1_NODE_OPTIONS')).toBe(false);
  expect(isMediatedCredential('ANTHROPIC_API_KEY','openshell:resolve:env:v01_ANTHROPIC_API_KEY')).toBe(false);
 });
});
