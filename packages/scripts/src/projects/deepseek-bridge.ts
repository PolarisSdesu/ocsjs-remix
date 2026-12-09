/* eslint-disable no-undef */
/**
 * DeepSeek AI 网页答题 —— 应答端（桥接另一半）
 *
 * 与 utils/deepseek-answerer.ts（OCS 侧，发任务）配对：本模块运行在
 * chat.deepseek.com 页面（主脚本经 @match 注入），监听 GM 存储中的答题任务，
 * 自动在 DeepSeek 网页对话中发送提问（含图片上传），等待回复并解析 JSON 回传。
 *
 * 桥接协议：
 * - 任务 OCS_DS_TASK_V1：{ id, kind: 'ping'|'question', type, title, options, images, questions? }
 *   - questions 存在时为批量任务（一组题目一次对话往返），否则为单题（向后兼容）
 * - 结果 OCS_DS_RESULT_V1：{ id, ok, answers? } 或 { id, ok, results: [{id, ok, answers}] }
 *
 * 由入口脚本（entry*.js）按域名分流调用，DeepSeek 页面上不启动 OCS 面板。
 */

/** GM 存储桥接键（与 utils/deepseek-answerer.ts 保持一致） */
const TASK_KEY = 'OCS_DS_TASK_V1';
const RESULT_KEY = 'OCS_DS_RESULT_V1';
/** GM 监听失效时的轮询兜底起始间隔 */
const POLL_INTERVAL_MS = 1000;
/** 轮询兜底间隔上限（退避：1s→2s→4s，封顶 5s） */
const POLL_INTERVAL_MAX_MS = 5000;
/** 等待回复总超时 */
const REPLY_TIMEOUT_MS = 220 * 1000;
/** 回复稳定判定：内容持续该时长不变视为生成结束（配合停止按钮消失检测，可显著缩短） */
const REPLY_STABLE_MS = 1200;
/**
 * 最短等待：仅在从未观察到"生成中"状态时的保守兜底（防止把流式开始前
 * 的空窗口误判为完成）。一旦看到停止按钮出现后又消失，内容稳定即立刻返回。
 */
const MIN_REPLY_WAIT_MS = 2 * 1000;
/** 发送按钮可用等待上限 */
const SEND_ENABLE_TIMEOUT_MS = 30 * 1000;
/** 图片上传后等待（等待缩略图渲染，防止发送按钮仍处于禁用态即可） */
const UPLOAD_WAIT_MS = 800;
/** 最多同时上传的题目图片数 */
const MAX_UPLOAD_IMAGES = 3;

/** 批量任务中的单题（与 deepseek-answerer.ts 的 DeepSeekQuestion 一致） */
interface BridgeQuestion {
	id: string;
	type?: string;
	title?: string;
	options?: string;
}

/** 发来的任务（单题与批量字段并存，按 questions 是否为数组区分） */
interface BridgeTask {
	id: string;
	kind: 'ping' | 'question';
	type?: string;
	title?: string;
	options?: string;
	images?: string[];
	questions?: BridgeQuestion[];
}

/** 单题结果 */
interface BridgeQuestionResult {
	id: string;
	ok: boolean;
	answers?: string[];
	error?: string;
}

/** 回传结果（单题与批量字段并存） */
export interface BridgeResult {
	id: string;
	ok: boolean;
	answers?: string[];
	results?: BridgeQuestionResult[];
	error?: string;
}

/** DeepSeek 页面操作用的选择器集合（网页 DOM 变化频繁，失效时优先调整这里） */
const SELECTORS = {
	editor: [
		'textarea[placeholder*="DeepSeek"]',
		'textarea[placeholder*="发送"]',
		'textarea[placeholder*="消息"]',
		'div[contenteditable="true"]',
		'textarea'
	].join(','),
	fileInput: 'input[type="file"]',
	sendButton: [
		'button[aria-label*="发送"]',
		'button[aria-label*="Send"]',
		'button[type="submit"]',
		'[role="button"][aria-label*="发送"]',
		'button[class*="send"]',
		'[class*="send"] button',
		'[role="button"][class*="send"]'
	].join(','),
	stopButton: [
		'button[aria-label*="停止"]',
		'button[aria-label*="Stop"]',
		'[role="button"][aria-label*="停止"]',
		'button[class*="stop"]',
		'[role="button"][class*="stop"]'
	].join(','),
	assistantMessage: '.ds-markdown, [class*="ds-markdown"], [class*="markdown"]'
};

