import { existsSync } from "fs";

// The vault's working folder (SYS-579): newer vaults use Agent, older ones still Claude.
export const WORK_CANDIDATES = ["00_System/AI/Agent", "00_System/AI/Claude"];

let workRelValue = WORK_CANDIDATES[0];

/** Pick the first candidate that exists as a folder under the vault root. Call once at load. */
export function resolveWorkDir(vaultBase: string): string {
	// Forward-slash join: the build does not externalize "path" (it only externalizes fs).
	workRelValue = WORK_CANDIDATES.find((c) => existsSync(`${vaultBase.replace(/\\/g, "/")}/${c}`)) ?? WORK_CANDIDATES[0];
	return workRelValue;
}

/** Vault-relative working folder, forward slashes. */
export function workRel(): string {
	return workRelValue;
}
