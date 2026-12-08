# AGENTS.md — AI 编码代理指南

本文件供 AI 编码代理（Claude Code、OpenCode 等）在本仓库工作时参考。

## 项目概述

**ocsjs-remix**：基于上游 [ocsjs](https://github.com/ocsjs/ocsjs) 裁剪的精简版油猴脚本，**仅保留超星（学习通 / chaoxing.com）平台**，其余平台（智慧树、智慧职教、继续教育、i 课程、雨课堂）已删除。额外接入了 DeepSeek AI 网页答题桥接。

- 语言：TypeScript（strict 模式），发布产物为用户脚本（UMD + userscript 包装）
- 包管理：**pnpm**（workspace，严格 node_modules 布局）
- Node 版本：CI 用较新版本，本地开发任意 ≥16 均可

## 仓库结构

```
packages/
  core/       # @ocsjs/core：与平台无关的核心库（OCSWorker 答题引擎、题库请求、字体解密接口等）
  scripts/    # @ocsjs/scripts：平台逻辑与工具（主要工作区）
    src/projects/cx.ts          # 超星平台全部逻辑（唯一保留的平台）
    src/projects/common.ts      # 通用面板/设置/题库配置 UI
    src/projects/background.ts  # 调试后台、题库缓存、日志
    src/utils/                  # 工具：work.ts(答题封装)、deepseek-answerer.ts(AI 桥)、font-decrypt/ 等
    src/index.ts                # 导出入口（definedProjects 在此组装）
    entry.js / entry.common.js  # 用户脚本入口（主版 / 全域名通用版，按域名分流 OCS 与 DeepSeek 桥）
    src/projects/deepseek-bridge.ts # DeepSeek 网页答题应答端（注入 chat.deepseek.com，与 deepseek-answerer.ts 配对）
    assets/less / assets/css    # 样式源码与编译产物
  utils/      # @ocsjs/utils：userscript 头部构建器（createUserScript/createMetaFile）
scripts/      # Node 构建脚本（gulp）：build-core.js(完整构建)、build-style.js(样式)、dev-core.js(开发)
tests/        # 答案解析器测试（resolver.test.ts，构建时自动运行）
dist/         # 构建产物（gitignore）
```

## 常用命令

```bash
pnpm install                 # 安装依赖

# 类型检查（必须全绿后再提交）
node node_modules/typescript/bin/tsc --noEmit -p packages/utils/tsconfig.json
node node_modules/typescript/bin/tsc --noEmit -p packages/core/tsconfig.json
node node_modules/typescript/bin/tsc --noEmit -p packages/scripts/tsconfig.json

# 完整构建（产物在 dist/：ocs.user.js、ocs.common.user.js、ocs.meta.js、style.css、index.js、core.js）
# 注意：本地 pnpm 环境需要把 .bin 加入 PATH（CI 用 npm hoist 无此问题）
$env:PATH = (Resolve-Path 'node_modules\.bin').Path + ';' +
            (Resolve-Path 'packages\core\node_modules\.bin').Path + ';' +
            (Resolve-Path 'packages\scripts\node_modules\.bin').Path + ';' + $env:PATH   # PowerShell 示例
node node_modules/gulp/bin/gulp.js -f scripts/build-core.js

# 仅构建样式
node scripts/build-style.js

# 开发模式（vite watch + 样式 watch + dev 用户脚本生成）
pnpm dev

# 答案解析器单测
pnpm test
```

构建路径由 `.env` 文件控制（均被 gitignore）：根目录 `.env` 的 `BUILD_PATH`（默认 `../dist`，相对 `scripts/`）、`packages/core/.env` 与 `packages/scripts/.env` 的 `VITE_BUILD_PATH`（默认 `../../dist`，相对各包目录）。

## 代码约定

- **tab 缩进、单引号**（prettier + eslint 强制，提交前 husky 会跑 lint）
- **注释用中文**，解释"为什么"而不是"是什么"
- 与周围代码风格保持一致；新文件放在符合现有分层的位置

## 架构约束（改动前必读）

1. **core 包必须保持平台无关**。平台逻辑（选择器、域名、业务流程）只允许出现在 `packages/scripts/src/projects/`。
2. **题库体系**：`AnswererWrapper`（core/interface.ts）是题库配置的统一格式，`defaultAnswerWrapperHandler` 走 HTTP；特殊答题器（如 DeepSeek 桥接 `deepseek://` 前缀）在 `utils/work.ts` 的 `searchWithAnswerers` 分流。新增特殊答题器时：检测函数 + 分流 + 探针（`utils/ui.ts` probeAnswerer）三处都要接。
3. **DeepSeek 桥接协议**：`utils/deepseek-answerer.ts`（OCS 侧，发任务）与 `projects/deepseek-bridge.ts`（应答端，运行于 chat.deepseek.com，入口按域名分流）是协议两端（GM 存储键 `OCS_DS_TASK_V1`/`OCS_DS_RESULT_V1`），**任何一侧的协议改动必须同步另一侧**，并保持对旧格式的向后兼容。主脚本 `@match` 同时覆盖超星与 chat.deepseek.com（见 scripts/build-core.js 的 match 配置）。
4. **definedProjects()**（`scripts/src/index.ts`）决定哪些平台生效；已删除的平台不要恢复。
5. **GM 存储写入要节制**：GM_setValue 是全量序列化，大对象（缓存、日志）必须用 tab 域存储 + 防抖，参考 `background.ts` 的 QuestionCache 实现与 `font-decrypt/ref-table.ts` 的"为何不用 GM 存储"注释。
6. **轮询优先换 MutationObserver**：DOM 等待一律用 MO（参考 `utils/font-decrypt/decryptor.ts` 的既有模式），命中后必须 `disconnect()`；跨 iframe 变量等无法 MO 的场景才允许轮询，且必须带退避和超时上限。

## 验证清单（提交前）

- [ ] 三个包 tsc 零错误
- [ ] `gulp -f scripts/build-core.js` 完整构建成功（含 resolver 222 项单测）
- [ ] 产物冒烟：`dist/index.js` 可被加载（Node 下需 DOM shim，见 scripts/build-core.js 的 browser-env 用法）、UMD 全局 `OCS` 导出完整、`startDeepSeekBridge` 在导出列表中

## 已知坑

- pnpm 严格布局下，根目录脚本 `require('dotenv')` 等需要依赖已加入根 devDependencies（dotenv 已加）；子进程调用 CLI（tsx/vite/less）需要 PATH 含对应 `.bin`
- `assets/less/style.less` 引入 easy-us 基础样式走 pnpm 软链路径 `../../node_modules/easy-us/...`，npm 扁平布局下不兼容（本仓库按 pnpm 布局维护）
- Node 直接 `require('dist/index.js')` 会因缺少 DOM 全局报错（浏览器 bundle 固有限制），验证导出需 browser-env 或 DOM shim
- 构建产物禁止提交（dist/ 已 gitignore）；`.env`、`.DS_Store` 均已 gitignore
