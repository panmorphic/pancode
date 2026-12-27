// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { DomainModule } from "../../core/domain-loader.js";
import { createSessionBundle } from "./extension.js";

export const SessionDomainModule: DomainModule<"session"> = {
	name: "session",
	createExtension: createSessionBundle,
};
