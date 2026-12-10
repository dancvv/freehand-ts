import type { PlanLimitWindow, PlanLimitsItem } from "@freehandts/host";
import { el } from "./dom.js";
import { t } from "./i18n.js";

export function formatLimitWindowName(windowItem: PlanLimitWindow): string {
	const mins = windowItem.minutes;
	if (mins !== null && mins >= 10_080) {
		return t("Weekly limit", "每周限额");
	}
	if (mins !== null && mins >= 1_440) {
		const days = Math.round(mins / 1_440);
		return t(`${days}-day limit`, `${days} 天限额`);
	}
	if (mins !== null && mins > 0) {
		const hours = Math.round(mins / 60);
		if (hours >= 1) return t(`${hours}h limit`, `${hours} 小时限额`);
		return t(`${mins}m limit`, `${mins} 分钟限额`);
	}
	return t("Limit", "限额");
}

export function formatLimitResetCountdown(resetsAtSec: number, nowMs = Date.now()): string {
	const mins = Math.max(0, Math.round((resetsAtSec * 1000 - nowMs) / 60_000));
	const days = Math.floor(mins / 1_440);
	const hours = Math.floor((mins % 1_440) / 60);
	const remMins = mins % 60;
	const span = days > 0 ? `${days}d ${hours}h` : hours > 0 ? `${hours}h ${remMins}m` : `${remMins}m`;
	return t(`Resets in ${span}`, `${span} 后重置`);
}

export function remainingPercent(usedPercent: number): number {
	return Math.max(0, Math.min(100, Math.round(100 - usedPercent)));
}

export function shortestLimitWindow(windows: readonly PlanLimitWindow[]): PlanLimitWindow | null {
	if (windows.length === 0) return null;
	return [...windows].sort((a, b) => (a.minutes ?? Number.POSITIVE_INFINITY) - (b.minutes ?? Number.POSITIVE_INFINITY))[0] ?? null;
}

function localizedServiceName(item: PlanLimitsItem): string {
	if (item.service === "chatgpt") return t("ChatGPT plan", "ChatGPT 订阅");
	return item.serviceName;
}

function createQuotaRing(left: number): HTMLSpanElement {
	const ring = el("span", undefined, left <= 10 ? "plan-quota-ring is-low" : "plan-quota-ring");
	ring.style.setProperty("--left", String(left));
	ring.setAttribute("aria-hidden", "true");
	return ring;
}

