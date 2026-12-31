import {createNodeLlmRuntime} from '@openclaw/ai';
import {registerBuiltInApiProviders} from '@openclaw/ai/providers';
import {expect,it} from 'vitest';
import {withNativePromptCacheBoundary} from '../../apps/control/src/native-prompt.ts';
import {nativeSpec} from './native-model.ts';

const model={...nativeSpec,baseUrl:'https://api.anthropic.com'};
const standing='Standing instructions for this environment.';

type Block={text:string;cache_control?:{type:string;ttl?:string}};
type Payload={system:Block[];tools:unknown[];messages:unknown[]};
async function serialize(suffix:string,cacheRetention:'long'|'none'='long'){
 const runtime=createNodeLlmRuntime();
 registerBuiltInApiProviders(runtime.registry);
 let payload:Payload|undefined;
 const systemPrompt=withNativePromptCacheBoundary(model,standing+'\n'+suffix,standing);
 const reply=await runtime.streamSimple(model,{
  systemPrompt,messages:[{role:'user',content:'Synthetic request',timestamp:1}],tools:[{name:'lookup',description:'Synthetic tool',parameters:{type:'object',properties:{}}}],
 },{apiKey:['example','fixture'].join('-'),cacheRetention,onPayload(value){payload=structuredClone(value) as Payload;throw new Error('Stop before network dispatch');}}).result();
 expect(reply.errorMessage).toContain('Stop before network dispatch');
 expect(payload).toBeDefined();
 return payload!;
}

it('reuses the same Anthropic system breakpoint when run-specific instructions change',async()=>{
 const [a,b]=await Promise.all([serialize('Memory A'),serialize('Memory B')]);
 expect(a.system[0]).toMatchObject({text:standing,cache_control:{type:'ephemeral',ttl:'1h'}});
 expect(a.system[0]).toEqual(b.system[0]);
 expect(a.system[1]).toEqual({type:'text',text:'Memory A'});
 expect(b.system[1]).toEqual({type:'text',text:'Memory B'});
 expect(JSON.stringify(a)).not.toContain('OPENCLAW_CACHE_BOUNDARY');
 expect(JSON.stringify(a).match(/"cache_control"/g)?.length).toBeLessThanOrEqual(4);
 expect(JSON.stringify(a.messages)).toContain('cache_control');
});

it('does not mark non-Anthropic routes or prompts whose standing prefix was replaced',()=>{
 expect(withNativePromptCacheBoundary({...model,provider:'proxy'},standing+'\nTail',standing)).toBe(standing+'\nTail');
 expect(withNativePromptCacheBoundary(model,'New instructions',standing)).toBe('New instructions');
 expect(withNativePromptCacheBoundary(model,standing,standing)).toBe(standing);
});

it('strips the boundary without adding a breakpoint when caching is disabled',async()=>{
 const payload=await serialize('Memory A','none');
 expect(payload.system).toEqual([{type:'text',text:standing+'\n\nMemory A'}]);
 expect(JSON.stringify(payload)).not.toMatch(/cache_control|OPENCLAW_CACHE_BOUNDARY/);
});
