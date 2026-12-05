import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { localizePhrase, parseUiLanguage } from "../dist/i18n.js";
import { parseSettingsChange, readDesktopSettings, saveDefaults } from "../dist/settings.js";

test("i18n parses language safely, defaults to English, and translates zh-CN phrases", () => {
	assert.equal(parseUiLanguage(undefined), "en");
	assert.equal(parseUiLanguage("en"), "en");
	assert.equal(parseUiLanguage("zh-CN"), "zh-CN");
	assert.equal(parseUiLanguage("zh"), "zh-CN");
	assert.equal(parseUiLanguage("fr"), "en");

	assert.equal(localizePhrase("Ready", "en"), "Ready");
	assert.equal(localizePhrase("Ready", "zh-CN"), "就绪");
	assert.equal(localizePhrase("What are you working on?", "zh-CN"), "今天想做什么？");
	assert.equal(localizePhrase("Unmapped custom text", "zh-CN"), "Unmapped custom text");
});

test("language setting defaults to en, persists zh-CN in config.json, and rejects invalid values", async () => {
	const home = await mkdtemp(join(tmpdir(), "freehand-lang-settings-"));
	try {
		const initial = readDesktopSettings(home, null);
		assert.equal(initial.language, "en");

		const parsed = parseSettingsChange({ scope: "defaults", model: "", language: "zh-CN" });
		assert.equal(parsed.language, "zh-CN");
		await saveDefaults(home, parsed);

		const reloaded = readDesktopSettings(home, null);
		assert.equal(reloaded.language, "zh-CN");

		assert.throws(
			() => parseSettingsChange({ scope: "defaults", model: "", language: "klingon" }),
			/English \(en\) or Simplified Chinese \(zh-CN\)/,
		);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});
