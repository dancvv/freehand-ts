import type { AuthMode } from "@freehand/core";
import type { SandboxMode } from "@freehand/host";
import type { Connection, DesktopBridge, Settings, SettingsChange, Workspace } from "./protocol.js";

export class SettingsPanel {
	private readonly dialog = field("settings-dialog", HTMLDialogElement);
	private readonly form = field("settings-form", HTMLFormElement);
	private readonly error = field("settings-error", HTMLParagraphElement);
	private readonly controls = field("settings-controls", HTMLFieldSetElement);
	private readonly close = field("settings-close", HTMLButtonElement);
	private readonly cancel = field("settings-cancel", HTMLButtonElement);
	private readonly save = field("settings-save", HTMLButtonElement);
	private readonly scope = field("settings-scope", HTMLSelectElement);
	private readonly current = field("settings-current", HTMLOptionElement);
	private readonly scopeHint = field("settings-scope-hint", HTMLElement);
	private readonly model = field("settings-model", HTMLInputElement);
	private readonly provider = field("settings-provider", HTMLSelectElement);
	private readonly endpoint = field("settings-endpoint", HTMLInputElement);
	private readonly endpointHint = field("settings-endpoint-hint", HTMLElement);
	private readonly auth = field("settings-auth", HTMLSelectElement);
	private readonly keyName = field("settings-key-name", HTMLInputElement);
	private readonly key = field("settings-key", HTMLInputElement);
	private readonly keyHint = field("settings-key-hint", HTMLElement);
	private readonly bash = field("settings-bash", HTMLElement);
	private readonly sandbox = field("settings-sandbox", HTMLSelectElement);
	private readonly sandboxHint = field("settings-sandbox-hint", HTMLElement);
	private readonly native = field("settings-native", HTMLOptionElement);
	private data: Settings | null = null;
	private saving = false;

	public constructor(private readonly api: DesktopBridge, private readonly onSaved: (view: Workspace) => void) {
		this.close.addEventListener("click", () => this.dialog.close());
		this.cancel.addEventListener("click", () => this.dialog.close());
		this.dialog.addEventListener("cancel", (event) => {
			if (this.saving) event.preventDefault();
		});
		this.dialog.addEventListener("close", () => { this.key.value = ""; });
		this.form.addEventListener("submit", (event) => { event.preventDefault(); void this.apply(); });
		this.scope.addEventListener("change", () => this.fill());
		this.auth.addEventListener("change", () => this.describeKey());
		this.keyName.addEventListener("input", () => this.describeKey());
		this.sandbox.addEventListener("change", () => this.describeBash());
		this.provider.addEventListener("change", () => {
			const provider = this.data?.providers.find((item) => item.name === this.provider.value);
			if (!provider) return;
			this.endpoint.value = provider.endpoint;
			this.keyName.value = provider.keyName;
			this.model.value = "";
			this.auth.value = "auto";
			this.key.value = "";
			this.describeKey();
		});
	}

	public async show(scope: SettingsChange["scope"]): Promise<void> {
		if (this.dialog.open) return;
		this.data = null;
		this.error.hidden = true;
		this.controls.disabled = true;
		this.save.disabled = true;
		this.dialog.showModal();
		try {
			const result = await this.api.settings();
			if (!result.ok) throw new Error(result.error);
			if (!this.dialog.open) return;
			this.data = result.data;
			this.scope.value = scope === "session" && this.data.session ? "session" : "defaults";
			this.current.disabled = this.data.session === null;
			this.controls.disabled = false;
			this.save.disabled = false;
			this.fill();
			(scope === "session" && !this.key.disabled ? this.key : this.model).focus();
		} catch (error) {
			this.showError(error);
		}
	}

	private get existing(): boolean {
		return this.scope.value === "session";
	}

	private connection(): Connection | undefined {
		return this.existing ? this.data?.session ?? undefined : this.data?.defaults;
	}

	private fill(): void {
		const connection = this.connection();
		if (!connection || !this.data) return;
		const fixed = this.existing || connection.gateway;
		this.scopeHint.textContent = this.existing
			? "This session keeps its saved connection. You can change its model or add a key for that connection."
			: "These model defaults apply to sessions you create after saving.";
		this.model.value = connection.model;
		this.provider.value = connection.provider;
		this.endpoint.value = connection.endpoint;
		this.auth.value = connection.auth;
		this.keyName.value = connection.keyName;
		for (const input of [this.provider, this.endpoint, this.auth, this.keyName]) input.disabled = fixed;
		this.endpointHint.textContent = connection.endpointHidden
			? "The saved address contains private parameters. Leave blank to keep it."
			: connection.gateway ? "The configured Freehand gateway routes this connection by model."
			: "Include the API prefix if your service requires it, such as /v1.";
		this.bash.hidden = this.existing;
		this.sandbox.value = this.data.sandbox;
		this.native.disabled = this.data.nativeSandbox === null;
		this.native.textContent = this.data.nativeSandbox === null ? "Native sandbox (unavailable)" : "Native sandbox";
		const host = this.sandbox.querySelector<HTMLOptionElement>('option[value="host"]');
		if (host) host.textContent = this.data.windows ? "Git Bash (host)" : "Host Bash";
		this.key.value = "";
		this.describeKey();
		this.describeBash();
	}

