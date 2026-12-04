# CalicoPet · 三花猫桌宠

一只安静的像素风三花猫，住在 Windows 桌面上。Electron + TypeScript 实现，支持待机、自由漫游、鼠标跟随、摸头、双击和拖拽抛掷。

当前版本：**0.4.1**，完成依赖安全、运动边界、IPC 权限、主进程拆分、日志恢复、配置迁移和测试门禁优化。完整安装包与便携版已构建并完成本机发布验收。

## 下载与运行

发布目录已提供两种 Windows x64 产物：

| 形式 | 文件 | 适合场景 |
| --- | --- | --- |
| 便携版 | `dist/portable/CalicoPet-portable-0.4.1.exe` | 免安装，双击即用 |
| 完整安装包 | `dist/installer/CalicoPet-setup-0.4.1.exe` | 当前用户安装、开始菜单和桌面快捷方式 |

安装包默认不需要管理员权限。两种形式共用同一套功能；便携版不会在 exe 旁写配置，配置仍保存在当前用户目录中。

GitHub 下载：[CalicoPet v0.4.1 Release](https://github.com/CiQian233/desktop-pet/releases/tag/v0.4.1)。校验文件位于 `dist/release-v041/SHA256SUMS.txt`，并随 Release 上传。

当前发布物为**未签名**（NotSigned），Windows 可能显示 SmartScreen“未知发布者”；可使用 SHA-256 核对下载完整性。

## 基本操作

| 操作 | 行为 |
| --- | --- |
| 单击猫身体 | 摸头 |
| 快速双击 | 生气 |
| 长按约 180ms 或移动超过阈值后拖动 | 拎起并移动；松手后落下 |
| 右键猫身体 | 打开快捷菜单（暂停、隐藏、设置、退出） |
| 托盘左键 | 显示隐藏的桌宠；已显示时摸头 |
| 托盘右键 | 打开同一快捷菜单 |

设置中心包含七个分页：

- 行为：待机 / 漫游 / 跟随、三档速度、暂停、开机自启、猫咪名字和性格；随机自然动作开关、三档频率与七动作手动预览。
- 声音：说明当前声音能力；v0.4.0 不播放音效，不展示无效开关。
- 免打扰：隐藏桌宠、气泡总开关和独立随机闲聊开关。
- 性能：电池供电时降低更新频率。
- 插件：查看并打开本地目录，不执行目录代码。
- 外观：2× / 3× / 4× / 6× 倍率、显示器与窗口置顶。
- 关于：版本与项目地址。

气泡支持时段台词、性格措辞、启动迎接和默认约 3–5 分钟的低频闲聊；尾部会随上下位置和左右边缘调整，时段标签显示具体时间。七种动作经 A/B/C 动态预览由用户选定，随机小动作不会抢占拖拽姿态。设置中心可关闭随机动作、选择较低 / 标准 / 较高频率，并手动预览全部七款动作；保存与开机自启均展示真实执行结果。

暂停会冻结动作和移动，但仍可打开菜单。隐藏、锁屏和系统休眠使用独立运行时状态，不会改写保存的暂停设置。

## 显示与穿透

桌宠使用**跟随猫咪的小型透明窗口**，不是整屏覆盖层。主进程使用内容区坐标同步窗口，渲染器忽略过期位置回传，避免高 DPI 和快速移动时重画旧位置。

运行时直接加载 76×68 原生帧，并把目标矩形取整到物理像素。全部动画帧在最终栅格上使用**单层、连续、统一深黑色外描边**：八邻域外扩补齐斜角，且只描与画布外部连通的轮廓，不在内部封闭空隙添加黑点；内部毛色、五官和浅色胡须保持不变。每帧在恒等设备像素变换下清除整个 backing store，避免高 DPI 只清除部分画布而叠加旧帧；主画布与蒙版画布统一 CPU 光栅化路径。

Windows 上通过原生窗口形状让透明区域向后方窗口穿透；猫身体仍可点击。轮廓更新保留少量安全边距，避免呼吸、挤压和 DPI 舍入裁掉像素。

“自动选择显示器”会在保存位置、当前窗口、鼠标所在屏和主屏之间选择有效工作区；固定显示器模式则限制在所选屏幕。漫游保持在单个工作区，跟随和拖拽可按指针位置切换工作区。

## 低打扰与恢复

- 隐藏、锁屏和系统休眠期间停止运动循环，恢复时重置计时。
- 隐藏时停止跟随模式的全局鼠标轮询。
- 电池供电且开启省电时，运动更新目标从 60Hz 降为 30Hz。
- 渲染进程异常退出时，一分钟内最多自动恢复两次。

配置保存在 `%APPDATA%\CalicoPet\pet-config.json`，并维护 `pet-config.json.bak` 已知良好备份。主配置损坏时会从备份恢复，损坏文件保留为带时间戳的 `.corrupt` 文件。运行日志保存在同目录的 `pet.log`，超过 1 MB 时会截断重写；测试使用独立配置目录，不读写真实用户配置。

## 从源码运行

要求：Windows、Node.js 22.12+、npm。只有重新导出像素素材时才额外需要 Python、NumPy 和 Pillow，普通构建与运行不需要 Python。

```powershell
npm ci
npm run dev
```

常用命令：

```powershell
npm run build          # TypeScript 构建与资源同步
npm run check          # 源码文本与敏感路径检查
npm run test:unit      # 配置、控制器、动画器与台词单元测试
npm run audit:deps     # 官方 registry 依赖安全审计
npm run audit:assets   # 全部 103 帧边界、调色板、轮廓、引用与过渡阈值
npm run audit:transitions # 原 83 张选定关键帧原生/六倍源图哈希保留检查
npm run smoke          # 启动、自检、退出
npm run verify         # 完整行为矩阵
npm run watch          # 主进程与渲染进程 TypeScript 并发 watch
npm run pack:all       # 便携版 + NSIS 安装包
```

`verify` 会启动真实 Electron 窗口。也可用 `scripts/verify-behaviour.ps1 -Only <用例名>` 运行单项；`scripts/verify-native-shape.ps1` 使用 Windows `WindowFromPoint` 验证原生命中。矩阵会逐项写入 `results/<用例>.json`、`summary.json` 和 `summary.txt`。

当前开发链为 Electron 45.4.1、electron-builder 26.18.0、TypeScript 5.9.3；构建链固定使用 `cross-spawn 7.1.2` 与 `tar 8.1.2`，官方 npm audit 为 0 条已知公告。

## 项目结构

```text
src/main/                 主进程、托盘、配置及各窗口 preload 安全桥
src/main/test-probe.ts    仅在自动化运行时按需加载的行为探针
src/shared/               主进程与渲染层共享的配置类型
src/renderer/             渲染、动画、行为、输入与像素遮罩
src/settings/             独立设置中心
src/bubble/               独立穿透气泡窗口
art/sprites/chibi-hd/     14 组、103 帧原生动画及来源图（含 20 张新增过渡帧）
assets/                   应用页面和托盘图标
scripts/                  构建、测试、打包与发布辅助脚本
.github/workflows/        Windows CI 与 Release 流程
docs/                     项目日志、审查记录和签名说明
changelog/                当前及后续版本更新日志，命名为 vX.Y.Z.md
```

应用使用 `contextIsolation`、关闭 `nodeIntegration`，渲染进程通过最小 IPC 桥访问能力。用户原始照片不参与打包。

## 验证与边界

v0.4.1 已通过单元测试 **12/12**、开发版及便携发布内容 **34/34** 行为矩阵、103 帧素材与过渡保留审计、Windows 原生命中、便携启动与临时目录清理，以及安装版隔离安装/启动/卸载验收；官方依赖审计为 **0 条公告**。详见 `changelog/v0.4.1.md` 和 `dist/release-v041/verification-summary.json`。

本机自动环境只有一块物理显示器，真实双屏热插拔、混合 DPI，以及真实拔电、锁屏和休眠仍需硬件人工验收；相关自动测试覆盖坐标策略和受控状态切换。自动更新尚未实现。

## 许可

MIT，见 `LICENSE`。
