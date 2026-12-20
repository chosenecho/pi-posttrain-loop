# 验证、计量与恢复

## 本地检查

Node.js 22.19+ 和 Python 3 环境下，在仓库根目录执行。

```sh
npm ci
python -m pip install -r requirements-dev.txt
npm run check
npm run test:properties
```

`check` 包含类型检查、TypeScript 测试与 Python 测试。扩展性质测试失败时可设置 `PROPERTY_SEED` 为输出的种子复验。`npm run test:mutations` 检查隔离副本中的故障变体。历史反例见[缺陷清单](bug-properties.md)。离线测试不能证明模型生成质量。

## 数据交付与恢复

- 使用共享发布写入器生成的文件，按可信清单执行 `npm run verify:publication -- MANIFEST_PATH`，将占位符换成实际路径。校验失败时暂停使用这批文件，按原路径恢复上一套完整结果。
- [Eval 冻结](datasets/eval.md)有独立清单。核对导出 JSONL 的 SHA-256 和套卷记录。避免用其他发布格式的校验器解释它。
- 活跃 WAL 数据库通过 SQLite 备份接口复制。恢复前关闭写入端，在副本验证完整性和外键，保留备份后新增的结果以便核对。

## 请求计量

经授权的生产任务可在 PowerShell 中设置 `$env:PPL_METER='1'`。每次命令在 `output/usage/` 生成独立的私有 JSONL，状态命令除外。用逻辑调用、尝试和回合区分重试、工具调用与续写。结合工作库中实际合格数计算单条成本。计量不完整、用量缺失或价格未知时保留未知项。使用结束后恢复原环境设置。

## 新流程验收

[五类数据集验收记录](workflow-acceptance.md)列出了真实模型抽检、离线测试和未验证项。

在空工作库使用合成输入，直接核对结果、状态、来源和交付文件。用已知用量的模拟记录检查缓存统计。实际生成质量、供应商缓存命中率和成本只依据真实生产记录报告，缺少数据时标明未知。各流程已验收的范围和限制见[验收记录](workflow-acceptance.md)。

跨批次汇总可用 `npm run bench:usage -- LOG.jsonl --accepted 8 --delivered 7 --elapsed-ms 60000`。示例中的数量和耗时需替换为实际值。可附加 `--pricing FILE`。按有缓存统计的请求计算输入 Token 加权命中率，同时报告覆盖率。未上报缓存与明确零命中分开计数。
