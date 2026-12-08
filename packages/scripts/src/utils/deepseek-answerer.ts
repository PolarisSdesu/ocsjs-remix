import type { AnswererWrapper, SearchInformation } from '@ocsjs/core';

/**
 * DeepSeek AI 网页答题器
 *
 * 思路移植自 ScriptCat 脚本「学习通 AI 助手（DeepSeek 自动答题）」(id: 9018, MIT)：
 * 学习通页面与 DeepSeek 网页版（https://chat.deepseek.com/）通过 GM 存储桥接，
 * 把题目发给 DeepSeek 网页对话，等待其回复并解析出答案。
 *
 * 与原脚本的差异：OCS 本身已有完整的题目遍历、答案回填、题型处理器与自动提交，
 * 因此只移植「题目 → DeepSeek → 答案」的桥接协议，作为 OCS 题库（AnswererWrapper）
 * 体系中的一个特殊答题器接入，其余逻辑全部复用 OCS 现有能力。
 *
 * 使用方式：
 * 1. 安装仓库内的伴生脚本 packages/scripts/assets/deepseek-bridge.user.js（运行于 chat.deepseek.com）；
 * 2. 打开并登录 https://chat.deepseek.com/，保持标签页开启；
 * 3. OCS 题库配置会自动附带 DeepSeek AI 答题器（可在题库列表中停用）。
 */

/** DeepSeek 答题器的虚拟 url 前缀（不会发起真实 HTTP 请求，仅作标识） */
export const DEEPSEEK_ANSWERER_URL = 'deepseek://chat.deepseek.com';
/** DeepSeek 答题器展示名 */
export const DEEPSEEK_ANSWERER_NAME = 'DeepSeek AI 网页答题';

/** GM 存储桥接键（与 9018 原脚本键名不同，避免同时安装两套脚本时互相干扰） */
const TASK_KEY = 'OCS_DS_TASK_V1';
const RESULT_KEY = 'OCS_DS_RESULT_V1';

/** 等待 DeepSeek 回复的总超时（DeepSeek 深度思考可能耗时较久） */
const ANSWER_TIMEOUT_MS = 240 * 1000;
/** 连通性探测（ping）超时 */
const PING_TIMEOUT_MS = 20 * 1000;
/** GM 监听失效时的轮询兜底间隔 */
const POLL_INTERVAL_MS = 1000;

/** 发往 DeepSeek 页的任务 */
export interface DeepSeekTask {
	id: string;
	/** ping = 连通性探测；question = 答题请求 */
	kind: 'ping' | 'question';
	/** 题型：single | multiple | judgement | completion | unknown */
	type?: string;
	/** 题干（含 [图片N] 占位符时，images 中同序号的图片会被上传到对话） */
	title?: string;
	/** 选项文本（换行分隔） */
	options?: string;
	/** 题目图片（dataURL 或 URL），顺序对应题干中的 [图片N] 占位符 */
	images?: string[];
}

/** DeepSeek 页返回的结果 */
export interface DeepSeekResult {
	id: string;
	ok: boolean;
	/** 答案列表（与题目答案一一对应，OCS 侧用 # 连接后交给题型处理器） */
	answers?: string[];
	error?: string;
}

/** 判断题库配置是否为 DeepSeek AI 答题器 */
export function isDeepSeekAnswererWrapper(aw: AnswererWrapper): boolean {
	return typeof aw?.url === 'string' && aw.url.startsWith('deepseek://');
}

/** 创建 DeepSeek AI 答题器的题库配置（不会发起真实 HTTP 请求） */
export function createDeepSeekAnswererWrapper(): AnswererWrapper {
	return {
		name: DEEPSEEK_ANSWERER_NAME,
		url: DEEPSEEK_ANSWERER_URL,
		homepage: 'https://chat.deepseek.com/',
		method: 'get',
		type: 'GM_xmlhttpRequest',
		headers: {},
		handler: 'return (res)=> undefined'
	};
}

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

/** GM 存储读取（兼容同步/异步实现） */
async function gmGet(key: string): Promise<any> {
	try {
		return normalizeStoredValue(await GM_getValue(key, undefined));
	} catch {
		return undefined;
	}
}

/** GM 存储写入 */
async function gmSet(key: string, value: any): Promise<void> {
	try {
		await GM_setValue(key, value);
	} catch (err) {
		console.error('[OCS][DeepSeek] GM_setValue 失败:', err);
	}
}

/**
 * 监听 GM 存储键变化：GM_addValueChangeListener + 轮询双保险，同值去重
 * @returns 取消监听函数
 */
