/**
 * Whether a coding agent runs this command: AgentOS marks the commands of its agents (native-agent-tools.ts exec), the CLI agents mark
 * theirs. A hint that stops an agent doing as it was told, not a wall: what keeps an agent out is that it cannot read the private folder
 * (owner token, registry) from its sandbox, and that a change needs a person's terminal.
 */
export const agentMarks=['AGENTOS_AGENT_EXEC','AGENTOS_SCRATCH','CLAUDECODE','CODEX_SANDBOX','GEMINI_CLI','OMPCODE'] as const;
export const agentCaller=(env:NodeJS.ProcessEnv=process.env)=>agentMarks.some(name=>!!env[name]);
