import assert from "node:assert/strict";
import { test } from "node:test";
import { recordedCallIds, retainNewCalls } from "../../core/dist/recovery.js";

const command = { command: "printf recovery" };
const execCall = (call_id) => ({ call_id, name: "bash", arguments: JSON.stringify(command) });
const body = {
	"openai-responses": (ids) => [
		{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Then this." }] },
		...ids.map((id) => ({ type: "function_call", ...execCall(id) })),
	],
	"openai-chat": (ids) => [{
		role: "assistant",
		content: "Then this.",
		tool_calls: ids.map((id) => ({ type: "function", id, function: { name: "bash", arguments: JSON.stringify(command) } })),
	}],
	anthropic: (ids) => [{
		role: "assistant",
		content: [{ type: "text", text: "Then this." }, ...ids.map((id) => ({ type: "tool_use", id, name: "bash", input: command }))],
	}],
	gemini: (ids) => [{
		role: "model",
		parts: [{ text: "Then this." }, ...ids.map((id) => ({ functionCall: { id, name: "bash", args: command } }))],
	}],
};

test("recovery omits a recorded call ID and preserves new calls in each provider's native format", () => {
	for (const [provider, native] of Object.entries(body)) {
		const history = native(["completed"]);
		const known = recordedCallIds(provider, history);
		assert.deepEqual([...known], ["completed"]);
		const digest = { items: native(["completed", "fresh"]), calls: ["completed", "fresh"].map(execCall), reply: "Then this." };
		const plan = retainNewCalls(provider, digest, known);
		assert.deepEqual(plan, { items: native(["fresh"]), calls: [execCall("fresh")], reply: "Then this." });
		assert.deepEqual(digest.items, native(["completed", "fresh"]));
		assert.equal(retainNewCalls(provider, { items: native(["fresh"]), calls: [execCall("fresh")], reply: "" }, known), null);
		assert.equal(retainNewCalls(provider, { items: native(["same", "same"]), calls: [execCall("same"), execCall("same")], reply: "" }, known), null);
	}
});
