import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { sessionObservationDirectory } from "@freehandts/host";
import { observationOwner } from "@freehandts/sdk";
import { ExternalPanel } from "../dist/external-panel.js";
import { ExternalTurn } from "../dist/external-turn.js";

const writerModule = new URL("../../sdk/dist/observation.js", import.meta.url).href;
const worker = `
import { writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { TurnObservation } from ${JSON.stringify(writerModule)};
const [dir, home] = process.argv.slice(1);
const lock = join(dir, ".state", "session.lock");
let feed, generation = 0;
process.on("message", ({ action, text }) => {
  try {
    switch (action) {
      case "lock": writeFileSync(lock, JSON.stringify({ pid: process.pid, ts: ++generation }), { flag: "wx" }); break;
      case "start": feed = TurnObservation.start(dir, home); if (!feed) throw Error("Feed failed to start"); break;
      case "emit": feed.publish({ type: "text_delta", delta: text }); break;
      case "close": feed.close(false); unlinkSync(lock); break;
      case "unlock": unlinkSync(lock); break;
    }
    process.send({ ok: true });
  } catch (error) { process.send({ error: error.message }); }
});
`;

function fixture(t) {
	const home = mkdtempSync(join(tmpdir(), "freehand-watch-"));
	const directory = join(home, "sessions", "example");
	mkdirSync(join(directory, ".state"), { recursive: true });
	const child = spawn(process.execPath, ["--input-type=module", "-e", worker, directory, home], {
		stdio: ["ignore", "ignore", "inherit", "ipc"],
	});
	const exited = once(child, "exit");
	const updates = [];
	const listeners = [];
	const observer = new ExternalTurn(() => ({ directory, homeDir: home, owner: observationOwner(directory)?.pid ?? null }),
		(update) => { updates.push(update); for (const notify of listeners) notify(update); });
	t.after(async () => {
		observer.stop();
		child.kill();
		await exited;
		rmSync(home, { recursive: true, force: true });
	});
	async function command(action, text) {
		const response = once(child, "message");
		child.send({ action, text });
		assert.deepEqual((await response)[0], { ok: true });
	}
	async function until(predicate, describe = () => "external observation") {
		const deadline = Date.now() + 5000;
		for (;;) {
			const found = updates.find(predicate);
			if (found) return found;
			assert.ok(Date.now() < deadline, "Timed out waiting for " + describe());
			await wait(15);
		}
	}
	function watch(token, cursor) {
		observer.watch({ id: "example", token, cursor, ownerKey: cursor ? undefined : observer.owner("example")?.key });
	}
	return { command, watch, until, observer, updates, listeners, home, directory };
}

test("desktop can reopen a detached stream after unlock and follow another turn in the same worker", async t => {
	const f = fixture(t);
	class Element extends EventTarget {
		open = false;
		hidden = false;
		textContent = "";
		scrollHeight = 10;
		clientHeight = 10;
		scrollTop = 0;
		showModal() { this.open = true; }
		close() { this.open = false; this.dispatchEvent(new Event("close")); }
	}
	const window = new EventTarget();
	window.setInterval = () => 0;
	globalThis.window = window;
	globalThis.document = { hidden: false };
	globalThis.requestAnimationFrame = (callback) => setTimeout(callback, 0);
	t.after(() => {
		window.dispatchEvent(new Event("unload"));
		delete globalThis.window; delete globalThis.document; delete globalThis.requestAnimationFrame;
	});
	const api = {
		async externalOwner(id) { return { ok: true, data: f.observer.owner(id) }; },
		onExternalUpdate(notify) { f.listeners.push(notify); },
		async watchExternal(value) { f.observer.watch(value); return { ok: true }; },
	};
	const [button, dialog, log, status] = Array.from({ length: 4 }, () => new Element());
	const panel = new ExternalPanel(api, button, dialog, log, status, () => {});
	await f.command("lock");
	panel.select("example");
	await panel.refresh();
	await f.command("start");
	button.dispatchEvent(new Event("click"));
	await f.command("emit", "first");
	await f.until(u => u.frame?.event?.delta === "first");
	dialog.close();
	await f.command("emit", " tail");
	await f.command("close");
	await panel.refresh();
	assert.equal(panel.locked, false);
	assert.equal(button.hidden, false);
	button.dispatchEvent(new Event("click"));
	await f.until(u => u.frame?.kind === "closed");
	assert.equal(status.textContent, "External turn finished");
	assert.equal(button.hidden, true);

	await f.command("lock");
	await panel.refresh();
	await f.command("start");
	await f.command("emit", "second");
	await f.until(u => u.frame?.event?.delta === "second");
	await f.command("close");
	await f.command("lock");
	await panel.refresh();
	await f.command("start");
	await f.command("emit", "third");
	await f.until(u => u.frame?.event?.delta === "third");
	await f.command("close");
	await f.until(u => u.frame?.kind === "closed" && f.updates.filter(row => row.frame?.kind === "closed").length === 3);
	await wait(10);
	for (const marker of ["first tail", "second", "third"]) assert.ok(log.textContent.includes(marker), marker);
});

