# 运行 RAGFlow v1.0.0 容量验收

本验收通过原版 API 创建两个私有测试数据集。主库默认上传 10,000 份独立合成 TXT，对照库上传 1 份。程序分页核对每份文件的 ID、大小、解析状态和有效块数，并抽查主库首、中、尾及对照文件的检索、原始字节和跨库拒绝。资料保持可复验。

## 隔离后端

原版使用 `infiniflow/ragflow:v1.0.0` 和提交 `db1cd5929a7885a3074547791f5ecc4d2f891739` 的部署文件。官方建议起步配置为 4 核、16 GB RAM 和 50 GB 可用磁盘。默认 Elasticsearch 需要 Docker Linux 主机上的 `vm.max_map_count >= 262144`。在已获授权的新部署目录使用独立 Compose 项目，启动前为测试部署配置独立密码。保留现有 RAGFlow 实例及其卷。[官方部署说明](https://github.com/infiniflow/ragflow/tree/db1cd5929a7885a3074547791f5ecc4d2f891739/docker)

```powershell
git clone --depth 1 --branch v1.0.0 https://github.com/infiniflow/ragflow.git ragflow-capacity-upstream
Push-Location ragflow-capacity-upstream/docker
# 按官方 docker/.env 与端口映射配置环回测试实例（内置 loopback.compose.yml 已随 Docker 编排清理移除）
docker compose -p avenlo-ragflow-capacity -f docker-compose.yml config --services
docker compose -p avenlo-ragflow-capacity -f docker-compose.yml up -d
Pop-Location
curl.exe -fsS http://127.0.0.1:19380/api/v1/system/healthz
curl.exe -fsS http://127.0.0.1:19380/api/v1/system/version
```

验收端点使用环回 API 端口 `19380`。配置模型时可由管理员在环回 Web `http://127.0.0.1:18080` 准备专用测试账号，也可连接已配置的测试租户。使用百炼时，在 RAGFlow 模型提供方注册 `Tongyi-Qianwen` 和所在地域支持的 `text-embedding-v4`。默认实例的模型引用为 `text-embedding-v4@Tongyi-Qianwen`。该提供方的固定 Go 实现通过原生 DashScope 接口区分文档和查询向量，模型目录指定单批最多 10 个输入。容量脚本的 25 文件 HTTP 批次独立于服务内部调用模型的批次。可使用另行配置的本地 Embedding 模型进行容量验收。[模型配置指南](https://ragflow.io/docs/v1.0.0/llm_api_key_setup) · [固定 Go 提供方](https://github.com/infiniflow/ragflow/blob/db1cd5929a7885a3074547791f5ecc4d2f891739/internal/entity/models/aliyun.go)

## 执行与续跑

使用父进程提供专用 RAGFlow API Token `RAGFLOW_API_KEY`。下例会运行真实 Embedding，用 `--count 10` 和不同目录可以先做小规模实服验收。连接百炼时按其用量计费。

```powershell
node dsh/scripts/verify-avenlo-ragflow-capacity.mjs --live --base-url http://127.0.0.1:19380 --embedding-model text-embedding-v4@Tongyi-Qianwen --run-dir .artifacts-local/ragflow-acceptance/live-10000
```

同一目录、服务地址、模型和文档数用于续跑。按 Ctrl+C 后，脚本等待当前写请求结束，再停止发送后续请求。已排队的服务端任务可能继续。若 `pending.json` 记录上次请求结果未知，确认该请求已结束后用 `--resume-ambiguous` 续跑。若脚本曾被强制终止，先核对 `run.lock` 中记录的进程已退出，再移除该锁文件。整次验收通过后写入 `evidence.json`。

运行 `node --test dsh/scripts/verify-avenlo-ragflow-capacity.test.mjs` 可在本机隔离 HTTP 仿真重复全部分页、文件批次、原件字节、跨库检查和中断续跑。仿真报告会标为 `protocol-simulation`。
