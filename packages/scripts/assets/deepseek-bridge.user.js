// ==UserScript==
// @name         OCS DeepSeek 桥接（答题应答端）
// @namespace    ocs-deepseek-bridge
// @version      1.1.0
// @description  OCS 网课助手配套脚本：监听 OCS 发来的答题任务，在 DeepSeek 网页版自动发送提问并回传答案。配合 OCS「通用-自动答题-DeepSeek AI 网页答题」开关使用。
// @author       OCS
// @match        https://chat.deepseek.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_addValueChangeListener
// @grant        GM_removeValueChangeListener
// @noframes     true
// @run-at       document-idle
// @license      MIT
// ==/UserScript==

/*
 * 桥接协议（与 packages/scripts/src/utils/deepseek-answerer.ts 保持一致）：
 * - 单题协议（兼容）：OCS 侧写入 GM 存储 OCS_DS_TASK_V1：
 *   { id, kind: 'ping'|'question', type, title, options, images }
 * - 批量协议：{ id, kind: 'question', questions: [{ id, type, title, options }], images }
 *   （旧版任务仍是顶层 title/options 字段，本脚本按 questions 字段是否存在自动区分）
 * - 本脚本读取任务，在 DeepSeek 页自动发送提问（含图片上传），等待回复并解析 JSON
 * - 单题结果：本脚本写入 GM 存储 OCS_DS_RESULT_V1：{ id, ok, answers?, error? }
 * - 批量结果：{ id, ok, results: [{ id, ok, answers?, error? }] }（缺失的题目 id 会返回错误条目）
 *
 * 提示词约定：
 * - 单题：模型只返回 {"answers": ["答案1", ...]}
 * - 批量：模型只返回 {"results": [{"id": <题目id>, "answers": ["答案1", ...]}]}
 */

