import {z} from 'zod';

/*
 * Tool permission rules ("항상 허용 / 항상 거절", like Claude Code's `Bash(git log:*)`): what the owner allowed or refused for good, so
 * a confirmation card is not asked again. The rules live in the owner's private store (apps/control/src/tool-permission-store.ts); the
 * matching is apps/control/src/tool-permissions.ts. This file holds the shapes the console, the CLI and the cards share.
 *
 * A rule is a tool and a pattern:
 * - `exec`: a command prefix in words (`git log:*`, `npm run build:*`), or the exact command (`exec(rm -rf build)`, `exact`); every part
 *   of a compound command (`a && b | c`) must match.
 * - `edit`: a folder (absolute path); write_file and edit_file inside it.
 * - `web_fetch` / `browser`: a domain (`example.com` also covers its subdomains).
 * - any other tool (MCP, plugin, spawn_agent …): `*` for every call, or the value of its main argument (`action`, `engine`).
 */

export const toolRuleScopes=['session','project','global'] as const;
export const ToolRuleScope=z.enum(toolRuleScopes);
export type ToolRuleScope=z.infer<typeof ToolRuleScope>;
export const toolRuleScopeLabels:Readonly<Record<ToolRuleScope,string>>={session:'이 대화',project:'이 프로젝트',global:'전역'};
export const ToolRuleEffect=z.enum(['allow','deny']);
export type ToolRuleEffect=z.infer<typeof ToolRuleEffect>;
const ToolName=z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9_:.\-]+$/,'도구 이름에는 영문·숫자·_ : . - 만 쓸 수 있습니다');
const Pattern=z.string().trim().min(1).max(300);

export const ToolRule=z.object({
 id:z.string().min(4).max(40),
 tool:ToolName,
 pattern:Pattern,
 /** exec only: the command must be exactly these words (no more arguments), like Claude Code's `Bash(cmd)` without `:*`. */
 exact:z.boolean().optional(),
 effect:ToolRuleEffect,
 scope:ToolRuleScope,
 /** The conversation (session) or project the rule belongs to; null for global rules. */
 scopeId:z.string().max(80).nullable(),
 /** What the console shows for scopeId (the conversation's title or the project's name), when known. */
 scopeLabel:z.string().max(120).optional(),
 createdAt:z.string(),
 createdBy:z.string().max(120),
 lastUsedAt:z.string().nullable(),
 uses:z.number().int().nonnegative(),
 note:z.string().max(200).optional(),
}).strict();
export type ToolRule=z.infer<typeof ToolRule>;

/** Body of POST /api/tool-permissions: a rule written as text (`exec(git log:*)`) or as tool + pattern. */
export const ToolRuleInput=z.object({
 rule:z.string().trim().min(1).max(400).optional(),
 tool:ToolName.optional(),
 pattern:Pattern.optional(),
 exact:z.boolean().optional(),
 effect:ToolRuleEffect.default('allow'),
 scope:ToolRuleScope.default('global'),
 scopeId:z.string().max(80).nullable().optional(),
 note:z.string().max(200).optional(),
}).strict().refine(value=>!!value.rule||!!value.tool&&!!value.pattern,{message:'rule 또는 tool과 pattern이 필요합니다'}).refine(value=>value.scope==='global'||!!value.scopeId,{message:'이 대화·프로젝트 범위에는 scopeId가 필요합니다',path:['scopeId']});
export type ToolRuleInput=z.input<typeof ToolRuleInput>;
/** Body of PUT /api/tool-permissions/:id: any of these changes. */
export const ToolRuleUpdate=z.object({
 rule:z.string().trim().min(1).max(400).optional(),
 tool:ToolName.optional(),
 pattern:Pattern.optional(),
 exact:z.boolean().optional(),
 effect:ToolRuleEffect.optional(),
 scope:ToolRuleScope.optional(),
 scopeId:z.string().max(80).nullable().optional(),
 note:z.string().max(200).optional(),
}).strict();
export type ToolRuleUpdate=z.infer<typeof ToolRuleUpdate>;
export const ToolRuleList=z.object({rules:z.array(ToolRule),readOnlyCommands:z.boolean()}).strict();
export type ToolRuleList=z.infer<typeof ToolRuleList>;

/** Tool aliases a rule may be written with. */
const aliases:Readonly<Record<string,string>>={bash:'exec',Bash:'exec',shell:'exec',write_file:'edit',edit_file:'edit',Edit:'edit',Write:'edit',WebFetch:'web_fetch'};
export const ruleTool=(tool:string)=>aliases[tool]??tool;

