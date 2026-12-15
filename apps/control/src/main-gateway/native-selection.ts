import {join} from 'node:path';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {MAIN_OPENCLAW_VERSION} from './archive-constants.ts';
import {resolveNativeOpenClawRuntime,type NativeOpenClawRuntime} from './native-release.ts';
import {readPrivate} from './private-state.ts';

const Selection=z.object({runtimeId:z.uuid().nullable(),version:z.string().min(1).max(80),transitionId:z.uuid()}).strict();
const error=(code:string,message:string)=>new AppError(code,message,409);
/** Validate the historical archive's exact immutable package selection without starting or repairing it. */
export async function resolveSelectedNativeRuntime(privateDir:string):Promise<NativeOpenClawRuntime|undefined>{
 try{
  const text=await readPrivate(join(privateDir,'openclaw-native','selected.json')),guardText=await readPrivate(join(privateDir,'main-openclaw','native-runtime.json'));
  const guard=guardText?Selection.parse(JSON.parse(guardText)):undefined;
  if(!text){if(guard)throw error('runtime_identity_mismatch','Native state generation requires its missing runtime selection');return;}
  const pointer=Selection.parse(JSON.parse(text));
  if(guard&&JSON.stringify(pointer)!==JSON.stringify(guard))throw error('runtime_identity_mismatch','Native state generation and selected runtime do not match');
  if(!pointer.runtimeId){if(pointer.version!==MAIN_OPENCLAW_VERSION)throw error('runtime_identity_mismatch','Bundled native selection version changed');return;}
  const runtime=await resolveNativeOpenClawRuntime(privateDir,pointer.runtimeId);
  if(runtime.version!==pointer.version)throw error('runtime_identity_mismatch','Selected native runtime differs from the committed version');return runtime;
 }catch(failure){if(failure instanceof AppError)throw failure;throw error('native_selection_invalid','Native selection files or installed package identity cannot be verified');}
}
