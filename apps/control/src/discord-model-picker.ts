import {NativeEffortSetting,type NativeEffortView,type NativeModelChoice,type NativeModelProvider} from '@agent-os/contracts/native-agent';

/**
 * `/model` without a value in Discord: a two-step form in one message.
 *  1. A select menu of the providers (accounts of one provider are one entry), with "기본 모델 따르기" first.
 *  2. Choosing a provider edits the same message into a select menu of that provider's models (newest and most capable first, the
 *     one in use marked) and a "‹ 프로바이더" button back to step 1.
 * A model choice is sent to the conversation as `/model <provider>/<model>` (or `/model default`), so it is applied and recorded like
 * a typed command. The message then says what is in use and offers an optional reasoning-effort menu ("자동" stays when untouched),
 * whose choice is sent as `/effort <level>`.
 * Every custom_id is a fixed short string and every value is at most 100 characters, within Discord's limits.
 */

export const providerPickId='model:provider',modelPickId='model:pick',effortPickId='model:effort',backId='model:back';
const ids=new Set([providerPickId,modelPickId,effortPickId,backId]);
const effortNames:Record<string,string>={auto:'자동',off:'끄기',minimal:'최소',low:'낮음',medium:'보통',high:'높음',xhigh:'최대'};
const note='-# 고르면 이 대화에 바로 적용됩니다. 계정이 여러 개인 프로바이더는 실행마다 한도가 먼저 초기화되는 계정을 씁니다.';

export interface ModelForm {text:string;choices?:readonly NativeModelChoice[]|undefined;providers?:readonly NativeModelProvider[]|undefined;effort?:NativeEffortView|undefined}
type Message={content:string;components:Record<string,unknown>[]};

const clip=(value:string,max:number)=>{
 if(value.length<=max)return value;
 let out='';
 for(const point of value){if(out.length+point.length>max-1)break;out+=point;}
 return out+'…';
};
/** "자동 (medium)", "high", or "xhigh → high" when the model cannot do the level set. */
export function effortName(view:NativeEffortView):string{
 if(view.setting==='auto')return '자동 ('+view.effective+')';
 return view.setting===view.effective?view.setting:view.setting+' → '+view.effective;
}
/** The providers of the form; from the flat choices when the answer has no provider list (an older agent). */
function providersOf(form:ModelForm):NativeModelProvider[]{
 if(form.providers)return [...form.providers];
 const out:NativeModelProvider[]=[];
 for(const choice of form.choices??[]){
  if(choice.value==='default')continue;
  const scope=choice.value.slice(0,Math.max(0,choice.value.indexOf('/')));
  if(!scope)continue;
  let provider=out.find(item=>item.value===scope);
  if(!provider){provider={value:scope,label:clip(choice.group||scope,100),description:'',current:false,models:[]};out.push(provider);}
  if(provider.models.length<25)provider.models.push(choice);
  if(choice.current)provider.current=true;
 }
 for(const provider of out)provider.description='모델 '+provider.models.length+'개';
 return out;
}
const defaultChoice=(form:ModelForm)=>form.choices?.find(choice=>choice.value==='default');
/** The first lines of the `/model` answer (what the conversation uses, the default) and the effort it gets. */
function head(form:ModelForm){
 const lines=form.text.split('\n').filter(line=>!form.effort||!line.startsWith('추론 강도:')).slice(0,2);
 if(form.effort?.reasoning)lines.push('추론 강도: '+effortName(form.effort)+' · 모든 대화 공통');
 return lines.join('\n');
}

/** Step 1: the providers. Null when there is nothing to choose from. */
export function modelMenu(form:ModelForm):Message|null{
 const providers=providersOf(form).slice(0,24),fallback=defaultChoice(form);
 if(!providers.length||(providers.length===1&&providers[0]!.models.length<2&&!fallback))return null;
 const using=providers.find(item=>item.current);
 const options=[
  ...fallback?[{label:'기본 모델 따르기',value:'default',description:clip(fallback.description,100),...fallback.current?{emoji:{name:'✅'}}:{}}]:[],
  ...providers.map(provider=>({label:clip(provider.label,100),value:provider.value,description:clip(provider.description||'모델 '+provider.models.length+'개',100),...provider.current?{emoji:{name:'✅'}}:{}})),
 ].slice(0,25);
 return {content:clip('🤖 **모델 선택** · 1단계: 프로바이더\n'+head(form)+'\n'+note,1900),components:[
  {type:1,components:[{type:3,custom_id:providerPickId,placeholder:clip('프로바이더 고르기'+(using?' (지금: '+using.label+')':''),150),min_values:1,max_values:1,options}]},
 ]};
}

