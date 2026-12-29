import figmaIcon from './assets/connector-icons/figma.svg';
import linearIcon from './assets/connector-icons/linear.svg';
import supabaseIcon from './assets/connector-icons/supabase.svg';
import type {McpConnectorId} from '@agent-os/contracts/mcp-connectors';
import type {ReactNode} from 'react';

/*
 * Icons of the MCP connector cards and dialogs. Only vetted official brand assets are used; other services retain neutral shapes.
 * Every icon is a 40×40 tile; `connected` adds a green check badge except on brand assets, keeping their clear space unobstructed.
 * The tiles keep their own light fill in both themes (like app icons), with a border token so they stand off a dark window.
 */

export type ConnectorIconId=McpConnectorId|'custom-remote'|'custom-stdio'|'custom-import'|'custom';

const tile=(fill:string,children:ReactNode)=><><rect x="0.5" y="0.5" width="39" height="39" rx="9" fill={fill}/>{children}</>;
const letter=(label:string,color:string)=>tile(color,<text x="20" y="25" textAnchor="middle" fontSize="15" fontWeight="700" fontFamily="system-ui,sans-serif" fill="#fff">{label}</text>);
const shapes:Record<ConnectorIconId,ReactNode>={
 // Figma requires clear space equal to the mark's height; its asset includes generous whitespace.
 figma:tile('#fff',<image href={figmaIcon} x="6" y="6" width="28" height="28"/>),
 sentry:letter('Se','#533884'),supabase:tile('#fff',<image href={supabaseIcon} x="9" y="9" width="22" height="22"/>),
 linear:tile('#fff',<image href={linearIcon} x="10" y="10" width="20" height="20"/>),cloudflare:letter('Cf','#a04d08'),stripe:letter('St','#5345b0'),
 'google-workspace':tile('#fff',<><rect x="9" y="9" width="10" height="10" rx="2.5" fill="#4285f4"/><rect x="21" y="9" width="10" height="10" rx="2.5" fill="#ea4335"/><rect x="9" y="21" width="10" height="10" rx="2.5" fill="#34a853"/><rect x="21" y="21" width="10" height="10" rx="2.5" fill="#fbbc04"/></>),
 'google-ads':letter('Ad','#185abc'),adsense:letter('As','#14794a'),colab:letter('Co','#a64f00'),
 // A page with a bold N.
 notion:tile('#ffffff',<><rect x="9" y="7.5" width="22" height="25" rx="3" fill="#fff" stroke="#191919" strokeWidth="2.4"/><path d="M15 26V14l10 12V14" fill="none" stroke="#191919" strokeWidth="2.6" strokeLinejoin="round" strokeLinecap="round"/></>),
 // Four tiles in Google's colours: a suite of apps.
 gog:tile('#ffffff',<><rect x="9" y="9" width="10" height="10" rx="2.5" fill="#4285f4"/><rect x="21" y="9" width="10" height="10" rx="2.5" fill="#ea4335"/><rect x="9" y="21" width="10" height="10" rx="2.5" fill="#34a853"/><rect x="21" y="21" width="10" height="10" rx="2.5" fill="#fbbc04"/></>),
 // A calendar page.
 'google-calendar':tile('#ffffff',<><rect x="9" y="10" width="22" height="21" rx="3" fill="#fff" stroke="#1a73e8" strokeWidth="2.2"/><rect x="9" y="10" width="22" height="6" rx="2" fill="#1a73e8"/><text x="20" y="28" textAnchor="middle" fontSize="10" fontWeight="700" fontFamily="system-ui,sans-serif" fill="#1a73e8">31</text></>),
 // A cloud.
 'google-cloud':tile('#ffffff',<path d="M14 28h13.5a5.5 5.5 0 0 0 .6-10.97A7.5 7.5 0 0 0 13.6 18.7 4.7 4.7 0 0 0 14 28z" fill="none" stroke="#4285f4" strokeWidth="2.6" strokeLinejoin="round"/>),
 // A house with a dot inside (a device).
 'google-home':tile('#ffffff',<><path d="M10 19.5 20 11l10 8.5V30H10z" fill="none" stroke="#4285f4" strokeWidth="2.6" strokeLinejoin="round"/><circle cx="20" cy="23.5" r="2.6" fill="#34a853"/></>),
 // Stacked servers on red: an infrastructure cloud.
 afterglow:tile('#da1a32',<><rect x="10" y="10" width="20" height="8" rx="2" fill="none" stroke="#fff" strokeWidth="2.2"/><rect x="10" y="22" width="20" height="8" rx="2" fill="none" stroke="#fff" strokeWidth="2.2"/><circle cx="14.5" cy="14" r="1.5" fill="#fff"/><circle cx="14.5" cy="26" r="1.5" fill="#fff"/></>),
 // An orange house.
 'apple-home':tile('#ff9f0a',<path d="M9.5 20 20 11l10.5 9M13 18v12h14V18" fill="none" stroke="#fff" strokeWidth="2.8" strokeLinejoin="round" strokeLinecap="round"/>),
 // A globe with a link: a server at an address.
 'custom-remote':tile('#eef2f6',<><circle cx="20" cy="20" r="10" fill="none" stroke="#3d5468" strokeWidth="2.2"/><path d="M10 20h20M20 10c-4 4-4 16 0 20M20 10c4 4 4 16 0 20" fill="none" stroke="#3d5468" strokeWidth="1.8"/></>),
 // A terminal prompt.
 'custom-stdio':tile('#253447',<path d="M12 15l5 5-5 5M20 26h8" fill="none" stroke="#fff" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"/>),
 // A file with an arrow in.
 'custom-import':tile('#eef2f6',<><path d="M13 9h10l5 5v17H13z" fill="#fff" stroke="#3d5468" strokeWidth="2" strokeLinejoin="round"/><path d="M20.5 17v9M17 22.5l3.5 3.5 3.5-3.5" fill="none" stroke="#3d5468" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></>),
 // A plug.
 custom:tile('#eef2f6',<path d="M16 9v6M24 9v6M13 15h14v4a7 7 0 0 1-14 0zM20 26v5" fill="none" stroke="#3d5468" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"/>),
};

export function ConnectorIcon({id,connected=false,size=40}:{id:ConnectorIconId;connected?:boolean;size?:number}){
 return <span className={'conn-icon'+(connected?' is-connected':'')} style={{width:size,height:size}} aria-hidden="true">
  <svg viewBox="0 0 40 40" width={size} height={size} focusable="false">{shapes[id]}</svg>
  {connected&&!['figma','linear','supabase'].includes(id)&&<svg className="conn-icon-badge" viewBox="0 0 16 16" width={Math.round(size*.42)} height={Math.round(size*.42)} focusable="false"><circle cx="8" cy="8" r="7.2" fill="#1e8e3e" stroke="#fff" strokeWidth="1.6"/><path d="M4.8 8.2 7 10.3l4.2-4.6" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/></svg>}
 </span>;
}
