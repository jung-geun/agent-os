#!/usr/bin/env node
// prepublishOnly of the generated AgentOS packages (scripts/build-npm-package.ts). Never runs on install — only on `npm publish`.
// Publishing is the owner's decision (package name, npm account, provenance): docs/release.md. A publish goes through only with
// AGENTOS_PUBLISH=1 (the release workflow sets it, together with `npm publish --provenance`).
if(process.env.AGENTOS_PUBLISH!=='1'){
 process.stderr.write('AgentOS 패키지는 docs/release.md 절차로만 게시합니다. 게시하려면 AGENTOS_PUBLISH=1 을 설정하세요 (CI: npm publish --provenance).\n');
 process.exit(1);
}
