export const mediatedAliases=['ANTHROPIC_API_KEY','CLAUDE_API_KEY','OPENAI_API_KEY','CODEX_API_KEY'] as const;
export type MediatedAlias=typeof mediatedAliases[number];

/** OpenShell 0.1.6 static credential placeholders, never actual provider keys. */
export function isMediatedCredential(name:string,value:string):boolean{
 if(!mediatedAliases.some(alias=>alias===name))return false;
 if(value==='openshell:resolve:env:'+name)return true;
 const match=/^openshell:resolve:env:v([1-9][0-9]{0,19})_([A-Z][A-Z0-9_]*)$/.exec(value);
 return Boolean(match&&match[2]===name&&BigInt(match[1]!)<=18446744073709551615n);
}
