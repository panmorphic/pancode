// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { sha256Hex } from "../../core/hash.js";

export const observationDigest = (value: unknown): string => sha256Hex(JSON.stringify(value) ?? "null");
