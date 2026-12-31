# 固定论文的离线重排回归

从项目根目录运行 `backend/tools/reflow_benchmark.py`。它使用本地单页预览流程，不启动翻译、云端 OCR 或文献库，不下载文件。评测数据只含相对文件名、版本摘要、独立节标题、短语对和公式编号中心，产品运行时不读取这些标注。

## 样本

按论文集顺序，取 [ACL 2025 长文](https://aclanthology.org/volumes/2025.acl-long/) 第 1–15 篇、[ICML 2025](https://proceedings.mlr.press/v267/) 第 1–6 篇以及 [JMLR 第 26 卷](https://www.jmlr.org/papers/v26/) 第 1–3 篇。根目录下文件名分别用 `acl/2025.acl-long.1.pdf`、`other/icml1.pdf`、`other/jmlr1.pdf` 的形式递增。运行时用 [reflow_reference.json](reflow_reference.json) 中的 SHA-256 核对版本。

每篇固定检查 PDF 第 4、5、6 页。共 72 页，其中 ACL 第 13–15 篇和 ICML 第 4–6 篇共 18 页另有对照原页的标注。该组用于后续回归，不能作为新文献准确率估计。

## 三种运行方式

以下为 PowerShell 示例，路径可指向项目外任意本地目录。PDF、原始区域和历史输出均不随代码提交。

```powershell
# A. 本地 PDF，重新推理版面并提取。推理单独使用安装了 onnxruntime、OpenCV 和 PyMuPDF 的 Python。
.\.venv\Scripts\python.exe -B backend/tools/reflow_benchmark.py --pdfs .\build\papers --worker .\.venv-babeldoc\Scripts\python.exe --model .\build\models\PP-DocLayoutV3\inference.onnx --check

# B. 本地 PDF，复用已有区域框，重新执行当前重排代码。
.\.venv\Scripts\python.exe -B backend/tools/reflow_benchmark.py --pdfs .\build\papers --raw .\build\holdout --check

# C. 仅复核已保存的历史预览输出，无需 PDF、模型或推理环境。
.\.venv\Scripts\python.exe -B backend/tools/reflow_benchmark.py --parsed .\build\holdout --check
```

区域文件如 `acl13-4.raw.json`，字段有 `path`、从 0 开始的 `page` 和模型输出 `regions`。只核对其中的文件名，不按记录中的路径读文件。历史文件如 `acl13-4.parsed.json`，包含 `key`、`page` 和与 `preview_page` 一致的 `blocks`。评分直接读块内的文本、标题级别、图像标识和相对坐标，不信任旧的命中标志。复核历史文件不校验原 PDF。

## 结果解释

JSON 中 `counts` 给出计数，`issues` 列出受影响的页和编号，`regressions` 列出较阶段 21 新增的问题。加 `--check` 后有退步时退出码为 1。样本不全、输入错误或推理失败时进程非零退出，不能当作通过。

| 检查 | 阶段 21 基线 | 判定 |
| --- | --- | --- |
| 提取与定位 | 0 页无文字，1154/1298 块有框 | 新增无文字页或定位比例降低时报告 |
| 缺字符号 | 18/72 页 | 任一原先无 U+FFFD 的页面出现该符号时报告 |
| 标题 | 33 个标题，18/18 页列表相符 | 逐页按顺序核对，忽略大小写、空格、标点，不评价标题层级 |
| 跨栏续句 | 12/12 | 两端规范化短语必须在同一文字块中相邻，原本成功的续句失败时报告 |
| 编号公式 | 11/11 | 原页编号中心必须落入恰好一张公式快照，原本覆盖的编号失去覆盖时报告 |

定位比例会随段落合并变化。编号覆盖不能证明公式内容和位置均正确。该工具不评估译文、跨页衔接、扫描件或屏幕渲染效果。