/** Step 2: the models of the provider `scope`, and a button back to the providers. Null when the provider is not offered (any more). */
export function providerMenu(form:ModelForm,scope:string):Message|null{
 const provider=providersOf(form).find(item=>item.value===scope);
 if(!provider?.models.length)return null;
 const using=provider.models.find(model=>model.current);
 return {content:clip('🤖 **모델 선택** · 2단계: **'+provider.label+'**의 모델\n'+head(form)+'\n'+note,1900),components:[
  {type:1,components:[{type:3,custom_id:modelPickId,placeholder:clip(using?'지금: '+using.label:'모델 고르기',150),min_values:1,max_values:1,
   options:provider.models.slice(0,25).map(model=>({label:clip(model.label,100),value:model.value,...model.description?{description:clip(model.description,100)}:{},...model.current?{default:true}:{}}))}]},
  {type:1,components:[{type:2,style:2,custom_id:backId,label:'‹ 프로바이더'}]},
 ]};
}

/** The optional effort menu: "자동" (the model's default, named) and the levels the conversation's model supports. Null for a model without reasoning. */
export function effortMenu(view:NativeEffortView|undefined):Record<string,unknown>|null{
 if(!view?.reasoning)return null;
 const auto=view.setting==='auto'?view.effective:undefined;
 const levels=NativeEffortSetting.options.filter(level=>level==='auto'||view.supported.includes(level as never));
 return {type:1,components:[{type:3,custom_id:effortPickId,placeholder:'추론 강도 (선택) · 지금: '+effortName(view),min_values:1,max_values:1,
  options:levels.map(level=>({label:level==='auto'?'자동 (모델 기본값'+(auto?' · '+auto:'')+')':level+' · '+effortNames[level],value:level,...level==='auto'?{description:'모델마다 알맞은 기본 강도를 씁니다'}:{},...view.setting===level?{default:true}:{}}))}]};
}

export type ModelPick={kind:'provider';value:string}|{kind:'back';value:string}|{kind:'model'|'effort';value:string;message:string};
/** What an interaction with the form asks for, or null when it is not one of its components or the value is not valid. */
export function readModelPick(customId:string,values:readonly string[]|undefined):ModelPick|null{
 const value=values?.length===1?values[0]!:'';
 if(customId===backId)return {kind:'back',value:''};
 // "기본 모델 따르기" sits in the provider menu and applies at once.
 if(customId===providerPickId&&value==='default')return {kind:'model',value,message:'/model default'};
 if(customId===providerPickId&&/^[^\s/]{1,100}$/.test(value))return {kind:'provider',value};
 if(customId===modelPickId&&/^[^\s]{1,100}$/.test(value))return {kind:'model',value,message:'/model '+value};
 if(customId===effortPickId&&(NativeEffortSetting.options as readonly string[]).includes(value))return {kind:'effort',value,message:'/effort '+value};
 return null;
}
export const isModelPick=(customId:string)=>ids.has(customId);

/** The form once a choice was applied: what is in use now; after a model, the optional effort menu. */
export function pickedMessage(pick:{kind:'model'|'effort';value:string},current:NativeModelChoice|undefined,applied:boolean,detail:string,effort?:NativeEffortView):Message{
 if(!applied)return {content:('⚠️ '+(detail||'바꾸지 못했습니다.')).slice(0,1900),components:[]};
 if(pick.kind==='effort')return {content:'✅ 추론 강도: '+(effort?effortName(effort):pick.value+' ('+effortNames[pick.value]+')')+' · 모든 대화의 다음 작업부터',components:[]};
 const name=current?current.value==='default'?current.label+' ('+current.description+')':current.label+(current.group?' · '+current.group:''):pick.value;
 const menu=effortMenu(effort);
 return {content:clip('✅ 모델: '+name+(effort?.reasoning?'\n-# 추론 강도: '+effortName(effort)+(menu?' · 바꾸려면 아래에서 고르세요 (선택 사항)':''):''),1900),components:menu?[menu]:[]};
}
