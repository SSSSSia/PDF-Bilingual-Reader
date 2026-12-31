# PDF 双语对照阅读器

本地优先的 PDF 双语阅读与翻译桌面软件，支持左右对照、译文紧跟、原版对照和排版对照 PDF。

**[下载 Windows x64 安装包](https://github.com/SSSSSia/PDF-Bilingual-Reader/releases/latest)**　一般用户选择 EXE，需要 Windows Installer 时选择 MSI。任选一种即可。可用同页的 `SHA256SUMS.txt` 核对下载文件。

**核心能力一览**：

- 📖 **四种阅读模式**（工具栏分「重排版」「原版PDF」两组）：重排版·左右对照 / 重排版·紧跟 / 原版PDF·原版对照（pdfjs 像素级原样渲染 + 已译块高亮 + 点击看译文浮层，公式/图表/复杂版式零损失）/ 原版PDF·左右对照（BabelDOC 排版对照 PDF 应用内阅读）
- 🔬 **论文重排**　1.1.0 安装包内置 PP-DocLayoutV3，识别题名、章节、段落和阅读顺序，并结合 PDF 书签及文字行坐标校对。整篇处理可使用 PaddleOCR-VL 识别公式和正文，校验不通过时尝试本地提取。
- 🗂 **文献库与多会话**支持文件夹归类、重命名、全库正文检索和批量排队。添加时把 PDF 复制到应用数据目录，后台翻译时可以继续读其他文献。
- 🔎 **阅读工具**提供章节目录、双语搜索、页码跳转、四色批注、笔记导出、译文版本切换、缺段补译和带出处的论文问答。
- **重排阅读**　紧跟模式将译文排在原段下方，用细点线区分。左右对照按段对齐，阅读区过窄时自动上下排列。普通插图居中展示一次，可点击放大，按 Esc 返回。引用年份与图号的着色仅用于阅读提示。
- **待译提醒**　独立邮箱、网址、DOI 及其附带的页码范围自动保留原文，重开旧文献也生效。其他缺译段落在「阅读工具 → 翻译」中可点「忽略」或「全部忽略」，在「保留原文」下可恢复。手动设置按本机文献和译文版本分别保存，跳过的段落不计入翻译进度和补译请求。
- **补跑重排**　从原版对照启动重排翻译后，在原文献标签上查看进度，切换文献不影响后台任务。失败可在原标签重试。
- **公式与译表**　新版重排 v26 在双栏、公式和正文区域能完整核对时，按栏提取，独立公式连同编号居中保留一次。旧译文遇到公式乱码时可利用原 PDF 和已有版面缓存校正显示，点击「查看原分段」可核对旧译文。表格左边保留原表，右边可按需点击「翻译此表」，生成译表会调用当前配置的翻译服务。
- 📄 **BabelDOC 排版对照 PDF**：一键生成原版排版+译文的对照 PDF（随包内置运行时，开箱即用；单并发排队 + 实时进度）；**上传时可选「原版对照」模式**（添加文章页内选择）——跳过重排版直接生成对照 PDF（版式还原更稳，仅英→中），此类文档在文献库带「对照」角标、阅读页为单一对照形态
- 🧮 **公式全家桶**：提取期公式占位符保护 → KaTeX 渲染；公式密集块可按需「式」按钮 → 视觉模型转 LaTeX（块级缓存幂等）
- 📊 **图表处理**：图表区域检测与快照嵌入（caption 边界收夹防吞正文）；表格按需「译」按钮生成**译制图**（保留原排版，表内文字译成中文）
- 🈯 **翻译质量工程**：术语表两遍法、批翻减半重试、回声/融合译文三层层层设防、块级手动重译、提示词版本化
- 💾 **内容寻址缓存**：同一段文字/同一页提取/同一公式全局只算一次，重开文档秒出；版本号熔断让算法升级自动失效旧缓存
- 🛠 桌面级体验：页面缩略图导航、暗色模式、拖拽上传、单实例守卫（重复启动自动聚焦已有窗口）、导出双语 Markdown / 排版对照 PDF、中文排版修正（斜体转粗体）、链接外部浏览器打开
- ☁️ **模型与费用**　重排预览在本机运行。视觉 OCR 和翻译使用配置的 API，可能计费。BabelDOC 生成排版对照 PDF 时仍可能需要单独下载版面权重。

> 适合个人本地使用。可先离线阅读 PDF，使用在线翻译时再配置对应服务。
>
> 🇨🇳 国内访问：仓库同步托管于 [Gitee 镜像](https://gitee.com/sssssia/pdf-bilingual-reader)；安装包体积较大，请到 [GitHub Releases](https://github.com/SSSSSia/PDF-Bilingual-Reader/releases) 下载。

---

## 阅读工具与批量翻译

以下功能包含在 [1.1.0 安装包](https://github.com/SSSSSia/PDF-Bilingual-Reader/releases/tag/v1.1.0) 中。

- **本地阅读**　在文献库点「本地阅读」选择 PDF，或在「添加文章」选同名方式。无需 API Key，单篇进入原页精读，多篇按顺序添加并汇总结果。同一份 PDF 沿用原记录，原名、归档和译文保留。之后可在文献卡片「⋯ → 开始翻译」选择翻译方式。
- **文内导航**　在原页精读点「目录与查找」跳到 PDF 书签或识别出的章节。按 `Ctrl+F` 查找 PDF 文字层，`Enter` 和 `Shift+Enter` 前后切换，点「返回第 … 页」回到原段落。单页和连续阅读均可用。详见[阶段 19 说明](docs/阶段19-本地阅读与文内导航.md)。

- **找文章和段落**　在文献库输入关键词，点「搜全库正文」查询本地重排版原文及当前译文。阅读时按 `Ctrl+F` 搜索当前文献，`Enter` / `Shift+Enter` 跳到下一个或上一个匹配段落。点击「阅读工具」可按章节或页码跳转。
- **阅读侧栏**　在「阅读工具」切换目录、搜索、批注、翻译和问答。页码跳转在「目录」里。拖动侧栏右边缘调宽，双击还原，关闭再打开时回到刚才的工具。
- **先看重排效果**　打开「阅读工具 → 目录 → 预览重排」，左侧显示 PDF 原页，右侧按顺序列出标题和段落。两边可点击互相定位，支持翻页和放大原页。预览使用本地文字层和可用的版面模型，无需 API Key，不改动旧译文。扫描页和整篇翻译的区别见[阶段 16 说明](docs/阶段16-重排版与阅读顺序.md)。
- **原页精读**　从阅读器顶栏点「精读」，或在文献库点「⋯ → 原页精读」。可逐段对照 PDF、查看图表和公式、切成单栏并调节字号。打开和翻页都在本机完成。能确认原文对应关系时显示已保存的译文，缺译处可以手动翻译本段或选文。手动翻译可能消耗 API 额度，详见[阶段 17 说明](docs/阶段17-原页对照精读.md)。
- **连续阅读**　在多页文献的「原页精读」中点「连续阅读」，右侧可以跨页滚动，左侧跟随当前段落。跨页段落上方可切换到两张原页，点「拆开段落」可分别阅读。遇到符号提取不全的行内公式，能核实范围时显示原图片段。详见[阶段 18 说明](docs/阶段18-连续精读与跨页衔接.md)。
- **划词翻译**　在重排版或带可选文字的排版对照 PDF 中选中文字，点浮动工具条上的「翻译」查看结果，可复制或加入批注。每次最多 2000 字，使用当前翻译服务和语向，可能消耗 API 额度。划词结果单独缓存，不覆盖正文译文。
- **高亮与批注**　在「原页精读」中拖选左侧 PDF 文字或右侧原文、译文，点「高亮」或旁边的箭头选择颜色。点「批注」记录想法，用 `Ctrl+Enter` 保存。连续阅读可跨段、跨页选取同一种语言。点「笔记」按颜色或关键词筛选，点击摘录回到对应页。普通阅读器和精读共用一份笔记，位置无法核实时保留摘录和页码。
- **导出笔记**　在「笔记 → 导出」选择带批注的 PDF 副本或 Markdown。PDF 会保留原书签，能确认字框的原文写成高亮，译文和没有可靠位置的摘录写成便签。请选择一个新文件名。标记和导出均可离线使用，详见[阶段 20 说明](docs/阶段20-精读高亮与批注.md)。
- **正文检索**　全库正文检索和问答需要重排版。只有原文或排版对照 PDF 时，可以在「原页精读」里直接查找 PDF 文字层。
- **翻译**　在设置里每行填写一条 `原词 = 译法`。已有文献要应用新版布局，可在文献库菜单选「重新翻译 → 重排版」。匹配的段落复用译文，分段变化或缺失的内容可能产生 API 费用。在「阅读工具 → 翻译」可切换已保存的新旧重排版本。相同重排算法和配置下再次翻译会更新对应版本。补译仅提交缺失段落，需使用该版本对应的模型。
- **问答**　自动匹配没有命中时暂停发送，可换关键词或手动选择最多 8 段。先展开核对原文，再点「发送问题」。问题和摘录会提交给当前翻译服务，可能消耗 API 额度。点击引用可跳回原文核实。
- **批量导入**　选择重排版，选中或拖入多份 PDF，确认后按顺序处理。等待项保存在本机，刷新或重开后先暂停，确认后再继续。提交状态不明的文献请先在文献库核对，恢复队列会跳过这一篇。
- **中断与恢复**　短时断线会自动重连。后台任务已中断时，在文献库「⋯」菜单点「继续翻译」或「重试翻译」。重排版可复用配置匹配的缓存，尚未保存的内容可能再次计费。排版对照找不到匹配的成品时需重新生成。
- **离线阅读**　无需 API Key 即可打开已缓存的文献、搜索、批注和导出。服务不同的同名模型分别保存译文。无来源记录的旧版本可只读打开，首次按新配置翻译可能产生费用。
- **用量与存储**　在「设置 → 用量统计与本地数据」查看库内原件、批注和缓存大小。桌面端可确认清理超过 24 小时的缓存临时文件。填写输入与输出的每百万 Token 单价即可估算费用。统计从此版本开始，限 OpenAI 兼容翻译服务成功返回的用量，未返回用量的请求单列，不含 OCR 与排版对照。

## 离线备份与恢复

桌面端打开「设置 → 用量统计与本地数据」，选择「备份到 ZIP」或「恢复到空目录」。先等翻译和导入结束，操作中保持应用打开并暂停编辑。恢复不会自动切换当前文献库。

使用命令行时先退出应用，再从源码目录用 Python 3.11+ 运行。以下 PowerShell 示例先备份默认文献库，再恢复到独立的空目录以便检查。

```powershell
python scripts/library_backup.py backup --data-dir "$env:APPDATA\pdf-reader" --archive "D:\Backup\library.zip"
python scripts/library_backup.py restore --archive "D:\Backup\library.zip" --data-dir "D:\Restored\pdf-reader"
```

归档须使用库外的新文件名。恢复仅接受空目录或不存在的目录，示例不会自动切换桌面应用的数据目录。迁移时请先保留旧库，在新机器首次启动前恢复至应用实际使用的目录。请核对命令行列出的缺失文件警告。

ZIP 包含库内 PDF、索引、文件夹、翻译缓存、版本与批注，含私人内容，请妥善保存。应用配置、API Key、日志、用量统计、单价、浏览器阅读位置和等待队列不随库迁移。恢复后需另行配置服务和个人术语表。

## 应用一览

### 原版PDF·原版对照 —— 公式/图表/复杂版式零损失

pdfjs 像素级渲染原页面，已译块蓝色高亮；点击任意段落弹出译文浮层：

![原版PDF·左右对照：原版页面与整页中文对照](pic/原版PDF-左右对照.png)

![原版PDF·点击翻译：点击高亮段落查看译文浮层](pic/原版PDF-点击翻译.png)

### 重排版双语 —— 左右对照（亮/暗色）与紧跟

| 左右对照 · 亮色 | 左右对照 · 暗色 |
|:---:|:---:|
| ![重排版·左右对照（亮色）](pic/重排版-左右对照（亮色）.png) | ![重排版·左右对照（暗色）](pic/重排版-左右对照（暗色）.png) |

紧跟模式：原文段下嵌入译文，单栏沉浸阅读：

![重排版·紧跟模式](pic/重排版-紧跟模式.png)

### 文献库 —— 上传即入库，多会话阅读

![文献库：已翻译文章持久化、文件夹归类](pic/主页1.png)

![上传即翻译：标题栏与卡片实时进度](pic/主页0-上传.png)

### 导出 —— 双语 Markdown / 原版对照 PDF

| 应用内导出菜单 | 对照 PDF 可用任意阅读器打开 |
|:---:|:---:|
| ![导出菜单：Markdown 译文 / PDF 原版对照](pic/支持导出.png) | ![导出的对照 PDF 在 WPS 中打开](pic/导出PDF效果.png) |

![导出的双语 Markdown](pic/导出Markdown效果.png)

### 设置 —— 填入 SiliconFlow API Key 即可使用

![设置页：OCR 与翻译共用 Key，免费小模型即可](pic/设置页.png)

---

## 技术栈

| 层 | 技术 |
|----|------|
| 桌面壳 | Tauri v2（Rust） |
| 前端 | React 18 + TypeScript 5 + Vite 5 + Tailwind CSS 3 + Zustand 4 |
| 公式渲染 | remark-math + rehype-katex（KaTeX） |
| 原版模式 | pdfjs-dist（canvas 逐页渲染 + 坐标 overlay） |
| 后端 | FastAPI（Python 3.11+），以 Tauri **sidecar** 形式内嵌随安装包分发 |
| PDF 解析 | PyMuPDF + pymupdf4llm（文本层优先，扫描页混合 OCR） |
| 版面模型 | 可选 PP-DocLayoutV3 排序模型，兼容 DocLayout-YOLO。使用独立的 BabelDOC 运行时进程 |
| OCR | SiliconFlow `PaddlePaddle/PaddleOCR-VL-1.5`（文档解析 VLM，整页/公式块/表格通用） |
| 排版对照 PDF | [BabelDOC](https://github.com/funstory-ai/BabelDOC) 0.6.4（独立 venv 随包捆绑） |
| 翻译 | SiliconFlow（OpenAI 兼容 `chat/completions`），provider 抽象可扩展（deepl/google 占位待实现） |

架构数据流：

```
React 前端 (src/)
   │  invoke (Tauri 命令) / HTTP 双模桥接 (bridge.ts)
   ▼
Rust 壳 (src-tauri) ── reqwest ──► FastAPI 后端 (127.0.0.1:8000)
                                    │  pipeline: 提取→切块→翻译→回填
                                    │  ├─ 文本层提取 (PyMuPDF) + 扫描页 OCR
                                    │  ├─ 数字页主路径：区域快照+遮罩 →
                                    │  │   PaddleOCR-VL 整页结构化解析 →
                                    │  　  交叉校验（查全率×精确率）→ 降级兜底
                                    │  ├─ 布局分析：版面区域、阅读顺序、PDF 书签与字形 +
                                    │  │   双栏重排/跨页合并/块级 bbox
                                    │  └─ 缓存：OCR 层 / 译文层 / 公式层（内容寻址）
                                    │  HTTPS + Bearer Key
                                    ▼
                          SiliconFlow API（OCR：PaddleOCR-VL / 翻译：LLM）
```

---

## 环境要求

| 依赖 | 版本 | 用途 |
|------|------|------|
| Node.js | ≥ 20 | 前端 / Tauri CLI |
| Python | ≥ 3.11 | 内嵌后端（也用于开发态直接起 FastAPI） |
| Rust 工具链 | 稳定版 | 编译桌面壳 |
| **Windows 10/11 SDK** | — | **Rust 的 MSVC 链接必需**（见下方「排错」） |
| SiliconFlow API Key | — | OCR 与翻译（免费额度即可） |

> 分发包仅面向 **Windows**。文档写清了依赖与步骤，便于他人参考复刻，但不保证开箱跨平台。

---

## 安装即用（推荐普通用户）

到 [Releases](https://github.com/SSSSSia/PDF-Bilingual-Reader/releases) 下载安装包（MSI 或 NSIS exe，x64），安装后：

1. 如果版本中有「本地阅读」，可直接添加 PDF 查看原文。需要翻译时，在设置里填写相应的 API Key。

   > OCR 与翻译共用 API，[硅基流动](https://cloud.siliconflow.cn) 的免费小参数模型即可满足日常使用，实测翻译质量也不错。注册时可自愿填写邀请码 `H8b0vER1`（注册成功送 16 元代金券，用于前沿模型也能用挺久）。

2. 点「添加文章」并选择添加方式。重排版或原版对照会启动翻译，本地阅读只保存原文。

安装包已内置 Python 后端与 BabelDOC 运行时，**无需安装 Python 或任何依赖**；上传的 PDF 会自动复制进应用数据目录（`%APPDATA%/pdf-reader/files/`），此后原文件移动/删除均不影响阅读与导出。

- **升级**：直接下载新版覆盖安装即可，文献库、翻译缓存与配置全部保留（建议安装前先关闭旧版本）。升级后的第一次启动，杀毒软件会扫描新落盘的文件，可能多等几秒，属一次性现象。
- **单实例**：重复双击图标不会开出第二个窗口，会自动聚焦已打开的窗口。

---

## 快速开始（开发态）

```powershell
# 1) 安装前端依赖
npm install

# 2) 准备后端依赖（建议用虚拟环境）
cd backend
python -m venv .venv
.venv\Scripts\Activate.ps1
pip install -r requirements.txt
cd ..

# 3) 配置 API Key
#    复制模板并填入你的 SiliconFlow Key：
cp config/config.example.json config/config.json
#    然后编辑 config/config.json，把 ocr.api_key / translate.api_key 填上

# 4) 一键启动（前端 + 后端 + Tauri 窗口）
powershell -ExecutionPolicy Bypass -File scripts/dev-start.ps1
```

开发态下 Rust 端**不会**拉起内嵌 sidecar，而是沿用脚本启动的外部 FastAPI（避免争用 8000 端口）。

> ⚠️ 无论哪种开发态，只要走 Tauri 窗口（`npm run tauri dev`）就**需要编译 Rust 壳**，即本机必须装有「C++ 生成工具 + Windows 10/11 SDK」，并在 **VS Developer PowerShell** 中运行（否则 `link.exe` 会被 Git Bash 的 GNU `link` 劫持而链接失败）。

---

## 纯浏览器开发模式（免 Rust 编译，便于人工测试）

如果你的机器**暂时无法编译 Rust**（缺 Windows SDK 等），可以用纯浏览器模式手动测试完整 UI 与后端交互，无需 `tauri dev`：

```powershell
# 终端 A：起 Python 后端（监听 127.0.0.1:8000）
cd backend
python -m venv .venv && .venv\Scripts\Activate.ps1
pip install -r requirements.txt
python main.py

# 终端 B：起前端（Vite，默认 http://localhost:5173）
npm run dev
```

然后在浏览器打开 `http://localhost:5173` 即可。前端已内置**双模桥接**（`src/lib/bridge.ts`）：检测到非 Tauri 环境时，会自动把原本走 Tauri IPC 的调用改走本地后端 HTTP 接口——

- 选 / 拖入 PDF → 经 `/api/upload` 上传到后端并拿到服务端路径 → 走 `/api/pipeline/run` + 轮询 `/api/pipeline/status`；
- 设置页读写 Key → 走 `/api/config`（GET/POST）；
- 缩略图 → 经 `/api/file/raw` 读取 PDF 字节。

> 注意：此模式仅在**本地**连 `localhost:8000`，不触碰任何第三方 API，也不在前端硬编码 Key，符合项目的「Key 只在本地后端」原则。导出功能在浏览器下走 Blob 下载（无 Rust 写文件权限）。生产环境（打包 exe）仍走 Tauri 原生路径，互不影响。

---

## 配置

### 配置文件位置（按优先级）

1. 环境变量 `PDF_READER_CONFIG` 指向的文件（可选，测试 / 自定义部署用）
2. Windows：`%APPDATA%/pdf-reader/config.json`
3. 其他：`~/.pdf-reader/config.json`

### 配置字段（全部 `snake_case`）

```jsonc
{
  "ocr": {
    "provider": "siliconflow",
    "api_key": "<你的 SiliconFlow Key>",
    "api_url": "https://api.siliconflow.cn/v1",
    "model": "PaddlePaddle/PaddleOCR-VL-1.5",   // 文档解析 VLM：整页 OCR / 公式识别通用
    "optional_payload": {
      "useDocOrientationClassify": false,
      "useDocUnwarping": false,
      "useChartRecognition": false
    }
  },
  "translate": {
    "provider": "siliconflow",
    "api_key": "<你的 SiliconFlow Key>",
    "api_url": "https://api.siliconflow.cn/v1",
    "model": "deepseek-ai/DeepSeek-V4-Flash",   // 任意 OpenAI 兼容对话模型
    "target_language": "zh",                     // 译文语言
    "source_language": "en"                      // 原文语言
  },
  "ui": { "default_mode": "bilingual", "theme": "light" }
}
```

> OCR 与翻译使用同一家的免费模型，填同一个 Key 即可。示例默认按**英文论文 → 中文**配置（与 `config/config.example.json` 一致），方向相反请对调 `source_language` / `target_language`。改完配置**无需重启**后端（配置按文件修改时间热重载），也可在设置页点「测试连接」验证。

### 数据与缓存目录

所有持久化数据收敛在**同一个用户数据目录**：`config.json` 所在目录即数据根，
后端启动日志会打印实际生效目录（`数据目录: ...`）。

```
%APPDATA%/pdf-reader/            # Windows（无 APPDATA 环境时退回 ~/.pdf-reader/）
├── config.json            # 应用配置（另有 .bak 备份）
├── docs_index.json        # 文档索引：主页"已翻译文章"列表（doc_id/标题/路径/页数/时间）
├── files/                 # 文献库：上传即入库的 PDF 副本（<内容哈希>.pdf，哈希去重）
├── logs/                  # 后端 sidecar 日志（打包版排障主线索）
└── cache/
    ├── 00/ … ff/          # 内容寻址 JSON 条目（256 个哈希分桶）
    │                      #   - 提取层：文件哈希+页号 → 该页 blocks
    │                      #   - 译文层：原文哈希+语言+模型+提示词版本 → 译文
    │                      #   - 公式层：pdf哈希+页号+bbox+模型 → LaTeX
    ├── images/<论文哈希>/  # 图表快照 PNG + 译制图（.zh.vN.png）
    └── uploads/           # 浏览器模式上传的 PDF 副本（Tauri 模式直接读库内副本）
```

缓存设计要点：

- **key 只依赖内容哈希，不依赖文件路径**——文件改名/移动后缓存依然命中；
- **译文层 key 含提示词版本**（`PROMPT_VERSION`）——提示词升级自动失效旧译文，不会误用旧策略产物；
- **版本号熔断**：`CACHE_VERSION` / `PROMPT_VERSION` / `FORMULA_VERSION` 任一升级即整体失效对应层，是缓存"暴雷"时的止损大招；
- 译文写入侧过滤回声/融合译文，命中侧再校验一次（历史污染条目自动重翻自愈）。

---

## 使用指南

### 四种阅读模式（工具栏分「重排版」「原版PDF」两组切换）

| 组 | 模式 | 适合场景 | 说明 |
|----|------|----------|------|
| 重排版 | **左右对照** | 精读对照 | 原文/译文双栏同步滚动；译文走 KaTeX 渲染 |
| 重排版 | **紧跟** | 顺读全文 | 原文段下嵌入译文，单栏沉浸阅读 |
| 原版PDF | **原版对照** | 公式/图表/复杂版式 | pdfjs 像素级渲染原页面，已译块蓝色高亮（支持跨页/断栏多段），点击浮层看译文；公式图表零损失 |
| 原版PDF | **左右对照** | 「原书」质感的整篇双语阅读 | BabelDOC 排版对照 PDF 应用内直读（首次生成需等待，之后缓存秒开；源文件缺失时此模式不可用，其余模式不受影响） |

### 文献库

- **已翻译文章**列表持久化（重启秒开，缓存重建不重算）；文件夹归类、重命名、删除（二次确认；删除只清索引条目/快照图/库内副本，**不动你的原文件**，翻译缓存保留——重新上传同一 PDF 立即恢复）
- **多会话并行**：一篇文章翻译中可切换其他文章继续操作，标题栏全局进度徽标随时跳回
- **上传即入库**：翻译时自动把 PDF 复制进 `files/` 库目录（内容哈希命名去重），会话/缓存/导出全走库内副本

### 按需交互

- **块级重译**：悬停任意段落 →「译 / 重译」按钮，单块重新翻译（与全文同链路，结果写回同一缓存 key，重开不丢）
- **公式识别**：悬停公式密集块 →「式」按钮，裁剪块区域送 PaddleOCR-VL 转 LaTeX，KaTeX 渲染在译文位；结果按 `(pdf哈希, 页号, bbox, 模型)` 缓存，重开文档自动回填
- **表格译制图**：表格快照右上角「译」按钮 → 结构化重建（跨列行/原比例列宽对齐原图），表内文字译成中文，就地替换显示
- **导出**：双语 Markdown / **排版对照 PDF**（BabelDOC 生成，主色导出按钮二次选格式；未生成时引导前往对照模式接力）
- **链接**：正文链接一律外部浏览器打开，不会顶掉阅读界面

### 阅读体验细节（自动处理）

- 双栏论文按**左右栏阅读序重排**，跨页/跨栏段落自动合并（连字符断词接回）
- 页眉页脚 / 运行标题 / 版权行等家具块自动过滤，不进翻译
- 中文**斜体自动转粗体**（中文无真斜体字形，Windows 下斜体中文会回退成楷体）
- 译文占位符待翻译标记、进度条防溢出、渲染失败兜底提示

---

## 后端 API 一览

| 方法 | 路径 | 用途 |
|------|------|------|
| GET | `/api/health` | 健康检查（sidecar 就绪探测） |
| POST | `/api/upload` | 浏览器模式上传 PDF，返回服务端路径 |
| GET | `/api/file/raw` | 按路径返回 PDF 字节（缩略图/浏览器模式） |
| GET | `/api/file/exists` | 文件存在性检查 |
| POST | `/api/pipeline/run` | 启动提取+翻译流水线，返回 job_id |
| GET | `/api/pipeline/running` | 列出运行中的翻译任务（F5 后自动重接管） |
| GET | `/api/pipeline/status/{job_id}` | 轮询进度与渐进结果（前端 2.5s 轮询） |
| POST | `/api/ocr/process` | 单独 OCR（不上翻） |
| POST | `/api/translate/batch` | 批量文本翻译 |
| GET / POST | `/api/config` | 读取 / 保存配置 |
| POST | `/api/config/reload` | 强制重载配置 |
| POST | `/api/config/test` | API 连通性测试（设置页按钮） |
| GET | `/api/asset` | 缓存目录内图片访问（安全约束：仅 cache_dir 内） |
| GET | `/api/docs` | 文献库列表（文档索引 + 文件夹） |
| POST | `/api/library/local` | 将路径或上传文件保存到本地文献库，返回原有或新建的文献记录 |
| POST | `/api/docs/{doc_id}/study-navigation` | 读取书签、识别标题或分批查找原文，返回页码和可用的定位坐标 |
| GET | `/api/local-data` | 只读查询文件占用和翻译用量 |
| POST | `/api/reader/translate` | 划词翻译，独立于正文译文缓存 |
| POST | `/api/docs/open` | 按 doc_id 从缓存重建已翻译会话（秒开） |
| POST | `/api/docs/move` | 移动文档到文件夹 |
| POST | `/api/docs/rename` | 改文献显示名 |
| POST | `/api/docs/delete` | 删除文献（清索引/快照图/库内副本，不动原文件） |
| POST | `/api/folders` 等 | 文件夹新建/改名/删除 |
| POST | `/api/log` | 前端日志上报（打包版排障） |
| POST | `/api/figure/translate` | 表格快照按需译制图 |
| POST | `/api/block/translate` | 单块手动翻译/重翻 |
| POST | `/api/block/formula` | 公式块按需识别（bbox 裁剪 → LaTeX） |
| POST | `/api/export/babeldoc` | 启动排版对照导出（BabelDOC，幂等缓存） |
| GET | `/api/export/babeldoc/cached` | 探测文档是否已有排版对照产物 |
| GET | `/api/export/babeldoc/running` | 列出运行中的排版对照导出任务 |
| GET | `/api/export/babeldoc/{job_id}` | 导出任务进度/状态 |
| DELETE | `/api/export/babeldoc/{job_id}` | 取消导出任务 |

---

## 打包发布（自包含安装包）

打包前**必须先**把 Python 后端编译为 Tauri sidecar，再 `tauri build` 一并打入：

```powershell
# 在仓库根目录执行，一键完成两步：
powershell -ExecutionPolicy Bypass -File scripts/build-exe.ps1
```

产物位于 `src-tauri/target/release/bundle/`。同一目录可能包含历史版本。发布前运行：

```powershell
python scripts/prepare_release.py
python scripts/check_git_files.py
```

第一条命令按 Tauri 配置中的产品名和版本号收集 Windows x64 的 EXE 和 MSI，生成 `SHA256SUMS.txt`，输出到 `build/release/v<版本号>/`。缺少任一安装包或目标目录已存在时会停止。第二条命令检查 Git 暂存区是否包含应忽略的文件或超过 10 MiB 的文件，CI 也运行此检查。两条命令均在本地执行。

将这三个文件作为 GitHub Release 附件发布，Gitee 的发行说明链接到对应版本。完整步骤见[发布检查清单](docs/版本规划.md#5-发布release检查清单每次打-tag-前)。

单独构建后端 sidecar（产出 onedir 目录 `src-tauri/sidecar/pdf-backend-od/`，v0.14.3 起弃用 onefile——其每次启动解压 66MB + Defender 全量重扫导致启动耗时数秒~半分钟且随机）：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/build-backend.ps1
```

### BabelDOC 运行时（随包捆绑）

排版对照由 BabelDOC 独立引擎驱动（babeldoc 0.6.4 锁版本，python-3.12
embeddable 自包含，解压后约 660MB）。运行时**直接随安装包捆绑**，无任何
额外的运行时安装步骤。1.1.0 安装包包含版面识别模型，EXE 约 333 MiB，MSI 约 421 MiB。

`build-exe.ps1` 已自动串起运行时暂存（`build-babeldoc-runtime.ps1`：
下载 embeddable python ~11MB + 拷贝 site-packages + `._pth` 启用 site +
import babeldoc 冒烟自检），产物经 tauri `resources` 落位到后端 exe 同级的
`babeldoc-runtime/`，开箱即用。**打包永远走 build-exe.ps1**（直接
`tauri build` 会因 resources 缺失失败）。首次 BabelDOC 生成时仍会在线下载
版面分析模型权重（~50MB，自动尝试 hf/hf-mirror/modelscope 上游）。

可选参数 `-LayoutModelDir` 将已下载、校验过的 PP-DocLayoutV3 文件连同许可加入后端目录。要构建与 1.1.0 发行版相同的内置模型配置，请指定该参数，详见[模型准备和复测](docs/阶段16-重排版与阅读顺序.md)。

### 排错：Rust 链接失败

- **报 `link.exe` / `MSVCRTD` 相关错误**：本机缺 **Windows 10/11 SDK**。请通过 Visual Studio Installer 安装「使用 C++ 的桌面开发」工作负载（含 Windows 10/11 SDK）。
- **`link.exe` 被 Git Bash 的 `/usr/bin/link` 遮蔽**：在 **「x64 Native Tools for VS」/「Developer PowerShell」** 环境中构建，不要直接在普通 Git Bash 里 `cargo build`。
- 本机仅安装 Windows Kits 8.1 时，`cargo check` / `tauri build` 会在链接阶段失败（**非代码问题**），换到带 10/11 SDK 的环境即可。

### 排错：开发态常见问题

- **改了后端代码没生效**：dev 后端是常驻 Python 进程（uvicorn 未开热重载），**必须重启该进程**；Vite HMR 只热更前端，容易造成"前端更新了后端还是旧的"错觉。
- **缓存找不到/行为不一致**：检查是否真的在 `%APPDATA%/pdf-reader/`——从缺少 `APPDATA` 环境变量的 shell（如部分 Git Bash 会话）启动后端会退化到 `~/.pdf-reader/` 兜底路径，产生"第二棵缓存树"。可用 `PDF_READER_CONFIG` 显式指定配置文件规避。
- **翻译日志大量"减半重试"**：小参数模型容易丢弃批量翻译的段落标记，属模型纪律问题——换更大的模型或调小批大小即可缓解，非 Bug。
- **原版模式某页提示旋转**：旋转页（≠0°）暂不支持坐标对照，该页不渲染高亮（页面渲染不受影响）。

---

## 测试与 CI

```powershell
# 后端测试（无网络依赖，使用 mock），当前 250+ 项
cd backend
pip install -r requirements-dev.txt
pytest

# 前端类型检查与构建
npx tsc -b
npx vite build
```

仓库已配置 GitHub Actions：push / PR 时自动运行前端 `tsc + vite build` 与后端 `pytest`。
（Rust / Tauri 构建因需 Windows SDK，目前仅在本地验证，详见 CI 注释。）

---

## 项目结构

```
PDF-Bilingual-Reader/
├── src/                        # React 前端
│   ├── components/
│   │   ├── MainPage.tsx        # 首页：选文件/拖拽上传 + 缩略图
│   │   ├── BilingualPage.tsx   # 左右对照模式（含公式「式」/块级「译」按钮接线）
│   │   ├── InlinePage.tsx      # 紧跟模式
│   │   ├── OriginalReader.tsx  # 原版对照模式（pdfjs 渲染 + 多段 bbox overlay + 译文浮层）
│   │   ├── ReaderToolbar.tsx   # 模式切换 / 缩放工具栏
│   │   ├── ConfigPage.tsx      # 设置页
│   │   ├── ExportBar.tsx       # 导出双语 Markdown / 排版对照 PDF
│   │   ├── DualPdfPage.tsx     # BabelDOC 排版对照 PDF 视图（生成进度/排队）
│   │   └── common/             # MarkdownText(KaTeX/中文斜体修正) / TranslatableImage(译制图)
│   │                           # BlockTranslateButton(块级重译) / FormulaButton(公式识别)
│   │                           # TitleBar(页签/全局进度徽标) / ConfirmDialog
│   ├── stores/                 # Zustand：config / pdf / ui / sessions(多会话) / babeldoc / library
│   ├── hooks/                  # useOcr(流水线轮询) / useConfig / usePdfThumbnails / useLazyPage
│   ├── lib/bridge.ts           # Tauri IPC ⇄ HTTP 双模桥接（浏览器模式复用全部 UI）
│   ├── lib/translationManager.ts  # 翻译会话生命周期：启动/接管/轮询/入库路径切换
│   ├── utils/export.ts         # 双语导出
│   └── types/index.ts          # 前后端一致的数据结构（块/页/bbox/公式标记）
├── backend/                    # FastAPI 后端（内嵌 sidecar）
│   ├── main.py                 # 全部 HTTP 端点（见上表）
│   ├── config.py               # 配置加载/热更新/路径解析（APPDATA 优先）
│   ├── pipeline/
│   │   ├── processor.py        # 主流水线：提取→切块→翻译→回填（进度/补翻/缓存编排）
│   │   └── layout.py           # 块级 bbox 标注（多段消耗式匹配，原版模式数据基础）
│   ├── ocr/
│   │   ├── siliconflow.py      # 视觉 OCR 通道（整页 markdown，PaddleOCR-VL）
│   │   ├── vlm_parse.py        # VLM 结构化解析：区域快照+遮罩→整页解析→双阈值交叉校验
│   │   ├── layout_model.py     # 版面模型进程、独立缓存和降级
│   │   ├── reflow.py           # 文字行定位、分栏、段落与阅读顺序
│   │   ├── structure.py        # 标题、公式和代码的 Markdown 结构边界
│   │   ├── ruled_tables.py     # 含水平分隔线的图表定位
│   │   ├── layout_worker.py    # 版面检测子进程入口（跑随包 BabelDOC 运行时）
│   │   ├── textlayer.py        # 文本层提取：双栏重排/跨页合并/家具过滤/列感知
│   │   ├── title_detect.py     # 标题几何检测（页0 最大字号+最靠上连续行）
│   │   ├── figtranslate.py     # 图表区域检测/快照/表格结构化重建译制图
│   │   └── formula.py          # 公式块按需识别（裁剪→VLM→LaTeX，块级缓存）
│   ├── library.py              # 上传即入库（materialize：哈希去重/原子落盘）
│   ├── docs_index.py           # 文档索引/文件夹管理（原子 JSON）
│   ├── translate/
│   │   ├── providers/openai_compat.py  # SiliconFlow/OpenAI 兼容翻译（批翻+减半重试+提示词版本）
│   │   ├── glossary.py         # 术语表两遍法（全文翻译前抽术语注入提示词）
│   │   └── sanitize.py         # 回声/融合译文检测、公式块判定、占位符保护、清理
│   ├── export/
│   │   ├── babeldoc_export.py  # BabelDOC 导出：任务表/幂等缓存/取消/子进程泵
│   │   └── babeldoc_worker.py  # 独立 venv 子进程：直调 BabelDOC API + 产物看门狗
│   ├── cache/file_cache.py     # 内容寻址缓存（原子写/损坏兜底/版本熔断/统计）
│   └── tests/                  # pytest 单测（250+ 项，全离线 mock）
├── src-tauri/                  # Rust 桌面壳（sidecar 管理、Tauri 命令、导出写盘）
├── scripts/                    # dev-start / build-backend / build-babeldoc-runtime / build-exe
├── config/                     # config.example.json 模板（真实 config 不入库）
├── docs/                       # 开发总纲、版本规划、阶段 1 至 15 文档
└── .github/workflows/ci.yml
```

---

## 路线图

| 版本 | 对应阶段 | 内容 | 状态 |
|------|----------|------|------|
| `v0.1.0`~`v0.3.0` | Phase 0~3 | 主链路、provider 抽象、测试+CI、LICENSE、构建串联 | ✅ 已发布 |
| `v0.4.0`~`v0.6.0` | 阶段1~3 | 双栏重排/跨页合并、翻译质量工程、KaTeX/表格译制图 | ✅ 已发布 |
| `v0.7.0` | 阶段5 | 原版对照渲染（pdfjs + 多段 bbox 高亮）、公式按需识别 | ✅ 已发布 |
| `v0.8.0` | 阶段6 | 文献库与持久化统一（配置单源/文档索引/列表页秒开） | ✅ 已发布 |
| `v0.9.0` | 阶段7 | 全模式缩放、原版对照页、模式选择器分组 | ✅ 已发布 |
| `v0.10.0` | 阶段8 | 多会话阅读与后台翻译 | ✅ 已发布 |
| `v0.11.0` | 阶段9 | BabelDOC 双语 PDF（随包运行时捆绑，开箱即用） | ✅ 已发布 |
| `v0.12.0` | 阶段10 | 桌面沉浸化与自定义标题栏（阶段1~8 于 2026-09-11 批量验收） | ✅ 已发布 |
| `v0.13.0` | 阶段11 | 性能与并发体验（渲染优化/翻译自动重接管） | ✅ 已发布 |
| `v0.14.0` | 阶段12 | 识别引擎混合架构：VLM 结构化解析 + 版面模型信号源 + 上传即入库 | ✅ 已发布 |
| `v0.14.1` | 验收修复 | 源文件缺失报错指引、文献删除（二次确认）、退出进程残留根治 | ✅ 已发布 |
| `v0.14.2` | 验收修复 | 重开误报「提取缓存已失效」根治（入库修复 + 缺页数记录自动自愈）、重提取后必定跳转 | ✅ 已发布 |
| `v0.14.3` | 体验优化 | 内嵌后端 onefile→onedir（启动稳定 1~3 秒）、单实例守卫 | ✅ 已发布 |
| `v0.14.4` | 验收修复+体验 | 关闭页签误入未达标翻译中文档（门禁单点化）、上传可选「原版对照」优先模式（推荐标；其余模式在阅读页一键补跑重排版）、删除翻译中文献联动取消任务、拖拽上传根治（弃用 WebView2 原生钩子转标准 HTML5 通道+非 PDF 明确提示） | ✅ 已发布 |
| `v0.15.0` | 功能+修复 | 排版对照视图划选复制（pdfjs 文字层，高亮严格贴字、阅读序跨页、防空白跳栏）、拖拽上传文献库标题哈希串根治（原始文件名透传） | ✅ 已发布 |
| `v0.15.1` | 修复 | 排版对照安装版从未可用根治（worker 脚本未入包，v0.12.0 起全部安装版受影响）+ 报错乱码/重复根治（子进程强制 UTF-8 + 日志逐次截断） | ✅ 已发布 |
| [v1.1.0](https://github.com/SSSSSia/PDF-Bilingual-Reader/releases/tag/v1.1.0) | 阶段 13–21 | 文献库与离线备份、批量翻译及恢复、[双栏重排](docs/阶段16-重排版与阅读顺序.md)、[原页精读](docs/阶段17-原页对照精读.md)、[跨页衔接](docs/阶段18-连续精读与跨页衔接.md)、[文内导航](docs/阶段19-本地阅读与文内导航.md)、[高亮与批注](docs/阶段20-精读高亮与批注.md)、[图表与公式保护](docs/阶段21-重排质量与原页保护.md) | ✅ 已发布 |

> 各阶段的设计决策、实现细节与踩坑记录见 [`docs/`](docs/) 下对应阶段文档；总体约束见 [`docs/开发总纲.md`](docs/开发总纲.md)；发版节奏见 [`docs/版本规划.md`](docs/版本规划.md)。

---

## 第三方组件

本应用自身以 [MIT](LICENSE) 发布，并依赖以下第三方开源组件：

| 组件 | 许可证 | 版本 | 集成方式 |
|------|--------|------|----------|
| [BabelDOC](https://github.com/funstory-ai/BabelDOC) | **AGPL-3.0** | `0.6.4`（版本锁定） | **未修改**，随安装包捆绑其独立运行环境（独立 venv），以**独立子进程**调用其 Python API；不链接、不修改其代码 |

说明：

- 「原版PDF·左右对照」（排版对照）功能由 BabelDOC 提供，其版权归 funstory-ai 及
  BabelDOC 项目原作者所有；随包运行时内置的模型
  [DocLayout-YOLO-DocStructBench-onnx](https://github.com/opendatalab/DocLayout-YOLO)
  权重署名与许可声明予以保留。
- 重排版的独立进程可加载 [PaddlePaddle 官方 PP-DocLayoutV3 ONNX](https://huggingface.co/PaddlePaddle/PP-DocLayoutV3_onnx)。
  随包权重和配置保留原文件，附 Apache-2.0 许可及来源声明。未安装该模型时，完整识别兼容原有 DocLayout-YOLO。无运行时时使用 PDF 自身的书签、文字和几何信息。
- BabelDOC 采用 AGPL-3.0 许可，完整源码可在其[上游仓库](https://github.com/funstory-ai/BabelDOC)
  获取；本应用锁定 `0.6.4` 且未做任何修改。
- 其余依赖见 `backend/requirements.txt` 与 `package.json`，各项目的许可以上游声明为准。

## License

[MIT](LICENSE)
