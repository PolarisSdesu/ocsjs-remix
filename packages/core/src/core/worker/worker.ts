import { $, $message, CommonEventEmitter, $qs, $qsa } from 'easy-us';
import { domSearchAll } from '../utils/dom';
import {
	CustomWorkOptions,
	RawElements,
	ResolverResult,
	SimplifyWorkResult,
	WorkContext,
	WorkerEvents,
	WorkOptions,
	WorkResult,
	WorkUploadType
} from './interface';
import { createDefaultQuestionResolver } from './question.resolver';
import { defaultWorkTypeResolver } from './utils';
import { AnswerWrapperHandlerConfig, SearchInformation } from '../answer-wrapper';

/**
 * 自动答题器， 传入一些指定的配置， 就可以进行自动答题。
 *
 * @param work      工作器, 传入一个方法可自定义工作器，或者使用默认的工作器，详情： {@link WorkOptions.work}
 * @param answerer  查题器, : 默认是 {@link defaultAnswerWrapperHandler}
 *
 */
export class OCSWorker<E extends RawElements = RawElements> extends CommonEventEmitter<WorkerEvents> {
	opts: WorkOptions<E>;
	isRunning = false;
	isClose = false;
	isStop = false;
	totalQuestionCount = 0;

	/** 元素观察器定时器（root 消失检测，元素数组 root 的轮询兜底） */
	private rootObserverTimer?: ReturnType<typeof setInterval>;
	/** root 消失检测的 MutationObserver（字符串选择器 root，事件驱动） */
	private rootObserver?: MutationObserver;
	/** root 已缺失但尚未判定丢失时的一次性复查定时器 */
	private rootLostTimer?: ReturnType<typeof setTimeout>;
	/** root 开始持续消失的时间戳（未消失为 undefined） */
	private rootLostSince?: number;

	constructor(opts: WorkOptions<E>) {
		super();
		this.opts = opts;
		// 事件监听器在构造时注册一次：doWork 可能被循环多次调用（如考试每题一次），
		// 若在 doWork 中重复 on 会导致监听器累积泄漏，且 stop 事件会触发 N 个重复 handler
		this.once('close', () => {
			this.isClose = true;
			this.stopRootObserver();
		});
		this.on('stop', () => {
			this.isStop = true;
		});
		this.on('continuate', () => {
			this.isStop = false;
		});
	}

	/**
	 * 启动元素观察器（幂等）：root 元素从界面消失时自动关闭答题。
	 *
	 * 场景：location.hash 更新 / SPA 页面切换后，脚本沙盒不会被重置，
	 * 答题程序仍在运行但操作的是已脱离文档的旧元素，此时必须自动关闭。
	 *
	 * 判定方式：
	 * - root 为字符串选择器：优先用 MutationObserver 监听 document 的 childList+subtree 变化，
	 *   变化回调里只查 querySelector 是否存在（开销极小），命中判定后立即 disconnect；
	 *   空闲期间零轮询（相比 setInterval 轮询省去每秒一次的 querySelector）。
	 * - root 为元素数组：每次检测需重新读取数组内容（支持消费方原地刷新数组），MutationObserver
	 *   无法感知"元素自身 isConnected 变化"，故保留轮询；isStop 暂停期间跳过检测。
	 * 持续消失超过 lostTimeoutMs 才判定丢失，防止框架重渲染/正常切题时
	 * 元素瞬时脱离文档导致的误判。
	 */
	private startRootObserver() {
		const cfg = this.opts.rootObserver;
		if (!cfg?.enabled || (this.rootObserverTimer !== undefined || this.rootObserver !== undefined)) {
			return;
		}
		const interval = cfg.checkIntervalMs ?? 1000;
		const lostTimeout = cfg.lostTimeoutMs ?? 1000;

		/** 判定 root 丢失的公共逻辑（MO 与轮询共用） */
		const handleRootLost = () => {
			this.stopRootObserver();
			cfg.onRootLost?.();
			if (!this.isClose) {
				$message.warn({
					content: '⚠️ 题目元素已从页面消失（页面可能已跳转或刷新），答题程序已自动关闭。',
					duration: 0
				});
			}
			this.emit('close');
		};

		/** 检测 root 是否存活，并推进丢失计时 */
		const checkAlive = () => {
			if (this.isClose) {
				this.stopRootObserver();
				return false;
			}
			// 暂停期间不推进丢失计时（答题暂停时用户可能主动切换了页面内容）
			if (this.isStop) {
				this.rootLostSince = undefined;
				return true;
			}
			const alive =
				typeof this.opts.root === 'string' ? !!$qs(this.opts.root) : this.opts.root.some((el) => el.isConnected);
			if (alive) {
				this.rootLostSince = undefined;
				return true;
			}
			this.rootLostSince ??= Date.now();
			if (Date.now() - this.rootLostSince >= lostTimeout) {
				handleRootLost();
				return false;
			}
			return true;
		};

		if (typeof this.opts.root === 'string') {
			// 字符串选择器：MutationObserver 事件驱动，仅 DOM 变化时才检测
			const observer = new MutationObserver(() => {
				if (checkAlive()) {
					// 尚未判定丢失但 root 已缺失：安排一次丢失时限后的复查
					// （若之后不再有任何 DOM 变化，MO 不会再次触发，需要主动复查兜底）
					if (this.rootLostSince !== undefined && this.rootLostTimer === undefined) {
						this.rootLostTimer = setTimeout(() => {
							this.rootLostTimer = undefined;
							checkAlive();
						}, lostTimeout);
					}
				}
			});
			this.rootObserver = observer;
			observer.observe(document, { childList: true, subtree: true });
			// MO 只在变化时触发：启动时立即检测一次，覆盖启动时 root 就已缺失的场景
			if (!checkAlive()) {
				return;
			}
		} else {
			this.rootObserverTimer = setInterval(() => checkAlive(), interval);
		}
	}