export function renderSettingsPlanLimitsBlock(
	items: readonly PlanLimitsItem[],
	options: {
		readonly loading: boolean;
		readonly error: string;
		readonly onRefresh: () => void;
	},
): HTMLElement {
	const box = el("div", undefined, "wd-block plan-limits-block");
	box.id = "wd-plan-limits";

	const head = el("div", undefined, "plan-limits-head");
	head.append(el("h4", t("Plan limits", "订阅额度"), "wd-heading"));
	const refreshBtn = el("button", options.loading ? t("Refreshing…", "正在刷新…") : t("Refresh", "刷新"), "outline");
	refreshBtn.type = "button";
	refreshBtn.id = "wd-limits-refresh";
	refreshBtn.disabled = options.loading;
	refreshBtn.addEventListener("click", () => options.onRefresh());
	head.append(refreshBtn);
	box.append(head);

	if (options.error) {
		const err = el("p", options.error, "settings-error");
		err.setAttribute("role", "alert");
		box.append(err);
	}

	if (options.loading && items.length === 0) {
		box.append(el("p", t("Checking subscription quota…", "正在读取订阅额度…"), "field-hint"));
		return box;
	}

	if (items.length === 0) {
		box.append(
			el(
				"p",
				t(
					"Sign in with ChatGPT to view subscription quota windows from the Codex CLI.",
					"登录 ChatGPT 账号后，可通过 Codex CLI 查看订阅额度窗口。",
				),
				"field-hint",
			),
		);
		return box;
	}

	for (const item of items) {
		const card = el("div", undefined, "wd-card plan-limit-card");
		card.dataset.limitService = item.service;
		card.dataset.limitState = item.state;

		const cardHead = el("div", undefined, "wd-card-head");
		const titleGroup = el("div", undefined, "plan-limit-title");
		titleGroup.append(el("strong", localizedServiceName(item)));
		if (item.state === "ok" && item.plan) {
			titleGroup.append(el("span", item.plan, "wd-pill plan-limit-plan"));
		}
		cardHead.append(titleGroup);

		const metaParts = [t(`Source: ${item.source}`, `来源：${item.source}`)];
		if (item.account) {
			metaParts.push(t(`Account: ${item.account}`, `账号：${item.account}`));
		}
		cardHead.append(el("span", metaParts.join(" · "), "wd-sub plan-limit-source"));
		card.append(cardHead);

		if (item.state === "ok") {
			const list = el("div", undefined, "plan-limit-windows");
			for (const w of item.windows) {
				const left = remainingPercent(w.usedPercent);
				const row = el("div", undefined, "plan-limit-row");
				row.dataset.limitWindow = w.id;
				const info = el("div", undefined, "plan-limit-what");
				info.append(el("strong", formatLimitWindowName(w)));
				if (w.resetsAt !== null) {
					info.append(el("span", formatLimitResetCountdown(w.resetsAt), "wd-sub"));
				}
				const meter = el("div", undefined, "plan-limit-meter");
				meter.append(el("span", t(`${left}% left`, `剩余 ${left}%`), "plan-limit-left"), createQuotaRing(left));
				row.append(info, meter);
				list.append(row);
			}
			card.append(list);
		} else {
			const hint = el("div", undefined, "plan-limit-hint");
			const message =
				item.state === "missing"
					? t(
							`${item.serviceName} reports remaining quota through the ${item.source}, which is not installed on this computer.`,
							`${item.serviceName} 通过 ${item.source} 读取剩余额度，但这台电脑尚未安装。`,
						)
					: item.state === "signed_out"
						? t(
								`${item.source} is installed but not signed in.`,
								`${item.source} 已安装但尚未登录。`,
							)
						: `${t(`${item.source} could not report your limits.`, `${item.source} 未能返回额度。`)}${item.detail ? ` ${item.detail}` : ""}`;
			hint.append(el("p", message, "field-hint"));

			const steps = el("div", undefined, "plan-limit-steps");
			const commands = item.state === "missing" ? [item.installCommand, item.loginCommand] : [item.loginCommand];
			for (const cmd of commands) {
				if (cmd) steps.append(el("code", cmd, "plan-limit-cmd"));
			}
			const checkAgain = el("button", t("Check again", "重新检查"), "outline");
			checkAgain.type = "button";
			checkAgain.disabled = options.loading;
			checkAgain.addEventListener("click", () => options.onRefresh());
			steps.append(checkAgain);
			hint.append(steps);
			card.append(hint);
		}

		const foot = el("p", undefined, "field-hint plan-limit-foot");
		if (item.state === "ok") {
			foot.append(
				document.createTextNode(
					item.account
						? t(
								`Reported by ${item.source} for ${item.account}. `,
								`由 ${item.source} 按已登录账号 ${item.account} 报告。 `,
							)
						: t(
								`Reported by ${item.source} for the account it is signed in to. `,
								`由 ${item.source} 按其登录的账号报告。 `,
							),
				),
			);
		}
		if (item.manageUrl) {
			const link = el("a", t("Manage usage ↗", "管理用量 ↗"));
			link.href = item.manageUrl;
			link.target = "_blank";
			link.rel = "noopener noreferrer";
			foot.append(link);
		}
		card.append(foot);
		box.append(card);
	}

	return box;
}

