/**
 * 最小 Obsidian API 桩，用于在 Node 中做「模块图加载 + onload 冒烟」测试。
 * 仅实现插件用到的成员，不模拟真实渲染。
 */

class Events {
	handlers = new Map();

	on(name, cb) {
		if (!this.handlers.has(name)) this.handlers.set(name, []);
		this.handlers.get(name).push(cb);
		return { name, cb };
	}

	off() {}

	trigger(name, ...args) {
		for (const cb of this.handlers.get(name) ?? []) cb(...args);
	}
}

export class Component {
	registerEvent() {}

	registerInterval(id) {
		return id;
	}

	addChild() {}
}

export class Plugin extends Component {
	constructor(app, manifest) {
		super();
		this.app = app;
		this.manifest = manifest;
		this.commands = [];
		this.ribbonIcons = [];
		this.settingTabs = [];
		this.views = [];
		this.data = null;
	}

	addStatusBarItem() {
		const el = createEl('div');
		this.app.statusBar.push(el);
		return el;
	}

	registerView(type, creator) {
		this.views.push({ type, creator });
	}

	addRibbonIcon(icon, title, callback) {
		this.ribbonIcons.push({ icon, title, callback });
		return createEl('div');
	}

	addCommand(command) {
		this.commands.push(command);
		return command;
	}

	addSettingTab(tab) {
		this.settingTabs.push(tab);
	}

	async loadData() {
		return this.data;
	}

	async saveData(data) {
		this.data = data;
	}
}

export class PluginSettingTab {
	constructor(app, plugin) {
		this.app = app;
		this.plugin = plugin;
		this.containerEl = createEl('div');
	}

	display() {}
}

export class ItemView extends Component {
	constructor(leaf) {
		super();
		this.leaf = leaf;
		this.containerEl = createEl('div');
		this.containerEl.appendChild(createEl('div'));
		this.containerEl.appendChild(createEl('div'));
		this.contentEl = this.containerEl.children[1];
	}

	getViewType() {
		return 'stub';
	}

	getDisplayText() {
		return 'stub';
	}

	getIcon() {
		return 'stub';
	}
}

export class Modal {
	constructor(app) {
		this.app = app;
		this.contentEl = createEl('div');
		this.opened = false;
	}

	open() {
		this.opened = true;
		this.onOpen?.();
	}

	close() {
		this.opened = false;
		this.onClose?.();
	}
}

// Notice 实例记录在 globalThis 上，便于测试跨 bundle 断言
globalThis.__gitSyncNotices = globalThis.__gitSyncNotices ?? [];

export class Notice {
	constructor(message, timeout) {
		this.message = message;
		this.timeout = timeout;
		globalThis.__gitSyncNotices.push(this);
	}

	hide() {}

	static get instances() {
		return globalThis.__gitSyncNotices;
	}

	static reset() {
		globalThis.__gitSyncNotices = [];
	}
}

export class Setting {
	constructor(containerEl) {
		this.containerEl = containerEl;
		this.components = [];
	}

	setName() {
		return this;
	}

	setDesc() {
		return this;
	}

	addText(cb) {
		cb(new TextComponent());
		return this;
	}

	addToggle(cb) {
		cb(new ToggleComponent());
		return this;
	}

	addSlider(cb) {
		cb(new SliderComponent());
		return this;
	}

	addDropdown(cb) {
		cb(new DropdownComponent());
		return this;
	}

	addButton(cb) {
		cb(new ButtonComponent());
		return this;
	}
}

class BaseComponent {
	setValue() {
		return this;
	}

	onChange() {
		return this;
	}

	setPlaceholder() {
		return this;
	}

	setDisabled() {
		return this;
	}

	setButtonText() {
		return this;
	}

	setTooltip() {
		return this;
	}

	setCta() {
		return this;
	}

	setWarning() {
		return this;
	}

	onClick() {
		return this;
	}

	setLimits() {
		return this;
	}

	setDynamicTooltip() {
		return this;
	}

	addOption() {
		return this;
	}
}

class TextComponent extends BaseComponent {
	inputEl = createEl('input');
}

