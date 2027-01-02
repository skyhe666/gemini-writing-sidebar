# 段落打磨 · Gemini 写作侧栏

[![插件版本](https://img.shields.io/github/manifest-json/v/skyhe666/gemini-writing-sidebar?label=version)](manifest.json)
[![Chrome 116+](https://img.shields.io/badge/Chrome-116%2B-137333?logo=googlechrome&logoColor=white)](#安装试用)

段落打磨是一个 Chrome 扩展。打开 Gemini 网页时，可以在 Chrome 侧栏里逐段审阅润色建议，把原文与改稿放在一起看，并决定每一处要不要采纳。

![段落打磨侧栏展示论文段落对照、已采纳的修改和待重改的批注](docs/screenshot.png)

## 工作方式

1. 在侧栏顶部选择 **项目申请** 或 **论文写作**。两个模式各自保存原文、写作要求和审阅记录。
2. 粘贴原文，也可以导入在 Gemini 网页上选中的文字。段落之间用空行分隔，点击「开始按段审阅」。可填写章节、投稿要求或申报指南等写作要求。
3. 选择当前要处理的段落，点「润色本段」。等待时可以继续翻段、编辑原文或审阅已有建议。同一个 Gemini 对话一次处理一段，侧栏打开时会依次发送已排队的段落。回复会回到对应段落，下拉框会标出哪些段落待审阅。
4. 对每处修改选择「采纳这处」或「保留原文」。需要再改时，在对应条目里写批注，点「按批注重改」。Gemini 的新建议只回填标注的条目，已采纳的决定会保留。
5. 打开「当前稿」查看合并结果，可以复制当前段，也可以复制全文。

## 两套写作规则

| 模式 | 审阅重点 |
| --- | --- |
| **项目申请** | 交代具体的问题、实施任务和验收方式，区分已有基础与拟开展的工作。参考 [grant-proposal](https://github.com/EtherealMingo/university-teacher-skills/blob/main/skills/grant-proposal/SKILL.md)。 |
| **论文写作** | 保留术语、数值、引文和结论的适用范围，让方法、结果和讨论与证据强度匹配。参考 [scientific-writing](https://github.com/K-Dense-AI/scientific-agent-skills/blob/main/skills/scientific-writing/SKILL.md)。 |

两套规则都检查套话、重复和生硬措辞，同时保留作者语气与原文事实。侧栏使用面向单段编辑的规则，语言检查参考 [Humanizer-zh](https://github.com/op7418/Humanizer-zh)。

## 项目申请插图

打开 **项目申请 → 插图**，选择技术路线图、项目框架图或实施流程图。可引用当前段落的已采纳版本，并补充排版、图注或中文标签要求。点击「用 Gemini 绘图」后，在当前 Gemini 对话中查看和下载图片。如果对话只返回文字，可点「复制绘图指令」，到 Gemini 的「图片」入口中粘贴生成。绘图能力取决于 Gemini 账号和页面提供的功能。 [Gemini 图片功能](https://support.google.com/gemini/answer/14286560?hl=zh-Hans)

## 安装试用

需要 **Chrome 116 或更新版本**。

1. 在 GitHub 仓库点 **Code → Download ZIP** 并解压，也可以克隆仓库。
2. 在 Chrome 打开 `chrome://extensions`，开启「开发者模式」。
3. 点「加载已解压的扩展程序」，选择包含 [manifest.json](manifest.json) 的整个文件夹。
4. 打开 [Gemini](https://gemini.google.com/app)，从 Chrome 工具栏的扩展菜单打开「段落打磨 · Gemini 写作侧栏」。

如果网页输入框中已有未发送的草稿，先处理原有草稿。如果网页未确认发送，检查登录状态，并可在网页里点发送。

长时间收不到回传时，只有该段显示「这段需要处理」。可以重新发送这一段，或在「回复恢复选项」里接回原 Gemini 对话的回复。粘贴其他段落的回复时，侧栏会按请求归入对应段落或提示不匹配。切换 Gemini 对话后，原对话的排队请求会暂停，直到你明确重新发送。

更新已解压安装的扩展时，替换原目录里的文件，再到 `chrome://extensions` 点击扩展卡片上的重新加载，并刷新原 Gemini 对话。继续使用同一个扩展目录可以保留已保存的草稿和审阅记录。

## 数据与开发

草稿、批注和审阅决定保存在本机 Chrome。点击发送时，扩展把当前段落及相关要求，或插图材料，交给当前 Gemini 对话。使用已有的 Gemini 网页账号即可，无需 API Key。

源码可直接加载。[skills.js](skills.js) 包含写作规则，[review.js](review.js) 负责校验改动并合成当前稿，[gemini.js](gemini.js) 连接 Gemini 网页输入框与回复。