	/** 停止元素观察器 */
	private stopRootObserver() {
		if (this.rootObserverTimer !== undefined) {
			clearInterval(this.rootObserverTimer);
			this.rootObserverTimer = undefined;
		}
		if (this.rootObserver !== undefined) {
			this.rootObserver.disconnect();
			this.rootObserver = undefined;
		}
		if (this.rootLostTimer !== undefined) {
			clearTimeout(this.rootLostTimer);
			this.rootLostTimer = undefined;
		}
		this.rootLostSince = undefined;
	}

	/** 启动答题器  */
	async doWork(options?: { enable_debug?: boolean }) {
		this.emit('start');
		this.isRunning = true;

		// 启动元素观察器：root 消失时自动关闭（幂等，重复 doWork 不会重复创建）
		this.startRootObserver();

		/** 寻找题目父节点 */
		const questionRoots: HTMLElement[] | null =
			typeof this.opts.root === 'string' ? $qsa(this.opts.root) : this.opts.root;

		this.totalQuestionCount += questionRoots.length;

		if (options?.enable_debug) {
			console.debug('开始答题', this);
			console.debug('题目数量: ', questionRoots.length);
			console.debug('父节点列表: ', questionRoots);
		}

		/** 答题结果 */
		const results: WorkResult<E>[] = [];

		if (questionRoots.length === 0) {
			throw new Error('未找到任何题目，答题结束。');
		}

		/** 搜索元素 */
		for (const questionRoot of questionRoots) {
			// 初始化上下文
			const ctx: WorkContext<E> = {
				searchInfos: [],
				root: questionRoot,
				elements: domSearchAll<E>(this.opts.elements, questionRoot),
				type: undefined,
				answerSeparators: this.opts.answerSeparators
			};

			/** 执行元素搜索钩子 */
			await this.opts.onElementSearched?.(ctx.elements, questionRoot);
			/** 排除掉 null 的元素 */
			ctx.elements.title = ctx.elements.title?.filter(Boolean) as HTMLElement[];
			ctx.elements.options = ctx.elements.options?.filter(Boolean) as HTMLElement[];

			/** 获取题目类型 */
			if (typeof this.opts.work === 'object') {
				ctx.type =
					this.opts.work.type === undefined
						? // 使用默认解析器
						  defaultWorkTypeResolver(ctx)
						: // 自定义解析器
						typeof this.opts.work.type === 'string'
						? this.opts.work.type
						: this.opts.work.type(ctx);
			}

			results.push({
				requested: false,
				resolved: false,
				ctx: ctx
			});
			// 题目检测钩子：早于搜题，供结果面板提前展示"等待搜索中"占位
			await this.opts.onQuestionDetected?.(results[results.length - 1], results);
		}

		if (options?.enable_debug) {
			console.debug('上下文已初始化: ', results);
		}

		/**
		 * 元素准备完毕、即将开始答题：先整体回调一次（此时全部为 未搜题/未答题 的初始状态），
		 * 供结果面板一次性渲染全部题目序号，随后再由搜题/答题线程逐题推进状态。
		 */
		if (results.length > 0) {
			await this.opts.onResultsInit?.(results[0], 0, results);
		}

		/** 请求答案的线程 */
		const requestThread = async (index: number) => {
			let error: string | undefined;
			const result = results[index];
			const ctx = result.ctx || ({} as WorkContext<E>);

			/** 强行关闭 */
			if (this.isClose === true) {
				this.isRunning = false;
				return;
			}

			try {
				/** 检查是否暂停中 */
				if (this.isStop) {
					await waitForContinuate(this);
				}

				/** 标记正在搜题并回调（供结果面板为该序号显示转圈等待动画） */
				result.searching = true;
				await this.opts.onResultsUpdate?.(result, index, results);

				/** 查找答案 */
				ctx.searchInfos = [];

				if (options?.enable_debug) {
					console.groupEnd();
					console.group(
						'开始搜题: ',
						ctx.elements.title
							?.map((t) => t?.innerText)
							.filter(Boolean)
							.join(', ')
							.slice(0, 20)
					);
					console.log('ctx', result.ctx);
				}

				ctx.searchInfos = (await this.opts.answerer(ctx.elements, ctx)) || [];

				// 答案为 undefined 的情况， 需要赋值给一个空字符串，因为可能传回的题目中带有其他提示信息，或者题目里包含答案。
				ctx.searchInfos.forEach((info) => {
					info.results = info.results.map((ans) => {
						ans.answer = ans.answer ? ans.answer.trim() : '';
						return ans;
					});
				});
			} catch (err) {
				console.error('【ERROR】', err);
				error = String(err);
			}

			result.ctx = ctx;
			result.searching = false;
			result.requested = true;
			result.error = error;
			// 通知答题线程搜题已完成（替代轮询，避免每题平均多等半个轮询间隔）
			result.notifyRequested?.();

			if (options?.enable_debug) {
				console.log('搜题结果: ', ctx.searchInfos);
			}
			/** 回调 */
			await this.opts.onResultsUpdate?.(results[index], index, results);
		};

		const waitForRequested = async (result: WorkResult<E>) => {
			// 搜题已完成，直接返回
			if (result?.requested === true) {
				return;
			}
			return new Promise<void>((resolve, reject) => {
				// 超时兜底：搜题线程挂起（如题库无响应）时不至于永久阻塞。
			// 默认为题库请求超时 + 10 秒缓冲（与历史行为一致）；消费方可通过 searchTimeoutSeconds 配置更大值，
			// 与题库请求超时 + 缓冲取最大，保证硬超时始终覆盖底层请求超时。
			const timeoutSeconds = Math.max(
				this.opts.searchTimeoutSeconds ?? AnswerWrapperHandlerConfig.timeout_seconds + 10,
				AnswerWrapperHandlerConfig.timeout_seconds + 10
			);
			const timeout = setTimeout(() => {
				reject(new Error('答题超时！'));
			}, timeoutSeconds * 1000);
				// 注册搜题完成通知，替代原 setInterval 轮询
				result.notifyRequested = () => {
					clearTimeout(timeout);
					resolve();
				};
			});
		};

		/** 答题线程， */
		const resolverThread = async () => {
			for (let index = 0; index < results.length; index++) {
				const result = results[index];

				let error: string | undefined;
				let res: ResolverResult | undefined;
				/** 强行关闭 */
				if (this.isClose === true) {
					this.isRunning = false;
					return;
				}

				try {
					/** 检查是否暂停中 */
					if (this.isStop) {
						await waitForContinuate(this);
					}
					/** 等待搜题完毕 */
					await waitForRequested(result);
				} catch (err) {
					// 超时错误
				}

				try {
					if (result.ctx && result.ctx.searchInfos.length !== 0) {
						/** 开始处理 */
						if (typeof this.opts.work === 'object') {
							if (result.ctx.elements.options) {
								/** 使用默认处理器 */

								if (result.ctx.type) {
									const resolver = createDefaultQuestionResolver(
										result.ctx,
										// @ts-ignore work.optionText 跨 E 类型透传
										this.opts.work.optionText
									)[result.ctx.type];
									const handler = this.opts.work.handler;
									res = await resolver(result.ctx.searchInfos, result.ctx.elements.options as HTMLElement[], handler);
								} else {
									error = '题目类型解析失败, 请自行提供解析器, 或者忽略此题。';
								}
							} else {
								error = 'elements.options 为空 ! 使用默认处理器, 必须提供题目选项的选择器。';
							}
						} else {
							/** 使用自定义处理器 */
							const work = this.opts.work;
							res = await work(result.ctx);
						}
					} else {
						error = result.error || '搜索不到答案, 请重新运行, 或者忽略此题。';
					}
				} catch (err) {
					error = (err as any)?.message || err;
				}

				result.error = error;

				/** 修改答题结果 */
				result.result = res || { finish: false };
				/** 设置答题完成 */
				result.resolved = true;

				if (options?.enable_debug) {
					console.log(
						'答题完成: ',
						result.ctx?.elements.title
							?.map((t) => t?.innerText)
							.join(', ')
							.slice(0, 20),
						result
					);
				}

				/** 回调 */
				await this.opts.onResultsUpdate?.(result, index, results);
			}
		};

		/**
		 * 搜题和答题分为两个线程
		 */
		/** 多线程搜题 */
		const requestThreadHandler = async () => {
			/** 线程锁 */
			const locks: number[] = [];
			/** 等待锁的队列：锁不足时排队，释放时直接唤醒队首，替代 setInterval 轮询 */
			const lockWaiters: {
				resolve: (lock: number) => void;
				reject: (err: Error) => void;
				timer?: ReturnType<typeof setTimeout>;
			}[] = [];

			const waitForLock = () => {
				return new Promise<number>((resolve, reject) => {
					// 立即获取空闲锁
					const lock = locks.shift();
					if (lock !== undefined) {
						resolve(lock);
						return;
					}
					const waiter: {
						resolve: (lock: number) => void;
						reject: (err: Error) => void;
						timer?: ReturnType<typeof setTimeout>;
					} = {
						resolve: (lock: number) => {
							if (waiter.timer !== undefined) {
								clearTimeout(waiter.timer);
								waiter.timer = undefined;
							}
							resolve(lock);
						},
						reject: (err: Error) => {
							// 超时路径清理：从队列移除自身，防止释放锁时唤醒已超时的等待者
							const i = lockWaiters.indexOf(waiter);
							if (i !== -1) {
								lockWaiters.splice(i, 1);
							}
							reject(err);
						}
					};
					waiter.timer = setTimeout(() => {
						waiter.reject(new Error('获取线程锁超时！'));
					}, 3 * 60 * 1000);
					lockWaiters.push(waiter);
				});
			};

			/** 释放锁：优先唤醒等待队列队首（锁直接移交，零轮询），队列空才归还锁池 */
			const releaseLock = (lock: number) => {
				const waiter = lockWaiters.shift();
				if (waiter) {
					waiter.resolve(lock);
				} else {
					locks.push(lock);
				}
			};

			const requestThreads: Function[] = [];
			for (let index = 0; index < results.length; index++) {
				requestThreads.push(() => requestThread(index));
			}

			for (let index = 0; index < (this.opts.thread || 1); index++) {
				locks.push(index + 1);
			}
			let requestFinished = 0;

			const promises: Function[] = [];
			for (let index = 0; index < (this.opts.thread || 1); index++) {
				promises.push(async () => {
					try {
						while (requestFinished < results.length && requestThreads.length > 0 && this.isClose === false) {
							const thread = requestThreads.shift();
							if (thread) {
								const lock = await waitForLock();
								await thread();
								requestFinished++;
								releaseLock(lock);
							}
						}
					} catch (err) {
						console.error(err);
					}
				});
			}

			await Promise.all(promises.map((f) => f()));
		};

		/** 答题线程 */
		await Promise.all([resolverThread(), requestThreadHandler()]);

		this.isRunning = false;
		return results;
	}