class ToggleComponent extends BaseComponent {}
class SliderComponent extends BaseComponent {}
class DropdownComponent extends BaseComponent {}
class ButtonComponent extends BaseComponent {}

export class TFile {
	constructor(path) {
		this.path = path;
	}
}

export class MarkdownRenderer {}

export class Menu {
	items = [];

	addItem(cb) {
		const item = {
			setTitle() {
				return item;
			},
			setIcon() {
				return item;
			},
			onClick(handler) {
				item.handler = handler;
				return item;
			},
		};
		cb(item);
		this.items.push(item);
		return this;
	}
}

export const Platform = {
	isDesktop: true,
	isDesktopApp: true,
	isWin: true,
	isMacOS: false,
	isLinux: false,
	isMobile: false,
};

export function addIcon() {}
export function setIcon() {}
export function normalizePath(value) {
	return value;
}
export function debounce(fn) {
	return fn;
}

/** 极简 DOM 元素工厂，仅支持插件用到的 API */
export function createEl(tag = 'div') {
	const el = {
		tagName: tag.toUpperCase(),
		children: [],
		style: {},
		classList: {
			values: new Set(),
			add(value) {
				this.values.add(value);
			},
			contains(value) {
				return this.values.has(value);
			},
		},
		textContent: '',
		attributes: {},
		value: '',
		checked: false,
		type: '',
		placeholder: '',
		disabled: false,
		onclick: null,
		onchange: null,
		oninput: null,
		appendChild(child) {
			this.children.push(child);
			return child;
		},
		empty() {
			this.children = [];
			this.textContent = '';
		},
		addClass(value) {
			this.classList.add(value);
		},
		setAttribute(name, value) {
			this.attributes[name] = value;
		},
		getAttribute(name) {
			return this.attributes[name];
		},
		createEl(childTag, options = {}) {
			const child = createEl(childTag);
			if (options.text !== undefined) child.textContent = options.text;
			if (options.cls) child.classList.add(options.cls);
			this.appendChild(child);
			return child;
		},
		createSpan(options = {}) {
			return this.createEl('span', options);
		},
		createDiv(options = {}) {
			return this.createEl('div', options);
		},
		querySelector() {
			return null;
		},
		querySelectorAll() {
			return [];
		},
		remove() {},
		setText(value) {
			this.textContent = value;
		},
		addEventListener() {},
		focus() {},
	};
	return el;
}

/** 构造一个最小 App */
export function createApp() {
	const vault = new Events();
	vault.adapter = {
		getBasePath: () => process.cwd(),
		write: async () => undefined,
	};
	vault.getAbstractFileByPath = () => null;
	vault.configDir = '.obsidian';

	const workspace = new Events();
	const leaves = [];
	workspace.getLeavesOfType = () => leaves;
	workspace.getRightLeaf = () => {
		const leaf = { view: null, setViewState: async () => undefined };
		leaves.push(leaf);
		return leaf;
	};
	workspace.getLeaf = workspace.getRightLeaf;
	workspace.revealLeaf = async () => undefined;

	const app = {
		vault,
		workspace,
		statusBar: [],
		secretStorage: {
			store: new Map(),
			getSecret(id) {
				return this.store.get(id) ?? null;
			},
			setSecret(id, value) {
				this.store.set(id, value);
			},
		},
	};
	return app;
}

// 提供插件运行所需的最小浏览器全局（Node 环境下）
if (typeof globalThis.window === 'undefined') {
	globalThis.window = {
		setTimeout: (fn, ms) => setTimeout(fn, ms),
		clearTimeout: id => clearTimeout(id),
		setInterval: (fn, ms) => setInterval(fn, ms),
		clearInterval: id => clearInterval(id),
		localStorage: {
			store: new Map(),
			getItem(key) {
				return this.store.get(key) ?? null;
			},
			setItem(key, value) {
				this.store.set(key, value);
			},
		},
		Notification: undefined,
	};
}

if (typeof globalThis.document === 'undefined') {
	globalThis.document = {
		addEventListener() {},
		removeEventListener() {},
		createElement: tag => createEl(tag),
	};
}

if (typeof globalThis.navigator === 'undefined') {
	globalThis.navigator = {
		clipboard: {
			writeText: async () => undefined,
		},
	};
}
