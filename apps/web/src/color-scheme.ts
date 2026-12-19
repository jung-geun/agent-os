import {useCallback,useSyncExternalStore} from 'react';

/**
 * The console's light/dark choice (설정 > 외형 > 테마). One value per browser profile: the desktop shell, the mobile shell and
 * every other window of the same origin (a chat window opened on its own, a second tab, the Mac app's windows) read the same
 * localStorage key and follow each other through the `storage` event. "system" (the default) follows prefers-color-scheme, which in
 * the Mac app is its own 모양 setting (WKWebView reports the app's appearance).
 *
 * The resolved scheme is written as `<html data-color-scheme="light|dark">`; style.css switches every token on that attribute.
 * index.html runs the same resolution inline before the first paint (no light flash on a dark screen): `colorSchemeBootScript`
 * below is that script, kept here so one test can check both stay the same.
 */
export type ColorSchemePreference='system'|'light'|'dark';
export type ColorScheme='light'|'dark';
export const colorSchemePreferences:readonly ColorSchemePreference[]=['system','light','dark'];
export const colorSchemeStorageKey='agent-os.color-scheme.v1';
export const prefersDarkQuery='(prefers-color-scheme: dark)';
/** The browser bar / status bar colour (meta theme-color) per scheme: light keeps the manifest's theme_color, dark is the dark --bg. */
export const themeColors:Record<ColorScheme,string>={light:'#edf3f9',dark:'#121417'};
const changeEvent='agent-os:color-scheme';

/** The inline script of index.html (classic script, no imports): same key, same rule as `resolveColorScheme`. */
export const colorSchemeBootScript=`try{var p=localStorage.getItem('${colorSchemeStorageKey}'),d=p==='dark'||p!=='light'&&matchMedia('${prefersDarkQuery}').matches;document.documentElement.setAttribute('data-color-scheme',d?'dark':'light');var m=document.querySelector('meta[name="theme-color"]');if(m)m.content=d?'${themeColors.dark}':'${themeColors.light}'}catch(e){}`;

export function parseColorSchemePreference(value:unknown):ColorSchemePreference{
 return value==='light'||value==='dark'?value:'system';
}
export function resolveColorScheme(preference:ColorSchemePreference,systemDark:boolean):ColorScheme{
 return preference==='system'?(systemDark?'dark':'light'):preference;
}
function storage():Storage|null{try{return typeof localStorage==='undefined'?null:localStorage;}catch{return null;}}
export function readColorSchemePreference(store:Pick<Storage,'getItem'>|null=storage()):ColorSchemePreference{
 try{return parseColorSchemePreference(store?.getItem(colorSchemeStorageKey));}catch{return 'system';}
}
function systemDark(){return typeof window!=='undefined'&&typeof window.matchMedia==='function'&&window.matchMedia(prefersDarkQuery).matches;}
export function currentColorScheme():ColorScheme{return resolveColorScheme(readColorSchemePreference(),systemDark());}

/** Writes the scheme on the document root (data-color-scheme) and the browser bar colour. */
export function applyColorScheme(scheme:ColorScheme,doc:Document|undefined=typeof document==='undefined'?undefined:document){
 if(!doc)return;
 const root=doc.documentElement;
 if(root.getAttribute('data-color-scheme')!==scheme)root.setAttribute('data-color-scheme',scheme);
 for(const meta of doc.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'))meta.content=themeColors[scheme];
}

// When storage refuses writes (private mode), the choice still holds for this page.
let memory:ColorSchemePreference|null=null;
function preferenceNow(){return memory??readColorSchemePreference();}

/** Saves the choice for this browser profile and applies it here; other windows of the origin follow through `storage`. */
export function setColorSchemePreference(preference:ColorSchemePreference){
 const store=storage();
 memory=null;
 try{if(preference==='system')store?.removeItem(colorSchemeStorageKey);else store?.setItem(colorSchemeStorageKey,preference);}catch{/* private mode: this window only */memory=preference;}
 if(!store)memory=preference;
 applyColorScheme(resolveColorScheme(preference,systemDark()));
 if(typeof window!=='undefined')window.dispatchEvent(new Event(changeEvent));
}

/**
 * Keeps the root attribute right after load: a saved choice changed in another window, and the system scheme changing while the
 * choice is "system". Called once by main.tsx; returns the uninstaller (tests).
 */
export function installColorSchemeSync():()=>void{
 if(typeof window==='undefined')return()=>undefined;
 const apply=()=>applyColorScheme(resolveColorScheme(preferenceNow(),systemDark()));
 apply();
 const media=typeof window.matchMedia==='function'?window.matchMedia(prefersDarkQuery):null;
 const onStorage=(event:StorageEvent)=>{if(event.key===null||event.key===colorSchemeStorageKey){memory=null;apply();window.dispatchEvent(new Event(changeEvent));}};
 media?.addEventListener('change',apply);window.addEventListener('storage',onStorage);
 return()=>{media?.removeEventListener('change',apply);window.removeEventListener('storage',onStorage);};
}

function subscribe(onChange:()=>void){
 if(typeof window==='undefined')return()=>undefined;
 const media=typeof window.matchMedia==='function'?window.matchMedia(prefersDarkQuery):null;
 window.addEventListener(changeEvent,onChange);window.addEventListener('storage',onChange);media?.addEventListener('change',onChange);
 return()=>{window.removeEventListener(changeEvent,onChange);window.removeEventListener('storage',onChange);media?.removeEventListener('change',onChange);};
}
const snapshot=()=>preferenceNow()+'|'+(systemDark()?'dark':'light');

/** The saved choice, what it resolves to now, and the setter, for the settings page. */
export function useColorScheme(){
 const value=useSyncExternalStore(subscribe,snapshot,()=>'system|light');
 const [preference,system]=value.split('|') as [ColorSchemePreference,ColorScheme];
 const set=useCallback((next:ColorSchemePreference)=>setColorSchemePreference(next),[]);
 return {preference,scheme:resolveColorScheme(preference,system==='dark'),systemScheme:system,setPreference:set};
}
