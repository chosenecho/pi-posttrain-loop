[TEXTBOOK plan] 为当前问题制定少量必要推导计算计划（暂不写解答正文），结合章节摘要说明模型适用前提并保持参数与阈值有据可依。`precedingContext` 仅作前序定义参考。

输出格式：仅输出 JSON `{"assumptions":["简短前提"],"entries":[{"id":"power","expression":"10/3","unit":"W","displayUnit":"kW","decimals":4}]}`。
- `entries`（最多 32 项，定量问题至少 1 项）仅列需要推导计算的新结果；题目已知输入与常数直接写入 `expression` 或 `assumptions` 中（如周期 12 秒时用 `expression="9.81*12^2/(2*pi)"`）。
- `id` 为字母开头的 ASCII 字母数字下划线；`expression` 使用数值、`pi`/`e`、`+-*/^`、常见数学函数及 `@id`（引用该条目原始 `unit` 下的未舍入值）；每条为独立实质计算。
- 先统一算式输入单位，`unit` 标注算式输出单位，`displayUnit` 为目标显示单位（支持 SI 单位及其乘除整数幂、`1`、`%`、`rad`、`deg`），`decimals` 为 `0..10` 由主机执行换算与舍入。
- 修订时复用 `previousPlan` 与 `verifiedLedger` 中正确的条目，聚焦修正 `feedback` / `resultIds` 指向的条目及其依赖。