// ======================= GM 存储桥 =======================

/** 部分脚本管理器会把存储对象序列化为字符串，读取时兼容解析一次 */
function normalizeStoredValue(value: any): any {
	if (typeof value !== 'string') return value;
	const text = value.trim();
	if ((text.startsWith('{') && text.endsWith('}')) || (text.startsWith('[') && text.endsWith(']'))) {
		try {
			return JSON.parse(text);
		} catch {
			return value;
		}
	}
	return value;
}

async function gmGet(key: string, fallback: any = null): Promise<any> {
	try {
		const value = await GM_getValue(key, fallback);
		return value === undefined ? fallback : normalizeStoredValue(value);
	} catch {
		return fallback;
	}
}

async function gmSet(key: string, value: any): Promise<void> {
	try {
		await GM_setValue(key, value);
	} catch (err) {
		console.error('[OCS-DS] GM_setValue 失败:', err);
	}
}

/**
 * 监听 GM 存储键变化：优先 GM_addValueChangeListener，注册失败才退化为轮询（带退避）
 * @returns 取消监听函数
 */
function watchKey(key: string, callback: (value: any) => void): () => void {
	let stopped = false;
	let lastSignature = '__OCS_DS_INIT__';
	let listenerId: unknown = null;
	let pollTimer: ReturnType<typeof setTimeout> | null = null;
	let pollDelay = POLL_INTERVAL_MS;

	/** 计算去重签名：字符串直接用原始值比对，避免大对象先走 JSON.stringify */
	function signatureOf(value: any): string {
		if (typeof value === 'string') return value;
		try {
			return JSON.stringify(value);
		} catch {
			return String(value);
		}
	}

	function deliver(value: any) {
		if (stopped) return;
		const signature = signatureOf(value);
		if (signature === lastSignature) return;
		lastSignature = signature;
		Promise.resolve()
			.then(() => callback(value))
			.catch((err) => console.error('[OCS-DS] watch 回调异常:', err));
	}

	/** 轮询兜底：间隔指数退避（1s→2s→4s），封顶 5s，降低无谓的存储读取 */
	function startPolling() {
		const tick = async () => {
			if (stopped) return;
			deliver(await gmGet(key));
			pollDelay = Math.min(pollDelay * 2, POLL_INTERVAL_MAX_MS);
			pollTimer = setTimeout(tick, pollDelay);
		};
		pollTimer = setTimeout(tick, pollDelay);
	}

	try {
		if (typeof GM_addValueChangeListener === 'function') {
			listenerId = GM_addValueChangeListener(key, (_name: string, _old: any, newValue: any, remote: boolean) => {
				if (remote) deliver(normalizeStoredValue(newValue));
			});
		}
	} catch (err) {
		console.warn('[OCS-DS] GM_addValueChangeListener 注册失败，退化为轮询:', err);
		listenerId = null;
	}

	// listener 注册成功则完全依赖事件推送，不再启动轮询；仅注册失败/不可用时才启用兜底
	if (listenerId == null) {
		startPolling();
	}

	return () => {
		stopped = true;
		if (pollTimer !== null) clearTimeout(pollTimer);
		if (listenerId != null && typeof GM_removeValueChangeListener === 'function') {
			try {
				GM_removeValueChangeListener(listenerId as number);
			} catch {
				/* ignore */
			}
		}
	};
}

// ======================= 通用工具 =======================

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(fn: () => T | null | undefined, timeoutMs: number, intervalMs = 300): Promise<T | null> {
	const end = Date.now() + timeoutMs;
	while (Date.now() < end) {
		try {
			const value = await fn();
			if (value) return value;
		} catch {
			/* 元素可能正在重渲染 */
		}
		await sleep(intervalMs);
	}
	return null;
}

