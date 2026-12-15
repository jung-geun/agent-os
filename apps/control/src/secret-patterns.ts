/**
 * One shared list of secret shapes (merged from light-model.ts `secretPatterns` and remote-agents-kinds.ts `SECRET_VALUE`).
 * Pure and stateless: no I/O, no settings. `redactSecretPatterns` returns the text and how often each rule fired (never the values).
 */

export interface SecretPattern{
 id:string;
 pattern:RegExp;
 /** Replacement text; `$1` keeps a captured prefix. */
 replacement:string;
 /** Optional extra check on the match (the regex alone is too broad). */
 accept?:(match:string)=>boolean;
}

const PEM=/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;

/** 40+ opaque base64url-ish run with upper, lower and digit (a token), but not plain hex (git sha) and not a path/URL segment. */
function opaqueToken(match:string):boolean{
 if(/^[a-f0-9]+$/i.test(match))return false;
 return /[A-Z]/.test(match)&&/[a-z]/.test(match)&&/\d/.test(match);
}

export const SECRET_PATTERNS:readonly SecretPattern[]=[
 {id:'private-key',pattern:PEM,replacement:'[redacted: private key]'},
 {id:'api-key-sk',pattern:/\b(?:sk|rk|pk)-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g,replacement:'[redacted: api key]'},
 {id:'api-key-sk-underscore',pattern:/\bsk_(?:live_|test_)?[A-Za-z0-9_-]{16,}/g,replacement:'[redacted: api key]'},
 {id:'github-token',pattern:/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/g,replacement:'[redacted: token]'},
 {id:'slack-token',pattern:/\bxox[abprs]-[A-Za-z0-9-]{10,}/g,replacement:'[redacted: token]'},
 {id:'aws-access-key',pattern:/\bAKIA[0-9A-Z]{16}\b/g,replacement:'[redacted: access key]'},
 {id:'google-api-key',pattern:/\bAIza[0-9A-Za-z_-]{30,}/g,replacement:'[redacted: api key]'},
 {id:'aos-api-token',pattern:/\baos_api_[A-Za-z0-9_-]{8,}/g,replacement:'[redacted: api token]'},
 {id:'jwt',pattern:/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{5,}/g,replacement:'[redacted: jwt]'},
 {id:'bearer',pattern:/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,replacement:'$1 [redacted]'},
 {id:'url-credentials',pattern:/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi,replacement:'$1[redacted]@'},
 {id:'hex-64',pattern:/(?<![A-Za-z0-9])[a-f0-9]{64}(?![A-Za-z0-9])/gi,replacement:'[redacted: hash-like]'},
 {id:'opaque-token',pattern:/(?<![A-Za-z0-9_\-/.])[A-Za-z0-9_-]{40,}(?![A-Za-z0-9_\-/])/g,replacement:'[redacted: token]',accept:opaqueToken},
];

/**
 * Replaces every secret-shaped string; returns the text and a per-rule count. `marker` replaces the "[redacted…]" part of every
 * replacement (remote-agents-kinds.ts writes "[가림]"); a kept prefix (Bearer, scheme://) stays.
 */
export function redactSecretPatterns(text:string,marker?:string):{text:string;counts:Record<string,number>}{
 const counts:Record<string,number>={};
 let out=text;
 for(const rule of SECRET_PATTERNS){
  rule.pattern.lastIndex=0;
  out=out.replace(rule.pattern,(...args:unknown[])=>{
   const match=args[0] as string;
   if(rule.accept&&!rule.accept(match))return match;
   counts[rule.id]=(counts[rule.id]??0)+1;
   const group=typeof args[1]==='string'?args[1]:'';
   const replacement=marker===undefined?rule.replacement:rule.replacement.replace(/\[redacted[^\]]*\]/,marker);
   return replacement.replace('$1',group);
  });
 }
 return {text:out,counts};
}

/** Text only, same masking. */
export function redactSecretText(text:string):string{return redactSecretPatterns(text).text;}
