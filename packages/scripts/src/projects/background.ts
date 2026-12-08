import debounce from 'lodash/debounce';
import { RemotePlaywright, request } from '@ocsjs/core';
import type { SearchInformation, SimplifyWorkResult } from '@ocsjs/core';
import { markdown } from '../utils/markdown';
import { parseJsonc } from '../utils/json';
import { fetchNotices, matchNotices, showNotices } from '../utils/notice';
import {
	$ui,
	$gm,
	$message,
	$modal,
	$store,
	Project,
	Script,
	StoreListenerType,
	h,
	$,
	MessageElement,
	$menu
} from 'easy-us';
import semver_gt from 'semver/functions/gt';
import semver_valid from 'semver/functions/valid';
import md5 from 'md5';
import { CommonProject } from './common';
import { CXProject, definedProjects } from '..';
import { RenderScript } from '../render';
import { SearchInfosElement } from '../elements/search.infos';
import { $render } from '../utils/render';
import { $modalq } from '../utils/modal-queue';

const state = {
	app: {
		listenerIds: {
			sync: 0 as StoreListenerType,
			connected: 0 as StoreListenerType,
			closeSync: 0 as StoreListenerType
		}
	}
};

/** 将配置键解析为可读名称（脚本名 - 配置项 label），解析失败返回原始键 */
function resolveConfigLabel(key: string): string {
	for (const project of definedProjects()) {
		for (const scriptKey in project.scripts) {
			if (Object.prototype.hasOwnProperty.call(project.scripts, scriptKey)) {
				const script = project.scripts[scriptKey];
				for (const ck in script.configs) {
					if (
						Object.prototype.hasOwnProperty.call(script.configs, ck) &&
						$.namespaceKey(script.namespace, ck) === key
					) {
						const label = script.configs[ck].label;
						return label ? `${script.name} - ${label}` : key;
					}
				}
			}
		}
	}
	return key;
}

/** 格式化配置值用于差异展示（布尔值翻译为 开/关，题库配置翻译为 数量+名称列表，截断超长内容） */
function formatConfigValue(value: any): string {
	if (value === undefined) {
		return '（未设置）';
	}
	if (value === true) {
		return '开';
	}
	if (value === false) {
		return '关';
	}
	// 题库配置（AnswererWrapper[]）适配显示：题库数量 + 题库名称列表
	if (Array.isArray(value)) {
		if (value.length === 0) {
			return '无题库';
		}
		if (value.every((item) => item && typeof item === 'object' && 'name' in item && 'url' in item)) {
			const names = value.map((item) => item.name).join('、');
			return `${value.length} 个题库（${names.length > 60 ? names.slice(0, 60) + '...' : names}）`;
		}
	}
	const text = typeof value === 'string' ? value : JSON.stringify(value);
	return text.length > 60 ? text.slice(0, 60) + '...' : text;
}

export type LogType = 'log' | 'info' | 'debug' | 'warn' | 'error';

type RequestList = {
	id: string;
	url: string;
	method: string;
	type: string;
	data: any;
	headers: any;
	response?: string;
	error?: string;
	time: number;
}[];

/**
 * 题库缓存类型
 */
type QuestionCache = { title: string; answer: string; from: string; homepage: string; ai?: boolean };

/** 题库缓存单条大小上限：超过则不入库（异常巨型条目无缓存价值，且会放大 GM 全量序列化耗时） */
const QUESTION_CACHE_ITEM_MAX_BYTES = 64 * 1024;
/** 题库缓存总大小上限：超过则从尾部（最旧）剔除直至达标 */
const QUESTION_CACHE_TOTAL_MAX_BYTES = 1024 * 1024;

/** UTF-8 字节长度（与「开发者调试」面板 Store 占用统计口径一致） */
const byteLengthOf = (text: string) => new TextEncoder().encode(text).length;

/**
 * 题库缓存的 tab 域存储键。
 *
 * 存储介质选型（见 .codebuddy/plans/easy-us-tab-store-optimization.md）：
 * - tab 域存储：刷新/同 tab 导航保留、跨 iframe 原生共享、扩展侧不可被页面枚举；
 *   tab 关闭/浏览器重启失效（会话级持久化）
 * - 不使用 GM 主存储：大对象会让每次 GM_setValue 全量序列化（写放大）
 * - 不使用 easy-us change-handle（1.1.3 已 token 化，但缓存为纯按需读，直接 notify:false 跳过通知）
 * - 非 GM 环境自动降级为内存 tab（MemoryStoreProvider）
 *
 * 【并发说明】写路径为 内存副本 → 合并 → setTab（2s 防抖）的读改写，多 frame 并发可能
 * 丢失个别缓存条目；缓存是机会性数据，丢失仅意味着下次重新搜题，可接受。
 */
const QUESTION_CACHE_TAB_KEY = 'background.data.question-caches';

/**
 * 题库缓存内存副本：进程内 Map 式缓存，首次访问读取 tab 域存储，写入 2s 防抖批量写回。
 * 每次搜题/入库都全量反序列化 tab 存储（此前 getTab 即 JSON.parse 整个数组）是高频热点，
 * 内存化后读路径零反序列化，写路径合并防抖。对外方法签名不变。
 *
 * 【并发说明】防抖期间跨 frame 为“最后写者胜出”，极端情况可能丢失个别缓存条目；
 * 缓存是机会性数据，丢失仅意味着下次重新搜题，可接受。
 */
let latestQuestionCaches: QuestionCache[] | undefined;
const persistQuestionCaches = debounce(() => {
	if (latestQuestionCaches) {
		$store.setTab(QUESTION_CACHE_TAB_KEY, latestQuestionCaches, { notify: false });
	}
}, 2000);

/** 获取题库缓存（带内存缓存，首次读取 tab 域存储） */
const getQuestionCaches = async (): Promise<QuestionCache[]> => {
	if (!latestQuestionCaches) {
		latestQuestionCaches = ((await $store.getTab(QUESTION_CACHE_TAB_KEY)) as QuestionCache[]) || [];
	}
	return latestQuestionCaches;
};

/** 请求记录 tab 域存储键（介质选型同题库缓存，见上方说明） */
const REQUEST_LIST_TAB_KEY = 'background.data.request-list';
/** 请求记录响应体/请求体的存储截断上限：完整内容仅 console 输出，避免大响应体放大 GM 序列化开销 */
const REQUEST_BODY_MAX_CHARS = 4 * 1024;

/**
 * 请求记录内存副本：首次访问读取 tab 域存储，写入 2s 防抖批量写回。
 * 此前每条请求都对整表 JSON.parse(JSON.stringify(...)) 深拷贝并直写 GM 主存储，
 * 且保存完整响应体，是全项目最大的写放大热点。
 */
let latestRequestList: RequestList | undefined;
const persistRequestList = debounce(() => {
	if (latestRequestList) {
		$store.setTab(REQUEST_LIST_TAB_KEY, latestRequestList, { notify: false });
	}
}, 2000);