(function () {
	'use strict';

	const TASK_KEY = 'OCS_DS_TASK_V1';
	const RESULT_KEY = 'OCS_DS_RESULT_V1';
	const POLL_INTERVAL_MS = 1000;
	/** 等待回复总超时 */
	const REPLY_TIMEOUT_MS = 220 * 1000;
	/** 回复稳定判定：内容持续 2.5 秒不变视为完成 */
	const REPLY_STABLE_MS = 2500;
	/** 最短等待（思考阶段可能长时间无正文） */
	const MIN_REPLY_WAIT_MS = 15 * 1000;
	/** 发送按钮可用等待上限 */
	const SEND_ENABLE_TIMEOUT_MS = 30 * 1000;
	/** 图片上传后等待 */
	const UPLOAD_WAIT_MS = 2500;

	const PAGE_WINDOW = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

	// ======================= GM 存储桥 =======================

	function normalizeStoredValue(value) {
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

	async function gmGet(key, fallback = null) {
		try {
			const value = await GM_getValue(key, fallback);
			return value === undefined ? fallback : normalizeStoredValue(value);
		} catch {
			return fallback;
		}
	}

	async function gmSet(key, value) {
		try {
			await GM_setValue(key, value);
		} catch (err) {
			console.error('[OCS-DS] GM_setValue 失败:', err);
		}
	}

	function watchKey(key, callback) {
		let stopped = false;
		let lastSignature = '__OCS_DS_INIT__';
		let listenerId = null;

		function deliver(value) {
			if (stopped) return;
			let signature;
			try {
				signature = JSON.stringify(value);
			} catch {
				signature = String(value);
			}
			if (signature === lastSignature) return;
			lastSignature = signature;
			Promise.resolve()
				.then(() => callback(value))
				.catch((err) => console.error('[OCS-DS] watch 回调异常:', err));
		}

		try {
			if (typeof GM_addValueChangeListener === 'function') {
				listenerId = GM_addValueChangeListener(key, (_n, _o, newValue, remote) => {
					if (remote) deliver(normalizeStoredValue(newValue));
				});
			}
		} catch (err) {
			console.warn('[OCS-DS] GM_addValueChangeListener 不可用，退化为轮询:', err);
		}

		const timer = setInterval(async () => {
			deliver(await gmGet(key));
		}, POLL_INTERVAL_MS);

		return () => {
			stopped = true;
			clearInterval(timer);
			if (listenerId != null && typeof GM_removeValueChangeListener === 'function') {
				try {
					GM_removeValueChangeListener(listenerId);
				} catch {
					/* ignore */
				}
			}
		};
	}

	// ======================= 通用工具 =======================

	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

	async function waitFor(fn, timeoutMs, intervalMs = 300) {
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

	function normalizeText(text) {
		return String(text || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
	}

	/** React/Vue 受控输入框必须走原型 setter */
	function setNativeValue(el, value) {
		const proto =
			el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
		const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
		if (descriptor && descriptor.set) descriptor.set.call(el, value);
		else el.value = value;
	}

	function dispatchInput(el) {
		try {
			el.dispatchEvent(
				new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'a' })
			);
		} catch {
			el.dispatchEvent(new Event('input', { bubbles: true }));
		}
	}

	// ======================= DeepSeek 页面操作 =======================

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

	function findEditor() {
		const editors = Array.from(document.querySelectorAll(SELECTORS.editor));
		return (
			editors.find((el) => el.offsetParent !== null || el.getClientRects().length > 0) || editors[0] || null
		);
	}

	function findSendButton() {
		const buttons = Array.from(document.querySelectorAll(SELECTORS.sendButton));
		return (
			buttons.find((el) => !el.disabled && (el.offsetParent !== null || el.getClientRects().length > 0)) ||
			null
		);
	}

	/** 把文本填入输入框（textarea 或 contenteditable） */
	async function fillEditor(text) {
		const editor = await waitFor(findEditor, 15000);
		if (!editor) throw new Error('未找到 DeepSeek 输入框');
		editor.focus();

		if (editor.isContentEditable) {
			// contenteditable：execCommand 插入，保证触发框架监听
			const sel = window.getSelection();
			if (sel) {
				sel.removeAllRanges();
				const range = document.createRange();
				range.selectNodeContents(editor);
				sel.addRange(range);
			}
			document.execCommand('insertText', false, text);
			dispatchInput(editor);
		} else {
			setNativeValue(editor, text);
			dispatchInput(editor);
		}
		return editor;
	}

	/** 尽力上传题目图片（dataURL 转 File 后向输入框派发 paste 事件） */
	async function uploadImages(images) {
		if (!images || images.length === 0) return;
		for (const src of images.slice(0, 3)) {
			try {
				const blob = await dataUrlToBlob(src);
				if (!blob) continue;
				const file = new File([blob], `question-${Date.now()}.png`, { type: blob.type || 'image/png' });
				const editor = findEditor();
				if (!editor) continue;
				const dt = new DataTransfer();
				dt.items.add(file);
				const eventName = editor.isContentEditable ? 'paste' : 'change';
				if (editor.isContentEditable) {
					const event = new ClipboardEvent(eventName, { bubbles: true, cancelable: true, clipboardData: dt });
					editor.dispatchEvent(event);
				} else {
					// textarea 场景走 file input（如有）
					const fileInput = document.querySelector(SELECTORS.fileInput);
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

	async function dataUrlToBlob(src) {
		try {
			if (src.startsWith('data:')) {
				const res = await fetch(src);
				return await res.blob();
			}
			// 普通 URL：GM_xmlhttpRequest 拉取，避免 CORS
			return await new Promise((resolve, reject) => {
				if (typeof GM_xmlhttpRequest !== 'function') {
					reject(new Error('GM_xmlhttpRequest 不可用'));
					return;
				}
				GM_xmlhttpRequest({
					method: 'GET',
					url: src,
					responseType: 'blob',
					onload: (res) => resolve(res.response),
					onerror: () => reject(new Error('图片下载失败'))
				});
			});
		} catch {
			return null;
		}
	}

	async function clickSend() {
		// 等待发送按钮可用（上传图片期间会被禁用）
		const button = await waitFor(
			() => {
				const btn = findSendButton();
				return btn && !btn.disabled ? btn : null;
			},
			SEND_ENABLE_TIMEOUT_MS
		);
		if (button) {
			button.click();
			return true;
		}
		// 兜底：在编辑器里模拟回车
		const editor = findEditor();
		if (editor) {
			const event = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true });
			editor.dispatchEvent(event);
			return true;
		}
		return false;
	}

	/** 收集最后一轮助手回复文本 */
	function getLastAssistantText() {
		const messages = Array.from(document.querySelectorAll(SELECTORS.assistantMessage));
		for (let i = messages.length - 1; i >= 0; i -= 1) {
			const el = messages[i];
			if (el && (el.offsetParent !== null || el.getClientRects().length > 0) && normalizeText(el.innerText)) {
				return el.innerText;
			}
		}
		return '';
	}

	async function waitReply() {
		const start = Date.now();
		let lastText = '';
		let lastChangeAt = Date.now();
		let lastLength = -1;

		while (Date.now() - start < REPLY_TIMEOUT_MS) {
			await sleep(800);
			const text = getLastAssistantText();
			const length = normalizeText(text).length;
			if (text && length !== lastLength) {
				lastLength = length;
				lastChangeAt = Date.now();
			}
			if (text && text !== lastText) {
				lastText = text;
			}
			const waitedEnough = Date.now() - start >= MIN_REPLY_WAIT_MS;
			const stable = Date.now() - lastChangeAt >= REPLY_STABLE_MS;
			// 正在生成时会出现停止按钮，消失即代表生成结束
			const generating = Boolean(document.querySelector(SELECTORS.stopButton));
			if (waitedEnough && stable && !generating && normalizeText(lastText)) {
				return lastText;
			}
		}
		return lastText;
	}

	/** 从回复中解析 {"answers": [...]}（单题协议） */
	function parseAnswers(reply) {
		if (!reply) return null;
		// 去掉可能的 ```json 包裹
		const text = reply.replace(/```(?:json)?/g, '');
		const match = text.match(/\{[\s\S]*\}/);
		if (!match) return null;
		try {
			const data = JSON.parse(match[0]);
			if (Array.isArray(data.answers)) {
				const answers = data.answers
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

	/**
	 * 从回复中解析批量结果 {"results": [{id, answers}]}
	 * @returns 与 task.questions 一一对应的条目数组；缺失的题目 id 返回错误条目
	 */
	function parseBatchResults(reply, task) {
		const questions = Array.isArray(task.questions) ? task.questions : [];
		if (!reply) return questions.map((q) => ({ id: q.id, ok: false, error: 'DeepSeek 无回复' }));
		const text = reply.replace(/```(?:json)?/g, '');
		const match = text.match(/\{[\s\S]*\}/);
		if (!match) {
			return questions.map((q) => ({ id: q.id, ok: false, error: 'DeepSeek 回复无法解析为 JSON 答案' }));
		}
		let byId = new Map();
		try {
			const data = JSON.parse(match[0]);
			if (Array.isArray(data.results)) {
				for (const item of data.results) {
					if (item && item.id != null) byId.set(String(item.id), item);
				}
			} else if (typeof data.answer === 'string' && questions.length === 1) {
				// 模型偶尔按单题格式回复：仅有单题时兜底接受
				byId.set(String(questions[0].id), { id: questions[0].id, answers: [data.answer] });
			}
		} catch {
			return questions.map((q) => ({ id: q.id, ok: false, error: 'DeepSeek 回复无法解析为 JSON 答案' }));
		}
		return questions.map((q) => {
			const item = byId.get(String(q.id));
			if (!item) {
				return { id: q.id, ok: false, error: 'DeepSeek 回复中缺少本题结果' };
			}
			const answers = Array.isArray(item.answers)
				? item.answers.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).filter((a) => a && a.trim())
				: [];
			if (answers.length === 0) {
				return { id: q.id, ok: false, error: 'DeepSeek 未给出本题答案' };
			}
			return { id: q.id, ok: true, answers };
		});
	}

	// ======================= 任务处理 =======================

	let processing = false;

	async function handleTask(task) {
		if (!task || typeof task.id !== 'string') return;
		if (processing) return; // 单任务串行，忽略并发
		processing = true;

		try {
			if (task.kind === 'ping') {
				await gmSet(RESULT_KEY, { id: task.id, ok: true, answers: ['pong'] });
				return;
			}

			if (task.kind !== 'question') return;

			// 批量协议：questions 数组存在时按整组题目处理
			if (Array.isArray(task.questions) && task.questions.length > 0) {
				/** 发送失败重试一次（页面加载慢等瞬时问题） */
				for (let attempt = 0; attempt < 2; attempt += 1) {
					try {
						const prompt = buildBatchPrompt(task);
						await fillEditor(prompt);
						await uploadImages(task.images);
						const sent = await clickSend();
						if (!sent) throw new Error('未能点击发送按钮');

						const reply = await waitReply();
						const results = parseBatchResults(reply, task);
						if (results.some((r) => r.ok)) {
							await gmSet(RESULT_KEY, { id: task.id, ok: true, results });
							return;
						}
						// 全部解析失败：若还有重试机会则重发，否则报错回传
						if (attempt === 1) {
							await gmSet(RESULT_KEY, {
								id: task.id,
								ok: false,
								results,
								error: 'DeepSeek 回复无法解析为 JSON 答案'
							});
						}
					} catch (err) {
						if (attempt === 1) {
							await gmSet(RESULT_KEY, {
								id: task.id,
								ok: false,
								results: task.questions.map((q) => ({ id: q.id, ok: false, error: (err && err.message) || '发送失败' })),
								error: (err && err.message) || '发送失败'
							});
						}
						await sleep(1500);
					}
				}
				return;
			}

			/** 发送失败重试一次（页面加载慢等瞬时问题） */
			for (let attempt = 0; attempt < 2; attempt += 1) {
				try {
					const prompt = buildPrompt(task);
					await fillEditor(prompt);
					await uploadImages(task.images);
					const sent = await clickSend();
					if (!sent) throw new Error('未能点击发送按钮');

					const reply = await waitReply();
					const answers = parseAnswers(reply);
					if (answers) {
						await gmSet(RESULT_KEY, { id: task.id, ok: true, answers });
						return;
					}
					// 回复无法解析：若还有重试机会则重发，否则报错回传
					if (attempt === 1) {
						await gmSet(RESULT_KEY, {
							id: task.id,
							ok: false,
							error: 'DeepSeek 回复无法解析为 JSON 答案'
						});
					}
				} catch (err) {
					if (attempt === 1) {
						await gmSet(RESULT_KEY, { id: task.id, ok: false, error: (err && err.message) || '发送失败' });
					}
					await sleep(1500);
				}
			}
		} finally {
			processing = false;
		}
	}

	/** 构造提示词（与 OCS 侧 buildPrompt 保持一致） */
	function buildPrompt(task) {
		const labels = {
			single: '单选题',
			multiple: '多选题',
			judgement: '判断题',
			completion: '填空题（可能有多个空）'
		};
		const typeLabel = labels[task.type] || '题目';
		const lines = [
			`你是在线答题助手。下面是一道${typeLabel}，请直接给出答案。`,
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

	/** 构造批量题目的提示词（与 OCS 侧保持一致）：要求模型只返回 JSON 结果数组 */
	function buildBatchPrompt(task) {
		const labels = {
			single: '单选题',
			multiple: '多选题',
			judgement: '判断题',
			completion: '填空题（可能有多个空）'
		};
		const questions = Array.isArray(task.questions) ? task.questions : [];
		const lines = [
			`你是在线答题助手。下面是 ${questions.length} 道题目，请逐题直接给出答案。`,
			'只返回 JSON，不要输出任何其他文字或解释，格式：{"results": [{"id": <题目id>, "answers": ["答案1", "答案2"]}]}',
			'- results 必须包含每一道题，id 原样回传题目给出的 id；',
			'- 单选题：answers 只有一个元素，内容为正确选项的完整原文；',
			'- 多选题：answers 为所有正确选项的完整原文，按选项顺序排列；',
			'- 判断题：answers 为 ["正确"] 或 ["错误"]；',
			'- 填空题：answers 按空的顺序给出每个空的答案；',
			'- 无法确定答案时：answers 为 [""]。'
		];
		if (task.images && task.images.length) {
			lines.push('（题目附带的图片已一并发送，请结合图片作答）');
		}
		for (const q of questions) {
			const typeLabel = labels[q.type] || '题目';
			lines.push('', `【id: ${q.id}】（${typeLabel}）`);
			if (q.title) lines.push(`题目：${q.title}`);
			if (q.options) lines.push('选项：', q.options);
		}
		return lines.join('\n');
	}

	async function main() {
		console.log('[OCS-DS] DeepSeek 桥接脚本已启动');
		// 启动时清掉可能残留的旧任务，避免重启后误答旧题
		await gmSet(TASK_KEY, null);

		watchKey(TASK_KEY, (task) => {
			handleTask(task);
		});
	}

	main();
})();
