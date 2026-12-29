// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
export type { ResourceDiagnostic } from "./collision.js";
export type { ResourceList, SkillsContract } from "./contract.js";
export { createMarketplaceOfferRegistration } from "./marketplace-offer.js";
export type { PromptTemplate, PromptTemplateExpansion } from "./prompts/loader.js";
export { expandPromptTemplateInput, loadPromptTemplates, type PromptTemplateRoot } from "./prompts/loader.js";
export { skillAuthoringDiagnostics, skillVerification } from "./skills/authoring-check.js";
export { installedSkillNames, installedSkillPlugins } from "./skills/availability.js";
export {
	bareSkillIdentity,
	bareSkillManifest,
	bareSkillRemedy,
	isBareSkillDirectory,
	nestedSkillDirectories,
} from "./skills/bare-skill.js";
export type { SkillCatalogRowKind } from "./skills/catalog-view.js";
export { buildSkillCatalogView } from "./skills/catalog-view.js";
export { normalizedSkillHash } from "./skills/content-hash.js";
export type { LoadSkillsInput, Skill, SkillCatalogInvalidReason, SkillMcpOrigin } from "./skills/loader.js";
export {
	defaultSkillRoots,
	loadSkills,
	mcpSkillToolSurface,
	modelVisibleSkills,
	parsePendingSkillRequests,
	parseSkillCommand,
	SKILL_SURFACE_CLEAR_ARG,
	type SkillList,
	type SkillRoot,
	type SkillSource,
	skillCatalogValidity,
	skillFileProblem,
	suggestableSkills,
} from "./skills/loader.js";
export type { MarketplaceSkill } from "./skills/marketplace.js";
export { createSkillMarketplace } from "./skills/marketplace.js";
export { checkSkillDrift, checkSkillDriftBatch } from "./skills/provenance-pin.js";
export { skillDisablesModelInvocation, skillMetadata } from "./skills/skill-metadata.js";
export { createSkillsReminderRegistration, isSubstantiveUserTurn } from "./skills-reminder.js";
