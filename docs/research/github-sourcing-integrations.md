# GitHub 选品数据源接入评估

更新时间：2026-12-22

本次评估围绕“闲鱼需求发现 → PDD/1688 比价 → 利润筛选”寻找可复用的开源实现。接入边界限定为只读搜索、详情和报价读取，不把第三方账号凭证、Cookie、浏览器 profile 或平台写操作接入 FishAgent。

## 已接入的外部边界

### 闲鱼需求读取

- 项目：[`Microck/xianyu-cli`](https://github.com/Microck/xianyu-cli)
- 许可证：MIT
- 形态：Go CLI，同时发布 `@microck/xianyu-cli` npm wrapper
- 能力：关键词搜索、价格/地区/发布时间过滤、商品详情、`wants`、价格、图片和 JSON 输出
- 接入方式：FishAgent 通过 `XIANYU_SOURCING_COMMAND` 调用 `xianyu search ... --format json`，只读取 stdout，不接管 CLI 的登录或 Cookie。
- 风险：依赖用户在机器上单独安装并登录 CLI。平台风控、冷却和账号状态由 CLI 自己处理，FishAgent 不会重试被标记为 block 的请求。

### 1688 供应商读取

- 项目：[`superjack2050/1688-cli`](https://github.com/superjack2050/1688-cli)
- 许可证：MIT
- 形态：Node CLI，依赖真实 Chrome profile
- 能力：商品搜索、SKU、价格层级、MOQ、库存、供应商、`supplier research` 和 JSON 输出
- 接入方式：FishAgent 通过 `SUPPLIER_1688_COMMAND` 调用只读 `1688 search ... --json`。购物车、询价、下单和物流命令没有接入。
- 风险：需要独立的 1688 登录 profile。命令本身包含下单能力，FishAgent 的 adapter 只允许固定的只读参数。

### PDD 官方开放平台

- 项目：[`EastMG/dsh-shopping-mcp`](https://github.com/EastMG/dsh-shopping-mcp)
- 许可证：MIT
- 形态：Python stdio MCP server
- 能力：通过多多进宝官方开放平台搜索商品、读取详情和归一化价格/销量/佣金字段。没有网页抓取、浏览器登录或支付流程。
- 接入方式：预留 `SUPPLIER_PDD_MCP_COMMAND` 和 `SUPPLIER_PDD_MCP_ARGS` 配置。运行环境需要自行安装该 MCP server，并提供自己的 PDD 开放平台凭证。
- 风险：需要 `client_id`、`client_secret`、推广位和多多进宝权限。没有凭证时 provider 明确返回 `not_configured` 或 `failed`，不会生成虚假报价。

## 排除的项目

### PDD 网页抓取示例

[`wfgsss/pinduoduo-scraper-example`](https://github.com/wfgsss/pinduoduo-scraper-example) 使用 Playwright 抓取移动 H5 页面，README 明确写明需要手机号/SMS、可能触发 CAPTCHA，且 robots.txt 不允许自动访问。它只有一个主提交，不能作为 FishAgent 的正式供应商数据源。

### 闲鱼完整监控应用

[`Usagi-org/ai-goofish-monitor`](https://github.com/Usagi-org/ai-goofish-monitor) 是独立的 Python/Playwright 监控应用，包含自己的账号、任务、代理和 Web UI。它与 FishAgent 的账号、验证、审计和消息边界重复，仓库历史还出现过未认证文件读取问题报告，因此不直接合并。

### Hosted MCP 数据源

[`zen-studio-labs/goofish-mcp`](https://github.com/zen-studio-labs/goofish-mcp) 和 [`zen-studio-labs/alibaba-1688-mcp`](https://github.com/zen-studio-labs/alibaba-1688-mcp) 依赖 Apify hosted actor，按结果计费，数据和认证在外部服务边界内。它们适合作为运营人员临时研究工具，不作为 FishAgent 默认生产依赖。

## FishAgent 接入契约

新增只读入口 `GET /api/v1/sourcing/preview?keyword=...&limit=...`。返回结果包含：

- 闲鱼需求商品及 `wantCount`、浏览量、收藏量、价格、观察时间和来源摘要
- PDD/1688 供应商商品及价格、运费、MOQ、库存、规格来源和观察时间
- 规格标题的初步匹配分
- 预计利润和风险标记
- 每个 provider 的 `ok`、`not_configured` 或 `failed` 状态

该入口不创建商品、不发布闲鱼商品、不下供应商订单，也不写入第三方 Cookie。候选结果只允许进入后续人工审核和商品草稿流程。

## 配置

```dotenv
XIANYU_SOURCING_COMMAND=xianyu
SUPPLIER_1688_COMMAND=1688
SUPPLIER_PDD_MCP_COMMAND=
SUPPLIER_PDD_MCP_ARGS=[]
SOURCING_COMMAND_TIMEOUT_MS=30000
```

`XIANYU_SOURCING_ARGS` 和 `SUPPLIER_1688_ARGS` 接收 JSON 字符串数组。不要把 Cookie、Token、密码或浏览器 profile 路径提交到 Git。

## 当前限制

- 选品候选尚未持久化为 `DemandCandidate`。当前入口用于真实 adapter 联调和报价评估，后续切片再增加观察快照、评分版本和人工审核状态。
- `estimatedProfitMinor` 只扣除已返回的供应商商品价和运费。闲鱼平台费、售后准备金和履约成本仍需从运行配置读取后才可作为发布门禁。
- 只有拿到 PDD/1688 凭证并在目标环境安装对应工具后，才能进行真实 provider 验收。mock、CLI fixture 和单元测试不能代替真实平台数据。