test("external cursor drains after unlock, and two turns in one PID attach to distinct locks", { timeout: 15000 }, async t => {
	const f = fixture(t);
	await f.command("lock");
	const firstOwner = f.observer.owner("example");
	f.watch("first");
	await f.command("start");
	await f.command("emit", "first");
	const first = (await f.until(u => u.token === "first" && u.frame?.event?.delta === "first")).frame;
	const cursor = { runId: first.runId, sequence: first.sequence };
	f.observer.stop();
	await f.command("emit", "tail");
	await f.command("close");
	assert.equal(f.observer.owner("example"), null);
	f.watch("resume", cursor);
	await f.until(u => u.token === "resume" && u.frame?.kind === "closed");
	assert.deepEqual(f.updates.filter(u => u.token === "resume").map(u => u.frame.event?.delta ?? u.frame.kind), ["tail", "closed"]);

	await f.command("lock");
	const secondOwner = f.observer.owner("example");
	assert.equal(secondOwner.pid, firstOwner.pid);
	assert.notEqual(secondOwner.key, firstOwner.key);
	f.watch("second");
	await f.command("start");
	await f.command("emit", "second");
	await f.command("close");
	const second = (await f.until(u => u.token === "second" && u.frame?.kind === "closed")).frame;
	assert.notEqual(second.runId, first.runId);
	assert.deepEqual(f.updates.filter(u => u.token === "second").map(u => u.frame.event?.delta ?? u.frame.kind), ["second", "closed"]);

	await f.command("lock");
	f.watch("unobserved");
	assert.match((await f.until(u => u.token === "unobserved" && u.error)).error, /no observation stream/);
	assert.ok(!f.updates.some(u => u.token === "unobserved" && u.frame));
	await f.command("unlock");
});

test("external observation rotates over 2 MiB across processes with a page handle held open", { timeout: 20000 }, async t => {
	const f = fixture(t);
	await f.command("lock");
	await f.command("start");
	f.watch("live");
	await f.command("emit", "prefix");
	const first = (await f.until(u => u.frame?.event?.delta === "prefix")).frame;
	const folder = sessionObservationDirectory(f.directory, f.home);
	const manifest = JSON.parse(readFileSync(join(folder, "current.json"), "utf8"));
	assert.equal(manifest.version, 2);
	assert.equal(manifest.protocolVersion, 1);
	const file = join(folder, first.runId + ".0.jsonl");
	const fd = openSync(file, "r");
	try {
		// Force two rotations while a real OS handle references the original page.
		for (let i = 0; i < 35; i++) {
			const text = String(i).padStart(3, "0") + "x".repeat(70 * 1024);
			await f.command("emit", text);
			await f.until(u => u.token === "live" && u.frame?.sequence === i + 2, () => {
				const latest = f.updates.filter(u => u.token === "live").at(-1);
				return `page write i=${i}, expected sequence=${i + 2}, latest=${latest?.frame?.sequence}, kind=${latest?.frame?.kind}, error=${latest?.error ?? "none"}`;
			});
		}
		await f.command("close");
		await f.until(u => u.token === "live" && u.frame?.kind === "closed");
	} finally { closeSync(fd); }
	const frames = f.updates.filter(u => u.token === "live").map(u => u.frame);
	assert.deepEqual(frames.map(frame => frame.sequence), Array.from({ length: 37 }, (_, i) => i + 1));
	assert.equal(frames.filter(frame => frame.kind === "gap").length, 0);
	assert.ok(existsSync(join(folder, first.runId + ".2.jsonl")));
	// A locked or undeletable old page may still have its original name. It is outside the replay window.
	if (!existsSync(file)) writeFileSync(file, '{"sequence":2,"kind":"closed"}\n', { flag: "wx" });
	f.watch("after-rotation", { runId: first.runId, sequence: 1 });
	await f.until(u => u.token === "after-rotation" && u.frame?.kind === "closed");
	const replay = f.updates.filter(u => u.token === "after-rotation").map(u => u.frame);
	assert.equal(replay[0].kind, "gap");
	assert.equal(replay.at(-1).sequence, frames.at(-1).sequence);
	assert.equal(replay[1].sequence, replay[0].sequence + 1);
	await f.command("lock");
	await f.command("start");
	await f.command("close");
	assert.deepEqual(readdirSync(folder).filter(name => name.startsWith(first.runId)).sort(),
		[first.runId + ".1.jsonl", first.runId + ".2.jsonl"]);
});
