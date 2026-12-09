import { Project, $ui, $store } from 'easy-us';
import { CXProject } from './projects/cx';
import { BackgroundProject } from './projects/background';
import { CommonProject } from './projects/common';

/** 全局禁用悬浮提示气泡：easy-us 内部（配置元素/窗口标题栏等）与本项目代码均经 $ui.tooltip 挂载，
 * 统一替换为直通函数即可整体去除，无需逐处删除调用 */
const noopTooltip = (el: HTMLElement) => el;
($ui as any).tooltip = noopTooltip;

/** 导出所有的 OCS 核心模块 */
export * from '@ocsjs/core';
/** 导出启动函数，以及全局对象 */
export { start, $elements, $store } from 'easy-us';
/** 导出本包的核心脚本工程，开发者调试的时候使用 BackgroundProject 中的注入脚本，访问脚本 window 上下文 */
export { BackgroundProject } from './projects/background';
export { CommonProject } from './projects/common';
export { CXProject } from './projects/cx';
export { RenderScript } from './render';
export { logoSvg } from './utils/ui';
export { startDeepSeekBridge } from './projects/deepseek-bridge';
export {
	setAnswererDeviceFlowProvider,
	getAnswererDeviceFlowProvider,
	loadDeviceFlowTokens,
	clearDeviceFlowTokens,
	refreshDeviceFlowTokens,
	getValidDeviceFlowAccessToken
} from './utils/answerer-device-flow';
export type { AnswererDeviceFlowProvider, DeviceFlowTokens, DeviceCodeInfo } from './utils/answerer-device-flow';
export {
	createDeepSeekAnswererWrapper,
	isDeepSeekAnswererWrapper,
	deepSeekAnswererHandler,
	probeDeepSeekBridge,
	DEEPSEEK_ANSWERER_NAME,
	DEEPSEEK_ANSWERER_URL
} from './utils/deepseek-answerer';
export type { DeepSeekTask, DeepSeekResult } from './utils/deepseek-answerer';

/**
 * 【已回滚】曾尝试仅在 dev 版注册 BackgroundProject 以节省生产开销，但其 render/dev/data
 * 脚本被主流程深度耦合（边缘最小化、调试开关、题库缓存展示等 30+ 处引用），
 * official 版不注册会导致 cfg 未初始化、运行时多处异常，故恢复为始终注册。
 */
export function definedProjects(): Project[] {
	return [CXProject, CommonProject, BackgroundProject];
}

/**
 * 让所有脚本面板的提示区默认折叠。
 * easy-us 内部默认展开，这里仅在用户从未手动切换过时写入 false，
 * 已经保存过展开偏好的用户不受影响。
 */
export function collapseNotesByDefault() {
	const storedKeys = new Set($store.list());
	for (const project of definedProjects()) {
		for (const script of Object.values(project.scripts)) {
			const key = `_notes_expanded_${script.fullName()}`;
			if (!storedKeys.has(key)) {
				$store.set(key, false);
			}
		}
	}
}
