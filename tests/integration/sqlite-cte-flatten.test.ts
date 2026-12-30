import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {describe,expect,it} from 'vitest';
import {flattenCteChains,flattenWithStatement,nestedTooDeep,parseWith,splitStatements} from '../../packages/db/src/cte-flatten.ts';

/*
 * SQLite 3.54 (Node 24.24+) refuses migration 0016's long CTE chain ("VIEWs and/or subqueries nested too deep"); the runner then
 * executes the TEMP-table form from cte-flatten.ts. These tests check that form gives exactly the rows the original gives, for real
 * shared-desktop documents: `converted` was recorded from the original on 3.53.4 (Node 24.22.1), and where this SQLite still runs the
 * original it is compared too.
 */
const migration=readFileSync(new URL('../../packages/db/migrations/0016_shared_desktop_presentation.sql',import.meta.url),'utf8');
const fresh=()=>{const db=new DatabaseSync(':memory:');db.exec("CREATE TABLE settings(key text PRIMARY KEY,value text NOT NULL,revision integer NOT NULL DEFAULT 0,updated_at text)");return db;};
const documents:Record<string,unknown>[]=[
 {version:1,document:{windows:[{app:'workspace',path:'/workspace?tab=remote&x=1',minimized:false},{app:'external-agents',path:'/agents',minimized:true},{app:'knowledge',path:'/knowledge?id=a%3Ab&cite=1',minimized:false},{app:'files',path:'/files',minimized:false},{app:'linux-computer',path:'/linux#h',minimized:false}],order:['files','knowledge','workspace','linux-computer'],pins:['workspace','voice','knowledge','workspace'],activeApp:'files',showingDesktop:false}},
 {version:1,document:{windows:[{app:'knowledge',path:'/knowledge?id=x&cite=doc%3A1',minimized:true},{app:'workspace',path:'/workspace?tab=remote',minimized:true}],order:['workspace'],pins:[],activeApp:'workspace',showingDesktop:true},recent:['a']},
 {version:1,document:{windows:[{app:'agents',path:'/agents',minimized:false},{app:'agents',path:'/agents?x=1',minimized:false}],order:['agents','agents'],pins:['agents'],activeApp:null,showingDesktop:null}},
 {version:1,document:{windows:[],order:[],pins:[],activeApp:null,showingDesktop:false}},
];
/** What the original 0016 makes of each document (`recent` is emptied, the revision goes up by one). */
const converted=[
 {windows:[{app:'external-agents',path:'/external-agents',minimized:true},{app:'knowledge',path:'/knowledge',minimized:false},{app:'macos-vm',path:'/macos-vm',minimized:false}],order:['knowledge','external-agents','macos-vm'],pins:['external-agents','knowledge'],activeApp:'macos-vm',showingDesktop:false},
 {windows:[{app:'knowledge',path:'/knowledge',minimized:true},{app:'external-agents',path:'/external-agents?tab=remote',minimized:true}],order:['external-agents','knowledge'],pins:[],activeApp:null,showingDesktop:true},
 {windows:[{app:'agents',path:'/agents',minimized:false}],order:['agents'],pins:['agents'],activeApp:'agents',showingDesktop:false},
 {windows:[],order:[],pins:[],activeApp:null,showingDesktop:true},
].map(document=>({value:JSON.stringify({version:1,document,recent:[]}),revision:1}));
const run=(sql:string,document?:unknown)=>{
 const db=fresh();
 if(document)db.prepare("INSERT INTO settings(key,value) VALUES('shared-desktop',?)").run(JSON.stringify(document));
 db.exec(sql);
 const row=db.prepare("SELECT value,revision FROM settings WHERE key='shared-desktop'").get() as {value:string;revision:number}|undefined;
 const temp=db.prepare("SELECT count(*) AS n FROM temp.sqlite_master").get() as {n:number};
 db.close();
 return {row,temp:temp.n};
};

