import {z} from 'zod';

/*
 * The switch that lets AgentOS's own small background requests (light-model.ts: the skill workshop, the memory cleanup, …) try a
 * local Ollama model first (2026-12-20). Off by default: Ollama models are never an automatic choice (docs/ollama.md), so a local
 * model answers these requests only after the owner named one here (설정 › AI 프로바이더 › Ollama). When it fails or answers nothing the usual candidates follow, so switching it on never leaves a job without
 * a model. Kept in its own private file so an older Control ignores it.
 */
type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
export const ollamaSettingsFile='ollama-settings.json';
const Background=z.object({connectionId:z.uuid(),model:z.string().trim().min(1).max(200)}).strict();
export const OllamaSettings=z.object({background:Background.nullable().default(null)}).strict();
export type OllamaSettings=z.infer<typeof OllamaSettings>;
export const defaultOllamaSettings:OllamaSettings={background:null};

export async function readOllamaSettings(store:Pick<Store,'get'>|undefined):Promise<OllamaSettings>{
 try{const text=await store?.get(ollamaSettingsFile);return text?OllamaSettings.parse(JSON.parse(text)):defaultOllamaSettings;}catch{return defaultOllamaSettings;}
}
export async function writeOllamaSettings(store:Store,value:OllamaSettings):Promise<void>{await store.set(ollamaSettingsFile,JSON.stringify(OllamaSettings.parse(value)));}
/**
 * The local model background requests try first, or null: the owner's choice, while its connection is still a configured Ollama
 * connection that lists the model (a model that left the server is skipped, not an error).
 */
export async function ollamaLightChoice(store:Pick<Store,'get'>|undefined,connections:readonly {id:string;providerId?:string|undefined;status:string;models:readonly {id:string}[]}[]):Promise<{connectionId:string;model:string}|null>{
 const choice=(await readOllamaSettings(store)).background;
 if(!choice)return null;
 const connection=connections.find(item=>item.id===choice.connectionId);
 if(!connection||connection.status!=='configured'||connection.providerId!=='ollama'||!connection.models.some(model=>model.id===choice.model))return null;
 return choice;
}
