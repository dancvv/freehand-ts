import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import ts from "typescript";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUT = join(ROOT, "dist", "npm-package");
const DIST = join(OUT, "dist");
const WEB_OUT = join(DIST, "web");
const DESKTOP_DIST = join(ROOT, "packages", "desktop", "dist");

const rootPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const corePkg = JSON.parse(readFileSync(join(ROOT, "packages", "core", "package.json"), "utf8"));
const desktopPkg = JSON.parse(readFileSync(join(ROOT, "packages", "desktop", "package.json"), "utf8"));
const version = rootPkg.version;
const nodeEngine = rootPkg.engines?.node;
if (typeof nodeEngine !== "string" || !nodeEngine) {
	throw new Error("Missing engines.node in root package.json.");
}
const ptyVersion = desktopPkg.dependencies?.["@lydell/node-pty"];
if (typeof ptyVersion !== "string" || !ptyVersion) {
	throw new Error("Missing @lydell/node-pty version in packages/desktop/package.json.");
}
const notices = ["LICENSE", "THIRD_PARTY_NOTICES.md"]
	.map((file) => readFileSync(join(ROOT, file), "utf8").trim())
	.join("\n\n");

rmSync(OUT, { recursive: true, force: true });
mkdirSync(WEB_OUT, { recursive: true });

// Bundle CLI + SDK as pure ESM with code-splitting so `fht --version` and `fht acp`
// stay fast while sharing zero-dependency runtime chunks.
await build({
	entryPoints: {
		bin: join(ROOT, "packages/cli/dist/bin.js"),
		index: join(ROOT, "packages/sdk/dist/index.js"),
	},
	bundle: true,
	splitting: true,
	platform: "node",
	target: "node22",
	format: "esm",
	outdir: DIST,
	outExtension: { ".js": ".mjs" },
	chunkNames: "chunks/[name]-[hash]",
	external: ["node:*", "google-auth-library"],
});

// Ensure executable shebang on dist/bin.mjs (avoid duplicating if esbuild preserved it).
const binPath = join(DIST, "bin.mjs");
const rawBin = readFileSync(binPath, "utf8");
const binContent = rawBin.startsWith("#!/usr/bin/env node")
	? rawBin
	: `#!/usr/bin/env node\n${rawBin}`;
writeFileSync(binPath, binContent, "utf8");
chmodSync(binPath, 0o755);

// Bundle pure-Node local web workspace server (zero Electron required).
await build({
	entryPoints: [join(DESKTOP_DIST, "web-server.js")],
	bundle: true,
	platform: "node",
	target: "node22",
	format: "esm",
	outfile: join(WEB_OUT, "web-server.mjs"),
	external: ["node:*", "electron", "@lydell/node-pty", "google-auth-library"],
	banner: {
		js: `/*!\n${notices.slice(0, 1200)}\n*/`,
	},
});

const webAssets = [
	"index.html",
	"renderer.bundle.js",
	"web-bridge.js",
	"style.css",
	"Temml-Local.css",
	"Temml.woff2",
	"message-content.css",
	"session-library.css",
	"conversation-find.css",
	"workbench-feature.css",
	"git-workbench.css",
	"xterm.css",
	"app-icon.png",
	"marked-LICENSE.txt",
	"temml-LICENSE.txt",
	"xterm-LICENSE.txt",
	"xterm-addon-fit-LICENSE.txt",
];
for (const asset of webAssets) {
	const src = join(DESKTOP_DIST, asset);
	if (!existsSync(src)) throw new Error(`Missing built web asset: ${src}. Run npm run build first.`);
	cpSync(src, join(WEB_OUT, asset));
}
const chunksDir = join(DESKTOP_DIST, "chunks");
if (existsSync(chunksDir)) {
	cpSync(chunksDir, join(WEB_OUT, "chunks"), { recursive: true });
}

