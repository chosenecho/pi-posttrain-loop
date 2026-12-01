# pi-posttrain-loop

从视频文稿合成多轮问答训练集、脱稿补写 CoT，并用独立评测库盲测候选模型。

## 离线试跑

需要 Node.js 22.19.0 或更高版本和 npm。在项目根目录运行：

```powershell
npm install
npm run dm -- demo
```

示例使用固定材料，无需 API 密钥。结果写入 `output/demo.sqlite`，其中两段对话通过质检，一题淘汰。

## 配置与运行

首次运行模型任务前，将 [.env.example](.env.example) 复制为 `.env`，填写 `LLM_BASE_URL`、`LLM_MODEL` 和 `LLM_API_KEY`。使用 `npm run dm -- presets` 查看预设，或用 `npm run dm -- <子命令> --help` 查看参数。

- `synth` 按视频固定分区，生产训练问答或 DPO 候选。
- `cot` 根据已通过的问答脱稿补写思考并导出训练集。
- `eval` 从 test 分区只读导入材料，在独立库中造卷、标定、盲测和批卷。

[生产操作手册](docs/production-workflow.md) 包含模型配置、批量命令、故障排查、训练文件校验和数据集发布。[评测批次手册](docs/evaluation-batches.md) 包含 v3/v4 到 v5 的迁移、备份回滚、批次续跑与成绩比较。

## 开发检查

`npm run check` 运行 TypeScript 类型检查、测试和 Python 回归。

## 公开产出与许可

- **数据集（SFT / CoT 训练集与评测集）**：[chosenecho/vmz-sft-cot-eval](https://www.modelscope.cn/datasets/chosenecho/vmz-sft-cot-eval)
- **模型权重（ep1.5 Checkpoint，FP8）**：[chosenecho/qwen3.8-27b-sft-cot-vmz-r2-ep15-fp8](https://www.modelscope.cn/models/chosenecho/qwen3.8-27b-sft-cot-vmz-r2-ep15-fp8)
- **模型权重（ep2.0 Checkpoint，FP8）**：[chosenecho/qwen3.8-27b-sft-cot-vmz-r2-ep20-fp8](https://www.modelscope.cn/models/chosenecho/qwen3.8-27b-sft-cot-vmz-r2-ep20-fp8)

[MIT License](LICENSE)
