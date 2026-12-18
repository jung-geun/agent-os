import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {PermissionMode} from '@agent-os/contracts/permission-mode';
import {NativeEffort} from '@agent-os/contracts/native-agent';

export const ModelRoles = z.object({
 plan: z.string().optional(),
 default: z.string().optional(),
}).strict();
export type ModelRoles = z.infer<typeof ModelRoles>;
export const defaultModelRoles: ModelRoles = {};
export const modelRolesFile = 'native-model-roles.json';

export const Preset = z.object({
 model: z.string().optional(),
 effort: NativeEffort.optional(),
 permissionMode: PermissionMode.optional(),
}).strict();
export type Preset = z.infer<typeof Preset>;
export const Presets = z.record(z.string(), Preset);
export type Presets = z.infer<typeof Presets>;
export const presetsFile = 'native-presets.json';

type Store = { get(name: string): Promise<string | undefined>; set(name: string, value: string): Promise<void> };

export async function readModelRoles(store: Pick<Store, 'get'>): Promise<ModelRoles> {
 try {
  const text = await store.get(modelRolesFile);
  return text ? ModelRoles.parse(JSON.parse(text)) : defaultModelRoles;
 } catch { return defaultModelRoles; }
}
export async function writeModelRoles(store: Pick<Store, 'set'>, roles: ModelRoles): Promise<void> {
 await store.set(modelRolesFile, JSON.stringify(roles));
}

export async function readPresets(store: Pick<Store, 'get'>): Promise<Presets> {
 try {
  const text = await store.get(presetsFile);
  return text ? Presets.parse(JSON.parse(text)) : {};
 } catch { return {}; }
}
export async function writePresets(store: Pick<Store, 'set'>, presets: Presets): Promise<void> {
 await store.set(presetsFile, JSON.stringify(presets));
}

export function modelRolesSettingRows(store: Store) {
 return [
  {
   key: 'agent.modelRoles', group: '에이전트',
   description: '계획 모드의 모델(plan)과 계획 승인 뒤 실행 모델(default). 모델 id 또는 provider:family·tier 별칭(claude:opus, openai:sol, heavy). 계획 모드에 들어갈 때 plan, 나올 때 default로 대화 모델을 바꿉니다. 비우면 바꾸지 않습니다. (docs/plan-mode.md)',
   values: '{"plan":"heavy","default":"standard"}',
   who: 'manager' as const,
   read: async () => readModelRoles(store),
   parse: (input: unknown) => {
    const raw = typeof input === 'string' ? JSON.parse(input) : input;
    const parsed = ModelRoles.safeParse(raw);
    if (!parsed.success) throw new AppError('invalid_input', '형식이 올바르지 않습니다.');
    return parsed.data;
   },
   write: async (value: unknown) => writeModelRoles(store, value as ModelRoles),
  },
  {
   key: 'agent.presets', group: '에이전트',
   description: '이름 붙인 조합(모델·effort·권한 모드). /preset 이름 또는 웹 모델 칩 메뉴로 적용하며, /model·/effort·/mode와 같은 규칙을 따릅니다(채널에서 모드·effort는 관리자만).',
   values: '{"계획":{"model":"claude:opus","effort":"high","permissionMode":"plan"},"빠르게":{"model":"claude:haiku","effort":"low","permissionMode":"auto"}}',
   who: 'owner' as const,
   read: async () => readPresets(store),
   parse: (input: unknown) => {
    const raw = typeof input === 'string' ? JSON.parse(input) : input;
    const parsed = Presets.safeParse(raw);
    if (!parsed.success) throw new AppError('invalid_input', '형식이 올바르지 않습니다.');
    return parsed.data;
   },
   write: async (value: unknown) => writePresets(store, value as Presets),
  }
 ];
}
