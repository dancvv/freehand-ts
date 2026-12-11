export type UiLanguage = "en" | "zh-CN";

export function parseUiLanguage(value: unknown): UiLanguage {
	if (typeof value !== "string") return "en";
	const normalized = value.trim().toLowerCase();
	if (normalized === "zh" || normalized === "zh-cn" || normalized === "zh_cn" || normalized === "cn") {
		return "zh-CN";
	}
	return "en";
}

type CopyAttr = "placeholder" | "aria-label" | "title";

interface ElementCopy {
	readonly selector: string;
	readonly en: string;
	readonly zh: string;
	readonly text?: boolean;
	readonly attrs?: readonly CopyAttr[];
}

const ARIA_TITLE: readonly CopyAttr[] = ["aria-label", "title"];
const PLACEHOLDER_ARIA: readonly CopyAttr[] = ["placeholder", "aria-label"];

const STATIC_COPY: readonly ElementCopy[] = [
	{ selector: "#settings-cloud-heading", en: "Connection preset", zh: "连接预设" },
	{ selector: "#settings-cloud-preset option[value='']", en: "Custom connection", zh: "自定义连接" },
	{ selector: "#settings-cloud-location-label", en: "Vertex location", zh: "Vertex 位置" },
	{ selector: "#settings-auth option[value='google']", en: "Google Application Default Credentials", zh: "Google 应用默认凭据" },
	// Unified header bar
	{ selector: "#toggle-sidebar", en: "Sidebar", zh: "侧边栏", attrs: ARIA_TITLE },
	{ selector: ".product", en: "About FreeHandTS", zh: "关于 FreeHandTS", attrs: ARIA_TITLE },
	{ selector: "#workbench-views", en: "Workspace views", zh: "工作区视图", attrs: ["aria-label"] },
	{ selector: "#view-chat > span", en: "Chat", zh: "对话" },
	{ selector: "#view-chat", en: "Chat", zh: "对话", attrs: ARIA_TITLE },
	{ selector: "#view-review > span", en: "Changes", zh: "变更" },
	{ selector: "#view-review", en: "Changes", zh: "变更", attrs: ARIA_TITLE },
	{ selector: "#view-files > span", en: "Files", zh: "文件" },
	{ selector: "#view-files", en: "Files", zh: "文件", attrs: ARIA_TITLE },
	{ selector: "#view-more-label", en: "Tools", zh: "工具" },
	{ selector: "#view-more-button", en: "Tools", zh: "工具", attrs: ARIA_TITLE },
	{ selector: "#view-more-menu", en: "Tools", zh: "工具", attrs: ["aria-label"] },
	{ selector: "#view-instructions > span", en: "Instructions", zh: "指令" },
	{ selector: "#view-instructions", en: "Instructions", zh: "指令", attrs: ARIA_TITLE },
	{ selector: "#view-git > span", en: "Git & worktrees", zh: "Git 与工作树" },
	{ selector: "#view-git", en: "Git & worktrees", zh: "Git 与工作树", attrs: ARIA_TITLE },
	{ selector: "#view-web-preview > span", en: "Web preview", zh: "网页预览" },
	{ selector: "#view-web-preview", en: "Web preview", zh: "网页预览", attrs: ARIA_TITLE },
	{ selector: "#view-open-editor > span", en: "Open in editor", zh: "在编辑器中打开" },
	{ selector: "#view-open-editor", en: "Open in editor", zh: "在编辑器中打开", attrs: ARIA_TITLE },
	{ selector: "#sidebar-plan-limits", en: "Plan limits", zh: "订阅额度", attrs: ["aria-label"] },
	{ selector: "#view-terminal > span", en: "Terminal", zh: "终端" },
	{ selector: "#view-terminal", en: "Terminal", zh: "终端", attrs: ["aria-label"] },
	{ selector: "#toggle-split-pane > span", en: "Split", zh: "分屏" },
	{ selector: "#toggle-split-pane", en: "Split pane", zh: "分屏显示", attrs: ["aria-label"] },
	{ selector: "#session-menu-button > span:first-child", en: "Actions", zh: "操作" },
	{ selector: "#session-menu-button", en: "Actions", zh: "操作", attrs: ARIA_TITLE },
	{ selector: "#session-menu", en: "Actions", zh: "操作", attrs: ["aria-label"] },
	{ selector: "#menu-open-context > span", en: "Model context", zh: "模型上下文" },
	{ selector: "#menu-find-conversation > span", en: "Find in chat", zh: "对话内查找" },
	{ selector: "#menu-copy-resume > span", en: "Copy resume command", zh: "复制恢复命令" },
	{ selector: "#running-tasks", en: "Running tasks", zh: "运行中的任务", attrs: ["aria-label"] },
	{ selector: "#follow-external", en: "Watch external turn", zh: "查看外部运行" },
	{ selector: ".details-label", en: "Details", zh: "详情" },
	{ selector: "#toggle-meter", en: "Session details", zh: "会话详情", attrs: ARIA_TITLE },
	{ selector: "#open-settings", en: "Settings", zh: "设置", attrs: ARIA_TITLE },

	// Sidebar rail
	{ selector: "#sidebar", en: "Workspace", zh: "工作区", attrs: ["aria-label"] },
	{ selector: ".new-session-label", en: "New session", zh: "新建会话" },
	{ selector: ".rail-jump-label", en: "Search", zh: "搜索" },
	{ selector: "#jump-palette", en: "Search & jump", zh: "搜索与跳转", attrs: ["aria-label"] },
	{ selector: "#toggle-sidebar-filter", en: "Filter list", zh: "筛选列表", attrs: ["aria-label"] },
	{ selector: "#toggle-sidebar-filter", en: "Filter list (/)", zh: "筛选列表 (/)", attrs: ["title"] },
	{ selector: ".rail-add-label", en: "Folder", zh: "项目" },
	{ selector: "#pick-project", en: "Add project", zh: "添加项目", attrs: ["aria-label"] },
	{ selector: "#sidebar-filter", en: "Filter folders or tasks…", zh: "筛选目录或任务…", attrs: PLACEHOLDER_ARIA },
	{ selector: "#activity-inbox", en: "Sessions needing attention", zh: "需要关注的会话", attrs: ["aria-label"] },
	{ selector: "#project-trust", en: "Project trust", zh: "项目信任", attrs: ["aria-label"] },
	{ selector: "#clear-project", en: "Leave folder", zh: "退出目录视图", text: true },
	{ selector: "#clear-project", en: "Open sessions without a project folder", zh: "切换到无项目会话", attrs: ["title"] },
	{ selector: "#rail-more-summary", en: "More", zh: "更多", text: true },
	{ selector: "#rail-more-summary", en: "More workspace actions", zh: "更多工作区操作", attrs: ["aria-label"] },
	{ selector: "#rail-more-actions", en: "More workspace actions", zh: "更多工作区操作", attrs: ["aria-label"] },
	{ selector: "#open-session-library", en: "Library", zh: "会话库" },
	{ selector: "#new-no-project-session", en: "+ No project", zh: "+ 无项目" },
	{ selector: "#refresh", en: "Refresh sessions", zh: "刷新会话", attrs: ARIA_TITLE },

	// Workbench notice, panels & unified composer
	{ selector: "#notice-settings", en: "Open settings", zh: "打开设置" },
	{ selector: "#dismiss", en: "Dismiss", zh: "关闭", attrs: ["aria-label"] },
	{ selector: "#turn-review .review-heading h2", en: "Change review", zh: "变更审查" },
	{ selector: "#review-back", en: "Back to chat", zh: "返回对话", attrs: ARIA_TITLE },
	{ selector: "#scroll", en: "Conversation", zh: "对话内容", attrs: ["aria-label"] },
	{ selector: "#selection-quote-btn", en: "Quote to draft", zh: "引用到草稿" },
	{ selector: "#recover-draft", en: "Archive unreadable draft and reopen", zh: "归档异常草稿并重新打开" },
	{ selector: "#held-send-text", en: "Waiting for attachments…", zh: "正在等待附件读取完成…" },
	{ selector: "#held-send-cancel", en: "Cancel", zh: "取消" },
	{ selector: "#edit-queue-text", en: "Editing pending message · Enter saves · Esc cancels", zh: "编辑待发消息 · Enter 保存 · Esc 取消" },
	{ selector: "#edit-queue-cancel", en: "Cancel", zh: "取消" },
	{ selector: "#edit-queue-save", en: "Save", zh: "保存" },
	{ selector: "#composer-quotes", en: "Quoted excerpts", zh: "引用内容", attrs: ["aria-label"] },
	{ selector: "#composer-chips", en: "Attachments and comments", zh: "附件与批注", attrs: ["aria-label"] },
	{ selector: "#composer-popup", en: "File and command suggestions", zh: "文件与命令建议", attrs: ["aria-label"] },
	{ selector: "#attach-image", en: "Attach images or files", zh: "添加图片或文件", attrs: ["title"] },
	{ selector: "#model-picker-popover", en: "Model and reasoning effort", zh: "模型与思考强度", attrs: ["aria-label"] },
	{ selector: "#steer-now", en: "Queue next", zh: "排入下一轮" },
	{ selector: "#compose-meter", en: "Session usage and Bash mode", zh: "会话用量与 Bash 模式", attrs: ["aria-label"] },

	// Inspector & context drawer
	{ selector: "#inspector", en: "Session details", zh: "会话详情", attrs: ["aria-label"] },
	{ selector: "#meter-empty", en: "Open a session to see its token usage and cost.", zh: "打开会话以查看 token 用量与费用。" },
	{ selector: "#inspect-context", en: "Look inside the model's context", zh: "查看模型上下文" },
	{ selector: "#context-drawer-title", en: "The model's context", zh: "模型上下文" },
	{ selector: "#context-copy-path", en: "Copy the file's path", zh: "复制文件路径" },
	{ selector: "#context-refresh", en: "Refresh", zh: "刷新", attrs: ARIA_TITLE },
	{ selector: "#context-close", en: "Close", zh: "关闭", attrs: ARIA_TITLE },

	// Quick jump, runs, close-tab, tool-log, chip-preview & about dialogs
	{ selector: "#jump-title", en: "Quick jump", zh: "快速跳转" },
	{ selector: "#jump-close", en: "Close quick jump", zh: "关闭快速跳转", attrs: ["aria-label"] },
	{ selector: "#jump-input", en: "Search tasks, open tabs, or projects…", zh: "搜索任务、标签页或项目…", attrs: PLACEHOLDER_ARIA },
	{ selector: "#runs-title", en: "Running tasks", zh: "运行中的任务" },
	{ selector: "#runs-close", en: "Close running tasks", zh: "关闭运行中任务", attrs: ["aria-label"] },
	{ selector: "#close-tab-title", en: "Close running task tab", zh: "关闭运行中的标签页" },
	{ selector: "#close-tab-cancel", en: "Cancel", zh: "取消" },
	{ selector: "#close-tab-stop", en: "Stop and close", zh: "停止并关闭" },
	{ selector: "#close-tab-keep", en: "Keep running in background", zh: "保持后台运行" },
	{ selector: "#tool-log-title", en: "Full Bash log", zh: "完整 Bash 日志" },
	{ selector: "#tool-log-done", en: "Close", zh: "关闭" },
	{ selector: "#chip-preview-title", en: "Attachment preview", zh: "附件预览" },
	{ selector: "#chip-preview-done", en: "Close", zh: "关闭" },
	{ selector: "#about-title", en: "About FreeHandTS", zh: "关于 FreeHandTS" },
	{ selector: "#about-check-updates", en: "Check for updates", zh: "检查更新" },

	// Add project dialog (fixed submit button IDs matching index.html)
	{ selector: "#add-project-title", en: "Add project", zh: "添加项目" },
	{ selector: "#add-project-close", en: "Close add project", zh: "关闭添加项目", attrs: ["aria-label"] },
	{ selector: "#add-project-tab-local", en: "Local path", zh: "本地目录" },
	{ selector: "#add-project-tab-clone", en: "Clone Git URL", zh: "克隆 Git 仓库" },
	{ selector: "#add-project-path-label", en: "Folder path", zh: "目录路径" },
	{ selector: "#add-project-browse", en: "Browse…", zh: "浏览…" },
	{ selector: "#add-project-local-hint", en: "Adds the folder without automatically trusting project instructions.", zh: "仅添加目录，不会自动信任项目指令。" },
	{ selector: "#add-project-local-cancel", en: "Cancel", zh: "取消" },
	{ selector: "#add-project-local-submit", en: "Add folder", zh: "添加目录" },
	{ selector: 'label[for="add-project-url-input"]', en: "Repository URL", zh: "仓库地址" },
	{ selector: "#add-project-parent-label", en: "Destination parent", zh: "目标上级目录" },
	{ selector: "#add-project-name-label", en: "Folder name (optional)", zh: "目录名称（可选）" },
	{ selector: "#add-project-name-input", en: "Derived from URL", zh: "默认从仓库地址提取", attrs: ["placeholder"] },
	{ selector: "#add-project-clone-cancel", en: "Cancel", zh: "取消" },
	{ selector: "#add-project-clone-submit", en: "Clone & open", zh: "克隆并打开" },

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
	{ selector: 'label[for="keymap-scheme"]', en: "Keyboard shortcuts", zh: "键盘快捷键" },
	{ selector: 'label[for="tool-visibility"]', en: "Tool calls in chat", zh: "对话中的工具调用" },
	{ selector: 'label[for="preferred-editor"]', en: "Open files in", zh: "外部编辑器" },
	{ selector: "#preferred-editor", en: "Open files in", zh: "外部编辑器", attrs: ["aria-label"] },
	{ selector: "#settings-controls > h3", en: "Model connection", zh: "模型连接" },
	{ selector: "#settings-test-connection", en: "Test connection", zh: "测试连接" },
	{ selector: "#settings-model-list-label", en: "Model list", zh: "模型列表" },
	{ selector: "#settings-model-list-filter", en: "Filter models", zh: "筛选模型", attrs: PLACEHOLDER_ARIA },
	{ selector: "#settings-model-list-add-input", en: "Add model ID", zh: "添加模型 ID", attrs: PLACEHOLDER_ARIA },
	{ selector: "#settings-model-list-add-btn", en: "Add", zh: "添加" },
	{ selector: "#settings-model-list-save", en: "Save list", zh: "保存列表" },
	{ selector: "#settings-model-list-reset", en: "Use the service's list", zh: "使用服务列表" },
	{ selector: "#settings-cancel", en: "Cancel", zh: "取消" },
	{ selector: "#settings-save", en: "Save changes", zh: "保存更改" },
];

