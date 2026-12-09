import { $elements } from 'easy-us';

export type ThemeMode = 'auto' | 'light' | 'dark';

/** 判断当前主题模式实际是否为深色 */
export function isDarkTheme(mode: ThemeMode): boolean {
	if (mode === 'dark') return true;
	if (mode === 'light') return false;
	return typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches === true;
}

/**
 * 将主题模式写入 ShadowRoot 宿主元素，驱动 custom.less 中的 :host([data-ocs-theme]) CSS 变量切换。
 * 覆盖主容器、弹窗、tooltip、气泡与悬浮操控条。
 */
export function applyTheme(mode: ThemeMode = 'auto'): void {
	const root = $elements.root as ShadowRoot | HTMLElement | undefined;
	if (!root) return;
	const host = 'host' in root && root.host ? root.host : root;
	if (host instanceof HTMLElement) {
		host.setAttribute('data-ocs-theme', mode);
	}
}
