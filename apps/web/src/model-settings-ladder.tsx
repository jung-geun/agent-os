import type {ReactNode} from 'react';
import './model-settings-ladder.css';

export const modelSteps=['light','standard','heavy','frontier'] as const;
export type ModelStep=typeof modelSteps[number];

/** Shared, text-labelled picture; the settings page adds the server's current picks to each step. */
export function ModelSettingsLadder({mode,allowFrontier=false,children}:{mode:'progressive'|'fixed';allowFrontier?:boolean;children?:(tier:ModelStep)=>ReactNode}){
 return <figure className="model-ladder" data-models={!!children||undefined}>
  <figcaption className="model-ladder-caption">
   <span className="model-ladder-path"><strong>실패하면</strong> <span>더 깊이 생각</span><span aria-hidden="true">→</span> <span>{mode==='fixed'?'한 등급만 올림':'다음 등급'}</span></span>
   <small>{allowFrontier?'frontier에서 바로 시작할 수 있어요.':'frontier는 낮은 등급에서 실패한 뒤에만 써요.'}</small>
  </figcaption>
  <ol className="model-ladder-steps" aria-label="낮은 등급부터 높은 등급까지">
   {modelSteps.map((tier,index)=><li key={tier} data-step={tier}>
    <div className="model-ladder-rung"><span className="model-ladder-number" aria-hidden="true">{index+1}</span><strong>{tier}</strong></div>
    {children?.(tier)}
   </li>)}
  </ol>
 </figure>;
}
