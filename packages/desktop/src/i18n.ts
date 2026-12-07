export type UiLanguage = "en" | "zh-CN";

export function parseUiLanguage(value: unknown): UiLanguage {
	if (typeof value !== "string") return "en";
	const normalized = value.trim().toLowerCase();
	if (normalized === "zh" || normalized === "zh-cn" || normalized === "zh_cn" || normalized === "cn") {
		return "zh-CN";
	}
	return "en";
}

interface ElementCopy {
	readonly selector: string;
	readonly en: string;
	readonly zh: string;
	readonly attr?: "placeholder" | "aria-label" | "title";
}

const STATIC_COPY: readonly ElementCopy[] = [
	// Top windowbar & sidebar
	{ selector: ".rail-jump-label", en: "Jump", zh: "快速跳转" },
	{ selector: ".rail-add-label", en: "Add project", zh: "添加项目" },
	{ selector: "#sidebar-filter", attr: "placeholder", en: "Filter folders, paths, or tasks…", zh: "筛选文件夹、路径或任务…" },
	{ selector: "#clear-project", en: "No project", zh: "无项目" },
	{ selector: ".new-session-label", en: "New session", zh: "新建会话" },
	{ selector: "#open-session-library", en: "Library", zh: "会话库" },
	{ selector: "#new-no-project-session", en: "+ No project", zh: "+ 无项目" },
	{ selector: "#new-window", en: "New window", zh: "新建窗口" },
	{ selector: "#session-menu-button > span:first-child", en: "Session", zh: "会话" },
	{ selector: "#menu-open-context > span", en: "Look inside the model's context", zh: "查看模型上下文" },
	{ selector: "#menu-find-conversation > span", en: "Find in conversation", zh: "在对话中查找" },
	{ selector: "#menu-copy-resume > span", en: "Copy resume command", zh: "复制恢复命令" },

	// Workbench view navigation bar
	{ selector: "#view-chat > span", en: "Chat", zh: "对话" },
	{ selector: "#view-review > span", en: "Changes", zh: "变更" },
	{ selector: "#view-files > span", en: "Files", zh: "文件" },
	{ selector: "#view-more-label", en: "More", zh: "更多" },
	{ selector: "#view-instructions > span", en: "Instructions", zh: "指令" },
	{ selector: "#view-git > span", en: "Git & worktrees", zh: "Git 与工作树" },
	{ selector: "#view-web-preview > span", en: "Web preview", zh: "网页预览" },
	{ selector: "#view-terminal > span", en: "Terminal", zh: "终端" },
	{ selector: "#toggle-split-pane > span", en: "Split", zh: "分屏" },
	{ selector: "#turn-review .review-heading h2", en: "Change review", zh: "变更审查" },

	// Empty state & start composer
	{ selector: "#start-prompt", attr: "placeholder", en: "Ask anything to start a conversation immediately…", zh: "输入任意内容立即开始对话…" },
	{ selector: "#empty-action", en: "Open project folder", zh: "打开项目目录" },
	{ selector: "#empty-files", en: "Project files", zh: "项目文件" },
	{ selector: "#empty-instructions", en: "Project instructions", zh: "项目指令" },
	{ selector: "#empty-git", en: "Git & worktrees", zh: "Git 与工作树" },

	// Composer & editing banner
	{ selector: "#edit-queue-text", en: "Editing pending message · Enter saves · Esc restores your draft", zh: "正在编辑待发消息 · Enter 保存 · Esc 恢复草稿" },
	{ selector: "#edit-queue-cancel", en: "Cancel", zh: "取消" },
	{ selector: "#edit-queue-save", en: "Save edit", zh: "保存修改" },
	{ selector: "#queue-next", en: "Queue next", zh: "排入下一轮" },
	{ selector: "#selection-quote-btn", en: "Quote selection to draft", zh: "引用选中内容到草稿" },

	// Settings dialog
	{ selector: "#settings-title", en: "Settings", zh: "设置" },
	{ selector: '#settings-nav [data-settings-section="settings-sec-general"]', en: "General", zh: "通用" },
	{ selector: '#settings-nav [data-settings-section="settings-controls"]', en: "Models", zh: "模型" },
	{ selector: '#settings-nav [data-settings-section="settings-compaction"]', en: "Context", zh: "上下文" },
	{ selector: '#settings-nav [data-settings-section="settings-skills"]', en: "Tools", zh: "工具" },
	{ selector: '#settings-nav [data-settings-section="settings-workspace-data"]', en: "Data & Health", zh: "数据与健康" },
	{ selector: "#settings-sec-general > h3", en: "General & appearance", zh: "通用与外观" },
	{ selector: 'label[for="theme"]', en: "Appearance", zh: "主题外观" },
	{ selector: 'label[for="ui-language"]', en: "Language", zh: "界面语言" },
	{ selector: 'label[for="keymap-scheme"]', en: "Running Enter key", zh: "运行中 Enter 行为" },
	{ selector: 'label[for="tool-visibility"]', en: "Tool calls in chat", zh: "对话中的工具调用" },
	{ selector: "#settings-controls > h3", en: "Model connection", zh: "模型连接" },
	{ selector: "#settings-test-connection", en: "Test connection", zh: "测试连接" },
	{ selector: "#settings-model-list-label", en: "Model list", zh: "模型列表" },
	{ selector: "#settings-model-list-filter", attr: "placeholder", en: "Filter models", zh: "筛选模型" },
	{ selector: "#settings-model-list-filter", attr: "aria-label", en: "Filter models", zh: "筛选模型" },
	{ selector: "#settings-model-list-add-input", attr: "placeholder", en: "Add model ID", zh: "添加模型 ID" },
	{ selector: "#settings-model-list-add-input", attr: "aria-label", en: "Add model ID", zh: "添加模型 ID" },
	{ selector: "#settings-model-list-add-btn", en: "Add", zh: "添加" },
	{ selector: "#settings-model-list-save", en: "Save list", zh: "保存列表" },
	{ selector: "#settings-model-list-reset", en: "Use the service's list", zh: "使用服务列表" },
	{ selector: "#settings-cancel", en: "Cancel", zh: "取消" },
	{ selector: "#settings-save", en: "Save changes", zh: "保存更改" },

	// About dialog
	{ selector: "#about-check-updates", en: "Check for updates", zh: "检查更新" },

	// Add project dialog
	{ selector: "#add-project-title", en: "Add project", zh: "添加项目" },
	{ selector: "#add-project-tab-local", en: "Local path", zh: "本地目录" },
	{ selector: "#add-project-tab-clone", en: "Clone Git URL", zh: "克隆 Git 仓库" },
	{ selector: "#add-project-browse", en: "Browse…", zh: "浏览…" },
	{ selector: "#add-project-open", en: "Open folder", zh: "打开目录" },
	{ selector: "#add-project-clone-btn", en: "Clone & open", zh: "克隆并打开" },
];

