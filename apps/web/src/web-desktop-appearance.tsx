import {useId} from 'react';
import {DesktopIcon} from './desktop-icons.tsx';
import {useWebDesktop,type DesktopTheme} from './web-desktop-context.tsx';
import {useColorScheme,type ColorScheme,type ColorSchemePreference} from './color-scheme.ts';

const presets:readonly {id:DesktopTheme;title:string;description:string}[]=[
 {id:'harbor',title:'블루 아워',description:'깊은 청색 하늘과 고요한 푸른 수면'},
 {id:'slate',title:'그래파이트',description:'차분한 먹빛 하늘과 회청색 수면'},
 {id:'mist',title:'미스트',description:'밝은 안개빛 하늘과 부드러운 청록 수면'},
];
export const desktopThemeTitle=(theme:DesktopTheme|undefined)=>presets.find(preset=>preset.id===theme)?.title;

const schemes:readonly {id:ColorSchemePreference;title:string;description:string}[]=[
 {id:'system',title:'시스템 따라가기',description:'기기(또는 Mac 앱)의 라이트·다크 설정을 따릅니다'},
 {id:'light',title:'라이트',description:'밝은 창과 어두운 글자'},
 {id:'dark',title:'다크',description:'어두운 창과 밝은 글자'},
];
const schemeTitle:Record<ColorScheme,string>={light:'라이트',dark:'다크'};
export function colorSchemeStatus(preference:ColorSchemePreference,scheme:ColorScheme){
 return preference==='system'?`시스템 따라가기 (지금 ${schemeTitle[scheme]})`:schemeTitle[scheme];
}
/** The 외형 item's live status in the settings list: the theme and the desktop's wallpaper. */
export function useAppearanceStatus(){
 const {preference,scheme}=useColorScheme(),wallpaper=desktopThemeTitle(useWebDesktop()?.theme);
 return colorSchemeStatus(preference,scheme)+(wallpaper?' · '+wallpaper:'');
}

/** A miniature window in one scheme: the island's data-color-scheme gives it that scheme's tokens whatever the page uses. */
function SchemeSample({scheme}:{scheme:ColorScheme}){
 return <span className="appearance-scheme-sample" data-color-scheme={scheme}><span className="appearance-scheme-bar"/><span className="appearance-scheme-line"/><span className="appearance-scheme-line"/><span className="appearance-scheme-button"/></span>;
}

export function AppearanceSettings(){
 const desktop=useWebDesktop();
 const group=useId(),schemeGroup=useId();
 const selected=presets.find(preset=>preset.id===desktop?.theme);
 const {preference,scheme,setPreference}=useColorScheme();
 return <section className="appearance-page" aria-labelledby="appearance-heading">
   <h2 id="appearance-heading">외형</h2>
   <p className="appearance-intro">앱 창과 메뉴의 테마(라이트·다크)와 공유 데스크톱의 배경화면을 선택하세요.</p>
   <fieldset className="appearance-options">
    <legend>테마</legend>
    <div className="appearance-schemes">
     {schemes.map(option=><label className="appearance-scheme" key={option.id}>
      <input type="radio" name={schemeGroup} value={option.id} checked={preference===option.id} onChange={()=>setPreference(option.id)}/>
      <span className="appearance-scheme-preview" aria-hidden="true">{option.id==='system'?<><SchemeSample scheme="light"/><SchemeSample scheme="dark"/></>:<SchemeSample scheme={option.id}/>}</span>
      <span className="appearance-preset-heading"><span>{option.title}</span><span className="appearance-choice-marker" aria-hidden="true"/></span>
      <span className="appearance-preset-description">{option.description}</span>
     </label>)}
    </div>
   </fieldset>
   <p className="appearance-selection" role="status">{colorSchemeStatus(preference,scheme)} 테마를 사용 중입니다. 이 브라우저(또는 앱)의 모든 창에 적용됩니다.</p>
   <fieldset className="appearance-options appearance-wallpapers" disabled={!desktop}>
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
   <div className="appearance-preference-note"><DesktopIcon name="desktop" size={20}/><p>테마는 이 브라우저 프로필(또는 Mac 앱)에 저장되어 데스크톱·모바일 화면과 따로 연 창이 함께 따릅니다. 배경화면은 연결된 모든 화면이 함께 보는 공유 데스크톱에 적용됩니다. macOS VM의 배경화면이나 에이전트 설정은 변경하지 않습니다.</p></div>
  </section>;
}