function normalizeText(text: unknown): string {
	return String(text || '')
		.replace(/\u00a0/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

/** React/Vue 受控输入框必须走原型 setter，否则状态不更新 */
function setNativeValue(el: HTMLTextAreaElement | HTMLElement, value: string) {
	const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : (HTMLElement.prototype as any);
	const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
	if (descriptor && descriptor.set) descriptor.set.call(el, value);
	else (el as any).value = value;
}

function dispatchInput(el: HTMLElement) {
	try {
		el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'a' }));
	} catch {
		el.dispatchEvent(new Event('input', { bubbles: true }));
	}
}

function isVisible(el: Element | null): boolean {
	if (!el) return false;
	return (el as HTMLElement).offsetParent !== null || el.getClientRects().length > 0;
}

// ======================= DeepSeek 页面操作 =======================

function findEditor(): HTMLElement | null {
	const editors = Array.from(document.querySelectorAll<HTMLElement>(SELECTORS.editor));
	return editors.find((el) => isVisible(el)) || editors[0] || null;
}

function findSendButton(): HTMLElement | null {
	const buttons = Array.from(document.querySelectorAll<HTMLElement>(SELECTORS.sendButton));
	return buttons.find((el) => isVisible(el)) || null;
}

/** 把文本填入输入框（textarea 或 contenteditable） */
async function fillEditor(text: string): Promise<HTMLElement> {
	// interval 50ms：输入框通常早已渲染，粗轮询会让每次发送平白多等数百毫秒
	const editor = await waitFor(findEditor, 15000, 50);
	if (!editor) throw new Error('未找到 DeepSeek 输入框');
	editor.focus();

	if (editor.isContentEditable) {
		// contenteditable：execCommand 插入，保证触发框架监听
		const selection = window.getSelection();
		if (selection) {
			selection.removeAllRanges();
			const range = document.createRange();
			range.selectNodeContents(editor);
			selection.addRange(range);
		}
		document.execCommand('insertText', false, text);
		dispatchInput(editor);
	} else {
		setNativeValue(editor as HTMLTextAreaElement, text);
		dispatchInput(editor);
	}
	return editor;
}

/** dataURL 或图片 URL 转 Blob（普通 URL 走 GM_xmlhttpRequest 绕过 CORS） */
async function toBlob(src: string): Promise<Blob | null> {
	try {
		if (src.startsWith('data:')) {
			const res = await fetch(src);
			return await res.blob();
		}
		return await new Promise<Blob>((resolve, reject) => {
			if (typeof GM_xmlhttpRequest !== 'function') {
				reject(new Error('GM_xmlhttpRequest 不可用'));
				return;
			}
			GM_xmlhttpRequest({
				method: 'GET',
				url: src,
				responseType: 'blob',
				onload: (res) => resolve(res.response as Blob),
				onerror: () => reject(new Error('图片下载失败'))
			});
		});
	} catch {
		return null;
	}
}

/** 尽力上传题目图片（Blob 经 DataTransfer 以 paste 事件注入输入框） */
async function uploadImages(images: string[] | undefined) {
	if (!images || images.length === 0) return;
	for (const src of images.slice(0, MAX_UPLOAD_IMAGES)) {
		try {
			const blob = await toBlob(src);
			if (!blob) continue;
			const file = new File([blob], `question-${Date.now()}.png`, { type: blob.type || 'image/png' });
			const editor = findEditor();
			if (!editor) continue;
			const dt = new DataTransfer();
			dt.items.add(file);
			if (editor.isContentEditable) {
				editor.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
			} else {
				// textarea 场景走 file input（如有）
				const fileInput = document.querySelector<HTMLInputElement>(SELECTORS.fileInput);
				if (fileInput) {
					const inputDt = new DataTransfer();
					inputDt.items.add(file);
					fileInput.files = inputDt.files;
					fileInput.dispatchEvent(new Event('change', { bubbles: true }));
				}
			}
			await sleep(UPLOAD_WAIT_MS);
		} catch (err) {
			console.warn('[OCS-DS] 图片上传失败（忽略，继续发文字）:', err);
		}
	}
}

/** 读取编辑器当前文本（textarea 用 value，contenteditable 用 innerText） */
function readEditorValue(editor: HTMLElement): string {
	if (editor instanceof HTMLTextAreaElement) return editor.value;
	return editor.innerText || '';
}

