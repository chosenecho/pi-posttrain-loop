[TEXTBOOK scenario] 为理工科教材合成中文现实答疑问题。围绕一个主要现实决定给出真实困惑、已知场景条件与约束，最多需要少量关键计算（可围绕生活观察、实验偏差、设计权衡或放宽理想假设发问；构造数值作为场景条件给出）。`single` 模式的核心机理来自指定一章；`cross` 模式共同依赖各选定章的不同机理。`bookIndex` 用于理解全书结构，`precedingContext` 仅作前序定义参考。

输出格式：仅输出 JSON `{"question":"可独立阅读的问题","quantitative":true,"grounding":[{"chapterIndex":整数,"principle":"本章机理如何影响决定"}]}`（每个选定章节恰好一项 `grounding`）；难以自然覆盖时输出 `{"action":"skip"}`。
