import {useId} from 'react';
import {DesktopIcon} from './desktop-icons.tsx';
import {useWebDesktop,type DesktopTheme} from './web-desktop-context.tsx';

const presets:readonly {id:DesktopTheme;title:string;description:string}[]=[
 {id:'harbor',title:'블루 아워',description:'깊은 청색 하늘과 고요한 푸른 수면'},
 {id:'slate',title:'그래파이트',description:'차분한 먹빛 하늘과 회청색 수면'},
 {id:'mist',title:'미스트',description:'밝은 안개빛 하늘과 부드러운 청록 수면'},
];
export const desktopThemeTitle=(theme:DesktopTheme|undefined)=>presets.find(preset=>preset.id===theme)?.title;

export function AppearanceSettings(){
 const desktop=useWebDesktop();
 const group=useId();
 const selected=presets.find(preset=>preset.id===desktop?.theme);
 return <section className="appearance-page" aria-labelledby="appearance-heading">
   <h2 id="appearance-heading">외형</h2>
   <p className="appearance-intro">배경화면을 선택하세요. 앱 창은 읽기 편한 밝은 화면으로 유지됩니다.</p>
   <fieldset className="appearance-options" disabled={!desktop}>
    <legend>배경화면</legend>
    <div className="appearance-presets" style={{gridTemplateColumns:'repeat(auto-fit,minmax(min(100%,210px),1fr))'}}>
     {presets.map(preset=><label className="appearance-preset" key={preset.id}>
      <input type="radio" name={group} value={preset.id} checked={desktop?.theme===preset.id} onChange={()=>desktop?.setTheme(preset.id)}/>
      <span className="appearance-preview" data-theme={preset.id} aria-hidden="true">
       <span className="appearance-preview-bar"/>
       <span className="appearance-preview-shortcuts"><DesktopIcon name="external-agents" size={17}/><DesktopIcon name="macos-vm" size={17}/><DesktopIcon name="agents" size={17}/></span>
       <span className="appearance-preview-window"><span/><span/><span/></span>
       <span className="appearance-preview-dock"/>
      </span>
      <span className="appearance-preset-heading"><span>{preset.title}</span><span className="appearance-choice-marker" aria-hidden="true"/></span>
      <span className="appearance-preset-description">{preset.description}</span>
     </label>)}
    </div>
   </fieldset>
   <p className="appearance-selection" role="status">{selected?`${selected.title} 배경화면을 사용 중입니다.`:'데스크톱 안에서 외형 설정을 열면 배경화면을 변경할 수 있습니다.'}</p>
   <div className="appearance-preference-note"><DesktopIcon name="desktop" size={20}/><p>연결된 모든 화면이 함께 보는 공유 데스크톱에 적용됩니다. macOS VM의 배경화면이나 에이전트 설정은 변경하지 않습니다.</p></div>
  </section>;
}