const DYNAMIC_PHRASES: Readonly<Record<string, string>> = {
	"Sign in with GitHub Copilot below (or set COPILOT_GITHUB_TOKEN / GH_TOKEN / GITHUB_TOKEN), then test this connection.":
		"在下方登录 GitHub Copilot（或设置 COPILOT_GITHUB_TOKEN / GH_TOKEN / GITHUB_TOKEN），再测试此连接。",
	// Views & header
	Tools: "工具",
	Instructions: "指令",
	Git: "Git",
	Preview: "预览",
	Terminal: "终端",
	Unavailable: "不可用",
	Sessions: "会话",
	Projects: "项目",
	"No project": "无项目",
	"Current folder": "当前目录",
	"Choose a folder": "选择目录",
	"Add project folder": "添加项目目录",
	"No project folder selected": "未选择项目目录",

	// Model picker & effort
	"Model for new sessions": "新会话默认模型",
	"Model for this session": "当前会话模型",
	"New sessions": "默认",
	"This session": "当前会话",
	"Set up model": "配置模型",
	"Reasoning effort": "思考强度",
	"Set by the model": "由模型决定",
	"Switch model and reasoning effort": "切换模型与思考强度",
	"Search connection or model ID…": "搜索连接或模型 ID…",
	"Search or type any model ID…": "搜索或输入模型 ID…",
	"Search connection or enter model ID": "搜索连接或输入模型 ID",
	"Search or enter model ID": "搜索或输入模型 ID",
	"Connections and models": "连接与模型",
	Models: "模型",
	Connections: "连接",
	Favorites: "收藏",
	Recent: "最近",
	"All models": "全部模型",
	"No models found": "未找到模型",
	"(default model)": "（默认模型）",
	"Configure connections…": "配置连接…",
	"↑↓ move · Enter switch · ⌘/Ctrl+D star · Esc close": "↑↓ 移动 · Enter 切换 · ⌘/Ctrl+D 收藏 · Esc 关闭",
	"Stop the current turn before switching model or effort.": "请先停止当前回复再切换模型或思考强度。",
	"Remove favorite (⌘/Ctrl+D)": "取消收藏 (⌘/Ctrl+D)",
	"Favorite (⌘/Ctrl+D)": "收藏 (⌘/Ctrl+D)",
	Off: "关闭",
	On: "开启",
	Low: "低",
	Medium: "中",
	High: "高",
	"Extra high": "超高",
	Max: "最高",

	// Rail & trust
	Running: "运行中",
	Updated: "已更新",
	Pinned: "已置顶",
	"Running task": "运行中的任务",
	"Updated task": "有新更新的任务",
	"No matching tasks.": "没有匹配的任务。",
	"No sessions yet.": "暂无会话。",
	"No matching folders or tasks.": "没有匹配的目录或任务。",
	"No folders added yet.": "尚未添加项目目录。",
	"Clear filter": "清除筛选",
	"Choose project trust": "设置项目信任",
	"Instructions trusted": "已信任指令",
	"Instructions off": "已关闭指令",
	"New session": "新建会话",
	"Project trust…": "项目信任…",
	"Copy folder path": "复制目录路径",
	"Remove from sidebar": "从侧边栏移除",
	Library: "会话库",
	"+ No project": "+ 无项目",
	"Open Session Library (Open, Pinned, No project, Archived, Trash)": "打开会话库（打开、置顶、无项目、归档、回收站）",
	"Start a new conversation outside any project folder": "在项目目录外新建会话",

	// Empty state & status phases
	"Start a conversation": "开始对话",
	"What are you working on?": "今天想做什么？",
	Ready: "就绪",
	"Loading workspace": "正在加载工作区",
	"Starting turn": "正在开始回复",
	"Waiting for model": "等待模型响应",
	"Writing reply": "正在生成回复",
	"Running command": "正在运行命令",
	"Running Bash": "正在运行 Bash",
	"Stopping turn": "正在停止",
	"Stopping…": "正在停止…",
	"Turn interrupted": "已中断回复",
	"Usage limit reached": "已达用量上限",
	"Workspace unavailable": "工作区不可用",

	// Composer & busy controls
	Send: "发送",
	"Save as draft": "保存草稿",
	"Queue next": "排入下一轮",
	Steer: "调整当前轮",
	"Steer now": "立即调整",
	Stop: "停止",
	start: "开始",
	send: "发送",
	"save draft": "保存草稿",
	"new line": "换行",
	"queue next": "排入下一轮",
	steer: "调整当前轮",
	"steer now": "立即调整",
	stop: "停止",
	"Ask anything to start…": "输入内容立即开始对话…",
	"Message FreeHandTS…": "给 FreeHandTS 发消息…",
	"Message FreeHandTS, or quote a reply…": "给 FreeHandTS 发消息，或引用回复…",
	"Session is running externally. Write a local draft…": "会话正在外部运行，可先编写本地草稿…",
	"Steer the active turn, or queue a follow-up…": "调整当前任务，或将消息排入下一轮…",
	"Queue a follow-up without interrupting the current task…": "追加消息，不中断当前任务…",
	"Configure a model connection before sending your message. Your draft has been kept.": "发送前请先配置模型连接，你的草稿已保留。",

	// Quotes, messages & dialogs
	You: "你",
	Quote: "引用",
	"Quote selected text or message to draft": "引用选中文本或整条消息到草稿",
	"Quote reply to draft": "引用回复到草稿",
	"Quote question to draft": "引用提问到草稿",
	"Quoted reply": "引用回复",
	"Quoted question": "引用提问",
	"Jump to original message": "跳转到原消息",
	"Remove quote": "移除引用",
	"Remove quote from draft": "从草稿移除引用",
	"Edit Markdown": "编辑 Markdown",
	"Hide Markdown": "收起 Markdown",
	"Copy resume command": "复制恢复命令",
	"Command copied": "已复制命令",
	"No tasks are currently running.": "当前没有运行中的任务。",
	Open: "打开",
	"Copy log": "复制日志",
	Copied: "已复制",
	"Cloning…": "正在克隆…",
	"Clone & open": "克隆并打开",
	Unknown: "未知",

	// Updates
	"Check for updates": "检查更新",
	"Checking…": "正在检查…",
	"Open installer download": "打开安装包下载",
	"Open release page": "打开发布页面",
	"View on npm": "在 npm 查看",
	"Could not check for updates.": "无法检查更新。",

	// Plan limits & external editors
	"Plan limits": "订阅额度",
	"ChatGPT plan": "ChatGPT 订阅",
	"Open in editor": "在编辑器中打开",
	"Open files in": "外部编辑器",
	"Check again": "重新检查",
	"Manage usage ↗": "管理用量 ↗",
};