	/** 答题结果处理器 */
	uploadHandler(options: {
		// doWork 的返回值结果
		results: WorkResult<E>[];
		// 提交类型
		type: WorkUploadType;
		/**
		 * 是否上传处理器
		 *
		 * @param  uploadable  是否可以上传
		 * @param finishedRate 完成率
		 */
		callback: (finishedRate: number, uploadable: boolean) => void | Promise<void>;
	}) {
		const { results, type, callback } = options;
		if (type !== 'nomove') {
			let finished = 0;
			for (const result of results) {
				if (result.result?.finish) {
					finished++;
				}
			}
			const rate = results.length === 0 ? 0 : (finished / results.length) * 100;
			if (type === 'force') {
				return callback(rate, true);
			} else {
				return callback(rate, type === 'save' ? false : rate >= parseFloat(type.toString()));
			}
		}
	}
}

export class CustomOCSWorker extends CommonEventEmitter<WorkerEvents> {
	opts: CustomWorkOptions;
	isRunning = false;
	isClose = false;
	isStop = false;

	constructor(opts: CustomWorkOptions) {
		super();
		this.opts = opts;
		// 同 OCSWorker：监听器构造时注册一次，避免 doWork 重复调用累积泄漏
		this.once('close', () => {
			this.isClose = true;
		});
		this.on('stop', () => {
			this.isStop = true;
		});
		this.on('continuate', () => {
			this.isStop = false;
		});
	}

