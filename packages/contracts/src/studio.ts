import {z} from 'zod';

/*
 * Artifacts ("studio", docs/artifacts.md): pages, documents, slides, sheets, designs, data and whiteboards the agent or the owner makes.
 * NOT the files of sandbox runs (`artifacts` table, /api/artifacts). Pure data: limits, the eight kinds, the bodies of /api/studio/* and
 * the postMessage protocol between the console's viewer and the sandboxed frame. An artifact's content is untrusted data everywhere.
 */

export const studioKinds=['web','code','document','slides','spreadsheet','design','data','whiteboard'] as const;
export const StudioKind=z.enum(studioKinds);
export type StudioKind=z.infer<typeof StudioKind>;
/** Kinds that hold exactly one JSON file checked by a schema below; `web` and `design` are HTML/CSS/JS, `code` is any text. */
export const studioStructuredKinds=['document','slides','spreadsheet','data','whiteboard'] as const;
export type StudioStructuredKind=(typeof studioStructuredKinds)[number];
export const isStructuredKind=(kind:StudioKind):kind is StudioStructuredKind=>(studioStructuredKinds as readonly string[]).includes(kind);

/** Bytes are UTF-8 bytes of all paths and texts of a version. */
export const studioLimits={versionBytes:2*1024*1024,files:50,versions:200,pathChars:200,titleChars:200,noteChars:500,edits:50,listMax:100} as const;

const utf8=new TextEncoder();
export const studioBytes=(text:string)=>utf8.encode(text).length;
export const studioFilesBytes=(files:Readonly<Record<string,string>>)=>Object.entries(files).reduce((sum,[path,text])=>sum+studioBytes(path)+studioBytes(text),0);

// ---- files ------------------------------------------------------------------------------------------------------------------------

/** A relative path of plain segments: no `..`, no leading slash, no control characters, no name JavaScript objects treat specially. */
export const StudioPath=z.string().min(1).max(studioLimits.pathChars).refine(path=>
 /^[\p{L}\p{N}\p{M}_@+=()\[\] .,\-/]+$/u.test(path)&&path.split('/').every(part=>part!==''&&part!=='.'&&part!=='..'&&part===part.trim()&&part!=='__proto__'),
{message:'파일 경로는 "css/style.css" 같은 상대 경로여야 합니다.'});
const FileText=z.string().max(studioLimits.versionBytes).refine(text=>!text.includes('\u0000'),{message:'텍스트 파일만 저장할 수 있습니다 (NUL 문자가 있습니다). 이미지는 data: URL로 넣으세요.'});
export const StudioFiles=z.record(StudioPath,FileText).superRefine((files,ctx)=>{
 const count=Object.keys(files).length;
 if(!count)ctx.addIssue({code:'custom',message:'파일이 하나 이상 필요합니다.'});
 if(count>studioLimits.files)ctx.addIssue({code:'custom',message:'파일은 '+studioLimits.files+'개까지입니다.'});
 if(studioFilesBytes(files)>studioLimits.versionBytes)ctx.addIssue({code:'custom',message:'한 버전은 '+studioLimits.versionBytes/1024/1024+' MB까지입니다.'});
});
export type StudioFiles=z.infer<typeof StudioFiles>;

/** The file name a single `content` gets when none is given. */
export const studioDefaultEntry:Readonly<Record<StudioKind,string>>={web:'index.html',design:'index.html',code:'main.txt',document:'document.json',slides:'slides.json',spreadsheet:'spreadsheet.json',data:'data.json',whiteboard:'whiteboard.json'};
export const isHtmlPath=(path:string)=>/\.html?$/i.test(path);
/** Whether the version is a page of its own: HTML entries of web, design and code. */
export const studioFrameable=(kind:StudioKind,entry:string)=>!isStructuredKind(kind)&&isHtmlPath(entry);
/** A script or stylesheet of a `code` artifact: the frame shows it in a small page of ours (a script's console output, a style's sample). */
export const isPreviewSource=(path:string)=>/\.(?:m?js|css)$/i.test(path);
/** Whether GET …/frame answers at all: an HTML entry, or the script or stylesheet of a code artifact. */
export const studioHasFrame=(kind:StudioKind,entry:string)=>studioFrameable(kind,entry)||kind==='code'&&isPreviewSource(entry);

