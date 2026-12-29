// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

export { discoverHub } from "./hub.js";
export {
	applyHubAction,
	type HubActionPlan,
	type HubActionRequest,
	type HubApplyResult,
	type HubExtensionRefresh,
	type HubOffEntry,
	type HubOperation,
	type HubPlanStep,
	type HubRefreshHost,
	type HubRefreshResult,
	type HubRefreshTouch,
	type HubStepOutcome,
	type HubStepReview,
	type HubStepVerification,
	hubImportOutcome,
	hubRefreshTouch,
	planHubAction,
	releaseHubAction,
	retryHubRefresh,
	syncHubExtensionBinaries,
} from "./hub-actions.js";
export type { HubEgressOutcome, HubEgressPlan, HubKeptEgressPreset } from "./hub-egress.js";
export {
	bundledPluginBehindNotice,
	delistedHubCopyNotice,
	type HubCatalogRecord,
	type HubComponent,
	type HubCopy,
	type HubCopyInspection,
	type HubCopyUpdate,
	type HubInventory,
	type HubOrigin,
	inactiveCopyRemedy,
	inspectHubCopy,
	readHubInventory,
} from "./hub-inventory.js";
export { describeHubPair } from "./hub-pairing.js";
export type {
	HubAuditState,
	HubCatalogEntry,
	HubCategory,
	HubComponentKind,
	HubDomain,
	HubEntryKind,
	HubLineage,
	HubLineageKind,
	HubProvidedResource,
	HubRequirementRef,
	HubTier,
} from "./hub-types.js";
export {
	clipAtWord,
	HUB_DOMAIN_LABELS,
	HUB_DOMAINS,
	HUB_ENTRY_KINDS,
	HUB_INDEX_MAX_BYTES,
	HUB_LINEAGE_KINDS,
	HUB_LINEAGE_LABELS,
	isHubAuditState,
	isHubComponentKind,
	isHubDomain,
	isHubKind,
} from "./hub-types.js";

import { createSkillMarketplace } from "../skills/index.js";
import * as hub from "./hub.js";

export { installHubPlan, planHubInstall, resolveHubEntry } from "./hub.js";
export const { discoverMarketplaceSkills, getMarketplaceSkills, knownSkillNames, installSkill } =
	createSkillMarketplace(hub);
export type { HubRowSource } from "./hub-types.js";
export { type HubValidationResult, validateHubEntry } from "./hub-validation.js";