/** 获取请求记录（带内存缓存，首次读取 tab 域存储） */
const getLatestRequestList = async (): Promise<RequestList> => {
	if (!latestRequestList) {
		latestRequestList = ((await $store.getTab(REQUEST_LIST_TAB_KEY)) as RequestList) || [];
	}
	return latestRequestList;
};

/** 截断超长文本用于存储（完整内容仅 console 输出） */
const truncateForStore = (value: any) => {
	if (value == null) {
		return value;
	}
	const text = typeof value === 'string' ? value : String(value);
	return text.length > REQUEST_BODY_MAX_CHARS ? text.slice(0, REQUEST_BODY_MAX_CHARS) : text;
};

/** 合并新条目到缓存数组（去重 + 200 条截断 + 1MB 总量尾剔除，原地修改） */
function mergeQuestionCaches(caches: QuestionCache[], items: QuestionCache[]) {
	// 去重：用 Set 键（title+answer）代替逐条 find，O(n²) → O(n)
	const existing = new Set(caches.map((c) => c.title + '\x00' + c.answer));
	for (const item of items) {
		const key = item.title + '\x00' + item.answer;
		if (!existing.has(key)) {
			existing.add(key);
			caches.unshift(item);
		}
	}

	// 限制数量
	caches.splice(200);

	// 限制总字节数：从尾部（最旧）剔除直至达标
	let totalBytes = 0;
	for (let i = 0; i < caches.length; i++) {
		totalBytes += byteLengthOf(caches[i].title) + byteLengthOf(caches[i].answer);
		if (totalBytes > QUESTION_CACHE_TOTAL_MAX_BYTES) {
			caches.splice(i);
			break;
		}
	}
}

/** 在缓存数组中查找匹配答案 */
function findInQuestionCaches(caches: QuestionCache[], title: string): SearchInformation[] {
	const results: SearchInformation[] = [];
	for (const cache of caches) {
		if (cache.title.trim() === title.trim()) {
			results.push({
				name: cache.from,
				homepage: cache.homepage,
				results: [{ answer: cache.answer, question: cache.title, extra_data: { ai: cache.ai, cache: true } }]
			});
		}
	}
	return results;
}

/**
 * 监听网页开发者工具打开事件（仅触发一次，多种方式组合检测）。
 * 浏览器没有标准的开发者工具开关事件，以下为业界常用方案的组合：
 * 1. 快捷键监听：F12 / Ctrl(⌘)+Shift+I / Ctrl(⌘)+Shift+J / Ctrl(⌘)+Shift+C
 * 2. 视口差值检测：dock（内嵌）模式打开时挤压页面视口，outer 与 inner 差值变大（兜底，覆盖菜单/右键“检查”打开的情况）
 * 3. console 对象嗅探：Chrome 等浏览器仅在控制台打开时才会为 console.log 的对象求值，
 *    利用 id getter 是否被调用来判断（可覆盖独立窗口模式，控制台面板需处于可见状态）
 */
function onDevtoolsOpen(callback: () => void) {
	let triggered = false;
	const trigger = () => {
		if (triggered) return;
		triggered = true;
		window.removeEventListener('keydown', onKeydown, true);
		window.removeEventListener('resize', detectViewport);
		clearInterval(timer);
		callback();
	};

	// 方式一：监听打开开发者工具的快捷键
	const onKeydown = (e: KeyboardEvent) => {
		if (e.key === 'F12' || ((e.ctrlKey || e.metaKey) && e.shiftKey && ['i', 'j', 'c'].includes(e.key.toLowerCase()))) {
			trigger();
		}
	};
	window.addEventListener('keydown', onKeydown, true);

	// 方式三探针：控制台打开时 console.log 会对对象求值，从而触发 id getter
	const probe = h('div');
	Object.defineProperty(probe, 'id', {
		get: () => {
			trigger();
			return 'devtools-probe';
		}
	});

	// 方式二：dock 模式视口差值检测（阈值 160px）。
	// 以 resize 事件驱动为主（打开工具导致布局变化必然触发 resize），仅保留 5s 低频定时器兜底
	// 覆盖个别环境 resize 事件不可靠的情况，避免原先 1s 常驻轮询的持续开销
	const detectViewport = () => {
		const widthDiff = window.outerWidth - window.innerWidth;
		const heightDiff = window.outerHeight - window.innerHeight;
		if (widthDiff > 160 || heightDiff > 160) {
			trigger();
		}
	};
	window.addEventListener('resize', detectViewport);
	const timer = setInterval(detectViewport, 5000);
}

