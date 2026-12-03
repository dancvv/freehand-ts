import { dirname, join } from "node:path";
import type { SessionId } from "@freehand/core";

export interface InstalledCli {
	readonly executable: string;
	readonly resources: string;
}

export function installedResumeCommand(installation: InstalledCli, home: string, sessionId: SessionId): string {
	if (process.platform !== "win32") {
		const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
		const launcher = join(dirname(installation.executable), "freehand");
		return `env FREEHAND_HOME=${quote(home)} ${quote(launcher)} --resume ${quote(sessionId)}`;
	}

	const quote = (value: string) => `'${value.replace(/['\u2018-\u201b]/g, "$&$&")}'`;
	const entry = join(installation.resources, "app", "node_modules", "@freehand", "cli", "dist", "bin.js");
	return [
		`& { $start = [Diagnostics.ProcessStartInfo]::new(${quote(installation.executable)})`,
		"$start.UseShellExecute = $false",
		"$start.WorkingDirectory = $PWD.ProviderPath",
		`$start.Arguments = ${quote(`"${entry}" --resume "${sessionId}"`)}`,
		"$start.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'",
		"$start.EnvironmentVariables.Remove('ELECTRON_NO_ATTACH_CONSOLE')",
		`$start.EnvironmentVariables['FREEHAND_HOME'] = ${quote(home)}`,
		"$child = [Diagnostics.Process]::Start($start)",
		"$child.WaitForExit()",
		"$global:LASTEXITCODE = $child.ExitCode",
		"$child.Dispose() }",
	].join("; ");
}