// ---- structured kinds ---------------------------------------------------------------------------------------------------------------

const ItemId=z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const Markdown=z.string().max(200_000);
const Label=z.string().max(2_000);
/** Colors are hex only, so a value can never carry other CSS. */
export const StudioColor=z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/);
const Finite=z.number().min(-1_000_000).max(1_000_000);
const Size=z.number().min(0).max(1_000_000);
/** Images are embedded; nothing is ever fetched. */
export const StudioImageSource=z.string().max(studioLimits.versionBytes).regex(/^data:image\/(?:png|jpeg|gif|webp|svg\+xml);base64,[A-Za-z0-9+/]+={0,2}$/);
const Scalar=z.union([z.string().max(32_000),z.number(),z.boolean(),z.null()]);
export const StudioChartType=z.enum(['bar','line','area','pie','scatter']);

/** Document: Markdown blocks in order. */
export const StudioDocument=z.object({blocks:z.array(z.object({id:ItemId.optional(),type:z.literal('markdown'),text:Markdown}).strict()).max(2_000)}).strict();
export type StudioDocument=z.infer<typeof StudioDocument>;

/** Position and size of a slide element in percent of the slide. */
const slideBox={id:ItemId.optional(),x:z.number().min(-100).max(200),y:z.number().min(-100).max(200),w:z.number().min(0).max(300),h:z.number().min(0).max(300)};
export const StudioSlideChart=z.object({type:StudioChartType,title:Label.optional(),categories:z.array(z.string().max(500)).max(1_000),
 series:z.array(z.object({name:z.string().max(500),values:z.array(z.number().nullable()).max(1_000)}).strict()).min(1).max(20)}).strict()
 .refine(chart=>chart.series.every(item=>item.values.length===chart.categories.length),{message:'series의 values 수는 categories 수와 같아야 합니다.'});
export const StudioSlideElement=z.discriminatedUnion('type',[
 z.object({type:z.literal('markdown'),...slideBox,text:Markdown,color:StudioColor.optional(),align:z.enum(['left','center','right']).optional(),fontSize:z.number().min(4).max(400).optional()}).strict(),
 z.object({type:z.literal('shape'),...slideBox,shape:z.enum(['rect','rounded','ellipse','line','arrow']),fill:StudioColor.optional(),stroke:StudioColor.optional(),text:Label.optional()}).strict(),
 z.object({type:z.literal('image'),...slideBox,src:StudioImageSource,alt:Label.optional()}).strict(),
 z.object({type:z.literal('chart'),...slideBox,chart:StudioSlideChart}).strict(),
]);
export const StudioSlides=z.object({aspect:z.enum(['16:9','4:3']).optional(),
 slides:z.array(z.object({id:ItemId.optional(),layout:z.enum(['title','title-content','two-column','section','blank']),background:StudioColor.optional(),
  elements:z.array(StudioSlideElement).max(200),notes:Markdown.optional()}).strict()).min(1).max(300)}).strict();
export type StudioSlides=z.infer<typeof StudioSlides>;

/** Spreadsheet: sparse cells by A1 address. A formula is text for our own evaluator, never code. */
export const StudioCellFormat=z.object({number:z.string().max(64).optional(),bold:z.boolean().optional(),italic:z.boolean().optional(),align:z.enum(['left','center','right']).optional(),color:StudioColor.optional(),fill:StudioColor.optional()}).strict();
export const StudioCell=z.object({value:Scalar.optional(),formula:z.string().max(8_000).regex(/^=/,'수식은 =로 시작해야 합니다.').optional(),format:StudioCellFormat.optional()}).strict();
/** A1 … XFD1048576. */
const CellAddress=z.string().refine(address=>{const match=/^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(address);return !!match&&(match[1]!.length<3||match[1]!<='XFD')&&Number(match[2])<=1_048_576;},{message:'셀 주소는 A1 형식이어야 합니다.'});
export const StudioSpreadsheet=z.object({sheets:z.array(z.object({name:z.string().trim().min(1).max(100),cells:z.record(CellAddress,StudioCell),
 columnWidths:z.record(z.string().regex(/^[A-Z]{1,3}$/),z.number().min(10).max(2_000)).optional()}).strict()).min(1).max(50)}).strict()
 .superRefine((book,ctx)=>{
  if(new Set(book.sheets.map(sheet=>sheet.name.toLowerCase())).size!==book.sheets.length)ctx.addIssue({code:'custom',path:['sheets'],message:'시트 이름이 겹칩니다.'});
  if(book.sheets.reduce((sum,sheet)=>sum+Object.keys(sheet.cells).length,0)>50_000)ctx.addIssue({code:'custom',path:['sheets'],message:'셀은 50,000개까지입니다.'});
 });