/** The rule as text, Claude Code style: `exec(git log:*)`, `exec(rm -rf build)` (exact), `edit(/src/**)`, `web_fetch(domain:example.com)`, `mcp__x__y`. */
export function toolRuleText(rule:{tool:string;pattern:string;exact?:boolean|undefined}):string{
 const tool=ruleTool(rule.tool);
 if(tool==='exec')return 'exec('+rule.pattern+(rule.exact?')':':*)');
 if(tool==='edit')return 'edit('+rule.pattern.replace(/\/+$/,'')+'/**)';
 if(tool==='web_fetch'||tool==='browser')return tool+'(domain:'+rule.pattern+')';
 return rule.pattern==='*'?tool:tool+'('+rule.pattern+')';
}
/**
 * Reads a rule written as text (the inverse of toolRuleText; also `Bash(npm test:*)`, a bare tool name). A command without `:*` is exact:
 * `exec(git status)` allows `git status` and nothing longer.
 */
export function parseToolRuleText(text:string):{tool:string;pattern:string;exact?:true}|null{
 const match=/^\s*([A-Za-z0-9_:.\-]+)\s*(?:\(([\s\S]*)\))?\s*$/.exec(text);
 if(!match)return null;
 const tool=ruleTool(match[1]!);
 let pattern=(match[2]??'').trim();
 if(!pattern)return tool==='exec'||tool==='edit'||tool==='web_fetch'||tool==='browser'?null:{tool,pattern:'*'};
 let exact=false;
 if(tool==='exec'){exact=!/(\s*:\s*\*|\s+\*)$/.test(pattern);pattern=pattern.replace(/\s*:\s*\*$/,'').replace(/\s+\*$/,'').replace(/\s+/g,' ').trim();}
 else if(tool==='edit')pattern=pattern.replace(/\/\*\*$/,'').replace(/\/\*$/,'').replace(/\/+$/,'')||'/';
 else if(tool==='web_fetch'||tool==='browser')pattern=pattern.replace(/^domain:/,'').trim().toLowerCase();
 return pattern?{tool,pattern,...exact?{exact:true as const}:{}}:null;
}

/*
 * The confirmation card (apps/control/src/native-safety.ts confirmQuestion) is an ordinary one-choice ask_user question, so every
 * surface can answer it; the web console and Discord recognise it by its choices and draw the three buttons and the scope menu.
 */
export const permissionChoice={once:'한 번 허용',refuse:'거절',abort:'중단',alwaysPrefix:'항상 허용 · '} as const;
export const alwaysChoiceLabel=(scope:ToolRuleScope)=>permissionChoice.alwaysPrefix+toolRuleScopeLabels[scope];
export interface PermissionCardChoices{
 once:{label:string;description?:string|undefined};
 always:{label:string;scope:ToolRuleScope;description?:string|undefined}[];
 refuse:{label:string;description?:string|undefined};
 /** 중단: the call does not run and the whole run is cancelled (absent on cards recorded before it existed). */
 abort?:{label:string;description?:string|undefined};
 /** The suggested rule(s), as the "항상 허용" choices describe them. */
 rules:string;
}
/**
 * The tail an answered card shows when its answer went into the working run (a live card): a confirmation card says what happened
 * to its call — "▶ 실행됨" (approved: the call goes on now), "⏹ 거절됨", "⏹ 중단됨" (the run stops) —, any other question
 * "↪ 작업에 전달됨". `answer` is the chosen label (or the typed text, which refuses a confirmation card).
 */
export function answeredCardTail(question:{question:string;options?:readonly {label:string}[]|undefined},answer:string):string{
 if(!question.question.startsWith('[안전 확인 '))return '↪ 작업에 전달됨';
 const chosen=answer.trim();
 const always=toolRuleScopes.some(scope=>chosen===alwaysChoiceLabel(scope)&&question.options?.some(option=>option.label===chosen));
 if(chosen===permissionChoice.once||chosen==='실행 허용'||always)return '▶ 실행됨';
 return chosen===permissionChoice.abort?'⏹ 중단됨':'⏹ 거절됨';
}
/** The choices of a confirmation card, or null when the question is not one. */
export function permissionCardChoices(question:{question:string;kind:string;options?:readonly {label:string;description?:string|undefined}[]|undefined}):PermissionCardChoices|null{
 if(question.kind!=='single'||!question.question.startsWith('[안전 확인 '))return null;
 const options=question.options??[];
 const once=options.find(option=>option.label===permissionChoice.once),refuse=options.find(option=>option.label===permissionChoice.refuse);
 if(!once||!refuse)return null;
 const always=toolRuleScopes.flatMap(scope=>{const option=options.find(item=>item.label===alwaysChoiceLabel(scope));return option?[{label:option.label,scope,description:option.description}]:[];});
 const abort=options.find(option=>option.label===permissionChoice.abort);
 return {once,always,refuse,...abort?{abort}:{},rules:always[0]?.description??''};
}