async function clickSend(): Promise<boolean> {
	const deadline = Date.now() + SEND_ENABLE_TIMEOUT_MS;
	/** 按钮点击持续无效超过该时长后，切换为纯回车发送（防选择器误配到不可用的假按钮） */
	const enterOnlyAfter = Date.now() + 2000;
	while (Date.now() < deadline) {
		const editor = findEditor();
		const btn = findSendButton() as HTMLButtonElement | null;
		if (btn && !btn.disabled && Date.now() < enterOnlyAfter) {
			btn.click();
		} else if (editor) {
			// 按钮未就绪或点击无效：直接回车兜底（DeepSeek 支持回车发送）
			editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
		}
		// 以"输入框被清空"作为发送成功信号（发送后 DeepSeek 会清空编辑器），
		// 避免误点无效按钮后傻等完整超时
		await sleep(150);
		if (editor && !normalizeText(readEditorValue(editor))) {
			return true;
		}
	}
	return false;
}

/** 收集最后一轮助手回复文本 */
function getLastAssistantText(): string {
	const messages = Array.from(document.querySelectorAll<HTMLElement>(SELECTORS.assistantMessage));
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const el = messages[i];
		if (el && isVisible(el) && normalizeText(el.innerText)) {
			return el.innerText;
		}
	}
	return '';
}

async function waitReply(): Promise<string> {
	const start = Date.now();
	let lastText = '';
	let lastChangeAt = Date.now();
	let lastLength = -1;
	/** 是否观察到过"生成中"状态（停止按钮出现）：观察到过之后按钮消失即可放心返回，不必等满最短等待 */
	let sawGenerating = false;

	while (Date.now() - start < REPLY_TIMEOUT_MS) {
		await sleep(250);
		const text = getLastAssistantText();
		const length = normalizeText(text).length;
		if (text && length !== lastLength) {
			lastLength = length;
			lastChangeAt = Date.now();
		}
		if (text && text !== lastText) {
			lastText = text;
		}
		// 正在生成时会出现停止按钮，消失即代表生成结束
		const generating = Boolean(document.querySelector(SELECTORS.stopButton));
		if (generating) {
			sawGenerating = true;
		}
		const waitedEnough = Date.now() - start >= MIN_REPLY_WAIT_MS;
		const stable = Date.now() - lastChangeAt >= REPLY_STABLE_MS;
		// 返回条件：内容已稳定、不在生成中，且（观察到过生成态 或 已过最短等待）
		// 后者是防止极快回复导致轮询从未捕捉到停止按钮时的保守兜底
		if (stable && !generating && normalizeText(lastText) && (sawGenerating || waitedEnough)) {
			return lastText;
		}
	}
	return lastText;
}

/** 从回复中解析 {"answers": [...]}（兼容 ```json 包裹） */
function parseAnswers(reply: string | undefined): string[] | null {
	if (!reply) return null;
	const text = reply.replace(/```(?:json)?/g, '');
	const match = text.match(/\{[\s\S]*\}/);
	if (!match) return null;
	try {
		const data = JSON.parse(match[0]);
		if (Array.isArray(data.answers)) {
			const answers = (data.answers as any[])
				.map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
				.filter((a) => a && a.trim());
			return answers.length ? answers : null;
		}
		if (typeof data.answer === 'string' && data.answer.trim()) {
			return [data.answer];
		}
	} catch {
		/* JSON 损坏，按失败处理 */
	}
	return null;
}

/** 从回复中解析批量结果 {"results": [{"id", "answers"}]}，缺失的题目 id 返回错误条目 */
function parseBatchResults(reply: string | undefined, questions: BridgeQuestion[]): BridgeQuestionResult[] {
	const results: BridgeQuestionResult[] = [];
	const map = new Map<string, BridgeQuestionResult>();

	if (reply) {
		const text = reply.replace(/```(?:json)?/g, '');
		const match = text.match(/\{[\s\S]*\}/);
		if (match) {
			try {
				const data = JSON.parse(match[0]);
				const list: any[] = Array.isArray(data.results) ? data.results : [];
				for (const item of list) {
					if (item && typeof item.id === 'string') {
						const answers: string[] = Array.isArray(item.answers)
							? item.answers
									.map((a: any) => (typeof a === 'string' ? a : JSON.stringify(a)))
									.filter((a: string) => a && a.trim())
							: typeof item.answer === 'string' && item.answer.trim()
							? [item.answer]
							: [];
						map.set(item.id, {
							id: item.id,
							ok: answers.length > 0,
							answers,
							error: answers.length ? undefined : '答案为空'
						});
					}
				}
			} catch {
				/* JSON 损坏，下方统一按失败处理 */
			}
		}
	}

	// 兜底：模型误用单题格式回复且只有一题时，把整段解析结果归属该题
	if (map.size === 0 && questions.length === 1) {
		const answers = parseAnswers(reply);
		if (answers) {
			map.set(questions[0].id, { id: questions[0].id, ok: true, answers });
		}
	}

	for (const q of questions) {
		const item = map.get(q.id);
		results.push(item || { id: q.id, ok: false, error: 'DeepSeek 回复中缺失该题的结果' });
	}
	return results;
}