export type StudioSpreadsheet=z.infer<typeof StudioSpreadsheet>;

/** Data: one table and the charts drawn from its columns. */
const ColumnKey=z.string().min(1).max(100);
export const StudioChart=z.object({id:ItemId.optional(),type:StudioChartType,title:Label.optional(),x:ColumnKey,y:z.array(ColumnKey).min(1).max(20)}).strict();
export const StudioData=z.object({columns:z.array(z.object({key:ColumnKey,label:z.string().max(200).optional(),type:z.enum(['text','number','boolean','date'])}).strict()).min(1).max(200),
 rows:z.array(z.array(Scalar).max(200)).max(50_000),charts:z.array(StudioChart).max(50).optional()}).strict()
 .superRefine((data,ctx)=>{
  const keys=new Set(data.columns.map(column=>column.key));
  if(keys.size!==data.columns.length)ctx.addIssue({code:'custom',path:['columns'],message:'열 key가 겹칩니다.'});
  const bad=data.rows.findIndex(row=>row.length!==data.columns.length);
  if(bad>=0)ctx.addIssue({code:'custom',path:['rows',bad],message:'행의 값 수가 열 수와 다릅니다.'});
  data.charts?.forEach((chart,index)=>{for(const key of [chart.x,...chart.y])if(!keys.has(key))ctx.addIssue({code:'custom',path:['charts',index],message:'차트가 없는 열을 가리킵니다: '+key});});
 });
export type StudioData=z.infer<typeof StudioData>;

/** Whiteboard: an arrow ends at a point or at another element (by id). */
const boardBox={id:ItemId,x:Finite,y:Finite,w:Size,h:Size};
const ArrowEnd=z.union([z.object({id:ItemId}).strict(),z.object({x:Finite,y:Finite}).strict()]);
export const StudioBoardElement=z.discriminatedUnion('type',[
 z.object({type:z.literal('shape'),...boardBox,shape:z.enum(['rect','rounded','ellipse','diamond']),text:Label.optional(),fill:StudioColor.optional(),stroke:StudioColor.optional()}).strict(),
 z.object({type:z.literal('note'),...boardBox,text:Label,color:StudioColor.optional()}).strict(),
 z.object({type:z.literal('text'),id:ItemId,x:Finite,y:Finite,text:Label,color:StudioColor.optional(),fontSize:z.number().min(4).max(400).optional()}).strict(),
 z.object({type:z.literal('arrow'),id:ItemId,from:ArrowEnd,to:ArrowEnd,label:Label.optional(),color:StudioColor.optional()}).strict(),
 /** A freehand line (since step 4): x,y pairs in order. */
 z.object({type:z.literal('draw'),id:ItemId,points:z.array(Finite).min(4).max(4_000).refine(points=>points.length%2===0,{message:'points는 x,y 쌍이어야 합니다.'}),color:StudioColor.optional(),width:z.number().min(.5).max(40).optional()}).strict(),
]);
export const StudioWhiteboard=z.object({elements:z.array(StudioBoardElement).max(5_000)}).strict().superRefine((board,ctx)=>{
 const ids=new Set(board.elements.map(item=>item.id));
 if(ids.size!==board.elements.length)ctx.addIssue({code:'custom',path:['elements'],message:'요소 id가 겹칩니다.'});
 board.elements.forEach((item,index)=>{if(item.type==='arrow')for(const end of [item.from,item.to])if('id' in end&&(!ids.has(end.id)||end.id===item.id))ctx.addIssue({code:'custom',path:['elements',index],message:'화살표가 없는 요소를 가리킵니다: '+end.id});});
});
export type StudioWhiteboard=z.infer<typeof StudioWhiteboard>;

