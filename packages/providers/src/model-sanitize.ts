import { chatInput } from './catalog.ts';
import { modelSchema, type ConnectionIssue, type Model } from './contracts.ts';

/**
 * A connection's model list, row by row: one row that does not fit never takes the others with it.
 *
 * Model rows come from a provider's live listing, the pinned plugin's catalog, AgentOS's manifests or an older stored
 * connection.json, and any of them can carry something this runtime does not expect. What happens to a row:
 *  - not an object, or no id                       → left out (issue `model_invalid`)
 *  - an id seen before in the list                 → the later row is left out (issue `model_duplicate`)
 *  - an empty or missing name                      → the id stands in as its name
 *  - input kinds beyond text and image (video, audio, pdf; Gemini lists them) → only text and image are kept
 *  - no provider                                   → the connection's provider
 *  - limits, cost, api, baseUrl or reasoning of the wrong type → left out (issue `model_invalid` naming the fields)
 * Issues carry fixed words and the model id (ids are what the provider calls the model; no secrets live there).
 */
export interface SanitizedModels { models: Model[]; issues: ConnectionIssue[] }

const positive = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const rate = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const shownId = (value: unknown) => typeof value === 'string' ? value.slice(0, 120) : undefined;

/** The fields of a model row that keep it from parsing, for the issue text. */
function badFields(row: Record<string, unknown>): string[] {
  const cost = row.cost && typeof row.cost === 'object' ? row.cost as Record<string, unknown> : undefined;
  return ([
    ['api', typeof row.api === 'string' && !!row.api], ['baseUrl', typeof row.baseUrl === 'string'], ['reasoning', typeof row.reasoning === 'boolean'],
    ['contextWindow', positive(row.contextWindow)], ['maxTokens', positive(row.maxTokens)],
    ['cost', !!cost && ['input', 'output', 'cacheRead', 'cacheWrite'].every(key => rate(cost[key]))],
  ] as const).filter(([, ok]) => !ok).map(([name]) => name);
}

export function sanitizeModels(rows: unknown, providerId: string): SanitizedModels {
  const models: Model[] = [], issues: ConnectionIssue[] = [], seen = new Set<string>();
  if (rows === undefined || rows === null) return { models, issues };
  if (!Array.isArray(rows)) return { models, issues: [{ code: 'model_list_invalid', message: '저장된 모델 목록이 배열이 아니어서 비웠습니다. 모델 목록을 갱신하세요' }] };
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { issues.push({ code: 'model_invalid', message: '모델 항목이 객체가 아니어서 뺐습니다' }); continue; }
    const row = raw as Record<string, unknown>;
    const id = typeof row.id === 'string' && row.id.trim() ? row.id : '';
    if (!id) { issues.push({ code: 'model_invalid', message: '모델 id가 비어 있어 뺐습니다' }); continue; }
    if (seen.has(id)) { issues.push({ code: 'model_duplicate', message: `같은 id의 모델이 두 번 있어 뒤의 것을 뺐습니다`, modelId: shownId(id) }); continue; }
    const name = typeof row.name === 'string' && row.name.trim() ? row.name : id;
    const candidate = { ...row, id, name, provider: typeof row.provider === 'string' && row.provider ? row.provider : providerId, input: chatInput(row.input) };
    const parsed = modelSchema.safeParse(candidate);
    if (!parsed.success) {
      const fields = badFields(candidate);
      issues.push({ code: 'model_invalid', message: `모델 정보 형식이 맞지 않아 뺐습니다${fields.length ? ` (${fields.join(', ')})` : ''}`, modelId: shownId(id) });
      continue;
    }
    seen.add(id);
    models.push(parsed.data);
  }
  return { models, issues };
}
