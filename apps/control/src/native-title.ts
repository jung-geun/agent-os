/**
 * A short title for a child agent's task, made without a model: the line that says what the task is, with the boilerplate an
 * agent puts in front of it (the working directory, "You work in a private working copy…", "Context:") left out. A small model
 * replaces it with a better one shortly after (see NativeAgentService); this one is what shows until then and when that fails.
 */
export const subTitleLength=40;
/** Sub-agents are not all coding agents: whatever their role, the owner sees them as "하위 에이전트". */
export const subAgentName='하위 에이전트';

/** "Key: value" lines that only say where the work happens. */
const whereLine=/^(?:working\s+dir(?:ectory)?|work\s*dir|cwd|directory|dir|repo(?:sitory)?|project(?:\s+dir(?:ectory)?|\s+root)?|path|workspace|root|branch|작업\s*(?:디렉터리|디렉토리|폴더|경로)|경로|폴더|저장소)\s*[:：=]/i;
/** Paragraphs of setting and rules rather than the task itself. */
const contextParagraph=/^(?:you\s+(?:work|are|run|have|can|must|may|should|will)\b|context\b|background\b|note\b|notes\b|important\b|rules?\s*[:：]|constraints?\s*[:：]|참고\s*[:：]|배경\s*[:：]|맥락\s*[:：]|주의\s*[:：]|규칙\s*[:：])/i;
/** A line that names the goal outright, e.g. "GOAL (owner): …", "Task: …", "목표: …". */
const goalLine=/^(?:(?:owner['’]?s?|user['’]?s?|주인|소유자)\s+)?(?:goals?|objectives?|tasks?|requests?|missions?|purpose|목표|목적|과제|할\s*일|요청)\s*(?:\([^)]*\))?\s*(?:[:：]\s*(.*))?$/i;

/** Markdown and list decorations at the start of a line, and emphasis anywhere in it. */
const clean=(line:string)=>line.replace(/^\s*(?:[#>*+\-•]+|\d{1,3}[.)]|\(\d{1,3}\)|[a-z][.)](?=\s))\s*/i,'').replace(/[*_`~]+/g,'').replace(/\s+/g,' ').trim();

/** Cuts to `max` characters (never inside a surrogate pair), with an ellipsis when it was cut. */
export function clipTitle(value:string,max=subTitleLength){
 const points=Array.from(value.replace(/\s+/g,' ').trim());
 if(points.length<=max)return points.join('');
 return points.slice(0,max-1).join('').trimEnd()+'…';
}

/** The first sentence of a line when that is enough to name it, else the line. */
function firstSentence(line:string){
 const sentence=line.split(/(?<=[.!?。])\s+/)[0]!.trim();
 return sentence.length>=8?sentence:line;
}

/** A leading "Web research (today is …):" style label, and date notes in parentheses ("(today is 2026-12-09)"). */
const labelPrefix=/^(?:web\s+research|research|investigation|리서치|웹\s*(?:리서치|조사)|조사)\s*(?:\([^)]*\))?\s*[:：.\-–—]\s*/i;
const dateNote=/\s*\((?:today|date|current\s+date|as\s+of|오늘|날짜|현재)[^)]*\)/gi;

/** Removes the label and date notes, takes quotes off the ends and lowercases SHOUTED words ("CURRENT" → "current"). */
function tidy(line:string){
 const text=line.replace(dateNote,'').replace(/^["'“‘「『]+/,'').replace(labelPrefix,'').replace(/\b[A-Z]{5,}\b/g,word=>word.toLowerCase()).trim();
 return text||line;
}

function finish(line:string,max:number){
 return clipTitle(firstSentence(tidy(line).replace(/[\s:：]+$/,'')).replace(/[.。]+$/,''),max);
}

/** A short title (at most `max` characters) for a task given to a child agent. */
export function taskTitle(task:string,max=subTitleLength):string{
 const lines=task.split(/\r?\n/);
 // A line that states the goal wins, wherever it is: its text, or the next line when it is only a heading.
 for(let index=0;index<lines.length;index++){
  const match=goalLine.exec(clean(lines[index]!));
  if(!match)continue;
  const text=match[1]?.trim()||lines.slice(index+1).map(clean).find(Boolean);
  if(text)return finish(text,max);
 }
 const paragraphs=task.split(/\r?\n\s*\r?\n/).map(paragraph=>paragraph.split(/\r?\n/).map(clean).filter(Boolean)).filter(paragraph=>paragraph.length);
 const kept:string[]=[];
 for(const paragraph of paragraphs){
  if(contextParagraph.test(paragraph[0]!))continue;
  kept.push(...paragraph.filter(line=>!whereLine.test(line)));
 }
 // A heading ("Owner's requests:") names nothing when something follows it.
 const line=kept.find((item,index)=>!(index<kept.length-1&&/[:：]$/.test(item)&&item.length<=80))??kept[0];
 if(line)return finish(line,max);
 const any=lines.map(clean).find(item=>item&&!whereLine.test(item));
 return any?finish(any,max):subAgentName+' 작업';
}

/** A title a model wrote, made fit to show: its first line, without quotes, markdown or a trailing period. */
export function tidyTitle(value:string,max=subTitleLength){
 const line=value.trim().split('\n')[0]??'';
 return clipTitle(line.replace(/^(?:title|제목)\s*[:：]\s*/i,'').replace(/^["'“‘「『#*\s]+|["'”’」』*.。\s]+$/g,''),max);
}
