const compiled=new Map<string,RegExp>();
/**
 * A whole-string pattern where `*` matches any run of characters and everything else matches itself (model names, MCP tool
 * filters). Compiled patterns are cached (no `g` flag, so a cached RegExp keeps no state between tests); the cache is bounded.
 */
export function starGlob(pattern:string,ignoreCase=false):RegExp{
 const key=(ignoreCase?'i:':'s:')+pattern;
 let regex=compiled.get(key);
 if(!regex){
  regex=new RegExp('^'+pattern.split('*').map(part=>part.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('.*')+'$',ignoreCase?'i':'');
  if(compiled.size>=1000)compiled.clear();
  compiled.set(key,regex);
 }
 return regex;
}