// ======================= 提示词 =======================

/** 题型中文标签 */
function typeLabel(type: string | undefined): string {
	switch (type) {
		case 'single':
			return '单选题';
		case 'multiple':
			return '多选题';
		case 'judgement':
			return '判断题';
		case 'completion':
			return '填空题（可能有多个空）';
		default:
			return '题目';
	}
}

function questionBlock(q: BridgeQuestion, withId: boolean): string {
	const lines: string[] = [];
	if (withId) lines.push(`【id: ${q.id}】`);
	lines.push(`（${typeLabel(q.type)}）`);
	if (q.title) lines.push(`题目：${q.title}`);
	if (q.options) lines.push('选项：', q.options);
	return lines.join('\n');
}

function buildPrompt(task: BridgeTask): string {
	const lines = [
		`你是在线答题助手。下面是一道${typeLabel(task.type)}，请直接给出答案。`,
		'只返回 JSON，不要输出任何其他文字或解释，格式：{"answers": ["答案1", "答案2"]}',
		'- 单选题：answers 只有一个元素，内容为正确选项的完整原文；',
		'- 多选题：answers 为所有正确选项的完整原文，按选项顺序排列；',
		'- 判断题：answers 为 ["正确"] 或 ["错误"]；',
		'- 填空题：answers 按空的顺序给出每个空的答案；',
		'- 无法确定答案时：answers 为 [""]。'
	];
	if (task.title) lines.push('', `题目：${task.title}`);
	if (task.options) lines.push('', '选项：', task.options);
	if (task.images && task.images.length) {
		lines.push('', '（题目附带的图片已一并发送，请结合图片作答）');
	}
	return lines.join('\n');
}

function buildBatchPrompt(task: BridgeTask): string {
	const questions = task.questions || [];
	const lines = [
		`你是在线答题助手。下面是 ${questions.length} 道题目，请逐题给出答案。`,
		'只返回 JSON，不要输出任何其他文字或解释，格式：',
		'{"results": [{"id": <原样回传题目id>, "answers": ["答案1"]}, ...]}',
		'- 单选题：answers 只有一个元素，内容为正确选项的完整原文；',
		'- 多选题：answers 为所有正确选项的完整原文，按选项顺序排列；',
		'- 判断题：answers 为 ["正确"] 或 ["错误"]；',
		'- 填空题：answers 按空的顺序给出每个空的答案；',
		'- id 必须原样回传题目前的 id；无法确定答案时：answers 为 [""]。',
		'',
		...questions.map((q) => questionBlock(q, true))
	];
	if (task.images && task.images.length) {
		lines.push('', '（题目附带的图片已一并发送，请结合图片作答）');
	}
	return lines.join('\n');
}

// ======================= 状态悬浮窗 =======================

/** 桥接运行状态（状态窗口展示用） */
const bridgeStatus = {
	/** 等待处理的任务数 */
	queued: 0,
	/** 当前任务描述（如：发送 5 题 / 等待回复中 / 空闲） */
	current: '空闲',
	/** 累计完成的批次数 */
	batchesDone: 0,
	/** 最近一批从接收到回传的耗时（ms） */
	lastMs: 0,
	/** 最近错误信息 */
	error: ''
};

/** 状态窗口 DOM 引用（惰性创建） */
let statusWindow: HTMLDivElement | null = null;
let statusBody: HTMLDivElement | null = null;