	private describeKey(): void {
		const connection = this.connection();
		this.key.disabled = this.auth.value === "none" || this.auth.value === "chatgpt";
		if (this.key.disabled) this.key.value = "";
		if (this.auth.value === "chatgpt") {
			this.keyHint.textContent = this.data?.signedIn ? "This device has a saved ChatGPT sign-in." :
				"No ChatGPT sign-in is saved. For a new connection, choose API key.";
		} else if (this.auth.value === "none") {
			this.keyHint.textContent = "Use this for a service that does not require credentials.";
		} else if (connection?.keyName === this.keyName.value && connection.keySource === "environment") {
			this.keyHint.textContent = "The environment variable takes priority over any key saved here.";
		} else if (connection?.keyName === this.keyName.value && connection.keySource === "saved") {
			this.keyHint.textContent = "A key is saved on this device. Leave this field blank to keep it.";
		} else {
			this.keyHint.textContent = "Paste the key from your model service. Freehand stores it on this device.";
		}
	}

	private describeBash(): void {
		switch (this.sandbox.value) {
			case "docker":
				this.sandboxHint.textContent = "Install and start Docker. Freehand uses an Ubuntu container and needs access to the project folder.";
				break;
			case "host":
				this.sandboxHint.textContent = this.data?.windows
					? "Install Git for Windows with Git Bash. Commands run with your user permissions outside a Bash sandbox."
					: "Commands run with your user permissions outside a Bash sandbox.";
				break;
			default:
				this.sandboxHint.textContent = this.data?.nativeSandbox === "seatbelt"
					? "Uses the macOS Seatbelt sandbox."
					: this.data?.nativeSandbox === "bubblewrap" ? "Uses Bubblewrap on Linux."
					: this.data?.windows ? "Choose Docker or Git Bash before starting a session on Windows."
					: "Install Bubblewrap for native isolation, or explicitly choose Docker or Host Bash.";
		}
	}

	private async apply(): Promise<void> {
		const original = this.connection();
		if (!original || !this.data || this.saving) return;
		const chosenProvider = this.data.providers.find(({ name }) => name === this.provider.value)?.name;
		const authModes: readonly AuthMode[] = ["auto", "api_key", "none", "chatgpt"];
		const auth = authModes.find((mode) => mode === this.auth.value);
		const sandboxModes: readonly SandboxMode[] = ["native", "docker", "host"];
		const sandbox = sandboxModes.find((mode) => mode === this.sandbox.value);
		const editConnection = !this.existing && !original.gateway;
		const request: SettingsChange = {
			scope: this.existing ? "session" : "defaults",
			model: this.model.value,
			apiKey: this.key.disabled ? undefined : this.key.value,
			...(editConnection && {
				...(chosenProvider !== original.provider ? { provider: chosenProvider } : {}),
				...(this.endpoint.value !== original.endpoint ? { endpoint: this.endpoint.value.trim() } : {}),
				...(this.keyName.value !== original.keyName ? { keyName: this.keyName.value.trim() } : {}),
				...(auth !== original.auth ? { auth } : {}),
			}),
			...(!this.existing && sandbox !== this.data.sandbox ? { sandbox } : {}),
		};
		this.saving = true;
		this.error.hidden = true;
		for (const control of [this.controls, this.save, this.close, this.cancel]) control.disabled = true;
		try {
			const result = await this.api.saveSettings(request);
			if (!result.ok) throw new Error(result.error);
			this.key.value = "";
			this.dialog.close();
			this.onSaved(result.data);
		} catch (error) {
			this.showError(error);
		} finally {
			this.saving = false;
			for (const control of [this.controls, this.save, this.close, this.cancel]) control.disabled = false;
		}
	}

	private showError(error: unknown): void {
		this.error.textContent = error instanceof Error ? error.message : String(error);
		this.error.hidden = false;
	}
}

function field<T extends HTMLElement>(id: string, type: { new(): T }): T {
	const value = document.getElementById(id);
	if (value instanceof type) return value;
	throw new Error(`Missing settings control: ${id}`);
}
