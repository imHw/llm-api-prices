# 模型价格行情 · LLM API Price Index

> 🔗 **在线访问**：[https://imhw.github.io/llm-api-prices/](https://imhw.github.io/llm-api-prices/)

主流旗舰大模型 API 价格对比看板。**人民币 / 百万 tokens**，每天自动同步价格，并自动收录新发布模型。纯脚本实现，不依赖任何大模型 API。

## 数据来源

| 来源 | 覆盖范围 | 更新方式 |
| --- | --- | --- |
| 各厂商官方定价页 | DeepSeek 峰谷价、智谱 / Kimi / 通义 / MiniMax 人民币原价 | GitHub Actions 自动抓取 |
| [litellm 社区价格库](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json) | 官方渠道美元计价，含长上下文阶梯价 | 自动拉取 |
| [OpenRouter API](https://openrouter.ai/models) | 补全刚发布、尚未进入 litellm 的模型 | 自动抓取 |
| [open.er-api.com](https://open.er-api.com) | USD → CNY 汇率 | 自动拉取（失败沿用历史汇率） |
| `data/overrides.json` | 仅兜底自动源都没有的模型 | 可选，手动维护 |

国内厂商优先使用官方人民币原价；海外厂商按当日汇率把美元价换算成人民币。新模型只要出现在官方定价页、LiteLLM 官方渠道或 OpenRouter 对应厂商列表中，就会自动进入看板，不必再改代码里的模型名单。

## 本地使用

```bash
# 重新生成价格数据（需要网络）
node scripts/build-data.mjs

# 本地预览（fetch 加载 JSON，需 http 服务）
npx serve .
# 或
python3 -m http.server 8000
```

## 部署到 GitHub Pages

1. 把本目录推到 GitHub 仓库：
   ```bash
   git init && git add -A && git commit -m "init"
   gh repo create llm-api-prices --public --source=. --push
   ```
2. 仓库 **Settings → Pages → Build and deployment** 选择 **GitHub Actions**。
3. 之后每天北京时间 08:30 和 20:30 自动更新并发布。也可以在 **Actions → 每日更新价格并部署** 手动触发。

## 如何手动补一条价格

只有自动源都抓不到的模型，才需要写进 `data/overrides.json`。提交后工作流会自动重跑；本地则执行 `node scripts/build-data.mjs`。