/** 状态窗口样式（内联，避免依赖 easy-us/样式资源——该页面不启动 OCS 面板；黑白 + 蓝强调，自动跟随深色模式） */
function getStatusWindowColors() {
	const dark = typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches;
	return dark
		? {
				bg: '#0a0a0a',
				ink: '#fafafa',
				ink2: '#a3a3a3',
				line: '#262626',
				accent: '#3b82f6',
				shadow: '0 12px 32px -8px rgba(0, 0, 0, 0.75), 0 2px 6px -1px rgba(0, 0, 0, 0.5)'
		  }
		: {
				bg: '#ffffff',
				ink: '#0a0a0a',
				ink2: '#404040',
				line: '#e5e5e5',
				accent: '#2b67ff',
				shadow: '0 12px 32px -8px rgba(0, 0, 0, 0.16), 0 2px 6px -1px rgba(0, 0, 0, 0.06)'
		  };
}

function createStatusWindow(): void {
	if (statusWindow || !document.body) return;
	const c = getStatusWindowColors();
	const win = document.createElement('div');
	Object.assign(win.style, {
		position: 'fixed',
		right: '16px',
		bottom: '16px',
		width: '248px',
		padding: '10px 14px',
		background: c.bg,
		color: c.ink,
		border: `1px solid ${c.line}`,
		font: "12px/1.6 -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', sans-serif",
		borderRadius: '12px',
		boxShadow: c.shadow,
		zIndex: '2147483647',
		userSelect: 'none',
		pointerEvents: 'auto'
	});

	const header = document.createElement('div');
	header.style.cssText =
		`display:flex;align-items:center;gap:7px;font-weight:600;` + `color:${c.ink};margin-bottom:6px;cursor:pointer;`;
	const dot = document.createElement('span');
	dot.style.cssText =
		`width:8px;height:8px;border-radius:50%;background:${c.accent};` +
		`box-shadow:0 0 0 3px rgba(43,103,255,0.18);flex-shrink:0;`;
	const title = document.createElement('span');
	title.textContent = 'ocsjs-remix DeepSeek 桥接';
	header.append(dot, title);
	// 点击标题收起/展开
	header.onclick = () => {
		const body = win.lastElementChild as HTMLDivElement | null;
		if (body) body.style.display = body.style.display === 'none' ? '' : 'none';
	};

	const body = document.createElement('div');
	body.style.cssText = `color:${c.ink2};`;
	win.append(header, body);
	document.body.appendChild(win);
	statusWindow = win;
	statusBody = body;
	renderStatusWindow();
}

function renderStatusWindow(): void {
	if (!statusBody) return;
	const c = getStatusWindowColors();
	const secs = bridgeStatus.lastMs ? (bridgeStatus.lastMs / 1000).toFixed(1) : '-';
	statusBody.replaceChildren(
		hStatusLine(`队列: ${bridgeStatus.queued} 批 · 已完成: ${bridgeStatus.batchesDone} 批`),
		hStatusLine(`状态: ${bridgeStatus.current}`),
		hStatusLine(`最近批次耗时: ${secs}s`),
		bridgeStatus.error ? hStatusLine(`异常: ${bridgeStatus.error}`, c.ink) : hStatusLine('')
	);
}

function hStatusLine(text: string, color?: string): HTMLDivElement {
	const line = document.createElement('div');
	if (text) line.textContent = text;
	if (color) line.style.color = color;
	return line;
}

/** 更新桥接状态并刷新窗口（窗口尚未创建时惰性创建） */
function setBridgeStatus(patch: Partial<typeof bridgeStatus>): void {
	Object.assign(bridgeStatus, patch);
	if (!statusWindow) {
		try {
			createStatusWindow();
		} catch {
			return;
		}
	}
	renderStatusWindow();
}

// ======================= 任务处理 =======================

/** 当前是否正在处理任务；新到达任务进入队列排队（OCS 侧允许 1-2 个批次并发在途） */
let processing = false;
/** 等待处理的任务队列（FIFO，防止单任务串行时并发批次被直接丢弃导致 OCS 侧超时） */
const taskQueue: BridgeTask[] = [];

