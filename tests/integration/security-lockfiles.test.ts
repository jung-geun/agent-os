import {expect,it} from 'vitest';
import {compareSemver,lockfileKind,parseLockfiles,pnpmKey,type LockfileInput} from '../../apps/control/src/security-lockfiles.ts';
import {parseToml} from '../../apps/control/src/security-toml.ts';

/* Lockfiles of the 보안 점검: every format, read as text. Nothing here installs or runs anything. */
const parse=(files:Record<string,string>)=>parseLockfiles(Object.entries(files).map(([path,text]):LockfileInput=>({path,text})));
/** name@version with d(irect)/t(ransitive)/? and r(untime)/v (development)/? of the only file. */
const packages=(files:Record<string,string>)=>{
 const out=parse(files);expect(out.failed).toEqual([]);expect(out.files).toHaveLength(1);
 return Object.fromEntries(out.files[0]!.packages.map(item=>[item.name+'@'+item.version,(item.direct===null?'?':item.direct?'d':'t')+(item.dev===null?'?':item.dev?'v':'r')]));
};
const skipped=(files:Record<string,string>)=>parse(files).files[0]!.skipped.map(item=>item.name+': '+item.reason);

it('package-lock 2/3: workspaces, nested versions, aliases, links and git packages',()=>{
 const lock=JSON.stringify({lockfileVersion:3,packages:{
  '':{dependencies:{left:'^1',alias:'npm:real@2'},devDependencies:{tool:'^3'},workspaces:['packages/*']},
  'packages/app':{dependencies:{left:'^2'}},
  'node_modules/app':{resolved:'packages/app',link:true},
  'node_modules/left':{version:'1.0.0',resolved:'https://registry.npmjs.org/left/-/left-1.0.0.tgz'},
  'packages/app/node_modules/left':{version:'2.0.0'},
  'node_modules/alias':{name:'real',version:'2.1.0'},
  'node_modules/tool':{version:'3.0.0',dev:true},
  'node_modules/tool/node_modules/@scope/deep':{version:'0.1.0',dev:true},
  'node_modules/forked':{version:'1.0.0',resolved:'git+ssh://git@example.com/x/forked.git#abc'},
 }});
 expect(packages({'package-lock.json':lock})).toEqual({'left@1.0.0':'dr','left@2.0.0':'dr','real@2.1.0':'dr','tool@3.0.0':'dv','@scope/deep@0.1.0':'tv'});
 expect(skipped({'package-lock.json':lock})).toEqual(['app: 로컬 폴더','forked: Git·주소에서 설치']);
});
it('package-lock 1 takes direct packages from package.json',()=>{
 const lock=JSON.stringify({lockfileVersion:1,dependencies:{a:{version:'1.0.0',dependencies:{b:{version:'2.0.0',dev:true}}},b:{version:'1.0.0'}}});
 expect(packages({'web/package-lock.json':lock,'web/package.json':'{"dependencies":{"a":"1"}}'})).toEqual({'a@1.0.0':'dr','b@2.0.0':'tv','b@1.0.0':'tr'});
 expect(packages({'package-lock.json':lock})).toMatchObject({'a@1.0.0':'?r'});
});
it('pnpm 9 with a tools document, peers, aliases and links; pnpm 6 and 5 keys',()=>{
 const nine=`---
lockfileVersion: '9.0'
importers:
  .:
    packageManagerDependencies:
      pnpm:
        specifier: 12.0.0
        version: 12.0.0
packages:
  pnpm@12.0.0:
    resolution: {integrity: sha512-x}
snapshots:
  pnpm@12.0.0: {}
---
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      react-dom:
        specifier: ^19
        version: 19.0.0(react@19.0.0)
      short:
        specifier: npm:real-name@1
        version: real-name@1.2.3
      here:
        specifier: workspace:*
        version: link:packages/here
    devDependencies:
      vite:
        specifier: ^6
        version: 6.0.0
packages:
  react-dom@19.0.0:
    resolution: {integrity: sha512-x}
  react@19.0.0:
    resolution: {integrity: sha512-x}
  real-name@1.2.3:
    resolution: {integrity: sha512-x}
  vite@6.0.0:
    resolution: {integrity: sha512-x}
  '@esbuild/linux-x64@0.2.0':
    resolution: {integrity: sha512-x}
  tar@https://codeload.github.com/x/tar/tar.gz/abc:
    resolution: {tarball: https://codeload.github.com/x/tar/tar.gz/abc}
    version: 1.0.0
snapshots:
  react-dom@19.0.0(react@19.0.0):
    dependencies:
      react: 19.0.0
  react@19.0.0: {}
  real-name@1.2.3: {}
  vite@6.0.0:
    optionalDependencies:
      '@esbuild/linux-x64': 0.2.0
  '@esbuild/linux-x64@0.2.0': {}
  tar@https://codeload.github.com/x/tar/tar.gz/abc: {}
`;
 expect(packages({'pnpm-lock.yaml':nine})).toEqual({'pnpm@12.0.0':'dv','react-dom@19.0.0':'dr','react@19.0.0':'tr','real-name@1.2.3':'dr','vite@6.0.0':'dv','@esbuild/linux-x64@0.2.0':'tv'});
 expect(skipped({'pnpm-lock.yaml':nine})).toEqual(['tar: Git·주소에서 설치']);
 expect(packages({'pnpm-lock.yaml':"lockfileVersion: '6.0'\ndependencies:\n  a:\n    specifier: ^1\n    version: 1.0.0(b@2.0.0)\npackages:\n  /a@1.0.0(b@2.0.0):\n    resolution: {integrity: x}\n    dependencies:\n      b: 2.0.0\n    dev: false\n  /b@2.0.0:\n    resolution: {integrity: x}\n    dev: false\n"})).toEqual({'a@1.0.0':'dr','b@2.0.0':'tr'});
 expect(packages({'pnpm-lock.yaml':'lockfileVersion: 5.4\nspecifiers:\n  a: ^1\ndevDependencies:\n  a: 1.0.0_b@2.0.0\npackages:\n  /a/1.0.0_b@2.0.0:\n    resolution: {integrity: x}\n    dev: true\n'})).toMatchObject({'a@1.0.0':expect.stringMatching(/v$/)});
 expect(pnpmKey('/@scope/name/1.0.0_peer@2.0.0')).toEqual({name:'@scope/name',version:'1.0.0'});
});
it('yarn 1 and yarn berry',()=>{
 const one='# yarn lockfile v1\n\n\n"@s/a@^1.0.0":\n  version "1.0.1"\n  resolved "https://registry.yarnpkg.com/@s/a/-/a-1.0.1.tgz#x"\n  dependencies:\n    b "^2.0.0"\n\nb@^2.0.0, b@~2.0:\n  version "2.0.5"\n  resolved "https://registry.yarnpkg.com/b/-/b-2.0.5.tgz#x"\n\nt@^1:\n  version "1.0.0"\n';
 const manifest='{"dependencies":{"@s/a":"^1.0.0"},"devDependencies":{"t":"^1"}}';
 expect(packages({'yarn.lock':one,'package.json':manifest})).toEqual({'@s/a@1.0.1':'dr','b@2.0.5':'tr','t@1.0.0':'dv'});
 const berry='__metadata:\n  version: 8\n\n"@s/a@npm:^1.0.0":\n  version: 1.0.1\n  resolution: "@s/a@npm:1.0.1"\n  dependencies:\n    b: "npm:^2.0.0"\n  languageName: node\n  linkType: hard\n\n"b@npm:^2.0.0":\n  version: 2.0.5\n  resolution: "b@npm:2.0.5"\n  linkType: hard\n\n"t@npm:^1":\n  version: 1.0.0\n  resolution: "t@npm:1.0.0"\n\n"app@workspace:.":\n  version: 0.0.0-use.local\n  resolution: "app@workspace:."\n  dependencies:\n    "@s/a": "npm:^1.0.0"\n';
 expect(packages({'yarn.lock':berry,'package.json':manifest})).toEqual({'@s/a@1.0.1':'dr','b@2.0.5':'tr','t@1.0.0':'dv'});
});
it('uv, poetry and pinned requirements',()=>{
 const uv='version = 1\nrequires-python = ">=3.12"\n\n[[package]]\nname = "app"\nversion = "0.1.0"\nsource = { virtual = "." }\ndependencies = [\n    { name = "Jinja2" },\n]\n\n[package.dev-dependencies]\ndev = [\n    { name = "pytest", marker = "python_full_version < \'4\'" },\n]\n\n[[package]]\nname = "jinja2"\nversion = "2.4.1"\nsource = { registry = "https://pypi.org/simple" }\ndependencies = [{ name = "markupsafe" }]\n\n[[package]]\nname = "markupsafe"\nversion = "1.0"\nsource = { registry = "https://pypi.org/simple" }\nsdist = { url = "https://x/y.tar.gz", hash = "sha256:x", size = 1 }\n\n[[package]]\nname = "pytest"\nversion = "8.0.0"\nsource = { registry = "https://pypi.org/simple" }\n';
 expect(packages({'uv.lock':uv})).toEqual({'jinja2@2.4.1':'dr','markupsafe@1.0':'tr','pytest@8.0.0':'dv'});
 const poetry='[[package]]\nname = "Flask"\nversion = "1.0"\noptional = false\ngroups = ["main"]\nfiles = [\n    {file = "x.whl", hash = "sha256:x"},\n]\n\n[package.dependencies]\nclick = ">=5"\n\n[[package]]\nname = "click"\nversion = "7.0"\ngroups = ["main", "dev"]\n\n[[package]]\nname = "black"\nversion = "22.1.0"\ngroups = ["dev"]\n\n[metadata]\nlock-version = "2.1"\n';
 expect(packages({'poetry.lock':poetry,'pyproject.toml':'[tool.poetry.dependencies]\npython = "^3.12"\nflask = "*"\n[tool.poetry.group.dev.dependencies]\nblack = {version = "*"}\n'})).toEqual({'flask@1.0':'dr','click@7.0':'tr','black@22.1.0':'dv'});
 const text='# comment\nFlask[async]==1.0 ; python_version > "3" # why\nrequests==2.0.0 \\\n    --hash=sha256:abc\nopen>=1.0\nwild==1.*\n-r other.txt\n--index-url https://x\n-e ./local\ngit+https://example.com/x.git\nnamed @ https://example.com/named.whl\n';
 expect(packages({'requirements-dev.txt':text})).toEqual({'flask@1.0':'?v','requests@2.0.0':'?v'});
 expect(skipped({'requirements.txt':text})).toEqual(['open: 버전이 고정되지 않음','wild: 버전이 고정되지 않음','-e ./local: 로컬 폴더','git: Git·주소에서 설치','named: Git·주소에서 설치']);
 // A file without a single pinned version was not checked: never "clean".
 expect(parse({'requirements.txt':'flask>=1\n'}).failed[0]).toMatchObject({path:'requirements.txt',reason:expect.stringContaining('고정')});
});
it('Cargo.lock with the manifests of its workspace, and go.mod with go.sum',()=>{
 const reg='source = "registry+https://github.com/rust-lang/crates.io-index"\n';
 const cargo='version = 4\n\n[[package]]\nname = "app"\nversion = "0.1.0"\ndependencies = [\n "serde",\n "rand 0.8.0",\n "tester",\n]\n\n[[package]]\nname = "rand"\nversion = "0.7.0"\n'+reg+'\n[[package]]\nname = "rand"\nversion = "0.8.0"\n'+reg+'\n[[package]]\nname = "serde"\nversion = "1.0.0"\n'+reg+'dependencies = ["rand 0.7.0"]\n\n[[package]]\nname = "tester"\nversion = "2.0.0"\n'+reg;
 expect(packages({'Cargo.lock':cargo,'Cargo.toml':'[package]\nname = "app"\n[dependencies]\nserde = { version = "1", features = ["derive"] }\nrand = "0.8"\n[dev-dependencies]\ntester = "2"\n'})).toEqual({'rand@0.7.0':'tr','rand@0.8.0':'dr','serde@1.0.0':'dr','tester@2.0.0':'dv'});
 const go='module example.com/app\n\ngo 1.22\n\nrequire (\n\tgithub.com/a/b v1.2.3\n\tgithub.com/c/d v0.0.0-20200101000000-abcdefabcdef // indirect\n)\nrequire golang.org/x/net v0.1.0 // indirect\nreplace github.com/a/b => ../b\nreplace golang.org/x/net v0.1.0 => golang.org/x/net v0.2.0\nretract [v1.0.0, v1.1.0]\n';
 expect(packages({'go.mod':go})).toEqual({'github.com/c/d@0.0.0-20200101000000-abcdefabcdef':'t?','golang.org/x/net@0.2.0':'t?'});
 expect(skipped({'go.mod':go})).toEqual(['github.com/a/b: 로컬 폴더로 바꿈']);
 expect(packages({'go.mod':'module m\ngo 1.15\nrequire a.io/x v1.0.0\n','go.sum':'a.io/x v1.0.0 h1:x\nb.io/y v1.9.0 h1:x\nb.io/y v1.10.0 h1:x\nb.io/z v9.0.0/go.mod h1:x\n'})).toEqual({'a.io/x@1.0.0':'d?','b.io/y@1.10.0':'t?'});
});
it('names what it cannot read, and hostile text changes nothing outside its own file',()=>{
 const out=parse({
  'a/package-lock.json':'{"packages":','b/pnpm-lock.yaml':'a: &a [1]\nlockfileVersion: *a\n','c/yarn.lock':'not a lock','d/uv.lock':'version = 1\n[[package]\n','e/Cargo.lock':'','f/go.mod':'module x\nrequire (\nbroken\n)\n','g/poetry.lock':'x = 1\n',
  'ok/package-lock.json':'{"lockfileVersion":3,"packages":{"node_modules/__proto__":{"version":"1.0.0"},"node_modules/bad name":{"version":"1.0.0"},"node_modules/x":{"version":"1.0.0\\u001b[31m"},"node_modules/good":{"version":"1.0.0"}}}',
 });
 expect(out.failed.map(item=>item.path)).toEqual(['a/package-lock.json','b/pnpm-lock.yaml','c/yarn.lock','d/uv.lock','e/Cargo.lock','f/go.mod','g/poetry.lock']);
 expect(out.files[0]!.packages.map(item=>item.name)).toEqual(expect.arrayContaining(['good']));
 expect(out.files[0]!.skipped.map(item=>item.name)).toEqual(['bad name','x']);
 expect(({} as Record<string,unknown>).polluted??null).toBeNull();
 expect(Object.keys(parseToml('[__proto__]\npolluted = true\n'))).toEqual(['__proto__']);
 expect(()=>parseToml('a = 1\na = 2')).toThrow(/두 번/);
 expect(()=>parseToml('a = '+'['.repeat(500))).toThrow(/깊/);
 expect(['1.0.0-rc.1','1.0.0','1.0.10','1.0.9','1.0.0-alpha'].sort(compareSemver)).toEqual(['1.0.0-alpha','1.0.0-rc.1','1.0.0','1.0.9','1.0.10']);
 expect(['npm-shrinkwrap.json','requirements/base.txt','dev-requirements.txt','notes.txt','go.sum'].map(lockfileKind)).toEqual(['package-lock.json','requirements.txt','requirements.txt',null,null]);
});