	/** 启动答题器  */
	async doWork(options?: { enable_debug?: boolean }) {
		this.emit('start');
		this.isRunning = true;

		const questions = await this.opts.questions?.();

		if (options?.enable_debug) {
			console.debug('开始答题', this);
			console.debug('题目数量: ', this.opts.questions.length);
		}
		const results: SimplifyWorkResult[] = [];

		/** 初始化某题的结果占位 */
		const initResult = (index: number) => {
			results[index] = {
				question: questions[index].text,
				requested: false,
				resolved: false,
				searchInfos: [],
				type: questions[index].type,
				finish: false,
				error: ''
			};
		};

		/** 搜题单题任务：把结果写入 results[index]，搜题失败也记录在结果中（返回 undefined 表示跳过答题） */
		const doSearch = async (index: number): Promise<SearchInformation[] | undefined> => {
			try {
				const infos = await this.opts.answerer(questions[index].text);
				results[index].searchInfos = infos.map((i) => ({
					name: i.name,
					homepage: i.homepage,
					results: i.results.map((r) => [r.question, r.answer, r.extra_data || {}]),
					error: i.error
				}));
				results[index].requested = true;
				this.opts.onResultsUpdate?.(results[index], index, results);
				return infos;
			} catch (err) {
				results[index].requested = true;
				results[index].resolved = false;
				results[index].finish = true;
				results[index].error = err instanceof Error ? err.message : String(err);
				this.opts.onResultsUpdate?.(results[index], index, results);
				return undefined;
			}
		};

		/**
		 * 下一题的搜题任务：与当前题的答题 resolver、间隔 sleep 并行执行，
		 * 参考 OCSWorker 主类的搜题/答题双线程结构，消除"搜题→答题→sleep"完全串行的空转等待。
		 */
		let pendingSearch: Promise<SearchInformation[] | undefined> | undefined;

		for (let index = 0; index < questions.length; index++) {
			/** 强行关闭 */
			if (this.isClose === true) {
				this.isRunning = false;
				return;
			}
			/** 检查是否暂停中 */
			if (this.isStop) {
				await waitForContinuate(this);
			}

			if (results[index] === undefined) {
				// 预取被暂停/关闭跳过时结果占位可能尚未初始化，此处兜底
				initResult(index);
			}
			const infos =
				index === 0 || pendingSearch === undefined ? await doSearch(index) : await pendingSearch;
			pendingSearch = undefined;

			if (infos !== undefined) {
				try {
					const resolved = await this.opts.resolver(infos);
					results[index].finish = resolved.finish;
					results[index].error = resolved.error;
					results[index].resolved = true;
				} catch (err) {
					results[index].finish = false;
					results[index].error = err instanceof Error ? err.message : String(err);
					results[index].resolved = true;
				}
				this.opts.onResultsUpdate?.(results[index], index, results);
			}

			// 当前题答题完毕后立刻启动下一题搜题，与间隔 sleep 并行
			if (index + 1 < questions.length && !this.isClose && !this.isStop) {
				initResult(index + 1);
				pendingSearch = doSearch(index + 1);
			}

			await $.sleep(this.opts.period);
		}
	}
}

/**
 * 等待答题继续（事件驱动）：暂停中时监听 continuate 事件，触发后即刻唤醒，
 * 替代原 200ms setInterval 轮询。监听器在触发/关闭时移除，避免泄漏。
 */
async function waitForContinuate(
	worker: CommonEventEmitter<WorkerEvents> & { isStop: boolean; isClose: boolean }
) {
	if (!worker.isStop || worker.isClose) {
		return;
	}
	await new Promise<void>((resolve) => {
		const onContinuate = () => {
			cleanup();
			resolve();
		};
		// 暂停期间被强行关闭也要唤醒，否则 Promise 永久挂起且监听器泄漏
		const onClose = () => {
			cleanup();
			resolve();
		};
		const cleanup = () => {
			worker.off('continuate', onContinuate);
			worker.off('close', onClose);
		};
		worker.on('continuate', onContinuate);
		worker.on('close', onClose);
	});
}
