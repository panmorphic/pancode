// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { capabilityEnvelope, envelopeDigest } from "@pancode/sdk/pack";
import type { HubIdentity } from "../../core/hub-identity.js";
import type { InstalledExtension } from "./types.js";

export function extensionIdentity(entry: InstalledExtension): HubIdentity {
	return {
		kind: "extension",
		id: entry.id,
		version: entry.version,
		digest: entry.provenance?.contentDigest ?? "",
		scope: entry.scope,
		...(entry.runtimeV2 ? { envelopeDigest: envelopeDigest(capabilityEnvelope(entry.runtimeV2, entry.plugin)) } : {}),
	};
}
