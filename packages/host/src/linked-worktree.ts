import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export interface LinkedWorktree {
	readonly root: string;
	readonly project: string;
	readonly admin: string;
	readonly common: string;
}

export function linkedWorktree(cwd: string): LinkedWorktree | null {
	try {
		const paths = execFileSync("git", [
			"-c", "core.fsmonitor=false", "-C", cwd, "rev-parse", "--path-format=absolute",
			"--show-toplevel", "--absolute-git-dir", "--git-common-dir",
		], { env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
			encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }).trimEnd().split(/\r?\n/);
		if (paths.length !== 3) return null;
		const [root, admin, common] = paths.map(path => realpathSync(path));
		if (!root || !admin || !common || basename(common) !== ".git" || dirname(admin) !== join(common, "worktrees")) return null;
		const backlink = readFileSync(join(admin, "gitdir"), "utf8").trimEnd();
		if (realpathSync(resolve(admin, backlink)) !== join(root, ".git")) return null;
		return { root, admin, common, project: dirname(common) };
	} catch {
		return null;
	}
}

/** Git recreates the active branch's loose ref and reflog when it commits on a packed branch. */
function refAccess(tree: LinkedWorktree, prepareMounts: boolean): { files: string[]; directories: string[] } {
	const files: string[] = [];
	const directories: string[] = [];
	try {
		const head = readFileSync(join(tree.admin, "HEAD"), "utf8").trim();
		if (!head.startsWith("ref: refs/heads/")) return { files, directories };
		const ref = head.slice("ref: ".length);
		execFileSync("git", ["check-ref-format", ref], { stdio: "ignore", timeout: 3000 });
		const parts = ref.slice("refs/heads/".length).split("/");
		for (const base of [join(tree.common, "refs", "heads"), join(tree.common, "logs", "refs", "heads")]) {
			if (!existsSync(base) || realpathSync(base) !== base) continue;
			let parent = base;
			for (const part of parts.slice(0, -1)) {
				parent = join(parent, part);
				let stat = lstatSync(parent, { throwIfNoEntry: false });
				if (!stat && prepareMounts) {
					// Bind mounts require an existing directory. Create the exact leaf instead of binding all branches.
					mkdirSync(parent, { recursive: true });
					stat = lstatSync(parent);
				}
				if (stat && (!stat.isDirectory() || realpathSync(parent) !== parent)) return { files: [], directories: [] };
				if (!stat) files.push(parent); // Seatbelt can allow Git to create this exact directory.
			}
			const file = join(parent, parts.at(-1)!);
			const stat = lstatSync(file, { throwIfNoEntry: false });
			if (stat && !stat.isFile()) return { files: [], directories: [] };
			files.push(file, file + ".lock");
			directories.push(parent);
		}
	} catch {
		return { files: [], directories: [] };
	}
	return { files, directories };
}

export function worktreeRefFiles(tree: LinkedWorktree): string[] {
	return refAccess(tree, false).files;
}

export function writableGitMetadata(tree: LinkedWorktree, mountRefParents = true): string[] {
	const refs = mountRefParents ? refAccess(tree, true).directories : [];
	return [...new Set([tree.admin, join(tree.common, "objects"), ...refs])]
		.filter(dir => existsSync(dir) && realpathSync(dir) === dir);
}