// Emit self-contained ESM TypeScript declarations directly from the compiler-generated
// workspace `.d.ts` graph rooted at `packages/sdk/dist/index.d.ts`.
function emitPublishedDeclarations() {
	const workspaceDists = new Map(
		["core", "host", "sdk"].map((pkg) => [pkg, realpathSync(join(ROOT, "packages", pkg, "dist"))]),
	);
	const sdkEntryDts = realpathSync(join(ROOT, "packages", "sdk", "dist", "index.d.ts"));
	if (!existsSync(sdkEntryDts)) {
		throw new Error(`Missing built SDK declaration entrypoint: ${sdkEntryDts}. Run npm run build first.`);
	}

	const compilerOptions = {
		target: ts.ScriptTarget.ES2023,
		module: ts.ModuleKind.NodeNext,
		moduleResolution: ts.ModuleResolutionKind.NodeNext,
		lib: ["lib.es2023.d.ts"],
		strict: true,
		skipLibCheck: false,
		noEmit: true,
	};
	const program = ts.createProgram([sdkEntryDts], compilerOptions);
	const diagnostics = ts.getPreEmitDiagnostics(program);
	if (diagnostics.length > 0) {
		const rendered = diagnostics
			.map((d) => {
				const loc = d.file && d.start !== undefined
					? `${relative(ROOT, d.file.fileName)}:${d.file.getLineAndCharacterOfPosition(d.start).line + 1}`
					: "unknown";
				return `${loc} TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`;
			})
			.join("\n");
		throw new Error(`Workspace SDK declarations failed typecheck:\n${rendered}`);
	}
	const checker = program.getTypeChecker();

	const toPosix = (p) => p.split(sep).join("/");
	const isInside = (filePath, dirPath) => {
		const rel = relative(dirPath, filePath);
		return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== "..";
	};

	function canonicalPath(filePath) {
		try {
			return realpathSync(filePath);
		} catch {
			return filePath;
		}
	}

	function outputPathFor(sourceDtsPath) {
		const canonical = canonicalPath(sourceDtsPath);
		if (canonical === sdkEntryDts) return join(DIST, "index.d.mts");
		for (const [pkg, distDir] of workspaceDists) {
			if (isInside(canonical, distDir) && canonical.endsWith(".d.ts")) {
				const rel = relative(distDir, canonical).replace(/\.d\.ts$/, ".d.mts");
				return join(DIST, "types", pkg, rel);
			}
		}
		return null;
	}

	function toRelativeMjs(fromOutPath, toOutPath) {
		const rel = toPosix(relative(dirname(fromOutPath), toOutPath)).replace(/\.d\.mts$/, ".mjs");
		return rel.startsWith(".") ? rel : `./${rel}`;
	}

	function resolveModuleDts(specifier, containingFile) {
		const resolved = ts.resolveModuleName(specifier, containingFile, compilerOptions, ts.sys).resolvedModule;
		if (!resolved?.resolvedFileName) {
			throw new Error(`Could not resolve declaration module "${specifier}" from ${relative(ROOT, containingFile)}.`);
		}
		const canonical = canonicalPath(resolved.resolvedFileName);
		if (!outputPathFor(canonical)) {
			throw new Error(
				`Declaration module "${specifier}" from ${relative(ROOT, containingFile)} resolved outside workspace packages (${canonical}).`,
			);
		}
		return canonical;
	}

	const moduleExportNamesCache = new Map();
	function moduleExportNames(filePath) {
		const cached = moduleExportNamesCache.get(filePath);
		if (cached) return cached;
		const sf = program.getSourceFile(filePath);
		const names = new Set();
		if (sf) {
			const modSym = checker.getSymbolAtLocation(sf);
			if (modSym) {
				for (const exp of checker.getExportsOfModule(modSym)) {
					names.add(exp.getName());
				}
			}
		}
		moduleExportNamesCache.set(filePath, names);
		return names;
	}

	function resolveNamedSpecifierTarget(specifierNode, fallbackFile) {
		const importedName = (specifierNode.propertyName ?? specifierNode.name).text;
		const sym = checker.getSymbolAtLocation(specifierNode.name);
		if (!sym) return { targetFile: fallbackFile, exportName: importedName };
		let resolvedSym = sym;
		if (resolvedSym.flags & ts.SymbolFlags.Alias) {
			try {
				resolvedSym = checker.getAliasedSymbol(resolvedSym);
			} catch {
				return { targetFile: fallbackFile, exportName: importedName };
			}
		}
		const decls = resolvedSym.declarations;
		if (!decls || decls.length === 0) return { targetFile: fallbackFile, exportName: importedName };
		const files = new Set(decls.map((d) => canonicalPath(d.getSourceFile().fileName)));
		if (files.size !== 1) return { targetFile: fallbackFile, exportName: importedName };
		const [targetFile] = files;
		if (!targetFile || !outputPathFor(targetFile)) return { targetFile: fallbackFile, exportName: importedName };
		const exportName = resolvedSym.getName();
		if (!moduleExportNames(targetFile).has(exportName)) {
			return { targetFile: fallbackFile, exportName: importedName };
		}
		return { targetFile, exportName };
	}

	const visited = new Set();
	const queue = [sdkEntryDts];
	const emittedFiles = [];

	while (queue.length > 0) {
		const currentFile = queue.shift();
		if (!currentFile || visited.has(currentFile)) continue;
		visited.add(currentFile);

		const sourceFile = program.getSourceFile(currentFile);
		if (!sourceFile) {
			throw new Error(`Missing SourceFile in TypeScript program for ${currentFile}.`);
		}
		const outPath = outputPathFor(currentFile);
		if (!outPath) {
			throw new Error(`Unexpected non-workspace declaration file in queue: ${currentFile}.`);
		}

		const enqueue = (targetFile) => {
			if (!visited.has(targetFile)) queue.push(targetFile);
		};

		const replacements = [];

		const rewriteImportOrExportSpecifier = (specifierText, node) => {
			if (specifierText.startsWith("node:")) return null;
			if (!specifierText.startsWith(".") && !specifierText.startsWith("@freehandts/")) {
				throw new Error(
					`Published SDK declarations cannot depend on external package "${specifierText}" (referenced in ${relative(ROOT, currentFile)}).`,
				);
			}
			return resolveModuleDts(specifierText, currentFile);
		};

		const formatBinding = (isTypeOnly, exportName, localName) => {
			const prefix = isTypeOnly ? "type " : "";
			return exportName === localName ? `${prefix}${localName}` : `${prefix}${exportName} as ${localName}`;
		};

		const visitImportTypes = (node) => {
			if (
				ts.isImportTypeNode(node) &&
				ts.isLiteralTypeNode(node.argument) &&
				ts.isStringLiteral(node.argument.literal)
			) {
				const targetFile = rewriteImportOrExportSpecifier(node.argument.literal.text, node);
				if (targetFile) {
					enqueue(targetFile);
					const rel = toRelativeMjs(outPath, outputPathFor(targetFile));
					replacements.push({
						start: node.argument.literal.getStart(sourceFile),
						end: node.argument.literal.getEnd(),
						text: JSON.stringify(rel),
					});
				}
			}
			ts.forEachChild(node, visitImportTypes);
		};

		for (const stmt of sourceFile.statements) {
			if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
				const fallbackFile = rewriteImportOrExportSpecifier(stmt.moduleSpecifier.text, stmt);
				if (!fallbackFile) continue;
				const clause = stmt.importClause;
				if (clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
					const grouped = new Map();
					for (const el of clause.namedBindings.elements) {
						const { targetFile, exportName } = resolveNamedSpecifierTarget(el, fallbackFile);
						enqueue(targetFile);
						const list = grouped.get(targetFile) ?? [];
						list.push(formatBinding(!clause.isTypeOnly && el.isTypeOnly, exportName, el.name.text));
						grouped.set(targetFile, list);
					}
					const prefix = clause.isTypeOnly ? "import type" : "import";
					const lines = [...grouped.entries()].map(([targetFile, bindings]) => {
						const rel = toRelativeMjs(outPath, outputPathFor(targetFile));
						return `${prefix} { ${bindings.join(", ")} } from ${JSON.stringify(rel)};`;
					});
					replacements.push({
						start: stmt.getStart(sourceFile),
						end: stmt.getEnd(),
						text: lines.join("\n"),
					});
				} else {
					enqueue(fallbackFile);
					const rel = toRelativeMjs(outPath, outputPathFor(fallbackFile));
					replacements.push({
						start: stmt.moduleSpecifier.getStart(sourceFile),
						end: stmt.moduleSpecifier.getEnd(),
						text: JSON.stringify(rel),
					});
				}
			} else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
				const fallbackFile = rewriteImportOrExportSpecifier(stmt.moduleSpecifier.text, stmt);
				if (!fallbackFile) continue;
				if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
					const grouped = new Map();
					for (const el of stmt.exportClause.elements) {
						const { targetFile, exportName } = resolveNamedSpecifierTarget(el, fallbackFile);
						enqueue(targetFile);
						const list = grouped.get(targetFile) ?? [];
						list.push(formatBinding(!stmt.isTypeOnly && el.isTypeOnly, exportName, el.name.text));
						grouped.set(targetFile, list);
					}
					const prefix = stmt.isTypeOnly ? "export type" : "export";
					const lines = [...grouped.entries()].map(([targetFile, bindings]) => {
						const rel = toRelativeMjs(outPath, outputPathFor(targetFile));
						return `${prefix} { ${bindings.join(", ")} } from ${JSON.stringify(rel)};`;
					});
					replacements.push({
						start: stmt.getStart(sourceFile),
						end: stmt.getEnd(),
						text: lines.join("\n"),
					});
				} else {
					enqueue(fallbackFile);
					const rel = toRelativeMjs(outPath, outputPathFor(fallbackFile));
					replacements.push({
						start: stmt.moduleSpecifier.getStart(sourceFile),
						end: stmt.moduleSpecifier.getEnd(),
						text: JSON.stringify(rel),
					});
				}
			} else {
				visitImportTypes(stmt);
			}
		}

		let emitted = sourceFile.text;
		replacements.sort((a, b) => b.start - a.start);
		for (const rep of replacements) {
			emitted = emitted.slice(0, rep.start) + rep.text + emitted.slice(rep.end);
		}
		emitted = emitted.replace(/\r?\n?\/\/# sourceMappingURL=.*$/m, "").trimEnd() + "\n";

		mkdirSync(dirname(outPath), { recursive: true });
		writeFileSync(outPath, emitted, "utf8");
		emittedFiles.push(outPath);
	}

	// Keep dist/index.d.ts as a thin re-export for bundler/legacy tooling compatibility.
	const compatIndexDts = join(DIST, "index.d.ts");
	writeFileSync(compatIndexDts, 'export * from "./index.mjs";\n', "utf8");
	emittedFiles.push(compatIndexDts);

	// Verify zero workspace package specifiers, zero sourceMappingURL links, and valid relative .mjs targets.
	for (const file of emittedFiles) {
		const text = readFileSync(file, "utf8");
		if (text.includes("@freehandts/")) {
			throw new Error(`Published declaration ${relative(OUT, file)} still references @freehandts/*.`);
		}
		if (text.includes("sourceMappingURL=")) {
			throw new Error(`Published declaration ${relative(OUT, file)} still references sourceMappingURL.`);
		}
		const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
		const checkSpec = (spec) => {
			if (spec.startsWith("node:")) return;
			if (!spec.startsWith(".")) {
				throw new Error(`Published declaration ${relative(OUT, file)} has non-relative specifier "${spec}".`);
			}
			if (!spec.endsWith(".mjs")) {
				throw new Error(`Published declaration ${relative(OUT, file)} must use .mjs specifier, got "${spec}".`);
			}
			const targetDts = resolve(dirname(file), spec.replace(/\.mjs$/, ".d.mts"));
			if (!existsSync(targetDts)) {
				throw new Error(`Published declaration ${relative(OUT, file)} points to missing ${targetDts}.`);
			}
		};
		const walk = (node) => {
			if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
				checkSpec(node.moduleSpecifier.text);
			} else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
				checkSpec(node.argument.literal.text);
			}
			ts.forEachChild(node, walk);
		};
		walk(sf);
	}
	return emittedFiles;
}