export const studioContentSchemas={document:StudioDocument,slides:StudioSlides,spreadsheet:StudioSpreadsheet,data:StudioData,whiteboard:StudioWhiteboard} as const;
/** The shape of each structured kind in one line, for error messages (the agent reads it only when it got the JSON wrong). */
export const studioContentHints:Readonly<Record<StudioStructuredKind,string>>={
 document:'{"blocks":[{"type":"markdown","text":"# 제목"}]}',
 slides:'{"slides":[{"layout":"title|title-content|two-column|section|blank","elements":[{"type":"markdown","x":5,"y":10,"w":90,"h":30,"text":"# 제목"},{"type":"shape","x":0,"y":0,"w":10,"h":10,"shape":"rect|rounded|ellipse|line|arrow","fill":"#336699"},{"type":"chart","x":5,"y":45,"w":90,"h":50,"chart":{"type":"bar|line|area|pie|scatter","categories":["1월"],"series":[{"name":"매출","values":[3]}]}},{"type":"image","x":0,"y":0,"w":10,"h":10,"src":"data:image/png;base64,…"}],"notes":"발표 메모"}]} (x,y,w,h: 슬라이드의 %)',
 spreadsheet:'{"sheets":[{"name":"Sheet1","cells":{"A1":{"value":"합계"},"B1":{"formula":"=SUM(B2:B9)","format":{"number":"#,##0","bold":true}}}}]}',
 data:'{"columns":[{"key":"month","type":"text|number|boolean|date"},{"key":"sales","type":"number"}],"rows":[["1월",3]],"charts":[{"type":"bar|line|area|pie|scatter","x":"month","y":["sales"]}]}',
 whiteboard:'{"elements":[{"type":"shape","id":"a","x":0,"y":0,"w":120,"h":60,"shape":"rect|rounded|ellipse|diamond","text":"시작"},{"type":"note","id":"n","x":200,"y":0,"w":120,"h":80,"text":"메모"},{"type":"text","id":"t","x":0,"y":90,"text":"글"},{"type":"arrow","id":"r","from":{"id":"a"},"to":{"id":"n"}},{"type":"draw","id":"d","points":[0,0,20,10,40,5]}]}',
};

/** What is wrong with a version's files for its kind, or null. `StudioFiles` has already checked paths and sizes. */
export function studioContentProblem(kind:StudioKind,files:Readonly<Record<string,string>>,entry:string):string|null{
 if(!Object.hasOwn(files,entry))return '시작 파일(entry)이 파일 목록에 없습니다: '+entry;
 if(kind==='web'||kind==='design')return isHtmlPath(entry)?null:kind+' 아티팩트의 시작 파일은 .html이어야 합니다.';
 if(!isStructuredKind(kind))return null;
 if(Object.keys(files).length!==1||!/\.json$/i.test(entry))return kind+' 아티팩트는 .json 파일 하나로 되어 있어야 합니다.';
 let value:unknown;
 try{value=JSON.parse(files[entry]!);}catch{return kind+' 내용이 올바른 JSON이 아닙니다. 형식: '+studioContentHints[kind];}
 const parsed=studioContentSchemas[kind].safeParse(value);
 if(parsed.success)return null;
 const first=parsed.error.issues.slice(0,3).map(issue=>(issue.path.length?issue.path.join('.')+': ':'')+issue.message).join('; ').slice(0,600);
 return kind+' 내용이 형식에 맞지 않습니다 ('+first+'). 형식: '+studioContentHints[kind];
}

// ---- /api/studio ------------------------------------------------------------------------------------------------------------------------

const Title=z.string().trim().min(1).max(studioLimits.titleChars);
const Note=z.string().trim().max(studioLimits.noteChars);
const VersionNumber=z.number().int().min(1).max(studioLimits.versions);
/** An exact-text edit of one file (`path`: default the entry file); `oldText` must match exactly once unless `replaceAll`. */
export const StudioEdit=z.object({path:StudioPath.optional(),oldText:z.string().min(1).max(studioLimits.versionBytes),newText:z.string().max(studioLimits.versionBytes),replaceAll:z.boolean().optional()}).strict();
export type StudioEdit=z.infer<typeof StudioEdit>;

/** POST /api/studio/artifacts. Either `files` or a single `content` (stored as `entry`, by default studioDefaultEntry). */
export const studioCreateFields={title:Title,kind:StudioKind,files:StudioFiles.optional(),content:FileText.optional(),entry:StudioPath.optional(),note:Note.optional()};
export const StudioCreate=z.object(studioCreateFields).strict()
 .refine(value=>(value.files === undefined)!==(value.content === undefined),{message:'files와 content 중 하나만 주세요.'});