export function renderSidebarPlanLimits(
	container: HTMLElement,
	item: PlanLimitsItem | null,
	options: {
		readonly visible: boolean;
		readonly loading: boolean;
		readonly onRefresh: () => void;
		readonly onOpenSettings: () => void;
	},
): void {
	if (!options.visible) {
		container.hidden = true;
		container.replaceChildren();
		return;
	}
	container.hidden = false;

	const wasOpen = container.querySelector<HTMLDetailsElement>("details.rail-limits-details")?.open ?? false;
	const details = el("details", undefined, "rail-limits-details");
	details.open = wasOpen;

	const summary = el("summary", undefined, "rail-limits-summary");
	const summaryLeft = el("span", undefined, "rail-limits-summary-main");

	if (item && item.state === "ok") {
		const primary = shortestLimitWindow(item.windows);
		if (primary) {
			summaryLeft.append(createQuotaRing(remainingPercent(primary.usedPercent)));
		}
		const label = item.plan ? `${localizedServiceName(item)} · ${item.plan}` : localizedServiceName(item);
		summaryLeft.append(el("span", label, "rail-limits-name"));
		summary.append(
			summaryLeft,
			el(
				"span",
				primary ? t(`${remainingPercent(primary.usedPercent)}% left`, `剩余 ${remainingPercent(primary.usedPercent)}%`) : "",
				"rail-limits-badge",
			),
		);
	} else {
		const statusLabel = options.loading
			? t("Checking…", "读取中…")
			: item?.state === "missing"
				? t("CLI missing", "未安装 CLI")
				: item?.state === "signed_out"
					? t("Sign in", "未登录")
					: item?.state === "error"
						? t("Unavailable", "暂不可用")
						: t("Quota", "额度");
		summaryLeft.append(el("span", t("ChatGPT plan", "ChatGPT 订阅"), "rail-limits-name"));
		summary.append(summaryLeft, el("span", statusLabel, "rail-limits-badge"));
	}

	const body = el("div", undefined, "rail-limits-body");
	if (item) {
		const metaText = item.account
			? t(`${item.source} · ${item.account}`, `${item.source} · ${item.account}`)
			: t(`Source: ${item.source}`, `来源：${item.source}`);
		body.append(el("p", metaText, "rail-limits-meta"));

		if (item.state === "ok") {
			for (const w of item.windows) {
				const left = remainingPercent(w.usedPercent);
				const row = el("div", undefined, "rail-limits-row");
				row.dataset.limitWindow = w.id;
				row.append(
					createQuotaRing(left),
					el("span", formatLimitWindowName(w), "rail-limits-what"),
					el("span", t(`${left}% left`, `剩余 ${left}%`), "rail-limits-left"),
				);
				body.append(row);
				if (w.resetsAt !== null) {
					body.append(el("div", formatLimitResetCountdown(w.resetsAt), "rail-limits-when"));
				}
			}
		} else {
			const note =
				item.state === "missing"
					? t(`Install ${item.source} (${item.installCommand}) to see limits.`, `安装 ${item.source}（${item.installCommand}）后可查看额度。`)
					: item.state === "signed_out"
						? t(`Run “${item.loginCommand}” to sign in to ${item.source}.`, `请运行“${item.loginCommand}”登录 ${item.source}。`)
						: item.detail || t(`${item.source} could not report limits.`, `${item.source} 未能返回额度。`);
			body.append(el("p", note, "rail-limits-note"));
		}
	} else {
		body.append(
			el(
				"p",
				options.loading
					? t("Checking Codex CLI quota…", "正在通过 Codex CLI 读取额度…")
					: t("Refresh to read ChatGPT plan limits from Codex CLI.", "刷新以通过 Codex CLI 读取 ChatGPT 订阅额度。"),
				"rail-limits-note",
			),
		);
	}

	const actions = el("div", undefined, "rail-limits-actions");
	const refreshBtn = el("button", options.loading ? t("Refreshing…", "刷新中…") : t("Refresh", "刷新"), "quiet");
	refreshBtn.type = "button";
	refreshBtn.id = "sidebar-limits-refresh";
	refreshBtn.disabled = options.loading;
	refreshBtn.addEventListener("click", (event) => {
		event.preventDefault();
		options.onRefresh();
	});
	const settingsBtn = el("button", t("Details", "详情"), "quiet");
	settingsBtn.type = "button";
	settingsBtn.id = "sidebar-limits-settings";
	settingsBtn.addEventListener("click", (event) => {
		event.preventDefault();
		options.onOpenSettings();
	});
	actions.append(refreshBtn, settingsBtn);
	body.append(actions);

	details.append(summary, body);
	container.replaceChildren(details);
}

export interface SidebarPlanLimitsState {
	readonly visible: boolean;
	readonly loading: boolean;
	readonly item: PlanLimitsItem | null;
}

export interface SidebarPlanLimitsContext {
	readonly active: boolean;
	readonly scopeKey: string;
}

export interface PlanLimitsReplyPayload {
	readonly items: readonly PlanLimitsItem[];
	readonly scopeKey?: string;
	readonly stale?: boolean;
}

export interface PlanLimitsFetchReply {
	readonly ok: boolean;
	readonly data?: PlanLimitsReplyPayload;
	readonly error?: string;
}

export class SidebarPlanLimitsController {
	private item: PlanLimitsItem | null = null;
	private loading = false;
	private checkedAt = 0;
	private requestSeq = 0;
	private visible = false;
	private scopeKey = "";
	private forceFreshOnNextActive = false;

	public constructor(
		private readonly fetchLimits: (options: { readonly fresh: boolean }) => Promise<PlanLimitsFetchReply>,
		private readonly onRender: (state: SidebarPlanLimitsState) => void,
		private readonly now: () => number = () => Date.now(),
		private readonly cacheWindowMs = 60_000,
	) {}

	public state(): SidebarPlanLimitsState {
		return {
			visible: this.visible,
			loading: this.loading,
			item: this.item,
		};
	}

	public repaint(): void {
		this.onRender(this.state());
	}

