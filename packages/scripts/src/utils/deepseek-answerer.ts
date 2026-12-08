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
/** GM 监听失效时的轮询兜底起始间隔 */
const POLL_INTERVAL_MS = 1000;
/** 轮询兜底间隔上限（退避：1s→2s→4s，封顶 5s） */
const POLL_INTERVAL_MAX_MS = 5000;

/** 发往 DeepSeek 页的批量题目（新协议） */
export interface DeepSeekQuestion {
	id: string;
	/** 题型：single | multiple | judgement | completion | unknown */
	type?: string;
	/** 题干 */
	title?: string;
	/** 选项文本（换行分隔） */
	options?: string;
}

/** 发往 DeepSeek 页的任务 */
export interface DeepSeekTask {
	id: string;
	/** ping = 连通性探测；question = 答题请求 */
	kind: 'ping' | 'question';
	/** 题型：single | multiple | judgement | completion | unknown（单题协议） */
	type?: string;
	/** 题干（含 [图片N] 占位符时，images 中同序号的图片会被上传到对话）（单题协议） */
	title?: string;
	/** 选项文本（换行分隔）（单题协议） */
	options?: string;
	/** 批量协议：整组题目（存在时优先于顶层 title/options，旧版伴生脚本不识别则降级兼容） */
	questions?: DeepSeekQuestion[];
		/** 题目图片（dataURL 或 URL），顺序对应题干中的 [图片N] 占位符；超限 dataURL 发送前可能被压缩为小尺寸 JPEG（bridge 端对两种来源均兼容） */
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

/** 批量协议中单道题的结果 */
export interface DeepSeekQuestionResult {
	id: string;
	ok: boolean;
	answers?: string[];
	error?: string;
}

/** DeepSeek 页返回的批量结果 */
export interface DeepSeekBatchResult {
	id: string;
	ok: boolean;
	results?: DeepSeekQuestionResult[];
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
			.catch((err) => console.error('[OCS][DeepSeek] watch 回调异常:', err));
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
		console.warn('[OCS][DeepSeek] GM_addValueChangeListener 注册失败，退化为轮询:', err);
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

/** 生成任务 id */
function uid(): string {
	return `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 通过 GM 存储桥向 DeepSeek 页发送任务并等待结果
 * @returns DeepSeek 页返回的原始结果对象
 * @throws 超时或 DeepSeek 页返回错误时抛出（ok 为 false 也会抛出，error 在 message 中）
 */
async function sendTaskAndWait(task: DeepSeekTask, timeoutMs: number): Promise<DeepSeekResult> {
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
						'请确认 https://chat.deepseek.com/ 页面已打开且已登录。'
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
	return result;
}

/**
 * 通过 GM 存储桥向 DeepSeek 页发送批量任务并按题目拆分结果
 * @throws 整组任务超时或失败时抛出
 */
async function sendBatchTaskAndWait(
	task: DeepSeekTask & { questions: DeepSeekQuestion[] },
	timeoutMs: number
): Promise<DeepSeekQuestionResult[]> {
	const result = await sendTaskAndWait(task, timeoutMs);
	// 新版伴生脚本返回 results 数组；缺失的题目 id 由伴生脚本补错误条目，
	// 此处再兜底一次（旧版伴生脚本可能按单题协议返回顶层 answers，仅有单题时兼容接受）
	const results = Array.isArray((result as DeepSeekBatchResult).results)
		? (result as DeepSeekBatchResult).results!
		: task.questions.length === 1 && result.answers?.length
			? [{ id: task.questions[0].id, ok: true, answers: result.answers }]
			: [];
	const byId = new Map(results.map((r) => [String(r.id), r]));
	return task.questions.map((q) => {
		const item = byId.get(String(q.id));
		if (!item) {
			return { id: q.id, ok: false, error: 'DeepSeek 回复中缺少本题结果' };
		}
		const answers = (item.answers ?? []).filter((a) => a && a.trim());
		if (answers.length === 0) {
			return { id: q.id, ok: false, error: 'DeepSeek 未给出本题答案' };
		}
		return { id: q.id, ok: true, answers };
	});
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

/** 构造批量题目的提示词：要求只输出 JSON 结果数组 */
function buildBatchPrompt(questions: DeepSeekQuestion[]): string {
	const lines: string[] = [
		`你是在线答题助手。下面是 ${questions.length} 道题目，请逐题直接给出答案。`,
		'只返回 JSON，不要输出任何其他文字或解释，格式：{"results": [{"id": <题目id>, "answers": ["答案1", "答案2"]}]}',
		'- results 必须包含每一道题，id 原样回传题目给出的 id；',
		'- 单选题：answers 只有一个元素，内容为正确选项的完整原文；',
		'- 多选题：answers 为所有正确选项的完整原文，按选项顺序排列；',
		'- 判断题：answers 为 ["正确"] 或 ["错误"]；',
		'- 填空题：answers 按空的顺序给出每个空的答案；',
		'- 无法确定答案时：answers 为 [""]。'
	];
	for (const q of questions) {
		lines.push('', `【id: ${q.id}】（${typeLabel(q.type)}）`);
		if (q.title) {
			lines.push(`题目：${q.title}`);
		}
		if (q.options) {
			lines.push('选项：', q.options);
		}
	}
	return lines.join('\n');
}

// ======================= 请求合并窗口（Promise pending 池） =======================

/** 请求合并窗口时长：窗口内到达的题目合并成一个 DeepSeek 任务（有在途批次时才等待，无在途立即发送） */
const COALESCE_WINDOW_MS = 800;
/** 每组最大题目数（参考 ScriptCat 9018 脚本的 5 题一组思路） */
const BATCH_MAX_QUESTIONS = 5;
/** 允许同时在途的最大批次数：前一慢批次不再阻塞后续题目的发送 */
const MAX_IN_FLIGHT_BATCHES = 2;

// ======================= 整卷批量模式 =======================

/**
 * 整卷批量模式（设置开关 deepseekBatchMode 控制，经 setDeepSeekBatchMode 注入）：
 * 单批题量与合并窗口大幅放大，配合 worker 搜题线程数提升（common.getWorkOptions 注入），
 * 让整卷题目在一次 AI 对话往返中作答，替代逐批多轮往返。
 */
let batchModeEnabled = false;
export function setDeepSeekBatchMode(enabled: boolean): void {
	batchModeEnabled = enabled;
}
/** 批量模式单批题目上限 */
const BATCH_MODE_MAX_QUESTIONS = 50;
/** 批量模式合并窗口（等齐并发入池的整卷题目） */
const BATCH_MODE_COALESCE_WINDOW_MS = 3000;

/** 当前生效的单批题目上限 */
function batchMaxQuestions(): number {
	return batchModeEnabled ? BATCH_MODE_MAX_QUESTIONS : BATCH_MAX_QUESTIONS;
}

/** 当前生效的合并窗口时长 */
function coalesceWindowMs(): number {
	return batchModeEnabled ? BATCH_MODE_COALESCE_WINDOW_MS : COALESCE_WINDOW_MS;
}

interface PendingDeepSeekRequest {
	wrappers: AnswererWrapper[];
	env: { title?: string; options?: string; type?: string; images?: string[] };
	/** 批量协议中的题目 id */
	questionId: string;
	resolve: (infos: SearchInformation[]) => void;
}

/** 等待合并的请求池 */
let pendingRequests: PendingDeepSeekRequest[] = [];
/** 合并窗口定时器（非 null 表示窗口开启中） */
let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
/** 当前在途批次数量（已发出、尚未收到回复） */
let inFlightBatches = 0;

/** 把单题环境转换成批量协议中的题目 */
function toBatchQuestion(id: string, env: PendingDeepSeekRequest['env']): DeepSeekQuestion {
	return { id, type: env.type, title: env.title, options: env.options };
}

// ======================= 图片传输瘦身 =======================

/** 单张 dataURL 允许直写 GM 存储的长度上限（约 256KB 字符，base64 后体积还会再放大） */
const IMAGE_DATAURL_LIMIT = 256 * 1024;
/** 重采样的最长边（像素）：答题场景无需原图分辨率 */
const IMAGE_MAX_DIMENSION = 1024;
/** JPEG 压缩质量 */
const IMAGE_JPEG_QUALITY = 0.7;

/**
 * 把超大 dataURL 图片经 canvas 等比重采样后转成小尺寸 JPEG dataURL
 * （dataURL 无法凭空转为可公网访问的 URL，压缩是唯一的降体积手段；
 * 产物仍是 dataURL，bridge 端 toBlob 对两种来源本就兼容）
 */
function compressImageDataUrl(src: string): Promise<string> {
	return new Promise<string>((resolve, reject) => {
		const img = new Image();
		img.onload = () => {
			try {
				const scale = Math.min(1, IMAGE_MAX_DIMENSION / Math.max(img.width, img.height));
				const canvas = document.createElement('canvas');
				canvas.width = Math.max(1, Math.round(img.width * scale));
				canvas.height = Math.max(1, Math.round(img.height * scale));
				const ctx = canvas.getContext('2d');
				if (!ctx) {
					reject(new Error('canvas 2d 上下文不可用'));
					return;
				}
				ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
				const compressed = canvas.toDataURL('image/jpeg', IMAGE_JPEG_QUALITY);
				// 压缩产物反而更大（如 PNG 截图本身已是小 JPEG）时放弃，交由调用方原样传输
				if (!compressed || compressed.length >= src.length) {
					reject(new Error('压缩后体积未减小'));
					return;
				}
				resolve(compressed);
			} catch (err) {
				reject(err);
			}
		};
		img.onerror = () => reject(new Error('图片加载失败'));
		img.src = src;
	});
}

/**
 * 发送前瘦身图片：已是 URL 的图片原样保留；超限 dataURL 尝试压缩，失败则原样传输
 * （保证 bridge 端兼容：images 数组内始终是 dataURL 或 URL，协议键格式不变）
 */
async function slimTaskImages(images: string[]): Promise<string[]> {
	const out: string[] = [];
	for (const src of images) {
		if (typeof src === 'string' && src.startsWith('data:') && src.length > IMAGE_DATAURL_LIMIT) {
			try {
				out.push(await compressImageDataUrl(src));
				continue;
			} catch (err) {
				console.warn('[OCS][DeepSeek] 图片压缩失败，原样传输:', err);
			}
		}
		out.push(src);
	}
	return out;
}

/**
 * 批量答题接口：一次任务发送整组题目，解析后按题目分发结果
 * @param tasks 题目列表（id 需唯一）
 * @param images 题目图片（dataURL 或 URL）
 */
export async function deepSeekAnswererHandlerBatch(
	tasks: DeepSeekQuestion[],
	images?: string[]
): Promise<DeepSeekQuestionResult[]> {
	if (tasks.length === 0) return [];
	// 图片先瘦身再入 GM 主存储，避免数 MB 的 dataURL 直写拖慢序列化与同步
	const slimmedImages = await slimTaskImages((images ?? []).filter(Boolean));
	const task: DeepSeekTask & { questions: DeepSeekQuestion[] } = {
		id: uid(),
		kind: 'question',
		questions: tasks,
		images: slimmedImages
	};
	try {
		await gmSet(TASK_KEY, task);
		return await sendBatchTaskAndWait(task, ANSWER_TIMEOUT_MS);
	} catch (err) {
		const error = (err as Error)?.message || 'DeepSeek 网页答题失败';
		return tasks.map((q) => ({ id: q.id, ok: false, error }));
	}
}

/** 合并窗口到期：取出一组题目，发送批量任务并把结果分发回各请求 */
async function flushPendingRequests(): Promise<void> {
	coalesceTimer = null;
	if (pendingRequests.length === 0) return;
	const batch = pendingRequests.splice(0, batchMaxQuestions());
	inFlightBatches += 1;

	try {
		// 组内题目 id 去重（同 id 极端情况下只会保留第一个，结果仍会分发给所有请求）
		const questions = batch.map((req) => toBatchQuestion(req.questionId, req.env));
		const images = batch.flatMap((req) => req.env.images ?? []);

		const perQuestionResults = await deepSeekAnswererHandlerBatch(questions, images);
		const byId = new Map(perQuestionResults.map((r) => [String(r.id), r]));

		for (const req of batch) {
			const result = byId.get(String(req.questionId));
			const ok = result?.ok === true;
			const answers = result?.answers ?? [];
			const error = ok ? undefined : result?.error || 'DeepSeek 网页答题失败';
			req.resolve(
				req.wrappers.map((wrapper) => ({
					url: wrapper.url,
					name: wrapper.name || DEEPSEEK_ANSWERER_NAME,
					homepage: wrapper.homepage,
					results: ok && answers.length ? [{ question: req.env.title ?? '', answer: answers.join('#') }] : [],
					response: answers,
					data: { questionId: req.questionId, answers },
					error
				}))
			);
		}
	} finally {
		inFlightBatches -= 1;
		// 批次完成后池中仍有剩余题目：有并发余量则接续发送
		if (pendingRequests.length > 0 && inFlightBatches < MAX_IN_FLIGHT_BATCHES) {
			if (coalesceTimer !== null) {
				clearTimeout(coalesceTimer);
				coalesceTimer = null;
			}
			if (batchModeEnabled && pendingRequests.length < batchMaxQuestions()) {
				// 批量模式且剩余题目未满一批：短暂开窗等待下一波搜题线程入池
				// （上一批 resolve 后，等待中的 worker 线程会在数百毫秒内取出新题并 enqueue）
				coalesceTimer = setTimeout(() => void flushPendingRequests(), 1000);
			} else {
				void flushPendingRequests();
			}
		} else if (pendingRequests.length > 0 && coalesceTimer === null) {
			// 并发已满：仍需开启窗口，等待某批次完成后的 finally 接续（enqueue 也会视情况开窗）
			coalesceTimer = setTimeout(() => void flushPendingRequests(), coalesceWindowMs());
		}
	}
}

/** 把请求放入合并池；批量模式先开窗聚拢整卷题目，普通模式无在途批次立即发送 */
function enqueueDeepSeekRequest(req: PendingDeepSeekRequest): void {
	pendingRequests.push(req);
	// 无在途批次且池中已有任务：立即 flush，不等满窗口
	if (inFlightBatches === 0 && coalesceTimer !== null) {
		clearTimeout(coalesceTimer);
		coalesceTimer = null;
	}
	if (inFlightBatches < MAX_IN_FLIGHT_BATCHES && coalesceTimer === null) {
		if (batchModeEnabled) {
			// 批量模式：首个请求不能立即发送（否则第一题必然单独成批），
			// 先开窗等待并发搜题线程把整卷题目送入池中
			coalesceTimer = setTimeout(() => void flushPendingRequests(), coalesceWindowMs());
			return;
		}
		void flushPendingRequests();
		return;
	}
	// 有在途批次：等待合并窗口聚拢更多题目，减少对话往返次数
	if (coalesceTimer === null) {
		coalesceTimer = setTimeout(() => void flushPendingRequests(), coalesceWindowMs());
	}
	// 池满一组且有并发余量：立即 flush（清掉窗口定时器，由 flush 负责后续接续）
	if (
		pendingRequests.length >= batchMaxQuestions() &&
		coalesceTimer !== null &&
		inFlightBatches < MAX_IN_FLIGHT_BATCHES
	) {
		clearTimeout(coalesceTimer);
		coalesceTimer = null;
		void flushPendingRequests();
	}
}

/**
 * DeepSeek AI 网页答题器的搜索实现（替代 defaultAnswerWrapperHandler 的 HTTP 请求路径）
 *
 * OCSWorker 是逐题回调，这里通过「请求合并窗口」实现批量：2 秒内到达的题目合并成
 * 一个 DeepSeek 任务（最多 5 题一组），回复后按题目 id 分发回各请求（Promise pending 池）。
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

	return await new Promise<SearchInformation[]>((resolve) => {
		enqueueDeepSeekRequest({
			wrappers: deepseekWrappers,
			env,
			questionId: uid(),
			resolve
		});
	});
}

/**
 * 连通性探测：向 DeepSeek 页发送 ping 并等待回 pong
 * @param timeoutMs 探测超时（默认 20s；启动前预检场景可传更短值）
 * @returns 是否连通（以及耗时）
 */
export async function probeDeepSeekBridge(
	timeoutMs: number = PING_TIMEOUT_MS
): Promise<{ ok: boolean; latency?: number; error?: string }> {
	const task: DeepSeekTask = { id: uid(), kind: 'ping' };
	const start = Date.now();
	try {
		await gmSet(TASK_KEY, task);
		await sendTaskAndWait(task, timeoutMs);
		return { ok: true, latency: Date.now() - start };
	} catch (err) {
		return { ok: false, error: (err as Error)?.message || 'DeepSeek 桥接不可用' };
	}
}
