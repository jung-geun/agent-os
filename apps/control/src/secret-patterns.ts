/**
 * One shared list of secret shapes (merged from light-model.ts `secretPatterns` and remote-agents-kinds.ts `SECRET_VALUE`).
 * Pure and stateless: no I/O, no settings. `redactSecretPatterns` returns the text and how often each rule fired (never the values).
 * llm-redaction.ts uses the same list to put placeholders in model requests: `kind` names the placeholder and `secretSpan` the part
 * of a match that is the secret (a kept prefix such as `Bearer `, `password=` or a URL's user name stays readable).
 */

export interface SecretPattern{
 id:string;
 /** What the secret is, for placeholders (`⟦secret:<kind>:N⟧`): api-key, token, password, private-key, … */
 kind:string;
 pattern:RegExp;
 /** Replacement text; `$1` keeps a captured prefix. */
 replacement:string;
 /** Optional extra check on the match (the regex alone is too broad): the match, its groups, the whole text and the match's offset. */
 accept?:(match:string,groups:readonly (string|undefined)[],input:string,offset:number)=>boolean;
 /** The secret's [start,end) inside the match when it is not "everything after the `$1` prefix". */
 span?:(match:string,groups:readonly (string|undefined)[])=>[number,number];
}

const PEM=/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;

/** 40+ opaque base64url-ish run with upper, lower and digit (a token), but not plain hex (git sha) and not a path/URL segment. */
function opaqueToken(match:string):boolean{
 if(/^[a-f0-9]+$/i.test(match))return false;
 return /[A-Z]/.test(match)&&/[a-z]/.test(match)&&/\d/.test(match);
}
const mixed=(text:string)=>/[A-Z]/.test(text)&&/\d/.test(text);
/** Whether `offset` lies inside an llm-redaction placeholder (`⟦secret:kind:N⟧`): never a secret itself. */
function insidePlaceholder(input:string,offset:number):boolean{
 // A placeholder is at most 39 characters long: looking further back made this quadratic over a text without any.
 const from=Math.max(0,offset-40),before=input.slice(from,offset+8),open=before.lastIndexOf('⟦secret:');
 if(open<0)return false;
 const close=input.indexOf('⟧',from+open);
 return close<0||close>=offset;
}

// ---- key = value secrets (.env, YAML, JSON, shell assignments, query strings) ----
const SECRET_NAME='(?:password|passwd|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|client[_-]?secret|auth)';
/**
 * group 1: everything before the value (name, quotes, separator), 2: the name, 3: a quote after the name, 4: the separator, 5: the opening
 * quote of the value, 6: the value (inside quotes anything up to the closing quote, else a bare word). The keyword must end the name or be
 * followed by a separator (`auth_token`, `DB_PASSWORD`, `x-auth-token`; not `author`, `tokens`, `secretary`).
 */
