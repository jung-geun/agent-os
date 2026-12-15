/** Shared event log of the plugin fixtures (tests/integration/plugin-host.test.ts reads it). Not a plugin: no plugin.json, `_` prefix. */
export function fixtureEvents():string[]{const g=globalThis as {__pluginFixtureEvents?:string[]};return g.__pluginFixtureEvents??=[];}