/** 后台进程，处理与PC软件端的通讯，以及其他后台操作 */
export const BackgroundProject = Project.create({
	name: '其他',
	domains: [],
	scripts: {
		elementRegister: new Script({
			name: '🔗 元素注册',
			hideInPanel: true,
			matches: [['所有页面', /.*/]],
			onstart() {
				// 注册自定义元素
				$.loadCustomElements([SearchInfosElement]);
			}
		}),
		console: new Script({
			name: '📄 日志输出',
			matches: [['所有', /.*/]],
			namespace: 'render.console',
			configs: {
				logs: {
					defaultValue: [] as { type: LogType; content: string; time: number; stack: string }[]
				}
			},
			methods() {
				const getTypeDesc = (type: LogType) =>
					type === 'info'
						? '信息'
						: type === 'error'
						? '错误'
						: type === 'warn'
						? '警告'
						: type === 'debug'
						? '调试'
						: '日志';

				const createLog = (log: { type: LogType; content: string; time: number; stack: string }) => {
					const date = new Date(log.time);
					const item = h(
						'div',
						{
							title: '双击复制日志信息',
							className: 'item'
						},
						[
							h(
								'span',
								{ className: 'time' },
								`${date.getHours().toFixed(0).padStart(2, '0')}:${date.getMinutes().toFixed(0).padStart(2, '0')} `
							),
							h('span', { className: log.type }, `[${getTypeDesc(log.type)}]`),
							h('span', ':' + log.content)
						]
					);

					item.addEventListener('dblclick', () => {
						navigator.clipboard.writeText(
							Object.keys(log)
								.map((k) => `${k}: ${(log as any)[k]}`)
								.join('\n')
						);
					});

					return item;
				};

				return {
					renderLogs: () => {
						if (this.panel) {
							const logs = this.cfg.logs;
							// 增量渲染：复用已有卡片容器，仅 append 上次未展示的新日志，
							// 避免每条日志都全量 replaceChildren 重建整个面板
							let div = this.panel.body.querySelector('div.card.console') as HTMLElement | null;
							if (!div) {
								div = h('div', { className: 'card console' });
								this.panel?.body.replaceChildren(div);
							}

							// 数组被截断（仅保留最近 50 条）导致 DOM 与数据错位时，回退全量重绘
							if (logs.length < renderedConsoleLogCount) {
								renderedConsoleLogCount = 0;
								div.replaceChildren();
							}

							if (logs.length === 0) {
								renderedConsoleLogCount = 0;
								div.replaceChildren(
									h('div', '暂无任何日志', (el) => {
										el.style.textAlign = 'center';
									})
								);
								return;
							}

							// 从空状态进入：移除占位提示
							if (renderedConsoleLogCount === 0) {
								div.replaceChildren();
							}

							const newLogs = logs.slice(renderedConsoleLogCount).map((log) => createLog(log));
							div.append(...newLogs);
							renderedConsoleLogCount = logs.length;

							setTimeout(() => {
								newLogs[newLogs.length - 1]?.scrollIntoView();
							}, 10);
						}
					}
				};
			},
			oncomplete() {
				this.onConfigChange('logs', (logs) => {
					this.methods.renderLogs();
				});
			},
			onrender() {
				this.methods.renderLogs();
			}
		}),
		/** 渲染脚本，窗口渲染主要脚本（从 通用 迁移至 其他） */
		render: RenderScript,
		data: new Script({
			name: '拓展数据',
			hideInPanel: true,
			matches: [['', /.*/]],
			namespace: 'background.data',
			configs: {
				notes: {
					defaultValue: '这里是一些其他的应用或者拓展功能。'
				}
			},
			onstart() {
				// 清理历史遗留的主存储题库缓存键（题库缓存已迁移至 tab 域存储，不使用 GM 主存储）
				$store.delete('background.data.localQuestionCaches');
			},
			methods() {
				return {
					/**
					 * 添加题库缓存（tab 域存储，跨 frame 原生共享）
					 *
					 * 三层限制控制体量：
					 * 1. 单条 64KB：超过直接跳过
					 * 2. 条数 200：超出截断
					 * 3. 总量 1MB：从尾部（最旧）剔除直至达标
					 *
					 * notify:false：缓存为纯按需读数据，跳过跨 frame 变更通知（easy-us 1.1.3+），
					 * 避免每条缓存写入都向主存储产生通知开销。
					 */
					addQuestionCache: async (...questionCacheItems: QuestionCache[]) => {
						// 单条大小限制
						const items = questionCacheItems.filter(
							(item) => byteLengthOf(item.title) + byteLengthOf(item.answer) <= QUESTION_CACHE_ITEM_MAX_BYTES
						);
						if (items.length === 0) {
							return;
						}

						const caches = await getQuestionCaches();
						mergeQuestionCaches(caches, items);
						persistQuestionCaches();
					},
					addQuestionCacheFromWorkResult(swr: SimplifyWorkResult[]) {
						BackgroundProject.scripts.data.methods.addQuestionCache(
							...swr
								.map((r) =>
									r.searchInfos
										.map((i) =>
											i.results
												.filter((res) => res[1])
												.map((res) => ({
													title: r.question,
													answer: res[1],
													from: i.name.replace(/【题库缓存】/g, ''),
													homepage: i.homepage || ''
												}))
												.flat()
										)
										.flat()
								)
								.flat()
						);
					},
					/**
					 * 将题库缓存作为题库并进行题目搜索
					 * @param title 题目
					 * @param whenSearchEmpty 当搜索结果为空，或者题库缓存功能被关闭时执行的函数
					 */
					searchAnswerInCaches: async (
						title: string,
						whenSearchEmpty: () => SearchInformation[] | Promise<SearchInformation[]>
					): Promise<SearchInformation[]> => {
						if (CommonProject.scripts.settings.cfg.enableQuestionCaches === false) {
							return await whenSearchEmpty();
						}

						// tab 域存储：任意 frame 直接读取，无需 cors 路由（进程内内存缓存，读路径零反序列化）
						const caches = await getQuestionCaches();
						const results = findInQuestionCaches(caches, title);

						if (results.length === 0) {
							return await whenSearchEmpty();
						}
						return results;
					},
					/**
					 * 展示题库缓存管理弹窗
					 */
					showQuestionCaches: async () => {
						// tab 域存储：任意 frame 直接读取（进程内内存缓存）
						const questionCaches = await getQuestionCaches();

						const list = questionCaches.map((c) =>
							h(
								'div',
								{
									className: 'question-cache',
									style: {
										margin: '8px',
										border: '1px solid lightgray',
										borderRadius: '4px',
										padding: '8px'
									}
								},
								[
									h('div', { className: 'title' }, [
										$ui.tooltip(
											h(
												'span',
												{
													title: `来自：${c.from || '未知题库'}\n主页：${c.homepage || '未知主页'}`,
													style: { fontWeight: 'bold' }
												},
												c.title
											)
										)
									]),
									h('div', { className: 'answer', style: { marginTop: '6px' } }, c.answer)
								]
							)
						);

						const countEl = h('span', ['当前缓存数量：' + questionCaches.length]);

						$modal.simple({
							width: 800,
							content: h('div', [
								h('div', { className: 'notes card' }, [
									$ui.notes([
										'题库缓存是将题库的题目和答案保存在内存中，重复使用时直接读取缓存，不需要再次请求题库。',
										'默认最多存储 200 题（单条最大 64KB，总量最大 1MB，超限自动剔除最旧记录），当前页面关闭后会自动清除。'
									])
								]),
								h('div', { className: 'card' }, [
									$ui.space(
										[
											countEl,
											$ui.button('清空题库缓存', {}, (btn) => {
												btn.onclick = async () => {
													// 清空内存副本并防抖写回（同样跳过变更通知）
													latestQuestionCaches = [];
													persistQuestionCaches();
													countEl.innerText = '当前缓存数量：0';
													list.forEach((el) => el.remove());
												};
											})
										],
										{ separator: '|' }
									)
								]),

								h(
									'div',
									questionCaches.length === 0 ? [h('div', { style: { textAlign: 'center' } }, '暂无题库缓存')] : list
								)
							])
						});
					}
				};
			}
		}),
		appConfigSync: new Script({
			name: '🔄️ 软件配置同步',
			namespace: 'background.app',
			matches: [['所有页面', /./]],
			// 如果是在OCS软件中则不显示此页面
			hideInPanel: $gm.getInfos() === undefined,
			configs: {
				notes: {
					defaultValue: $ui.notes([
						[
							h('span', [
								'如果您使用',
								h('a', { href: 'https://docs.ocsjs.com/docs/app', target: '_blank' }, 'OCS桌面软件'),
								'启动浏览器，并使用此脚本，'
							]),
							'我们会同步软件中的配置到此脚本上，方便多个浏览器的管理。',
							'窗口设置以及后台面板所有设置不会进行同步。'
						],
						'如果不是，您可以忽略此脚本。'
					]).outerHTML
				},
				sync_status: {
					defaultValue: 'unconnect' as
						| 'not_playwright_environment'
						| 'unconnect'
						| 'not_open_sync'
						| 'synced'
						| 'branch'
				},
				/**
				 * 上次同步（或已处理）的软件配置版本指纹（md5）。
				 * 用于检测软件中的配置是否发生变更：一致则不再强制合并，保留用户在脚本侧的分支修改。
				 */
				syncMd5: {
					defaultValue: ''
				},
				closeSync: {
					defaultValue: false,
					label: '关闭同步',
					attrs: {
						type: 'checkbox'
					}
				}
			},
			methods() {
				return {
					isInAppEnvironment: () => {
						return (
							this.cfg.sync_status === 'synced' ||
							this.cfg.sync_status === 'not_open_sync' ||
							this.cfg.sync_status === 'branch'
						);
					}
				};
			},
			onrender({ panel }) {
				const update = () => {
					if (this.cfg.closeSync) {
						const tip = h('div', { className: 'notes card' }, ['已关闭同步。']);
						panel.body.replaceChildren(h('hr'), tip);
					} else if (this.cfg.sync_status === 'synced') {
						const tip = h('div', { className: 'notes card' }, [`已成功同步软件中的配置.`]);
						panel.body.replaceChildren(h('hr'), tip);
					} else if (this.cfg.sync_status === 'unconnect') {
						const tip = h('div', { className: 'notes card' }, ['未同步软件配置，可能是桌面软件未启动。']);
						panel.body.replaceChildren(h('hr'), tip);
					} else if (this.cfg.sync_status === 'not_playwright_environment') {
						const tip = h('div', { className: 'notes card' }, ['当前浏览器不是由桌面端软件启动，无法同步配置。']);
						panel.body.replaceChildren(h('hr'), tip);
					} else if (this.cfg.sync_status === 'not_open_sync') {
						const tip = h('div', { className: 'notes card' }, ['桌面端软件未开启配置同步功能']);
						panel.body.replaceChildren(h('hr'), tip);
					} else if (this.cfg.sync_status === 'branch') {
						const tip = h('div', { className: 'notes card' }, [
							'软件配置与上次同步一致，已保留本地分支修改（您在脚本侧的修改不会被覆盖）。'
						]);
						panel.body.replaceChildren(h('hr'), tip);
					} else if (this.cfg.sync_status === 'empty_config') {
						const tip = h('div', { className: 'notes card' }, ['已成功连接到软件，但配置为空。']);
						panel.body.replaceChildren(h('hr'), tip);
					} else {
						const tip = h('div', { className: 'notes card' }, ['同步状态未知，请稍后重试。']);
						panel.body.replaceChildren(h('hr'), tip);
					}
				};
				update();

				this.offConfigChange(state.app.listenerIds.sync);
				this.offConfigChange(state.app.listenerIds.connected);
				this.offConfigChange(state.app.listenerIds.closeSync);
				state.app.listenerIds.connected = this.onConfigChange('sync_status', update);
				state.app.listenerIds.closeSync = this.onConfigChange('closeSync', (closeSync) => {
					if (closeSync) {
						this.cfg.sync_status = 'not_open_sync';
						$message.success({ content: '已关闭同步，刷新页面后生效' });
					}
				});
			},
			async onactive() {
				if ($.isInTopWindow()) {
					if (this.cfg.closeSync) {
						$console.log('配置同步已关闭');
						return;
					}
					this.cfg.sync_status = 'unconnect';
					try {
						// M-1：数据接口已加入 auth-token 校验（桌面端安全加固），同步前先取令牌。
						// 与 RemotePlaywright 同一发放口（GM_xhr 不受页面 CSP 限制）；
						// 取不到时令牌为空字符串，后续请求失败会按原有容错进入 unconnect。
						let authToken = '';
						try {
							authToken = await request('http://localhost:15319/get-actions-key', {
								type: 'GM_xmlhttpRequest',
								method: 'get',
								responseType: 'text'
							});
						} catch {
							// 桌面端未启动或旧版本无此接口：忽略，按原流程降级
						}
						const authHeaders = { 'auth-token': authToken };
						const res = await request('http://localhost:15319/browser', {
							type: 'GM_xmlhttpRequest',
							method: 'get',
							responseType: 'json',
							headers: authHeaders
						});
						if (!res) {
							this.cfg.sync_status = 'unconnect';
							return;
						}
						const open_sync = await request('http://localhost:15319/is-browser-config-sync', {
							type: 'GM_xmlhttpRequest',
							method: 'get',
							responseType: 'text',
							headers: authHeaders
						});

						if (open_sync !== 'true') {
							this.cfg.sync_status = 'not_open_sync';
							return;
						}

						if (Object.keys(res).length === 0) {
							this.cfg.sync_status = 'not_open_sync';
							return;
						}

						// 自OCS软件 2.8.21 版本后特殊字段，用于标记不进行同步的字段
						// 通过OCS playwright 启动的浏览器会自动返回数据
						// 不使用 http 防止某些 Content-Security-Policy 限制
						const environment_res = await request('/ocs-environment', {
							type: 'fetch',
							method: 'get'
						});
						const environment = environment_res?.environment;
						if (!environment || environment !== 'playwright') {
							this.cfg.sync_status = 'not_playwright_environment';
							return;
						}

						// 排除几个特殊的设置
						for (const key in res) {
							if (Object.prototype.hasOwnProperty.call(res, key)) {
								// 排除渲染脚本的设置
								if (RenderScript.namespace && key.startsWith(RenderScript.namespace)) {
									Reflect.deleteProperty(res, key);
								}
								// 排除后台脚本的设置
								for (const scriptKey in BackgroundProject.scripts) {
									if (Object.prototype.hasOwnProperty.call(BackgroundProject.scripts, scriptKey)) {
										const script: Script = Reflect.get(BackgroundProject.scripts, scriptKey);
										if (script.namespace && key.startsWith(script.namespace)) {
											Reflect.deleteProperty(res, key);
										}
									}
								}
							}
						}

						// 排除那些不用同步的配置
						for (const project of definedProjects()) {
							for (const key in project.scripts) {
								if (Object.prototype.hasOwnProperty.call(project.scripts, key)) {
									const script = project.scripts[key];
									for (const ck in script.configs) {
										if (Object.prototype.hasOwnProperty.call(script.configs, ck)) {
											if (script.configs[ck].extra?.appConfigSync === false) {
												Reflect.deleteProperty(res, $.namespaceKey(script.namespace, ck));
											}
										}
									}
								}
							}
						}

						/**
						 * 计算当前软件配置的版本指纹（在排除规则之后计算，非同步字段的变更不会触发冲突）。
						 * 与上次同步的指纹一致说明软件中的配置未变更，此时不再强制合并，保留用户的分支修改。
						 */
						const currentMd5 = md5(JSON.stringify(res));
						const lastMd5 = (this.cfg.syncMd5 as string) || '';

						if (lastMd5) {
							if (currentMd5 === lastMd5) {
								// 软件配置未变更：不再强制合并，允许用户在脚本侧的分支修改
								this.cfg.sync_status = 'branch';
								return;
							}

							// 计算同步配置与当前配置的差异项，便于用户直观判断是否需要同步
							const configDiffs = [] as { label: string; local: string; remote: string }[];
							for (const key in res) {
								if (Object.prototype.hasOwnProperty.call(res, key)) {
									// notes 内容/伸缩随脚本版本变化，不作为差异项展示
									if (key.endsWith('.notes') || key.includes('_notes_expanded_')) {
										continue;
									}
									const localValue = $store.get(key);
									if (JSON.stringify(localValue) !== JSON.stringify(res[key])) {
										configDiffs.push({
											label: resolveConfigLabel(key),
											local: formatConfigValue(localValue),
											remote: formatConfigValue(res[key])
										});
									}
								}
							}

							// 软件配置已变更：弹窗询问是否执行同步（默认保留分支修改，10s 倒计时自动关闭）
							// 弹窗接入全局队列（$modalq）：与其他弹窗互斥展示，倒计时在实际弹出后才开始
							const shouldSync = await new Promise<boolean>((resolve) => {
								let settled = false;
								let countdown = 10;
								let timer: ReturnType<typeof setInterval> | undefined;
								const finish = (sync: boolean) => {
									if (settled) {
										return;
									}
									settled = true;
									clearInterval(timer);
									handle.close();
									resolve(sync);
								};
								const keepButton = h('button', { className: 'base-style-button-secondary' }, (btn) => {
									btn.onclick = () => finish(false);
								});
								keepButton.innerText = `保留我的修改 (${countdown}s)`;
								const syncButton = h(
									'button',
									{ className: 'base-style-button', style: { marginLeft: '4px' }, innerText: '执行同步' },
									(btn) => {
										btn.onclick = () => finish(true);
									}
								);
								const handle = $modalq.confirm(
									{
										title: '配置同步冲突',
										maskCloseable: false,
										width: 600,
										content: h('div', [
											$ui.notes([
												'检测到桌面软件中的 OCS 配置已更新，与当前脚本中的设置不一致：',
												[h('b', '「执行同步」'), '：使用软件中的配置覆盖当前脚本设置；'],
												[h('b', '「保留我的修改」'), '：保留当前脚本中的分支修改（默认，倒计时结束后自动选择）。']
											]),
											configDiffs.length
												? h('div', { style: { marginTop: '8px' } }, [
														h(
															'div',
															{ style: { fontWeight: 'bold', marginBottom: '4px' } },
															`不一致的配置项（${configDiffs.length}）：`
														),
														h(
															'div',
															{ style: { maxHeight: '200px', overflow: 'auto', fontSize: '12px' } },
															configDiffs.map((d) =>
																h(
																	'div',
																	{
																		style: {
																			padding: '4px 8px',
																			marginBottom: '4px',
																			background: '#f5f5f5',
																			borderRadius: '4px'
																		}
																	},
																	[
																		h('span', { style: { fontWeight: 'bold' } }, d.label + '：'),
																		h('code', { style: { color: '#67c23a' } }, d.local),
																		h('span', { style: { margin: '0 4px', color: '#909399' } }, '→'),
																		h('code', { style: { color: '#e6a23c' } }, d.remote)
																	]
																)
															)
														)
												  ])
												: h('div')
										]),
										footer: h('div', [keepButton, syncButton])
									},
									{
										id: 'config-sync-conflict',
										priority: 8,
										// 弹窗可能在队列中等待其他弹窗关闭，倒计时在实际弹出后才开始
										onShow: () => {
											timer = setInterval(() => {
												countdown--;
												if (countdown <= 0) {
													finish(false);
												} else {
													keepButton.innerText = `保留我的修改 (${countdown}s)`;
												}
											}, 1000);
										}
									}
								);
								// 兜底：弹窗以其他方式关闭（如被队列丢弃）时按“保留我的修改”处理，避免 Promise 悬挂
								handle.closed.then(() => finish(false));
							});

							if (!shouldSync) {
								// 记录已处理的版本指纹，避免每次页面加载重复弹窗；保留分支修改
								this.cfg.syncMd5 = currentMd5;
								this.cfg.sync_status = 'branch';
								return;
							}
						}

						// 同步所有的配置
						for (const key in res) {
							if (Object.prototype.hasOwnProperty.call(res, key)) {
								$store.set(key, res[key]);
							}
						}

						// 配置分支功能（syncMd5 指纹比对）已替代面板锁定：
						// 软件配置未变更时跳过合并即可保留脚本侧修改，无需再锁定面板防止误改。

						// 记录本次同步的配置版本指纹，用于下次检测软件配置是否变更
						this.cfg.syncMd5 = currentMd5;
						this.cfg.sync_status = 'synced';
					} catch (e) {
						console.error(e);
						this.cfg.sync_status = 'unconnect';
						// 可能是桌面软件未启动，或者未开启配置同步功能，此时直接隐藏脚本面板，防止用户误操作
						this.hidePanel();
					}
				}
			}
		}),
		update: new Script({
			name: '📥 更新模块',
			matches: [['所有页面', /.*/]],
			namespace: 'background.update',
			configs: {
				notes: {
					defaultValue: $ui.notes([
						'检测到版本发布后会显示更新提示',
						['稳定版本不一定是最新版', '通常管理员会在测试完善后才更新稳定版本']
					]).outerHTML
				},
				autoNotify: {
					defaultValue: true,
					label: '开启更新通知',
					attrs: { type: 'checkbox', title: '当有最新的版本时自动弹窗通知，默认开启' }
				},
				notToday: {
					defaultValue: -1
				},
				ignoreVersions: {
					defaultValue: [] as string[]
				}
			},
			methods() {
				return {
					getLastVersion: async () => {
						// 按文本拉取并手动解析：线上文件允许写注释（JSONC 风格），需先剥离注释再 JSON.parse
						const text = await request('https://cdn.ocsjs.com/ocs-version.json?t=' + Date.now(), {
							method: 'get',
							type: 'GM_xmlhttpRequest',
							responseType: 'text'
						});
						return parseJsonc(text) as { 'last-version': string; resource: Record<string, string>; notes: string[] };
					},
					/**
					 * 查看更新日志
					 */
					showChangelog: async () => {
						const changelog = h('div', {
							className: 'markdown card',
							innerHTML: '加载中...',
							style: { maxWidth: '600px' }
						});
						$modal.simple({
							width: 600,
							content: h('div', [
								h('div', { className: 'notes card' }, [
									$ui.notes(['此页面实时更新，遇到问题可以查看最新版本是否修复。'])
								]),
								changelog
							])
						});
						const md = await request('https://cdn.ocsjs.com/articles/ocs/changelog.md?t=' + Date.now(), {
							type: 'GM_xmlhttpRequest',
							responseType: 'text',
							method: 'get'
						});
						changelog.innerHTML = markdown(md);
					}
				};
			},
			async onrender({ panel }) {
				const version = await this.methods.getLastVersion();
				const infos = $gm.getInfos();

				console.log('versions', {
					notToday: this.cfg.notToday,
					ignoreVersions: this.cfg.ignoreVersions,
					version: version
				});

				if (!infos) {
					return;
				}

				const changeLog = h('button', { className: 'base-style-button-secondary' }, '📄查看更新日志');
				changeLog.onclick = () => this.methods.showChangelog();

				// 软件环境下重启自动更新
				if (BackgroundProject.scripts.appConfigSync.methods.isInAppEnvironment()) {
					panel.body.replaceChildren(
						h('div', { className: 'card' }, [
							h('hr'),
							h('div', 'ℹ️ 当前处于桌面版环境，重启浏览器可自动更新至最新版'),
							h('hr'),
							changeLog
						])
					);
				} else {
					const updatePage = this.startConfig?.updatePage || '';
					panel.body.replaceChildren(
						h('div', { className: 'card' }, [
							h('hr'),
							h('div', '当前版本：' + infos.script.version),
							h('div', ['更新链接：', h('a', { target: '_blank', href: updatePage }, [updatePage || '无'])]),
							h('div', '脚本管理器：' + infos.scriptHandler),
							h('hr'),
							changeLog
						])
					);
				}
			},
			oncomplete() {
				if (this.cfg.autoNotify && $.isInTopWindow()) {
					if (this.cfg.notToday === -1 || this.cfg.notToday !== new Date().getDate()) {
						const infos = $gm.getInfos();
						if (infos) {
							// 版本表达式验证
							if (!!semver_valid(infos.script.version) === false) {
								$message.error(`当前版本号 (${infos.script.version}) 不符合semver版本书写规范，请重新修改版本。`);
								return;
							}

							// 避免阻挡用户操作，这里等页面运行一段时间后再进行更新提示
							setTimeout(async () => {
								const version = await this.methods.getLastVersion();
								const last = version['last-version'];

								if (
									// 跳过主动忽略的版本
									this.cfg.ignoreVersions.includes(last) === false &&
									// 版本比较
									semver_gt(last, infos.script.version)
								) {
									const updatePage = this.startConfig?.updatePage || '';
									// 弹窗接入全局队列（$modalq）：等待其他弹窗关闭后再展示，最长展示 30 秒防止阻塞队列
									const handle = $modalq.confirm(
										{
											maskCloseable: false,
											width: 600,
											content: $ui.notes([`检测到新版本发布 ${last} ：`, [...(version.notes || [])]]),
											footer: h('div', [
												h('button', { className: 'base-style-button-secondary', innerText: '跳过此版本' }, (btn) => {
													btn.onclick = () => {
														this.cfg.ignoreVersions = [...this.cfg.ignoreVersions, last];
														handle.close();
													};
												}),
												h('button', { className: 'base-style-button-secondary', innerText: '今日不再提示' }, (btn) => {
													btn.onclick = () => {
														this.cfg.notToday = new Date().getDate();
														handle.close();
													};
												}),
												h(
													'button',
													{ className: 'base-style-button', style: { marginLeft: '4px' }, innerText: '前往更新' },
													(btn) => {
														btn.onclick = () => {
															if (updatePage) {
																window.open(updatePage, '_blank');
																handle.close();
															} else {
																$message.error({ content: '无法前往更新页面，更新链接为空' });
															}
														};
													}
												)
											])
										},
										{ id: 'update-notify', priority: 1, maxDuration: 30 }
									);
								}
							}, 5 * 1000);
						}
					}
				}
			}
		}),
		notice: new Script({
			name: '📢 通知系统',
			matches: [['所有页面', /.*/]],
			namespace: 'background.notice',
			configs: {
				notes: {
					defaultValue: $ui.notes([
						'检测到当前界面存在在线通知时自动弹窗提示',
						['同一界面刷新不再重复提示', '关闭界面后重新打开会再次提示']
					]).outerHTML
				},
				enable: {
					defaultValue: true,
					label: '开启界面通知',
					attrs: { type: 'checkbox', title: '从线上拉取通知数据，命中当前界面时弹窗展示，默认开启' }
				}
			},
			oncomplete() {
				if (!this.cfg.enable || !$.isInTopWindow()) {
					return;
				}
				// 延迟弹窗不阻挡用户操作（与 background.update 同模式）
				setTimeout(async () => {
					const notices = await fetchNotices();
					if (!notices) {
						return;
					}
					await showNotices(matchNotices(notices, location.href));
				}, 3000);
			}
		}),
		dev: new Script({
			name: '🛠️ 开发者调试',
			namespace: 'background.dev',
			matches: [['所有页面', /./]],
			onstart() {
				if (self !== top) return;

				// 默认隐藏开发者相关面板，监听开发者工具（F12）打开后再显示
				const devScripts = [this, BackgroundProject.scripts.requestList];
				for (const script of devScripts) {
					script.hidePanel();
				}
				onDevtoolsOpen(() => {
					for (const script of devScripts) {
						script.showPanel();
					}
				});
			},
			configs: {
				notes: {
					defaultValue: '开发人员调试用。<br>注入OCS_CONTEXT全局变量。用户可忽略此页面。'
				},
				show_debug_cursor: {
					defaultValue: true,
					label: '软件辅助点击时显示鼠标位置',
					attrs: { type: 'checkbox' }
				},
				enable_answerer_debug: {
					defaultValue: true,
					label: '开启答题日志输出',
					attrs: { type: 'checkbox' }
				}
			},
			methods() {
				return {
					getRemotePlaywrightCurrentPage: () => {
						return RemotePlaywright.getRemotePage(this.cfg.show_debug_cursor, console.debug);
					}
				};
			},
			onrender({ panel }) {
				const injectBtn = h('button', { className: 'base-style-button' }, '点击注入全局变量');
				injectBtn.addEventListener('click', () => {
					$gm.unsafeWindow.OCS_CONTEXT = self;
				});

				const showTabDataBtn = h('button', { className: 'base-style-button' }, '显示Tab存储');
				$gm.getTab((tab) => {
					const els: HTMLElement[] = [];
					for (const key in tab) {
						if (Object.prototype.hasOwnProperty.call(tab, key)) {
							els.push(h('div', [h('b', key + ' : '), h('code', JSON.stringify(tab[key]))]));
						}
					}
					showTabDataBtn.addEventListener('click', () => {
						$modal.simple({
							content: h('div', els),
							width: window.document.documentElement.clientWidth / 2
						});
					});
				});

				// 计算 store 本地存储中全部键值对的总体大小（键名 + 值的 JSON 序列化字节数）
				const encoder = new TextEncoder();
				let storeBytes = 0;
				const keySizes: { key: string; bytes: number }[] = [];
				for (const key of $store.list()) {
					const bytes = encoder.encode(key).length + encoder.encode(JSON.stringify($store.get(key)) || '').length;
					storeBytes += bytes;
					keySizes.push({ key, bytes });
				}
				const formatBytes = (bytes: number) =>
					bytes < 1024
						? bytes + ' B'
						: bytes < 1024 * 1024
						? (bytes / 1024).toFixed(2) + ' KB'
						: (bytes / 1024 / 1024).toFixed(2) + ' MB';
				const storeSizeEl = h('div', { title: 'store 本地存储中全部键值对的字节数（键名 + 值的 JSON 序列化）' }, [
					`Store 存储占用：${formatBytes(storeBytes)}（共 ${keySizes.length} 个键）`
				]);

				// 占用最高的键 Top5（排查大键拖慢 GM 写入的问题）
				const topKeys = keySizes.sort((a, b) => b.bytes - a.bytes).slice(0, 5);
				const topKeysEl = h('div', { style: { fontSize: '12px', marginTop: '4px' } }, [
					h('div', { style: { color: '#888' } }, '占用最高的键 Top5：'),
					...topKeys.map((item, index) =>
						h(
							'div',
							{
								title: item.key,
								style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
							},
							`${index + 1}. ${item.key} — ${formatBytes(item.bytes)}`
						)
					)
				]);

				panel.body.replaceChildren(
					h('div', { className: 'card' }, [h('hr'), injectBtn, showTabDataBtn, h('hr'), storeSizeEl, topKeysEl])
				);
			}
		}),
		appLoginHelper: new Script({
			name: '软件登录辅助',
			matches: [
				['超星登录', 'passport2.chaoxing.com/login'],
				['智慧树登录', 'passport.zhihuishu.com/login'],
				['职教云登录', 'zjy2.icve.com.cn/portal/login.html'],
				['智慧职教登录', 'sso.icve.com.cn/sso/auth']
			],
			hideInPanel: true,
			oncomplete() {
				// 将面板移动至左侧顶部，防止挡住软件登录
				if ($.isInTopWindow()) {
					$render.moveToEdge();
				}
			}
		}),

		errorHandle: new Script({
			name: '全局错误捕获',
			matches: [['', /.*/]],
			hideInPanel: true,
			onstart() {
				const projects = definedProjects();
				for (const project of projects) {
					for (const key in project.scripts) {
						if (Object.prototype.hasOwnProperty.call(project.scripts, key)) {
							const script = project.scripts[key];
							script.on('scripterror', (err) => {
								const msg = `[${project.name} - ${script.name}] : ${err}`;
								console.error(msg);
								$console.error(msg);
							});
						}
					}
				}
			}
		}),
		requestList: new Script({
			name: '📄 请求记录',
			matches: [['', /.*/]],
			priority: 99,
			configs: {
				notes: {
					defaultValue: $ui.notes([
						'开发人员请求调试记录页面，小白勿入，最多只记录最近的100个请求数据',
						'可打开F12控制台查看请求日志，或者下方的请求列表'
					]).outerHTML
				},
				enable: {
					label: '开启请求记录',
					attrs: { type: 'checkbox' },
					defaultValue: false
				},
				methodFilter: {
					label: '方法过滤',
					tag: 'select',
					attrs: { placeholder: '选择选项' },
					options: [['none', '无'], ['GET'], ['POST'], ['OPTIONS'], ['HEAD']],
					defaultValue: 'none'
				},
				typeFilter: {
					label: '类型过滤',
					tag: 'select',
					attrs: { placeholder: '选择选项' },
					options: [
						['none', '无'],
						['gmxhr', '油猴API请求（gmxhr）'],
						['fetch', '普通请求（fetch）']
					],
					defaultValue: 'none'
				},
				searchValue: {
					label: '内容搜索',
					attrs: { placeholder: '搜索 URL/请求体/响应' },
					defaultValue: ''
				}
			},
			methods() {
				const render = (list: RequestList) => {
					this.panel?.body.replaceChildren();
					this.panel?.body.append(
						h('div', { className: 'card' }, [
							h('div', { style: { padding: '8px 0px', textAlign: 'end' } }, [
								h(
									'button',
									{
										className: 'base-style-button-secondary',
										style: { marginRight: '12px' },
										innerText: '🗑️清空记录'
									},
									(btn) => {
										btn.onclick = () => {
											latestRequestList = [];
											persistRequestList();
											render(latestRequestList);
										};
									}
								),
								h('button', { className: 'base-style-button', innerText: '🔍执行搜索' }, (btn) => {
									btn.onclick = () => {
										const source = latestRequestList ?? [];
										if (
											this.cfg.methodFilter === 'none' &&
											this.cfg.typeFilter === 'none' &&
											this.cfg.searchValue === ''
										) {
											render(source);
										} else {
											const list = source
												.filter((item) => {
													if (
														this.cfg.methodFilter !== 'none' &&
														item.method.toLowerCase() !== this.cfg.methodFilter.toLowerCase()
													) {
														return false;
													}
													return true;
												})
												.filter((item) => {
													if (this.cfg.typeFilter !== 'none' && item.type !== this.cfg.typeFilter) {
														return false;
													}
													return true;
												})
												.filter((item) => {
													if (
														(this.cfg.searchValue && item.url.includes(this.cfg.searchValue)) ||
														item.data?.includes(this.cfg.searchValue) ||
														item.response?.includes(this.cfg.searchValue)
													) {
														return true;
													}

													return false;
												});
											render(list);
										}
									};
								})
							]),
							h(
								'div',
								{ style: { backgroundColor: '#292929', overflow: 'auto', maxHeight: window.innerHeight / 2 + 'px' } },
								[
									...(list.length === 0
										? [h('div', { style: { color: 'white', textAlign: 'center' } }, '暂无数据')]
										: []),
									...list.map((item) =>
										// @ts-ignore
										h(
											'div',
											{
												title: Object.entries(item)
													.map(([key, val]) =>
														key === 'time'
															? `${key} : ${new Date(val).toLocaleString().replace(/\//g, '-')}`
															: `${key} : ${val}`
													)
													.join('\n'),
												style: {
													maxWidth: '800px',
													padding: '4px 0px',
													margin: '4px 0px',
													// @ts-ignore
													textWrap: 'nowrap'
												}
											},
											[
												h('div', [
													h('span', { style: { marginRight: '8px' } }, new Date(item.time).toLocaleTimeString()),
													h(
														'span',
														{
															style: {
																backgroundColor: '#2196f3a3',
																color: '#ececec',
																marginRight: '8px',
																padding: '0px 2px'
															}
														},
														item.method
													),
													h(
														'span',
														{ style: { color: item.response ? '#4eb74e' : '#eb6262', marginRight: '8px' } },
														'●'
													),
													h(
														'div',
														{ style: { display: 'inline-block', color: '#ececec' } },
														item.url ? (item.url.length > 100 ? item.url.slice(0, 100) + '...' : item.url) : '-'
													)
												]),
												h(
													'div',
													{ style: { overflow: 'hidden', fontSize: '12px', color: '#8f8f8f' } },
													item.data ? 'data: ' + item.data : ''
												),
												h(
													'div',
													{ style: { overflow: 'hidden', fontSize: '12px', color: '#8f8f8f' } },
													item.response ? 'resp: ' + item.response : item.error ? 'err : ' + item.error : ''
												)
											]
										)
									)
								]
							)
						])
					);
				};
				return {
					// 渲染为异步：首次需从 tab 域存储加载内存副本
					render: async () => {
						render(await getLatestRequestList());
					}
				};
			},
			onrender() {
				this.methods.render();
			},
			onstart() {
				// 兼容其他环境
				if ($gm.isInGMContext() === false) {
					return;
				}
				// 清理历史遗留的主存储请求记录（已迁移至 tab 域存储；该脚本无 namespace，旧配置键即 'list'）
				$store.delete('list');
				/* global GM_xmlhttpRequest  RequestInfo RequestInit */
				/* eslint-disable no-global-assign */
				const gmRequest = GM_xmlhttpRequest;
				const originalFetch = fetch;

				const getId = () => Math.random().toString(16).slice(2);

				/**
				 * 新增请求记录：原地 unshift 到内存副本（不再整表深拷贝）+ 2s 防抖写回 tab 域存储。
				 * 存储副本中请求体截断到 4KB，完整内容仅随本地对象 console 输出。
				 */
				const addRecord = (item: RequestList[number]) => {
					getLatestRequestList().then((list) => {
						list.unshift({ ...item, data: truncateForStore(item.data) });
						if (list.length > 100) {
							list.splice(100);
						}
						persistRequestList();
					});
				};

				/** 回填请求结果：原地改写对应条目 + 2s 防抖写回，响应体截断到 4KB 存储 */
				const setItem = (id: string, response: string | undefined, error: string | undefined) => {
					getLatestRequestList().then((list) => {
						const index = list.findIndex((item) => item.id === id);
						if (index !== -1) {
							list[index].response = truncateForStore(response);
							list[index].error = truncateForStore(error);
						}
						persistRequestList();
					});
				};

				// @ts-ignore
				GM_xmlhttpRequest = (details: any) => {
					if (this.cfg.enable) {
						const id = getId();
						const data = {
							id: id,
							url: details.url,
							method: details.method || 'unknown',
							type: 'gmxhr',
							data: details.data,
							headers: details.headers,
							response: '',
							error: '',
							time: Date.now()
						};
						addRecord(data);
						const onload = details.onload;
						const onerror = details.onerror;

						details.onload = function (response: any) {
							setItem(id, response.responseText, '');
							data.response = details.responseType === 'json' ? response.response : response.responseText;
							console.log('%c [请求成功]', 'color: green; font-weight: bold', data.url, data);
							onload?.apply(this, [response]);
						};
						details.onerror = function (response: any) {
							setItem(id, '', response.error);
							data.error = response.error;
							console.log('%c [请求失败]', 'color: red; font-weight: bold', data.url, data);
							onerror?.apply(this, [response]);
						};
					}

					return gmRequest.apply(this, [details as any]);
				};
				// @ts-ignore
				fetch = (input: URL | RequestInfo, init?: RequestInit | undefined) => {
					if (this.cfg.enable) {
						const id = getId();
						const data = {
							id: id,
							url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
							method: init?.method || 'unknown',
							type: 'fetch',
							data: init?.body,
							headers: init?.headers,
							response: '',
							error: '',
							time: Date.now()
						};
						addRecord(data);
						const res = originalFetch.apply(this, [input, init]);
						res
							.then((result) => {
								return result.clone().text();
							})
							.then((result) => {
								setItem(id, result, '');
								data.response = result;
								console.log('%c [请求成功]', 'color: green; font-weight: bold', data.url, data);
							});

						res.catch((err) => {
							setItem(id, '', String(err));
							data.error = String(err);
							console.log('%c [请求失败]', 'color: red; font-weight: bold', data.url, data);
						});
						return res;
					} else {
						return originalFetch.apply(this, [input, init]);
					}
				};
			}
		}),
		environmentDetect: new Script({
			name: '🤖 环境检测',
			matches: [['所有页面', /.*/]],
			hideInPanel: true,
			oncomplete() {
				if (self !== top) return;

				const matches = [CXProject.scripts.studyDispatcher.matches]
					.flat()
					.map((m) => (Array.isArray(m) ? m[1] : m));

				const url = window.location.href;
				const match = matches.some((regex) => {
					return typeof regex === 'string' ? url.includes(regex) : regex.test(url);
				});
				if (!match) {
					return;
				}

				let messageElement: MessageElement | undefined;

				const showHiddenWarning = () => {
					// 已展示且未消失的警告不重复弹出（duration:0 持续显示，isConnected 判断其是否仍在页面中）
					if (!messageElement?.isConnected) {
						messageElement = $message.warn({
							content:
								'⚠️检测到浏览器最小化/切屏，脚本可能无法正常运行，请保持网课页面在前台！（如果您正在全屏游戏中可以忽略此警告）',
							duration: 0
						});
					}
				};

				// visibilitychange 事件驱动代替 1s 递归定时器轮询：仅在页面隐藏时触发
				document.addEventListener('visibilitychange', () => {
					if (document.visibilityState === 'hidden') {
						showHiddenWarning();
					}
				});
				// 页面加载时即处于后台的场景（此后不会有 visibilitychange 触发，需主动检测一次）
				if (document.visibilityState === 'hidden') {
					showHiddenWarning();
				}
			}
		}),
		menus: new Script({
			name: '📁 菜单管理',
			hideInPanel: true,
			matches: [['所有页面', /.*/]],
			async onactive() {
				// 注册快捷菜单
				await $menu('🏠', { scriptPanelLink: CommonProject.scripts.guide });
				await $menu('🔎', { scriptPanelLink: CommonProject.scripts.workResults });
				await $menu('📄', { scriptPanelLink: BackgroundProject.scripts.console });
				await $menu('⚙️', { scriptPanelLink: CommonProject.scripts.settings });

				const currentStudyScript = CommonProject.scripts.settings.methods.getCurrentMainScript();
				if (currentStudyScript) {
					// 注册当前学习脚本的快捷菜单
					await $menu(currentStudyScript.name || '🖥️', { scriptPanelLink: currentStudyScript });
					// 置顶面板
					BackgroundProject.scripts.render.methods.pin(currentStudyScript);
				}
			}
		})
	}
});