const KEY_VALUE=new RegExp('((?<![A-Za-z0-9⟦])([A-Za-z0-9_.-]{0,40}?'+SECRET_NAME+'(?:[_.-][A-Za-z0-9_.-]{0,40})?)(["\']?)[ \\t]*(:=|[:=])[ \\t]*(["\']?))((?<=["\'])[^"\'\\n⟦⟧]{6,400}(?=["\'])|[^\\s"\'`,;&<>(){}\\[\\]⟦⟧]{6,400})','gi');
/** Names whose value is about a secret, not the secret (token_type, password_file, auth_url, secret_name …). */
const NOT_SECRET_NAME=/(?:^|[_.-])(?:type|method|name|names|file|path|dir|url|uri|endpoint|host|hostname|port|length|len|count|size|ttl|expires?|expiry|expiration|timeout|mode|provider|header|enabled|required|kind|format|version|ref|id|ids|policy|scope|scopes|algorithm|alg|prefix|label|hint|env|var|field|location|limit|source|store|backend|helper|command|cmd)$/i;
/** Values that are not secrets: placeholders, templates, masks, references, keywords, types, numbers, paths and URLs. */
const NOT_SECRET_VALUE=[
 /^(?:<[^>]*>?|\*{3,}.*|x{4,}|X{4,}|\.{3,}.*|….*|-+|_+)$/,
 /^(?:\$\{?[A-Za-z_][\w.]*\}?|\$\(.*|\{\{.*|%\(.*|%[A-Za-z_]\w*%|@[A-Za-z_][\w.]*)$/,
 /^(?:null|none|nil|true|false|undefined|redacted|hidden|masked|required|optional|string|number|boolean|example|sample|placeholder|changeme|change_me|change-me|not[-_ ]?set|unset|empty|secret|password|passwd|token|default|value|values)$/i,
 /^(?:str|string|number|bool|boolean|int|integer|bytes|any|unknown|object|SecretStr|Optional|Option|Secret|Record|Array|List|Dict|map)\b/i,
 /^your[-_ ]/i,
 /^\d+(?:\.\d+)?$/,
 /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/,
 /^[a-z][a-z0-9+.-]*:\/\//i,
 /^(?:~|\.{1,2})?\//,
];
function keyValueSecret(match:string,groups:readonly (string|undefined)[],input:string,offset:number):boolean{
 const name=groups[1]??'',separator=groups[3]??'',quote=groups[4]??'',value=groups[5]??'';
 if(insidePlaceholder(input,offset)||NOT_SECRET_NAME.test(name))return false;
 const trimmed=value.trim();
 if(trimmed.length<6||NOT_SECRET_VALUE.some(pattern=>pattern.test(trimmed)))return false;
 if(!quote){
  const next=input[offset+match.length];
  // A call or an index (`token = getpass()`, `password: Optional[str]`) is code, not a value.
  if(next!==undefined&&!/[\s"'`,;&)}\]>]/.test(next))return false;
  // `Token: received from the server` is prose: a "name: word" followed by more words on the line.
  if(separator===':'&&/^[ \t]+[\p{L}]/u.test(input.slice(offset+match.length,offset+match.length+3)))return false;
 }
 return true;
}
function keyValueKind(name:string):string{
 if(/pass/i.test(name))return 'password';
 if(/api[_-]?key/i.test(name))return 'api-key';
 if(/private[_-]?key/i.test(name))return 'private-key';
 if(/access[_-]?key/i.test(name))return 'access-key';
 if(/token|auth/i.test(name))return 'token';
 return 'secret';
}

export const SECRET_PATTERNS:readonly SecretPattern[]=[
 {id:'agentos-tui-device',kind:'token',pattern:/aos_tui_[A-Za-z0-9_-]{43}/g,replacement:'[redacted: token]'},
 {id:'private-key',kind:'private-key',pattern:PEM,replacement:'[redacted: private key]'},
 // kubeconfig: the client's private key inline (base64 of a PEM).
 {id:'kube-client-key',kind:'private-key',pattern:/(\bclient-key-data:[ \t]*["']?)[A-Za-z0-9+/=]{20,}/g,replacement:'$1[redacted: private key]'},
 {id:'api-key-sk',kind:'api-key',pattern:/\b(?:sk|rk|pk)-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g,replacement:'[redacted: api key]'},
 {id:'api-key-sk-underscore',kind:'api-key',pattern:/\bsk_(?:live_|test_)?[A-Za-z0-9_-]{16,}/g,replacement:'[redacted: api key]'},
 {id:'stripe-restricted-key',kind:'api-key',pattern:/\brk_(?:live_|test_)?[A-Za-z0-9]{16,}/g,replacement:'[redacted: api key]'},
 {id:'stripe-webhook-secret',kind:'secret',pattern:/\bwhsec_[A-Za-z0-9+/=]{20,}/g,replacement:'[redacted: secret]'},
 {id:'github-token',kind:'token',pattern:/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/g,replacement:'[redacted: token]'},
 {id:'gitlab-token',kind:'token',pattern:/\bglpat-[A-Za-z0-9_-]{20,}/g,replacement:'[redacted: token]'},
 {id:'slack-token',kind:'token',pattern:/\bxox[abprs]-[A-Za-z0-9-]{10,}/g,replacement:'[redacted: token]'},
 {id:'aws-access-key',kind:'access-key',pattern:/\bAKIA[0-9A-Z]{16}\b/g,replacement:'[redacted: access key]'},
 {id:'google-api-key',kind:'api-key',pattern:/\bAIza[0-9A-Za-z_-]{30,}/g,replacement:'[redacted: api key]'},
 {id:'google-oauth-token',kind:'token',pattern:/\bya29\.[A-Za-z0-9_-]{20,}/g,replacement:'[redacted: token]'},
 {id:'aos-client-token',kind:'token',pattern:/\baos_(?:mcp|a2a)_[A-Za-z0-9_-]{12}_[A-Za-z0-9_-]{20,}/g,replacement:'[redacted: client token]'},
 {id:'aos-api-token',kind:'token',pattern:/\baos_api_[A-Za-z0-9_-]{8,}/g,replacement:'[redacted: api token]'},
 {id:'jwt',kind:'jwt',pattern:/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{5,}/g,replacement:'[redacted: jwt]'},
 // Discord bot token: base64 of the bot's id, a timestamp part and an HMAC part.
 {id:'discord-bot-token',kind:'token',pattern:/(?<![A-Za-z0-9_.-])[A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6,7}\.[A-Za-z0-9_-]{27,}(?![A-Za-z0-9_-])/g,replacement:'[redacted: token]',accept:match=>mixed(match)&&/[a-z]/.test(match)},
 {id:'notion-token',kind:'token',pattern:/\b(?:ntn|secret)_[A-Za-z0-9]{30,}\b/g,replacement:'[redacted: token]'},
 {id:'openai-session',kind:'token',pattern:/\bsess-[A-Za-z0-9]{20,}/g,replacement:'[redacted: token]'},
 {id:'onepassword-token',kind:'token',pattern:/\bops_[A-Za-z0-9_-]{30,}/g,replacement:'[redacted: token]'},
 {id:'twilio-key',kind:'api-key',pattern:/\bSK[0-9a-fA-F]{32}\b/g,replacement:'[redacted: api key]'},
 {id:'sendgrid-key',kind:'api-key',pattern:/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g,replacement:'[redacted: api key]'},
 // Ceph keyring / `ceph auth get-key`: a cephx secret is 28 bytes in base64, "AQ…==".
 {id:'cephx-key',kind:'key',pattern:/(?<![A-Za-z0-9+/])AQ[A-Za-z0-9+/]{36}==(?![A-Za-z0-9+/=])/g,replacement:'[redacted: key]'},
 // Not plain words ("Basic authentication"): a credential has a digit or a symbol of its alphabet, or is long and mixed-case.
 {id:'bearer',kind:'token',pattern:/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,replacement:'$1 [redacted]',
  accept:(match,groups)=>{const value=match.slice((groups[0]??'').length).trim();return /[0-9._~+/=-]/.test(value)||value.length>=20&&/[A-Z]/.test(value)&&/[a-z]/.test(value);}},
 // A URL's user stays readable; its password is the secret (`postgres://app:<secret>@db`).
 {id:'url-credentials',kind:'password',pattern:/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi,replacement:'$1[redacted]@',
  span:(match,groups)=>{const start=(groups[0]??'').length,colon=match.indexOf(':',start);return [colon+1,match.length-1];}},
 {id:'key-value',kind:'secret',pattern:KEY_VALUE,replacement:'$1[redacted]',accept:keyValueSecret},
 {id:'hex-64',kind:'hash',pattern:/(?<![A-Za-z0-9])[a-f0-9]{64}(?![A-Za-z0-9])/gi,replacement:'[redacted: hash-like]'},
 {id:'opaque-token',kind:'token',pattern:/(?<![A-Za-z0-9_\-/.])[A-Za-z0-9_-]{40,}(?![A-Za-z0-9_\-/])/g,replacement:'[redacted: token]',accept:opaqueToken},
];

/** The kind a match of `rule` stands for (the key-value rule reads it from the name: password, api-key, token …). */
export function secretKind(rule:SecretPattern,groups:readonly (string|undefined)[]):string{
 return rule.id==='key-value'?keyValueKind(groups[1]??''):rule.kind;
}
/** The secret's [start,end) inside a match: `rule.span`, else everything after a `$1` prefix (and the blanks after it). */
export function secretSpan(rule:SecretPattern,match:string,groups:readonly (string|undefined)[]):[number,number]{
 if(rule.span)return rule.span(match,groups);
 if(!rule.replacement.startsWith('$1'))return [0,match.length];
 let start=(groups[0]??'').length;
 while(start<match.length&&/\s/.test(match[start]!))start++;
 return [start,match.length];
}

/**
 * Runs every rule over the text in order; `replace` gets each accepted match (with its groups) and returns its replacement, or
 * undefined to keep it. Later rules see the text earlier rules produced.
 */
export function mapSecretPatterns(text:string,replace:(rule:SecretPattern,match:string,groups:readonly (string|undefined)[])=>string|undefined):string{
 let out=text;
 for(const rule of SECRET_PATTERNS){
  rule.pattern.lastIndex=0;
  out=out.replace(rule.pattern,(...args:unknown[])=>{
   const match=args[0] as string;
   // (match, group 1 … group n, offset, input): no rule uses named groups.
   const input=args[args.length-1] as string,offset=args[args.length-2] as number;
   const groups=args.slice(1,args.length-2) as (string|undefined)[];
   if(rule.accept&&!rule.accept(match,groups,input,offset))return match;
   return replace(rule,match,groups)??match;
  });
 }
 return out;
}

/**
 * Replaces every secret-shaped string; returns the text and a per-rule count. `marker` replaces the "[redacted…]" part of every
 * replacement (remote-agents-kinds.ts writes "[가림]"); a kept prefix (Bearer, scheme://) stays.
 */
export function redactSecretPatterns(text:string,marker?:string):{text:string;counts:Record<string,number>}{
 const counts:Record<string,number>={};
 const out=mapSecretPatterns(text,(rule,_match,groups)=>{
  counts[rule.id]=(counts[rule.id]??0)+1;
  const group=typeof groups[0]==='string'?groups[0]:'';
  const replacement=marker===undefined?rule.replacement:rule.replacement.replace(/\[redacted[^\]]*\]/,marker);
  return replacement.replace('$1',group);
 });
 return {text:out,counts};
}

/** Text only, same masking. */
export function redactSecretText(text:string):string{return redactSecretPatterns(text).text;}

const placeholderKinds=[...new Set(['secret','credential','password','api-key','private-key','access-key','token',...SECRET_PATTERNS.map(rule=>rule.kind)])].join('|');
/** A placeholder as llm-redaction.ts writes it (also with escaped brackets), or the unnumbered one of a job. Only the kinds in use, so that no other text passes as one. */
const placeholders=new RegExp('([⟦⟪]secret(?::(?:'+placeholderKinds+'):\\d{1,6})?[⟧⟫])');
/**
 * Replaces exact values, in the order given (longest first), by their labels. Placeholders already in the text and labels put in by this
 * call are never searched: a value such as `secret` or `token` is a part of every placeholder, and replacing it there made the text
 * several times longer with each value and each pass, until the heap was full.
 */
export function replaceValues(text:string,values:Iterable<readonly [value:string,label:string|(()=>string)]>):string{
 let parts:string[]|undefined;
 for(const [value,label] of values){
  if(!value||!text.includes(value))continue;
  // Even entries are open text, odd ones are finished.
  parts??=text.split(placeholders);
  const next:string[]=[];let shown:string|undefined;
  for(let index=0;index<parts.length;index++){
   const part=parts[index]!;
   if(index%2||!part.includes(value)){next.push(part);continue;}
   shown??=typeof label==='string'?label:label();
   let from=0;
   for(let at=part.indexOf(value);at>=0;at=part.indexOf(value,from)){next.push(part.slice(from,at),shown);from=at+value.length;}
   next.push(part.slice(from));
  }
  parts=next;
 }
 return parts?parts.join(''):text;
}