export type StudioCreate=z.infer<typeof StudioCreate>;
/**
 * POST /api/studio/artifacts/:id/versions: a new immutable version from exactly one of `files` (all files), `content` (replaces the entry
 * file, the others stay) or `edits`. `baseVersion`: refuse (409 revision_conflict) when the artifact has moved on from that version.
 */
export const studioUpdateFields={files:StudioFiles.optional(),content:FileText.optional(),edits:z.array(StudioEdit).min(1).max(studioLimits.edits).optional(),entry:StudioPath.optional(),title:Title.optional(),note:Note.optional(),baseVersion:VersionNumber.optional()};
export const StudioUpdate=z.object(studioUpdateFields).strict()
 .refine(value=>[value.files,value.content,value.edits].filter(item=>item !== undefined).length===1,{message:'files, content, edits 중 하나만 주세요.'});
export type StudioUpdate=z.infer<typeof StudioUpdate>;
/** PATCH /api/studio/artifacts/:id: what is not versioned. */
export const StudioPatch=z.object({title:Title.optional(),pinned:z.boolean().optional(),archived:z.boolean().optional()}).strict()
 .refine(value=>Object.values(value).some(item=>item !== undefined),{message:'바꿀 항목이 없습니다.'});
export type StudioPatch=z.infer<typeof StudioPatch>;
export const StudioRestore=z.object({baseVersion:VersionNumber.optional()}).strict();
/** GET /api/studio/artifacts. `archived` hides archived ones by default. Newest change first, pinned ones before the rest. */
export const StudioListFilter=z.object({search:z.string().trim().max(200).optional(),kind:StudioKind.optional(),pinned:z.boolean().optional(),
 archived:z.enum(['hide','only','all']).default('hide'),limit:z.number().int().min(1).max(studioLimits.listMax).default(50),offset:z.number().int().min(0).max(1_000_000).default(0)}).strict();
export type StudioListFilter=z.input<typeof StudioListFilter>;

export const StudioAuthor=z.enum(['agent','owner']);
export type StudioAuthor=z.infer<typeof StudioAuthor>;
export const StudioArtifact=z.object({id:z.uuid(),title:z.string(),kind:StudioKind,sessionId:z.uuid().nullable(),runId:z.uuid().nullable(),pinned:z.boolean(),archivedAt:z.string().nullable(),
 createdAt:z.string(),updatedAt:z.string(),openedAt:z.string().nullable(),currentVersion:z.number().int(),entry:z.string(),size:z.number().int(),frameable:z.boolean()});
export type StudioArtifact=z.infer<typeof StudioArtifact>;
export const StudioVersion=z.object({version:z.number().int(),entry:z.string(),sha256:z.string(),size:z.number().int(),author:StudioAuthor,note:z.string().nullable(),createdAt:z.string()});
export type StudioVersion=z.infer<typeof StudioVersion>;
export const StudioVersionContent=StudioVersion.extend({files:z.record(z.string(),z.string())});
export type StudioVersionContent=z.infer<typeof StudioVersionContent>;
export const StudioList=z.object({items:z.array(StudioArtifact),total:z.number().int()});
export type StudioList=z.infer<typeof StudioList>;
export const StudioDetail=z.object({artifact:StudioArtifact,versions:z.array(StudioVersion)});
export type StudioDetail=z.infer<typeof StudioDetail>;
/** Create, new version and restore. `changed` false: the content equals the current version, so no version was added. */
export const StudioSaved=z.object({artifact:StudioArtifact,version:StudioVersion,changed:z.boolean()});
export type StudioSaved=z.infer<typeof StudioSaved>;
/** Payload of the conversation event `artifact.saved` (native_events), for the chat card. */
export const StudioSavedEvent=z.object({artifactId:z.uuid(),version:z.number().int(),title:z.string(),kind:StudioKind,action:z.enum(['created','updated']),path:z.string()});
export type StudioSavedEvent=z.infer<typeof StudioSavedEvent>;

// ---- questions about an artifact ----------------------------------------------------------------------------------------------------------

