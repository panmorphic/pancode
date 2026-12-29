// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

export { parseFrontmatter } from "./frontmatter.js";
export {
	cachedFrontmatterParser,
	keepFrontmatterCacheInMemory,
	withFrontmatterCache,
} from "./frontmatter-cache.js";
export type {
	Playbook,
	PlaybookListing,
	PlaybookStep,
	PlaybookStepScope,
} from "./playbook.js";
export {
	builtinPlaybooksDir,
	listPlaybooks,
	loadPlaybook,
	PLAYBOOK_COMMANDS_REMEDY,
	PLAYBOOK_COMMANDS_REPO_PATH,
	PlaybookCommandRegistryMissingError,
	parsePlaybook,
	playbookCommandsFor,
	playbookPromptVariables,
	playbookStepBoundaries,
	projectPlaybooksDir,
	renderPlaybookPrompt,
	resolvePlaybookReferences,
	validatePlaybookCommands,
	validatePlaybookGraph,
} from "./playbook.js";
export type { PlaybookCommandRegistry } from "./playbook-commands.js";
export { playbookCommandsPath } from "./playbook-commands.js";
export {
	pluginResourceComponents,
	resolvePluginReferences,
} from "./plugin-references.js";
export { type AgentRecipe, recipeIdFromPath } from "./recipe.js";
export { parseAgentRecipeSchema } from "./recipe-schema.js";
export { type AgentRecipeDiagnostic, discoverAgentRecipes } from "./registry.js";
export type { OracleResult } from "./result-contract.js";
export { parseOracleResult } from "./result-contract.js";
export type { CouncilReport } from "./result-contract-council.js";
export {
	COUNCIL_BALLOT_VERDICT_MAX_BYTES,
	COUNCIL_SEAT_NOT_RUN_WORDS,
	isCouncilBallotOption,
	isCouncilSeatNotRun,
	parseCouncilReport,
} from "./result-contract-council.js";
export { parseVerifierResult } from "./result-contract-gate.js";
export { isHoareResultContract } from "./result-contract-types.js";
export type { AgentSpec } from "./spec.js";
export {
	type AgentAudience,
	assertAgentSpecPolicy,
	externalDelegationSpec,
	isReadOnlyShadow,
	isUserVisibleAgent,
	normalizeAgentSpec,
	routedAgents,
} from "./spec.js";
