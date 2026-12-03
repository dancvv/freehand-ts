export type ReviewLine = { readonly text: string } & (
	| { readonly kind: "added" | "removed"; readonly number: number }
	| { readonly kind: "context"; readonly oldLine: number; readonly newLine: number }
	| { readonly kind: "note" }
);

export type ReviewHunk = { readonly header: string; readonly lines: ReviewLine[] };

export type ReviewFile = { readonly path: string; readonly hunks: ReviewHunk[] };

const utf8 = new TextDecoder();

function decodePath(value: string): string {
	const path = value.endsWith("\t") ? value.slice(0, -1) : value;
	if (!path.startsWith('"')) return path;
	const escapes = new Map([["a", "\x07"], ["b", "\b"], ["t", "\t"], ["n", "\n"], ["v", "\v"], ["f", "\f"], ["r", "\r"]]);
	return path.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\(.)/g, (encoded: string, char?: string) => {
		if (char) return escapes.get(char) ?? char;
		return utf8.decode(Uint8Array.from(encoded.split("\\").slice(1), (octal) => Number.parseInt(octal, 8)));
	});
}

export function parseReviewPatch(patch: string, cut: boolean): ReviewFile[] {
	const files: ReviewFile[] = [];
	let file: ReviewFile | undefined;
	let hunk: ReviewHunk | undefined;
	let oldPath: string | undefined;
	let oldLine = 0;
	let newLine = 0;
	const lines = patch.split("\n");
	if (cut || lines.at(-1) === "") lines.pop();
	for (const text of lines) {
		if (text.startsWith("diff --git ")) {
			file = undefined;
			hunk = undefined;
			oldPath = undefined;
			continue;
		}
		if (!file && text.startsWith("--- ")) {
			oldPath = decodePath(text.slice(4));
			continue;
		}
		if (!file && oldPath !== undefined && text.startsWith("+++ ")) {
			const newPath = decodePath(text.slice(4));
			const path = newPath === "/dev/null" ? oldPath : newPath;
			file = { path: path.replace(/^[ab]\//, ""), hunks: [] };
			files.push(file);
			continue;
		}
		if (!file) continue;
		const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
		if (header) {
			oldLine = Number(header[1]);
			newLine = Number(header[2]);
			hunk = { header: text, lines: [] };
			file.hunks.push(hunk);
			continue;
		}
		if (!hunk) continue;
		const content = text.slice(1);
		switch (text[0]) {
			case " ": hunk.lines.push({ kind: "context", text: content, oldLine: oldLine++, newLine: newLine++ }); break;
			case "-": hunk.lines.push({ kind: "removed", text: content, number: oldLine++ }); break;
			case "+": hunk.lines.push({ kind: "added", text: content, number: newLine++ }); break;
			case "\\": hunk.lines.push({ kind: "note", text }); break;
		}
	}
	return files;
}
