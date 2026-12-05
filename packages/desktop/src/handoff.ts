import { dirname, join } from "node:path";
import type { SessionId } from "@freehandts/core";

export interface InstalledCli {
	readonly executable: string;
	readonly resources: string;
}

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

function launcherPath(installation: InstalledCli): string {
	return join(dirname(installation.executable), process.platform === "darwin" ? "fht" : "freehandts");
}

export function installedMcpCommand(installation: InstalledCli): string {
	if (process.platform !== "win32") return `${shellQuote(launcherPath(installation))} mcp`;
	const entry = join(installation.resources, "app", "node_modules", "@freehandts", "cli", "dist", "bin.js");
	return `ELECTRON_RUN_AS_NODE=1 ${shellQuote(installation.executable)} ${shellQuote(entry)} mcp`;
}

export function installedResumeCommand(installation: InstalledCli, home: string, sessionId: SessionId): string {
	if (process.platform !== "win32") {
		return `env FREEHANDTS_HOME=${shellQuote(home)} ${shellQuote(launcherPath(installation))} --resume ${shellQuote(sessionId)}`;
	}

	const quote = (value: string) => `'${value.replace(/['\u2018-\u201b]/g, "$&$&")}'`;
	const entry = join(installation.resources, "app", "node_modules", "@freehandts", "cli", "dist", "bin.js");
	return [
		`& { $start = [Diagnostics.ProcessStartInfo]::new(${quote(installation.executable)})`,
		"$start.UseShellExecute = $false",
		"$start.WorkingDirectory = $PWD.ProviderPath",
		`$start.Arguments = ${quote(`"${entry}" --resume "${sessionId}"`)}`,
		"$start.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'",
		"$start.EnvironmentVariables.Remove('ELECTRON_NO_ATTACH_CONSOLE')",
		`$start.EnvironmentVariables['FREEHANDTS_HOME'] = ${quote(home)}`,
		"$child = [Diagnostics.Process]::Start($start)",
		"$child.WaitForExit()",
		"$global:LASTEXITCODE = $child.ExitCode",
		"$child.Dispose() }",
	].join("; ");
}
