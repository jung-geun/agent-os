import {readFileSync} from 'node:fs';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {describe,expect,it} from 'vitest';
import {ConnectorIcon} from '../../apps/web/src/mcp-connector-icons.tsx';

describe('tarsus-connector-icons',()=>{
 it('renders the vetted local artwork everywhere through the shared icon component',()=>{
  for(const id of ['figma','linear','supabase'] as const){
   const html=renderToStaticMarkup(createElement(ConnectorIcon,{id,connected:true}));
   expect(html).toContain('<image ');
   expect(html).not.toContain('conn-icon-badge');
   expect(html).not.toMatch(/\bhref=["']https?:\/\//i);
  }
 });
 it('keeps unknown registry services on the generic globe',()=>{
  const globe=renderToStaticMarkup(createElement(ConnectorIcon,{id:'custom-remote'}));
  expect(globe).toContain('<circle');
  expect(globe).not.toContain('<image');
  expect(renderToStaticMarkup(createElement(ConnectorIcon,{id:'custom-remote',connected:true}))).toContain('conn-icon-badge');
  const registry=readFileSync(new URL('../../apps/web/src/mcp-registry.tsx',import.meta.url),'utf8');
  expect(registry.match(/<ConnectorIcon id="custom-remote"/g)).toHaveLength(2);
 });
 it('vendors static artwork without scripts or external references',()=>{
  for(const id of ['figma','linear','supabase']){
   const svg=readFileSync(new URL(`../../apps/web/src/assets/connector-icons/${id}.svg`,import.meta.url),'utf8');
   expect(svg).not.toMatch(/<\s*(?:script|image|foreignObject|use)\b|\bon\w+\s*=|(?:href|src)\s*=|url\(\s*['"]?(?!#)/i);
  }
 });
});