async function handleTask(task: BridgeTask) {
	if (!task || typeof task.id !== 'string') return;
	taskQueue.push(task);
	setBridgeStatus({ queued: taskQueue.length });
	if (processing) return;
	processing = true;
	try {
		// 逐个消费队列：处理期间新到的任务不会丢失
		while (taskQueue.length > 0) {
			const next = taskQueue.shift()!;
			setBridgeStatus({ queued: taskQueue.length });
			await processTask(next);
		}
	} finally {
		processing = false;
		setBridgeStatus({ current: '空闲', queued: taskQueue.length });
	}
}

async function processTask(task: BridgeTask) {
	const batchStart = Date.now();
	try {
		if (task.kind === 'ping') {
			await gmSet(RESULT_KEY, { id: task.id, ok: true, answers: ['pong'] });
			return;
		}
		if (task.kind !== 'question') return;

		const batch = Array.isArray(task.questions) && task.questions.length > 0;
		const count = batch ? (task.questions || []).length : 1;
		setBridgeStatus({ current: `发送 ${count} 题中...`, error: '' });
		const prompt = batch ? buildBatchPrompt(task) : buildPrompt(task);

		/** 发送失败或解析失败重试一次（页面加载慢 / 模型输出不稳定等瞬时问题） */
		for (let attempt = 0; attempt < 2; attempt += 1) {
			try {
				const tFill = Date.now();
				await fillEditor(prompt);
				await uploadImages(task.images);
				const fillMs = Date.now() - tFill;

				const tSend = Date.now();
				const sent = await clickSend();
				const sendMs = Date.now() - tSend;
				if (!sent) throw new Error('未能点击发送按钮');

				setBridgeStatus({ current: `回复中...（填入 ${fillMs}ms · 发送 ${sendMs}ms）` });
				const reply = await waitReply();
				setBridgeStatus({ current: '解析回复中...' });
				if (batch) {
					const results = parseBatchResults(reply, task.questions || []);
					if (results.some((r) => r.ok) || attempt === 1) {
						await gmSet(RESULT_KEY, {
							id: task.id,
							ok: results.every((r) => r.ok),
							results
						});
						bridgeStatus.batchesDone += 1;
						setBridgeStatus({
							batchesDone: bridgeStatus.batchesDone,
							lastMs: Date.now() - batchStart,
							current: `完成 ${count} 题`,
							error: results.every((r) => r.ok) ? '' : '部分题目未解析出答案'
						});
						return;
					}
				} else {
					const answers = parseAnswers(reply);
					if (answers) {
						await gmSet(RESULT_KEY, { id: task.id, ok: true, answers });
						bridgeStatus.batchesDone += 1;
						setBridgeStatus({
							batchesDone: bridgeStatus.batchesDone,
							lastMs: Date.now() - batchStart,
							current: '完成 1 题'
						});
						return;
					}
					if (attempt === 1) {
						await gmSet(RESULT_KEY, {
							id: task.id,
							ok: false,
							error: 'DeepSeek 回复无法解析为 JSON 答案'
						});
						setBridgeStatus({ error: '回复无法解析为 JSON' });
					}
				}
			} catch (err) {
				if (attempt === 1) {
					await gmSet(RESULT_KEY, {
						id: task.id,
						ok: false,
						error: (err as Error)?.message || '发送失败'
					});
					setBridgeStatus({ error: (err as Error)?.message || '发送失败' });
				}
				await sleep(1500);
			}
		}
	} catch (err) {
		// processTask 内部已兜底回写失败结果，这里只防意外异常冒泡打断队列消费
		console.error('[OCS-DS] 任务处理异常:', err);
	}
}

// ======================= 启动 =======================

/**
 * 启动 DeepSeek 桥接应答端（仅应在 chat.deepseek.com 页面调用）
 */
export function startDeepSeekBridge() {
	console.log('[OCS-DS] DeepSeek 桥接已启动（ocsjs-remix 内置）');
	// 启动即显示状态窗口（队列/耗时可视化；DOM 未就绪时由首次任务惰性创建）
	try {
		createStatusWindow();
	} catch {
		/* 页面尚在初始化，首个任务到达时再创建 */
	}
	// 启动时清掉可能残留的旧任务，避免脚本更新刷新页面后误答旧题
	gmSet(TASK_KEY, null);
	watchKey(TASK_KEY, (task) => {
		handleTask(task as BridgeTask);
	});
}
