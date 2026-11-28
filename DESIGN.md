version: 5.0
name: MStor Desktop
source: macOS 桌面应用（替换 Atelier Studio）
primary: '#0a7aff'
surface: '#ffffff'
canvas: '#e9e9ec'
ink: '#1d1d1f'
line: '#e3e3e6'
radius-card: 12
radius-panel: 14
space-base: 4
---

# MStor DESIGN.md

## Concept

**MStor Desktop**：MStor 被当作一个跑在浏览器里的 macOS 应用。外面是桌面，里面是一扇窗：38px 标题栏带三个真实可用的信号灯，46px 统一工具栏，半透明侧栏（vibrancy）承接导航，内容区是纯白表面。它不模仿 macOS 的装饰，而是继承它的**结构**：小控件、紧节奏、材质分层、系统蓝选中。

旧世界（Atelier Studio 的暖瓷白与陶土主色、Signal Desk 的深色命令轨）已整体替换，不再保留其色值、圆角与阴影。

## Color

- 桌面 `#e9e9ec`，冷灰渐变只为让窗口浮起来；窗口 `#ffffff`；侧栏 `rgb(246 246 248 / 0.72)` + 30px 背景模糊。
- Text：`#1d1d1f` / `#545458` / `#636368`（三级，全部 ≥4.5:1）。
- Line：`#e3e3e6` / `#c9c9ce`；控件底 `#ffffff` + `rgb(0 0 0 / 0.12)` 描边。
- Accent：系统蓝 `#0a7aff`，hover `#0063d1`，文字 `#0b5ecf`，选中底 `rgb(10 122 255 / 0.14)`。
- 状态：Positive `#1f8a3b`、Caution `#b26a00`、Critical `#d70015`；只表达状态，不做装饰。
- 暗色：桌面 `#131315`、窗口 `#2c2c2e`、侧栏 `rgb(38 38 41 / 0.72)`、Ink `#f5f5f7`、Accent `#0a84ff`。

## Materials

材质的职责是**区分层级**，不是做效果：

| 材质 | 用途 | 实现 |
|---|---|---|
| `.desktop` | 桌面底 | 冷灰渐变，一次性，不进内容区 |
| `.window` | 窗口 | 圆角 12、`--shadow-window`、hairline 外描边 |
| `.titlebar` | 标题栏 | 窗口色的 72% 混合，1px 分隔 |
| `.toolbar` | 统一工具栏 | 76% 混合 + 20px 模糊 |
| `.sidebar-material` | 侧栏 | 半透明 + 30px 模糊 + 右侧 1px |
| `.content-surface` | 内容 | 纯色，无模糊 |

禁止在内容区再加模糊、渐变或玻璃卡片；模糊只属于上面三个结构类。

## Typography

- UI 字体：`-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter Variable", sans-serif`（macOS 用 SF，其它平台退到 Inter）。
- 基准 13px / 1.35；辅助 12px；说明 11px；页面标题 17–20px semibold；标题栏 13px semibold。
- 负字距 `-0.003em`；数字、大小、计数一律 tabular-nums。
- 中文文案：对象 + 状态 / 动作 + 结果；空态给下一步，不做营销。

## Spacing·Density

4px 基准；控件高 28（小号 24），行高 32（紧凑 26，触屏 44），工具栏 46，标题栏 38，侧栏 232。列表内边距 8–10，窗口内边距 12–16。

## Layout

- 桌面窗口居中，四周留 22px；宽度 < 900px 时窗口铺满、无圆角。
- 窗口 = 标题栏 → 工具栏 → 横向两栏（侧栏 + 内容）→ 状态栏。
- 内容区是唯一滚动容器（状态栏常驻底部），长表格在内容区内滚动。
- 侧栏可被黄灯收纳；收纳后内容占满窗口。

## Components

- **Traffic lights**：12px 圆点，红=关闭窗口（可重开）、黄=收纳侧栏、绿=最大化；全部有 `aria-label` 与真实行为，禁止只画不发光的假信号灯。
- **Toolbar**：左侧当前空间与身份，右侧全局搜索、通知；按钮 28px。
- **Segmented control**：`--control-fill` 底、2px 内边距、当前段白底 + hairline 阴影；用于列表/网格切换。
- **Search field**：28px 高、圆角 7、内阴影；聚焦时 3px 蓝色光晕。
- **Row**：32px 高、圆角 6、整行选蓝；hover 只变底色；文件名 13px，元数据 11px 三级灰。行内次要操作（复制链接、分享）在桌面端 hover / 选中时出现，主操作永远经双击、右键菜单或批量条可达——不允许把核心动作藏在 hover 里。
- **Filter chips**：用分段控件（`.segmented`）承载，而不是彩色胶囊墙；每组独立、当前项为白底描边。
- **List header**：26px，11px 三级灰，底部 1px 分隔。
- **Sheet/Dialog**：14px 圆角、浮动阴影、`anim-sheet` 入场；不做全屏遮罩的深色命令轨。
- **Empty state**：说明当前目录状态，并给出上传/新建的下一步。

## Motion

120ms hover、160ms 状态、220ms 浮层；只动颜色、透明度与 1–2px 位移。禁止 spring/bounce/hover scale；`prefers-reduced-motion` 全部归零。

## Browser surfaces

选区 `--selection-bg`、光标 `--accent`、滚动条 11px 圆角、焦点环 3px 系统蓝 45%、链接下划线偏移 2px、表格数字 tabular-nums。浏览器默认控件（checkbox、caret、selection）必须取语义令牌，这是「做过设计」的最便宜信号。

## Voice

像 macOS 的对话框：说清对象、动作与后果，不解释自己。「文件实际大小与声明不符」这类错误必须给出恢复路径。

## Anti-patterns

- 假 chrome：没有行为的信号灯、装饰性标题栏。
- 内容区玻璃拟态、彩色光晕、渐变文字、霓虹描边。
- 全宽卡片墙与「图标 + 标题 + 说明」的同尺寸卡片作为页面结构。
- 桌面端 44px 行高（只在触屏媒体查询里放大）。
- 纯颜色表达状态；hover 才可见的核心动作。
