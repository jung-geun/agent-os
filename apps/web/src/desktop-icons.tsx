import type {ReactNode} from 'react';
import type {DesktopIconName} from './web-desktop-apps.ts';

const computerIcon=<><rect x="3" y="4" width="26" height="20" rx="2"/><path d="M11 29h10m-5-5v5M8 9h4m-4 5h4"/></>;
const icons:Record<DesktopIconName,ReactNode>={
 agents:<><rect x="8" y="7" width="16" height="14" rx="4" fill="currentColor" fillOpacity=".12"/><path d="M16 3v4M5 12H3v6h2m22-6h2v6h-2M12 25v4m8-4v4M12 16h.01M20 16h.01M13 20h6"/><circle cx="12" cy="13" r=".75" fill="currentColor"/><circle cx="20" cy="13" r=".75" fill="currentColor"/></>,
 'external-agents':<><circle cx="16" cy="8" r="4"/><circle cx="7" cy="25" r="4"/><circle cx="25" cy="25" r="4"/><path d="m14 12-5 9m9-9 5 9M11 25h10"/></>,
 'agent-screen':computerIcon,
 'task-console':<><path d="M5 6h22a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H15l-6 5v-5H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z"/><path d="M9 12h14M9 17h9"/></>,
 'control-panel':<><path d="M5 8h22M5 16h22M5 24h22"/><rect x="9" y="5" width="5" height="6" rx="1" fill="var(--icon-knob, #fff)"/><rect x="20" y="13" width="5" height="6" rx="1" fill="var(--icon-knob, #fff)"/><rect x="11" y="21" width="5" height="6" rx="1" fill="var(--icon-knob, #fff)"/></>,
 library:<><rect x="4" y="5" width="6" height="23" rx="1.5" fill="currentColor" fillOpacity=".12"/><rect x="12" y="5" width="6" height="23" rx="1.5"/><path d="m21 7 5-1 4 21-5 1ZM6 10h2m6 0h2M6 23h2m6 0h2"/></>,
 'agent-vault':<><rect x="4" y="5" width="24" height="22" rx="3" fill="currentColor" fillOpacity=".12"/><path d="M4 11h24M9 16h6m-6 5h9"/><circle cx="22" cy="19" r="3"/><path d="M22 16v-1m0 8v1"/></>,
 tasks:<><rect x="6" y="5" width="21" height="24" rx="2"/><rect x="11" y="3" width="11" height="5" rx="1.5" fill="var(--icon-knob, #fff)"/><path d="m10 15 2 2 3-4m3 3h5m-13 7h3m5 0h5"/></>,
 'resource-monitor':<><rect x="3" y="4" width="26" height="24" rx="3"/><path d="M3 11h26M7 21h4l3-7 4 11 3-7h4"/></>,
 'usage-stats':<><path d="M4 28h24"/><rect x="6" y="16" width="5" height="9" rx="1" fill="currentColor" fillOpacity=".12"/><rect x="13.5" y="9" width="5" height="16" rx="1" fill="currentColor" fillOpacity=".12"/><rect x="21" y="5" width="5" height="20" rx="1" fill="currentColor" fillOpacity=".12"/></>,
 activity:<><path d="M4 27h24"/><rect x="5" y="18" width="4" height="6" rx="1" fill="currentColor" fillOpacity=".12"/><rect x="11" y="13" width="4" height="11" rx="1" fill="currentColor" fillOpacity=".12"/><circle cx="22" cy="12" r="7"/><path d="M22 8.5V12l2.5 1.5"/></>,
 automations:<><circle cx="13" cy="16" r="9" fill="currentColor" fillOpacity=".12"/><path d="M13 11v5l3 2"/><path d="m22 5-3 7h5l-4 8" strokeLinejoin="round"/><path d="M26 22a6 6 0 0 1-3 5"/></>,
 'tools-skills':<><path d="M19 4a6 6 0 0 0-5 8.5L5 21.5a2.5 2.5 0 0 0 3.5 3.5l9-9A6 6 0 0 0 26 11l-3.5 3.5-3.5-1-1-3.5L21.5 6.5A6 6 0 0 0 19 4Z" fill="currentColor" fillOpacity=".12"/><path d="M20 22l3 3 5-6"/></>,
 docker:<><path d="M4 16h24c-1 7-6 11-14 11-6 0-9-4-10-11Z" fill="currentColor" fillOpacity=".12"/><path d="M8 12h4v4H8Zm5 0h4v4h-4Zm5 0h4v4h-4Zm-5-5h4v5h-4Zm9 4c2-2 4-1 5 0-1 2-2 3-4 3"/></>,
 folder:<><path d="M3 10V7a2 2 0 0 1 2-2h7l3 4h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" fill="currentColor" fillOpacity=".18"/><path d="M3 12h26"/></>,
 document:<><path d="M7 3h12l7 7v19H7Z"/><path d="M19 3v7h7M11 15h11m-11 5h11m-11 5h7"/></>,
 download:<><path d="M16 3v18m-7-7 7 7 7-7M5 22v6h22v-6"/></>,
 upload:<><path d="M16 22V4m-7 7 7-7 7 7M5 22v6h22v-6"/></>,
 back:<path d="m19 7-9 9 9 9M10 16h17"/>,
 refresh:<><path d="M27 13A11 11 0 1 0 26 23M27 5v8h-8"/></>,
 grid:<><rect x="4" y="4" width="9" height="9" rx="1.5"/><rect x="19" y="4" width="9" height="9" rx="1.5"/><rect x="4" y="19" width="9" height="9" rx="1.5"/><rect x="19" y="19" width="9" height="9" rx="1.5"/></>,
 list:<><path d="M13 8h15M13 16h15M13 24h15"/><rect x="4" y="6" width="4" height="4" rx="1"/><rect x="4" y="14" width="4" height="4" rx="1"/><rect x="4" y="22" width="4" height="4" rx="1"/></>,
 search:<><circle cx="14" cy="14" r="9"/><path d="m21 21 7 7"/></>,
 launcher:<><rect x="4" y="4" width="9" height="9" rx="2" fill="currentColor" fillOpacity=".2"/><rect x="19" y="4" width="9" height="9" rx="2"/><rect x="4" y="19" width="9" height="9" rx="2"/><rect x="19" y="19" width="9" height="9" rx="2" fill="currentColor" fillOpacity=".2"/></>,
 minimize:<path d="M7 23h18"/>,
 maximize:<rect x="6" y="6" width="20" height="20" rx="1"/>,
 restore:<><path d="M12 6h14v14M12 6v4m14 10h-4"/><rect x="5" y="12" width="15" height="15" rx="1"/></>,
 close:<path d="m8 8 16 16M24 8 8 24"/>,
 desktop:computerIcon,
 'macos-vm':computerIcon,
 stop:<rect x="6" y="6" width="20" height="20" rx="3" fill="currentColor" fillOpacity=".2"/>,
 chevron:<path d="m11 6 10 10-10 10"/>,
 appearance:<><rect x="3" y="4" width="26" height="24" rx="3"/><circle cx="22" cy="11" r="3"/><path d="m3 23 8-10 8 10 4-5 6 8"/></>,
 user:<><circle cx="16" cy="10" r="6"/><path d="M5 29v-3a11 11 0 0 1 22 0v3"/></>,
 more:<><circle cx="6" cy="16" r="1.5" fill="currentColor"/><circle cx="16" cy="16" r="1.5" fill="currentColor"/><circle cx="26" cy="16" r="1.5" fill="currentColor"/></>,
 subscription:<><rect x="3" y="7" width="26" height="18" rx="2.5" fill="currentColor" fillOpacity=".12"/><path d="M3 12h26M8 20h6"/></>,
 'model-connections':<><path d="M12 3v6m8-6v6M8 9h16v6a8 8 0 0 1-16 0Z" fill="currentColor" fillOpacity=".12"/><path d="M16 23v6m-5 0h10"/></>,
 provider:<><path d="M12 3v6m8-6v6M8 9h16v6a8 8 0 0 1-16 0Z" fill="currentColor" fillOpacity=".12"/><path d="M16 23v6"/></>,
 channels:<><path d="M4 6h17a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9l-5 4v-4H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z" fill="currentColor" fillOpacity=".12"/><path d="M26 12h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-1v4l-5-4h-6a2 2 0 0 1-2-2v-1"/></>,
 gauge:<><path d="M4 23a12 12 0 1 1 24 0"/><path d="m16 23 6-8M4 27h24"/><circle cx="16" cy="23" r="1.5" fill="currentColor"/></>,
 terminal:<><rect x="3" y="5" width="26" height="22" rx="2.5"/><path d="m8 12 5 4-5 4m8 1h7"/></>,
 vault:<><rect x="4" y="4" width="24" height="24" rx="2.5" fill="currentColor" fillOpacity=".12"/><circle cx="17" cy="16" r="5"/><path d="M17 11v2m0 6v2m-5-5h2m6 0h2M8 11v3m0 4v3"/></>,
 link:<><path d="M14 18a5 5 0 0 0 7 0l5-5a5 5 0 0 0-7-7l-2 2"/><path d="M18 14a5 5 0 0 0-7 0l-5 5a5 5 0 0 0 7 7l2-2"/></>,
 wrench:<><path d="M20 4a7 7 0 0 0-6 10L4 24a3 3 0 0 0 4 4l10-10a7 7 0 0 0 10-6l-4 4-4-1-1-4 4-4a7 7 0 0 0-3-1Z" fill="currentColor" fillOpacity=".12"/></>,
};

export function DesktopIcon({name,size=24,className}:{name:DesktopIconName;size?:number;className?:string}){
 return <svg className={className} width={size} height={size} viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{icons[name]}</svg>;
}
