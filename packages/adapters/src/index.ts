/** Agent adapters: one contract, one implementation per agent CLI (claude-code, codex, opencode). */
export { claudeCode } from "./claude-code";
export { codex } from "./codex";
export { type AgentAdapter, type AgentCall, type AgentResult, resultOf } from "./contract";
export { opencode } from "./opencode";
export { agentSettings } from "./settings";