describe('CTE chains flattened into TEMP tables (SQLite 3.54 migration fallback)',()=>{
 it('splits statements at top-level semicolons, keeping trigger bodies, strings and comments whole',()=>{
  const parts=splitStatements("CREATE TEMP TRIGGER t BEFORE INSERT ON x BEGIN SELECT 1; SELECT CASE WHEN 1 THEN 'a;b' END; END;\n-- c;\nSELECT ';' /* ; */ ;UPDATE x SET y=(SELECT 1);");
  expect(parts.map(part=>part.trim())).toEqual(["CREATE TEMP TRIGGER t BEFORE INSERT ON x BEGIN SELECT 1; SELECT CASE WHEN 1 THEN 'a;b' END; END;","-- c;\nSELECT ';' /* ; */ ;",'UPDATE x SET y=(SELECT 1);']);
 });
 it('parses a WITH RECURSIVE chain with column lists and marks only self-referencing CTEs recursive',()=>{
  const parsed=parseWith("-- head\nWITH RECURSIVE a AS (SELECT 1 AS n), b(n, m) AS (SELECT n, n FROM a UNION ALL SELECT n+1, m FROM b WHERE n<3), c AS MATERIALIZED (SELECT * FROM b)\nSELECT count(*) FROM c;")!;
  expect(parsed.ctes.map(cte=>[cte.name,cte.columns,cte.recursive])).toEqual([['a',null,false],['b','(n, m)',true],['c',null,false]]);
  expect(parsed.main.trim()).toBe('SELECT count(*) FROM c;');
  const db=new DatabaseSync(':memory:');
  db.exec(flattenWithStatement("WITH RECURSIVE a AS (SELECT 1 AS n), b(n, m) AS (SELECT n, n FROM a UNION ALL SELECT n+1, m FROM b WHERE n<3) SELECT 1;")!.replace('SELECT 1;','CREATE TABLE out AS SELECT * FROM b;'));
  expect(db.prepare('SELECT n,m FROM out ORDER BY n').all().map(row=>({...row}))).toEqual([{n:1,m:1},{n:2,m:1},{n:3,m:1}]);
  db.close();
 });
 it('leaves SQL without a multi-CTE statement alone',()=>{
  expect(flattenCteChains('CREATE TABLE a(x); WITH one AS (SELECT 1) SELECT * FROM one;')).toBeNull();
  expect(nestedTooDeep(new Error('VIEWs and/or subqueries nested too deep'))).toBe(true);
  expect(nestedTooDeep(new Error('no such table: x'))).toBe(false);
 });
 it('migration 0016 flattened gives the same documents and revisions as the original, and leaves no TEMP objects',()=>{
  const flat=flattenCteChains(migration);
  expect(flat).not.toBeNull();
  expect(flat!).not.toMatch(/^\s*WITH\b/m);
  for(const [index,document] of [undefined,...documents].entries()){
   const expected=index?converted[index-1]:undefined,flattened=run(flat!,document);
   expect(flattened.row).toEqual(expected);
   expect(flattened.temp).toBe(0);
   let original:ReturnType<typeof run>;
   try{original=run(migration,document);}catch(error){if(!nestedTooDeep(error))throw error;continue;} // SQLite 3.54
   expect(original.row).toEqual(expected);
  }
  // The conversion really happened: a workspace window became external-agents, linux-computer became macos-vm.
  expect(JSON.parse(run(flat!,documents[0]).row!.value).document.windows.map((window:{app:string})=>window.app)).toEqual(['external-agents','knowledge','macos-vm']);
 });
 it('the flattened 0016 still refuses a structurally invalid stored document like the original (guard trigger kept)',()=>{
  const bad={version:1,document:{windows:{},order:[],pins:[]}};
  expect(()=>run(migration,bad)).toThrow(/P0001/);
  expect(()=>run(flattenCteChains(migration)!,bad)).toThrow(/P0001/);
 });
});