	public async sync(context: SidebarPlanLimitsContext, fresh = false): Promise<void> {
		if (!context.active) {
			// Invalidate any in-flight request and reset cache timestamp/scope so a stale reply
			// cannot repaint a logged-out account and a subsequent sign-in refreshes immediately.
			if (this.scopeKey !== "" || this.loading || this.checkedAt !== 0) {
				this.forceFreshOnNextActive = true;
			}
			this.requestSeq += 1;
			this.visible = false;
			this.loading = false;
			this.item = null;
			this.checkedAt = 0;
			this.scopeKey = "";
			this.repaint();
			return;
		}

		const hadPreviousScope = this.scopeKey !== "";
		const scopeChanged = context.scopeKey !== this.scopeKey;
		this.visible = true;
		if (scopeChanged) {
			this.requestSeq += 1;
			this.scopeKey = context.scopeKey;
			this.item = null;
			this.checkedAt = 0;
			this.loading = false;
		}

		if (this.loading && !fresh && !scopeChanged) {
			this.repaint();
			return;
		}

		const shouldFetch = fresh || scopeChanged || this.checkedAt === 0 || this.now() - this.checkedAt >= this.cacheWindowMs;
		if (!shouldFetch) {
			this.repaint();
			return;
		}

		const bypassServerCache = fresh || this.forceFreshOnNextActive || (scopeChanged && hadPreviousScope);
		this.forceFreshOnNextActive = false;

		const seq = ++this.requestSeq;
		const expectedScope = this.scopeKey;
		this.loading = true;
		this.repaint();
		try {
			const reply = await this.fetchLimits({ fresh: bypassServerCache });
			if (seq !== this.requestSeq || !this.visible || this.scopeKey !== expectedScope) return;
			if (reply.ok && reply.data?.stale) {
				this.loading = false;
				this.repaint();
				return;
			}
			this.loading = false;
			this.checkedAt = this.now();
			if (reply.ok && reply.data) {
				this.item = reply.data.items[0] ?? null;
			}
			this.repaint();
		} catch {
			if (seq !== this.requestSeq || !this.visible || this.scopeKey !== expectedScope) return;
			this.loading = false;
			this.repaint();
		}
	}
}

export interface SettingsPlanLimitsState {
	readonly items: readonly PlanLimitsItem[];
	readonly loading: boolean;
	readonly error: string;
}

export class SettingsPlanLimitsController {
	private items: readonly PlanLimitsItem[] = [];
	private loading = false;
	private error = "";
	private requestSeq = 0;
	private scopeKey = "";
	private active = false;
	private hasSeenScope = false;
	private forceFreshOnNextLoad = false;

	public constructor(
		private readonly fetchLimits: (options: { readonly fresh: boolean }) => Promise<PlanLimitsFetchReply>,
		private readonly onRender: (state: SettingsPlanLimitsState) => void,
	) {}

	public state(): SettingsPlanLimitsState {
		return {
			items: this.items,
			loading: this.loading,
			error: this.error,
		};
	}

	public syncScope(context: SidebarPlanLimitsContext, options: { readonly open: boolean }): Promise<void> {
		if (!context.active) {
			if (this.active || this.scopeKey !== "" || this.loading || this.items.length > 0) {
				this.forceFreshOnNextLoad = true;
			}
			this.requestSeq += 1;
			this.active = false;
			this.scopeKey = "";
			this.loading = false;
			this.error = "";
			this.items = [];
			this.onRender(this.state());
			return Promise.resolve();
		}

		const scopeChanged = !this.active || context.scopeKey !== this.scopeKey;
		if (!scopeChanged) {
			return Promise.resolve();
		}

		const hadPriorScope = this.hasSeenScope;
		this.hasSeenScope = true;
		this.active = true;
		this.scopeKey = context.scopeKey;
		this.requestSeq += 1;
		this.loading = false;
		this.error = "";
		this.items = [];
		if (hadPriorScope) {
			this.forceFreshOnNextLoad = true;
		}
		this.onRender(this.state());
		if (options.open) {
			return this.refresh(false);
		}
		return Promise.resolve();
	}

	public async refresh(fresh: boolean): Promise<void> {
		const seq = ++this.requestSeq;
		const expectedScope = this.scopeKey;
		const bypassCache = fresh || this.forceFreshOnNextLoad;
		this.forceFreshOnNextLoad = false;
		this.loading = true;
		this.error = "";
		this.onRender(this.state());
		try {
			const reply = await this.fetchLimits({ fresh: bypassCache });
			if (seq !== this.requestSeq || this.scopeKey !== expectedScope) return;
			if (reply.ok && reply.data?.stale) {
				this.loading = false;
				this.onRender(this.state());
				return;
			}
			this.loading = false;
			if (!reply.ok) {
				this.error = reply.error ?? "Failed to read plan limits.";
			} else if (reply.data) {
				this.items = reply.data.items;
			}
			this.onRender(this.state());
		} catch (error) {
			if (seq !== this.requestSeq || this.scopeKey !== expectedScope) return;
			this.loading = false;
			this.error = error instanceof Error ? error.message : String(error);
			this.onRender(this.state());
		}
	}
}