type Console = Record<LogType, (...msg: any[]) => void>;

/**
 * 日志持久化（2 秒防抖合并写入）。
 * $console 是全项目最高频的 GM 写入点（每条日志一次），逐条直写会反复触发
 * GM_setValue 全量序列化导致卡顿；日志非关键数据，极端情况下丢失最近 2 秒可接受。
 */
let latestConsoleLogs: { type: LogType; content: string; time: number; stack: string }[] | undefined;
/** 日志面板已渲染的条数：增量 append 时据此只渲染新增日志 */
let renderedConsoleLogCount = 0;
const persistConsoleLogs = debounce(() => {
	if (latestConsoleLogs) {
		BackgroundProject.scripts.console.cfg.logs = latestConsoleLogs;
	}
}, 2000);

/** 日志对象，存储日志并显示在日志面板 */
export const $console: Console = new Proxy({} as Console, {
	get(target, key) {
		return (...msg: any[]) => {
			const type = key.toString() as LogType;

			// debug 级日志不持久化（日志面板/存储均不写入），仅镜像到控制台，避免高频调试日志的堆栈与序列化开销
			if (type === 'debug') {
				console.debug(...msg);
				return;
			}

			// 防抖期间连续日志需基于工作数组累积（cfg 缓存值尚未更新，直接读会丢失中间日志）。
			// official 版不注册 BackgroundProject，其 console 脚本未启动、cfg.logs 为 undefined，
			// 此时退化为纯内存累积（防抖后写 cfg 也无害），保证日志调用永不抛错
			let logs = latestConsoleLogs ?? BackgroundProject.scripts.console.cfg.logs ?? [];
			if (logs.length > 50) {
				logs = logs.slice(-50);
			}

			// 堆栈采集成本较高（new Error + 解析），仅在 error/warn 级别采集，
			// 并用一次性 split 取调用方行代替原先的 new Error().stack + 双正则全量解析
			let stack = '';
			if (type === 'error' || type === 'warn') {
				stack = Error().stack?.split('\n')[1] || '';
			}

			logs = logs.concat({
				type,
				content: msg.join(' '),
				time: Date.now(),
				stack
			});

			latestConsoleLogs = logs;
			persistConsoleLogs();
		};
	}
});