/** The first line of a question about an artifact (apps/web/src/studio-model.ts studioQuestion). */
export const studioQuestionHead='아티팩트에 대한 질문입니다.';
/** How a picked part is quoted in it: every line starts with "> ". */
export const studioQuoteLabels={element:'요소',content:'내용'} as const;
const quoteLine=new RegExp('^> (?:'+Object.values(studioQuoteLabels).join('|')+'): ','m');
/**
 * Whether a message carries an artifact's text (its title or a picked part), so that the run reading it counts as having read untrusted
 * content (run-taint.ts). The server decides this from the text it stores and hands to the model; no field of a request can switch it off.
 */
export const quotesStudioContent=(message:string):boolean=>message.includes(studioQuestionHead)||quoteLine.test(message);

/** The console page of an artifact (the web app routes it). */
export const studioConsolePath=(id:string)=>'/studio/'+id;
/** The iframe's `src`; always use it with `sandbox="allow-scripts"` and nothing more. */
export const studioFramePath=(id:string,version?:number)=>'/api/studio/artifacts/'+id+'/frame'+(version === undefined?'':'?version='+version);

// ---- viewer <-> frame -------------------------------------------------------------------------------------------------------------------------

/*
 * The iframe holds our fixed shell; the artifact runs in a second sandboxed frame inside it (apps/control/src/studio-frame.ts). The viewer
 * only ever talks to the shell (iframe.contentWindow):
 *  1. The viewer makes a random nonce per load, and on the iframe's `load` event posts {type:'init',nonce} to iframe.contentWindow with
 *     targetOrigin '*' (the frame's origin is opaque). The nonce is never in the URL, where the artifact could read it.
 *  2. The shell answers {type:'ready'} and stamps every message with that nonce.
 *  3. The viewer accepts a message only when readStudioFrameMessage() does: event.source is this iframe's window and the nonce is this load's.
 * A message proves which frame it came from, not that a person clicked: the artifact's own script can fake a pick. Treat every text in it
 * as untrusted data.
 */
export const studioChannel='agentos.studio';
export const studioProtocol=1;
/** Bytes of a picked element ({text,tag,selector} as JSON). */
export const studioSelectionBytes=2048;
export const StudioNonce=z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);
const envelope={channel:z.literal(studioChannel),v:z.literal(studioProtocol),nonce:StudioNonce};
export const StudioSelection=z.object({text:z.string(),tag:z.string().max(64),selector:z.string().max(512)}).strict()
 .refine(value=>studioBytes(JSON.stringify(value))<=studioSelectionBytes,{message:'선택 정보가 너무 깁니다.'});
export type StudioSelection=z.infer<typeof StudioSelection>;
/** Where the element is, in CSS pixels of the iframe's viewport (to place the question box). */
const Pixels=z.number().min(-100_000).max(100_000);
export const StudioRect=z.object({x:Pixels,y:Pixels,width:Pixels,height:Pixels}).strict();
export type StudioRect=z.infer<typeof StudioRect>;
export const StudioFrameMessage=z.discriminatedUnion('type',[
 z.object({...envelope,type:z.literal('ready')}).strict(),
 z.object({...envelope,type:z.literal('picked'),selection:StudioSelection,rect:StudioRect}).strict(),
 z.object({...envelope,type:z.literal('error'),message:z.string().max(500)}).strict(),
 z.object({...envelope,type:z.literal('resize'),width:z.number().int().min(0).max(100_000),height:z.number().int().min(0).max(100_000)}).strict(),
]);
export type StudioFrameMessage=z.infer<typeof StudioFrameMessage>;
export const StudioViewerMessage=z.discriminatedUnion('type',[
 z.object({...envelope,type:z.literal('init')}).strict(),
 /** Element picking on or off; it stays on until switched off. */
 z.object({...envelope,type:z.literal('pick'),enabled:z.boolean()}).strict(),
]);
export type StudioViewerMessage=z.infer<typeof StudioViewerMessage>;
/** The viewer's check of a `message` event; null for anything that is not this frame's message of this load. */
export function readStudioFrameMessage(event:{source:unknown;data:unknown},frame:unknown,nonce:string):StudioFrameMessage|null{
 if(!frame||event.source!==frame)return null;
 const parsed=StudioFrameMessage.safeParse(event.data);
 return parsed.success&&parsed.data.nonce===nonce?parsed.data:null;
}