const emittedDeclarations = emitPublishedDeclarations();

// Ship license, third-party notices, and README.
for (const doc of ["LICENSE", "THIRD_PARTY_NOTICES.md", "README.md"]) {
	cpSync(join(ROOT, doc), join(OUT, doc));
}

const manifest = {
	name: "freehandts",
	version,
	license: "MIT",
	type: "module",
	description: "TypeScript agent runtime, CLI, native ACP v1 server, and local web workspace faithful to Microsoft FreeHand.",
	keywords: [
		"ai",
		"agent",
		"acp",
		"cli",
		"coding-agent",
		"freehand",
		"freehandts",
		"llm",
		"mcp",
		"typescript",
	],
	homepage: "https://github.com/dancvv/freehand-ts",
	repository: {
		type: "git",
		url: "git+https://github.com/dancvv/freehand-ts.git",
	},
	bugs: {
		url: "https://github.com/dancvv/freehand-ts/issues",
	},
	engines: {
		node: nodeEngine,
	},
	optionalDependencies: {
		...(corePkg.optionalDependencies ?? {}),
		"@lydell/node-pty": ptyVersion,
	},
	peerDependencies: {
		"@types/node": ">=22.0.0",
	},
	peerDependenciesMeta: {
		"@types/node": {
			optional: true,
		},
	},
	bin: {
		freehandts: "dist/bin.mjs",
		fht: "dist/bin.mjs",
	},
	main: "./dist/index.mjs",
	types: "./dist/index.d.mts",
	exports: {
		".": {
			types: "./dist/index.d.mts",
			import: "./dist/index.mjs",
		},
		"./cli": {
			import: "./dist/bin.mjs",
		},
	},
	files: [
		"dist",
		"LICENSE",
		"THIRD_PARTY_NOTICES.md",
		"README.md",
	],
	publishConfig: {
		access: "public",
	},
};

writeFileSync(join(OUT, "package.json"), `${JSON.stringify(manifest, null, "\t")}\n`, "utf8");
console.log(`Built standalone npm package freehandts@${version} at ${OUT} (${emittedDeclarations.length} declaration files)`);