let currentLanguage: UiLanguage = "en";
let hasLocalizedDom = false;
const originalDomValues = new WeakMap<Element, Map<string, string>>();

function rememberOriginal(node: Element, slot: string, fallback: string, read: () => string | null): string {
	let map = originalDomValues.get(node);
	if (!map) {
		map = new Map();
		originalDomValues.set(node, map);
	}
	if (!map.has(slot)) {
		map.set(slot, read() ?? fallback);
	}
	return map.get(slot) ?? fallback;
}

export function activeUiLanguage(): UiLanguage {
	return currentLanguage;
}

export function t(en: string, zh: string, lang: UiLanguage = currentLanguage): string {
	return lang === "zh-CN" ? zh : en;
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
		const applyText = item.text ?? !item.attrs;
		if (applyText) {
			const orig = rememberOriginal(node, "text", item.en, () => node.textContent);
			node.textContent = lang === "zh-CN" ? item.zh : orig;
		}
		if (item.attrs) {
			for (const attr of item.attrs) {
				const orig = rememberOriginal(node, attr, item.en, () => node.getAttribute(attr));
				node.setAttribute(attr, lang === "zh-CN" ? item.zh : orig);
			}
		}
	}

	const attachBtn = document.getElementById("attach-image");
	if (attachBtn) {
		const plus = document.createElement("span");
		plus.setAttribute("aria-hidden", "true");
		plus.textContent = "+";
		attachBtn.replaceChildren(plus, lang === "zh-CN" ? " 附件" : " Attach");
	}
}
