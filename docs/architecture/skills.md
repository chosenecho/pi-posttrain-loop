# Skill 的组合与编写

Skill 描述一次任务所需的内容规则。系统提示词定义角色和交互约定，宿主代码选择材料、组织调用、检查结构并保存结果。修改前先找到负责该行为的角色。

## SFT 独立组合

[生产工作流](../../src/sft/production/workflow.ts)通过 [TypeScript 方案](../../src/sft/production/recipe.ts)按角色组合一份或多份规则。规则按给定顺序进入同一次调用。出题与对话分开记录版本和进度，使用方式见[制作说明](../datasets/sft.md)。每次调用拥有独立上下文，同一角色的规则和原文位于变化的问题之前。

## 其他流程中的组合方式

CoT、CPT、DPO 和 Eval 的单角色文件选项接受逗号分隔的路径。每个文件独立加载，多份规则必须全部就绪，按指定次序合并正文和计算组合摘要。系统提示词保持独立。SFT 的角色选项仍使用 Skill 短名称或目录名。

**分阶段组合。** [SFT 资源加载器](../../src/sft/assets.ts)按 `skills/<profile>/<slot>/SKILL.md` 查找规则。例如 [medium](../../skills/medium/) 把出题交给 `question-design`，把作答交给 `answer-style`，质检使用 `quality-judge`，需要追问时使用 `followup-strategy`。每个角色只接收对应的内容。

**同一角色组合。** [Eval 的 buildSkillInputFields](../../src/eval/probe-loop.ts)给出题角色传入 `skill`，给参考答案角色组装 `skills.answerStyle` 和 `skills.probeAnswer`。这允许回答风格与本题作答要求分别维护。对应名称由 [Eval 加载器](../../src/eval/assets.ts)解析。

上述映射由各业务明确指定。单独新增一个目录不会自动注册角色、Profile 或执行步骤。

## 示例：只改变提问方式

假设要让 medium 的问题多考概念辨析，同时保留原来的回答风格。

1. 先读[现有出题规则](../../skills/medium/question-design/SKILL.md)和[角色输入](../../src/sft/roles.ts)。确认当前材料已经包含辨析所需的信息。
2. 在独立文件里保留输出约定，改写选题规则。例如要求能指出两种说法在哪个条件下得出不同结论，材料不足时不虚构差异。
3. 用 `questions` 的 `--question-skill` 指向该文件。`dialogue` 仍使用 `--profile medium`。无需修改全局提示词。
4. 用固定材料比较原规则和新规则，检查题目是否独立可读、差异是否有依据、旧审核规则是否仍适用。离线加载检查只能证明文件可读。

## 文件约定

[共享读取器](../../src/shared/skill-loader.ts)读取 UTF-8，规范化文本并记录 SHA-256。文件头必须恰好声明一次 `status`，允许 `ready` 或 `placeholder`，正文不能为空。`ready` 正文不能带有读取器识别的占位标记。各阶段另行决定是否允许占位规则。

```markdown
---
status: ready
---
依据给定材料选择两个容易混淆的概念。
题干给出足够的判断条件，避免直接提示答案。
```

上例仅展示文件结构。实际规则还需匹配该角色要求的字段和输出格式。检查传参时沿 `assets.ts` → 调用点 → `roles.ts` 追踪，确认 Skill 进入用户输入，系统提示词保持独立。