function watchKey(key: string, callback: (value: any) => void): () => void {
	let stopped = false;
	let lastSignature = '__OCS_DS_INIT__';
	let listenerId: unknown = null;

	function deliver(value: any) {
		if (stopped) return;
		let signature: string;
		try {
			signature = JSON.stringify(value);
		} catch {
			signature = String(value);
		}
		if (signature === lastSignature) return;
		lastSignature = signature;
		Promise.resolve()
			.then(() => callback(value))
			.catch((err) => console.error('[OCS][DeepSeek] watch 回调异常:', err));
	}

	try {
		if (typeof GM_addValueChangeListener === 'function') {
			listenerId = GM_addValueChangeListener(key, (_name: string, _old: any, newValue: any, remote: boolean) => {
				if (remote) deliver(normalizeStoredValue(newValue));
			});
		}
	} catch (err) {
		console.warn('[OCS][DeepSeek] GM_addValueChangeListener 不可用，退化为轮询:', err);
	}

	const timer = setInterval(async () => {
		deliver(await gmGet(key));
	}, POLL_INTERVAL_MS);

	return () => {
		stopped = true;
		clearInterval(timer);
		if (listenerId != null && typeof GM_removeValueChangeListener === 'function') {
			try {
				GM_removeValueChangeListener(listenerId as number);
			} catch {
				/* ignore */
			}
		}
	};
}

/** 生成任务 id */
function uid(): string {
	return `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 通过 GM 存储桥向 DeepSeek 页发送任务并等待结果
 * @throws 超时或 DeepSeek 页返回错误时抛出
 */
async function sendTaskAndWait(task: DeepSeekTask, timeoutMs: number): Promise<string[]> {
	// 清理可能残留的旧结果，防止拿到上一次的同签名数据
	await gmSet(RESULT_KEY, { id: `__stale_${task.id}` });

	const result = await new Promise<DeepSeekResult>((resolve, reject) => {
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			unwatch();
			reject(
				new Error(
					`DeepSeek 网页答题超时（${Math.round(timeoutMs / 1000)} 秒）。` +
						'请确认已安装 deepseek-bridge 伴生脚本，并且 https://chat.deepseek.com/ 页面已打开且已登录。'
				)
			);
		}, timeoutMs);
		const unwatch = watchKey(RESULT_KEY, (value: DeepSeekResult) => {
			if (settled || !value || value.id !== task.id) return;
			settled = true;
			clearTimeout(timer);
			unwatch();
			resolve(value);
		});
	});

	if (!result.ok) {
		throw new Error(result.error || 'DeepSeek 网页答题失败');
	}
	return result.answers ?? [];
}

/** 把题型映射为中文说明，写入提示词 */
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

/** 构造发给 DeepSeek 的提示词：要求只输出 JSON，便于可靠解析 */
function buildPrompt(task: DeepSeekTask): string {
	const lines: string[] = [
		`你是在线答题助手。下面是一道${typeLabel(task.type)}，请直接给出答案。`,
		'只返回 JSON，不要输出任何其他文字或解释，格式：{"answers": ["答案1", "答案2"]}',
		'- 单选题：answers 只有一个元素，内容为正确选项的完整原文；',
		'- 多选题：answers 为所有正确选项的完整原文，按选项顺序排列；',
		'- 判断题：answers 为 ["正确"] 或 ["错误"]；',
		'- 填空题：answers 按空的顺序给出每个空的答案；',
		'- 无法确定答案时：answers 为 [""]。'
	];
	if (task.title) {
		lines.push('', `题目：${task.title}`);
	}
	if (task.options) {
		lines.push('', '选项：', task.options);
	}
	return lines.join('\n');
}

/**
 * DeepSeek AI 网页答题器的搜索实现（替代 defaultAnswerWrapperHandler 的 HTTP 请求路径）
 * @param wrappers 题库配置（只会处理 DeepSeek 答题器，其余忽略）
 * @param env 题目上下文（title / options / type / images，与 defaultAnswerWrapperHandler 一致）
 */
export async function deepSeekAnswererHandler(
	wrappers: AnswererWrapper[],
	env: {
		title?: string;
		options?: string;
		type?: string;
		images?: string[];
	}
): Promise<SearchInformation[]> {
	const deepseekWrappers = wrappers.filter(isDeepSeekAnswererWrapper);
	if (deepseekWrappers.length === 0) {
		return [];
	}

	const task: DeepSeekTask = {
		id: uid(),
		kind: 'question',
		type: env.type,
		title: env.title,
		options: env.options,
		images: (env.images ?? []).filter(Boolean)
	};

	let answers: string[] = [];
	let error: string | undefined;
	try {
		await gmSet(TASK_KEY, task);
		answers = await sendTaskAndWait(task, ANSWER_TIMEOUT_MS);
	} catch (err) {
		error = (err as Error)?.message || 'DeepSeek 网页答题失败';
	}

	return deepseekWrappers.map((wrapper) => ({
		url: wrapper.url,
		name: wrapper.name || DEEPSEEK_ANSWERER_NAME,
		homepage: wrapper.homepage,
		results: answers.length
			? [{ question: env.title ?? '', answer: answers.join('#') }]
			: [],
		response: answers,
		data: task,
		error
	}));
}

/**
 * 连通性探测：向 DeepSeek 页发送 ping 并等待回 pong
 * @returns 是否连通（以及耗时）
 */
export async function probeDeepSeekBridge(): Promise<{ ok: boolean; latency?: number; error?: string }> {
	const task: DeepSeekTask = { id: uid(), kind: 'ping' };
	const start = Date.now();
	try {
		await gmSet(TASK_KEY, task);
		await sendTaskAndWait(task, PING_TIMEOUT_MS);
		return { ok: true, latency: Date.now() - start };
	} catch (err) {
		return { ok: false, error: (err as Error)?.message || 'DeepSeek 桥接不可用' };
	}
}
