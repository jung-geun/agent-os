import {AgentVaultPage} from '../../agent-vault.tsx';

/*
 * Web entry of the Agent Vault plugin (docs/plugins.md §5.2, loading way A): the existing page, unchanged. The app keeps its old id
 * `agent-vault` (manifest legacy.appIds), which the plugin registry names `default`; the `agent-vault` key is the same page for callers
 * that look the app up by its full name.
 */
export const apps={default:AgentVaultPage,'agent-vault':AgentVaultPage};
export default {apps};