const DYNAMIC_PHRASES: Readonly<Record<string, string>> = {
	Ready: "就绪",
	"Loading workspace": "正在加载工作区",
	"Waiting for model": "等待模型响应",
	"Writing reply": "正在生成回复",
	"Running command": "正在运行命令",
	"Stopping…": "正在停止…",
	"Choose a working folder": "选择工作目录",
	"Start a session": "开始一个会话",
	"What are you working on?": "今天想做什么？",
	"Start typing below to open a conversation immediately, or pick a folder from the sidebar.": "在下方直接输入即可立即开始对话，或从左侧边栏选择项目目录。",
	"Send a message to begin, or inspect project files and instructions.": "发送一条消息即可开始，或直接查看项目文件与指令。",
	"Send a message to begin.": "发送一条消息即可开始。",
	"Start a conversation in this folder, resume a saved session, or open project files and instructions.": "在此目录开始对话、恢复历史会话，或查看项目文件与指令。",
	"Start a session in a local folder, or pick a saved session from the sidebar.": "在本地目录开始会话，或从左侧边栏选择一个历史会话。",
	"Message FreeHandTS…": "给 FreeHandTS 发消息…",
	"Message FreeHandTS, or quote a reply…": "给 FreeHandTS 发消息，或引用回复…",
	"Add a follow-up to this turn or queue the next turn…": "补充当前轮次，或排入下一轮…",
	"Check for updates": "检查更新",
	"Checking…": "正在检查…",
	"Open installer download": "打开安装包下载",
	"Open release page": "打开发布页面",
	"View on npm": "在 npm 查看",
	"Could not check for updates.": "无法检查更新。",
};

let currentLanguage: UiLanguage = "en";
let hasLocalizedDom = false;
const originalDomText = new WeakMap<Element, string>();

export function activeUiLanguage(): UiLanguage {
	return currentLanguage;
}

export function localizePhrase(english: string, lang: UiLanguage = currentLanguage): string {
	if (lang === "en") return english;
	return DYNAMIC_PHRASES[english] ?? english;
}

export function applyUiLanguage(lang: UiLanguage): void {
	currentLanguage = lang;
	if (typeof document === "undefined") return;
	document.documentElement.lang = lang;
	document.documentElement.dataset.uiLanguage = lang;
	if (lang === "en" && !hasLocalizedDom) return;
	if (lang !== "en") hasLocalizedDom = true;

	for (const item of STATIC_COPY) {
		const node = document.querySelector(item.selector);
		if (!node) continue;
		if (!originalDomText.has(node)) {
			const original = item.attr ? (node.getAttribute(item.attr) ?? item.en) : (node.textContent ?? item.en);
			originalDomText.set(node, original);
		}
		const text = lang === "zh-CN" ? item.zh : (originalDomText.get(node) ?? item.en);
		if (item.attr) {
			node.setAttribute(item.attr, text);
		} else {
			node.textContent = text;
		}
	}

	const attachBtn = document.getElementById("attach-image");
	if (attachBtn) {
		attachBtn.replaceChildren();
		const plus = document.createElement("span");
		plus.setAttribute("aria-hidden", "true");
		plus.textContent = "+";
		attachBtn.append(plus, lang === "zh-CN" ? " 附件" : " Attach");
	}
}
