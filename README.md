# Atelier · 生图服务

服务器自托管的第一版：账号池、API 密钥、持久图片队列、OSS 上传和一个管理后台。

## 技术结构

- React 19 / TanStack Start（SPA 模式）/ Vite / Tailwind CSS / shadcn 风格的 Radix 组件。
- Bun 同时提供静态后台、HTTP API、账号巡检和任务调度。
- SQLite WAL 保存账号与任务，AES-256-GCM 加密账号凭证和 OSS 密钥。API 密钥只存哈希。
- 图片协议暂复用 `basketikun/chatgpt2api` 的 Python 适配代码，通过隔离子进程调用；不启动原项目服务，不读取原项目账号池。
- 无 Redis、无外部数据库。当前只支持一个服务实例，不能使用多个进程或副本共享同一个数据库调度。

## 本地启动

需要 Bun 1.4+ 和 Python 3.13。

```sh
bun install --frozen-lockfile
python3 -m venv .venv
.venv/bin/pip install -r adapter/requirements.txt
bun run setup
```

把 `.env` 中 `PYTHON_BIN` 设置为虚拟环境 Python 的绝对路径。`setup` 会生成管理员密钥和加密主密钥；已有配置不会覆盖。

```sh
bun run build
bun run start
```

打开 `http://127.0.0.1:3080`，使用 `.env` 中的 `ADMIN_KEY` 登录。开发时使用 `bun run dev`，界面位于 5173，接口位于 3080。后台运行可使用 `scripts/service.sh start`，通过 `BUN_BIN` 指定 Bun 路径。

## 服务器部署

```sh
# 先准备 .env 中的 ADMIN_KEY、MASTER_KEY、BASE_URL
docker compose up -d --build
```

也可以在服务器的仓库目录中使用部署脚本，它会先拉取最新代码，再检查 `.env`、备份数据库、构建并重启容器，再等待健康检查通过：

```sh
scripts/deploy.sh             # 拉取当前分支最新代码后部署
scripts/deploy.sh --no-pull   # 不拉取，直接部署当前代码
scripts/deploy.sh --help      # 查看全部选项（跳过备份、清理旧镜像、超时时间）
```

数据库快照保存在 `backups/atelier-<时间>.sqlite`（仅在容器运行时备份），每次新备份成功后只保留最近 3 份，自动删除更早的脚本备份。健康检查未通过时脚本会打印最近的容器日志并以非零状态退出。

Compose 默认仅监听宿主机 `127.0.0.1:3080`，由服务器的 HTTPS 反向代理转发。将 `BASE_URL` 设置为实际访问的 HTTPS 域名；HTTPS 下登录 Cookie 启用 Secure。账号和图片保存在持久卷 `atelier_data` 中。

本地结果图和上传的参考图默认保留 1 小时。服务在启动时和之后每小时清理一次，文件满 1 小时后会在下一轮清理时删除。任务记录保留，清理后的本地结果无法通过 `/media/` 或 Base64 读取。显式配置的 `IMAGE_RETENTION_HOURS`（1～720）仍生效，升级时如已设为 24，需要改为 1 或移除该配置。

请备份数据库和 `MASTER_KEY`。丢失主密钥后，数据库中的加密凭证无法恢复。服务启动会恢复尚未上传的图片；重启时仍在生成且无本地结果的图片会标记为失败，由管理员确认后重试，避免重复扣上游额度。

## 第一次接入

1. 在「账号池 → 添加账号 → 授权登录」获取设备码，打开 OpenAI 官方页面，登录并输入设备码。后台会自动换取凭证、加密保存并验证账号，无需复制 Token。此方式添加的是 Codex 来源账号，既可生成 Codex 来源的模型，也可生成网页来源的 `gpt-image-2`（走网页协议，不消耗 Codex 额度）；网页 Token 和已有 JSON 仍可在「手动导入」中添加。
2. 在「服务设置」配置 OSS。保存后点击测试，实际验证一次写入、读取和删除。图片访问域名留空时使用私有签名 URL，查询任务时重新签名。
3. 推荐客户端将图片直传 OSS，并添加允许读取的参考图域名。接口也接受 SDK 上传的图片文件。参考图最多 7 张、单图 10 MB，支持 PNG/JPEG/WebP；URL 仅接受允许域名的 HTTPS 地址，禁止重定向和私网目标。
4. 在「API 密钥」创建业务密钥。完整密钥只显示一次，不要使用管理员密钥接入业务。
5. 创建本地演示可查看队列流程。演示输出是固定 SVG，明确标记为演示，不调用 ChatGPT，也不测试 OSS。

生图并发按账号限制：每个账号在「账号池」中设置并发上限（1～30，新账号默认 1），总容量等于所有可用账号的并发上限之和，单个任务的图片可以占用任意空闲名额。调度优先把图片分给负载率（处理中 ÷ 上限）最低的账号，负载相同时选最久未使用的账号。生图请求由常驻的 Python 进程池处理（默认 4 个接收新请求的进程，`ADAPTER_WORKERS` 可调），每个进程用线程同时等待多张图片。设置 `ADAPTER_POOL=0` 可回退为每张图片一个独立进程，用于对比或排查问题。队列容量默认 500 张。Web 额度在分配时预占，生成完成后扣减；Codex 的独立图片额度不能从网页额度接口推断，所以显示为「未获取」。

模型来源决定使用的上游协议：`source: "web"` 走 ChatGPT 网页对话链路，`source: "codex"` 走 Codex Responses 链路，`source: "openai"` 走官方 Images API。网页来源的模型（`gpt-image-2`）也可以分配 Codex 授权账号：Codex 的 OAuth 凭证同样具备 chatgpt.com 后端权限，调度时按任务来源选择网页协议，因此不消耗 Codex 的图片额度。Codex 来源的模型仍然只分配给 Codex 账号，并照常使用 Codex 额度。

参考图从 OSS 按块下载到暂存文件，以文件路径传给 Python。Codex 链路按块将参考图编码到请求临时文件，通过 curl 读取回调上传，避免等待上游时保留整份 Base64 和 JSON 请求体。上游响应也按块落到临时文件，随后逐个解析 SSE 事件，取得一张结果后释放重复事件；每个 Python 进程默认同时解析、解码最多 2 张结果图（`ADAPTER_IMAGE_PROCESSING`，1～32），其余请求继续等待，不持有完整结果图的内存副本。参考图下载和 OSS 结果上传共用最多 4 个传输名额（`IMAGE_TRANSFER_CONCURRENCY`，1～32）；上传直接读取结果文件。

Codex 请求体和响应的匿名临时文件在请求结束或进程退出时自动关闭、删除。该方式以临时磁盘空间和 I/O 换取较低内存；可通过 `TMPDIR` 指定已有且可写的磁盘目录，使用 tmpfs 会占用内存。内存还取决于图片大小、并发和分配器行为，不能把“100 张并发低于 1 GB”当作所有负载的保证。业务只需要图片地址时使用异步任务接口，或显式设置 `response_format: "url"`，避免再次从 OSS 读取图片并编码返回。

单个请求超时后图片判为失败，但 Python 线程无法中途取消：在该请求真正结束前，账号名额保持占用、这张图片不能重试，迟到的结果会被丢弃；所在进程不再接收新请求，只剩超时请求时立即回收。每次尝试写入独立的暂存文件。

管理后台的任务列表和详情网格按需加载缩略图（长边分别不超过 96 和 320 像素），点击图片打开大图预览时才加载所选原图。缩略图由本机或阿里云 OSS 图片处理生成，浏览器私有缓存 1 小时，服务器不另存缩略图。缩略图不可用时显示占位图，仍可点击查看可用的原图。

任务列表显示总耗时（从提交到结束，包含排队）和已结束图片的平均处理耗时。详情中每张图片分别显示排队等待与本次处理耗时，处理时间包含参考图读取、生图及上传，进行中每 3 秒更新。重试重新记录本次排队和开始时间；仅重传时显示本次重传时间，任务总耗时仍保留完整的提交至结束时长。旧记录没有时间信息时显示「—」。

管理员在「任务队列 → 失败日志」可查看全局最近 10 次图片失败，点击「查看任务」回到对应任务。每张图片每次失败记一条，包括生成、上传、补传失败和服务重启导致的生成中断。重试成功后原记录仍保留，手动取消和本地演示不计入。日志从升级后开始写入 SQLite，重启保留，超过 10 条自动淘汰最早的记录。

日志分列排队、生成（含参考图处理）和上传耗时，未执行或无法确定的阶段显示「—」。补传仅记录本次上传耗时。日志使用错误摘要（如超时秒数、HTTP 状态码），不复制提示词、参考图地址或上游原始响应。仅管理员接口 `GET /api/bootstrap` 的 `recentFailures` 返回这组记录。

队列积压时，管理员可在「任务队列」中勾选需要丢弃的旧任务，再选择「强制取消」。进行中的筛选也会显示超过最近 100 条记录、仍占用队列或账号名额的任务。强制取消会立即释放所选任务的待处理图片名额，保留已交付的结果。OpenAI 本地请求会中止，网页和 Codex 流程会丢弃旧结果并回收空闲的适配器进程。上游已接收的请求仍可能完成或计费。

账号巡检遇到 TLS、连接超时等临时网络故障，会最多尝试 3 次；仍失败则显示网络错误，并约 30～45 秒后自动重新验证。失效凭证不走这条快速重试流程，图片生成也不会自动重发。验证前若刷新了 Token，后续网络故障不会丢失已轮换的凭证。此机制改善临时故障恢复，不代表解决服务器出站网络本身的问题。

账号凭证临近到期时，同一账号的并发请求共用一次续期，先保存轮换后的凭证，再开始生图；旧请求迟到的结果不能覆盖新凭证。账号验证遇到 `token invalidated`（上游 HTTP 401）且保存了 `refresh_token` 时，会尝试续期一次并重新验证，即使 Token 标记的到期时间还没到。该恢复只重试账号验证，不自动重发图片生成。缺少或已失效的 `refresh_token` 仍需重新授权，或重新导入完整凭证；同一账号身份会更新原记录，无需先删除账号。

图片按张写入暂存文件，再按配置保存在本地或上传 OSS。上传失败时，在文件保留期内点击重试仅补传，不重新生图；超过保留期清理后，重试会重新生图。上传成功后立即清理暂存文件；本地结果、上传失败文件和遗留暂存文件按 `IMAGE_RETENTION_HOURS` 自动清理。OSS 中的对象不在本机清理范围内。

上传的参考图保存在私有的 `data/references/` 中，按内容去重，支持排队、服务重启和重试；不通过 `/media/` 对外提供访问。参考图按最后上传时间自动清理，排队中或运行中的任务引用的文件会保留；过期清理后需要重新提交参考图。直接上传文件会占用服务入口带宽；继续使用 OSS 地址可省去客户端到服务这一段图片上传流量。

## HTTP API

所有业务接口需要 `Authorization: Bearer <业务密钥>`。密钥只能查询自己提交的任务。

```sh
curl https://your-service.example/v1/image-tasks \
  -H "Authorization: Bearer $IMAGE_API_KEY" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: order-001' \
  -d '{"model":"gpt-image-2","prompt":"极简护肤品广告摄影","n":7}'
```

返回 HTTP 202 和任务对象。轮询 `GET /v1/image-tasks/{id}`，获取每张图片的 `queued/generating/uploading/success/error/cancelled` 状态和结果 `url`。

- `POST /v1/images/generations`：同步返回，默认 `response_format: "url"`，也支持 `b64_json`。
- `POST /v1/images/edits`：接受 `multipart/form-data` 的 `image` 单文件或 `image[]` 多文件，以及 JSON 图片地址。默认返回 `data[].b64_json`，可显式设置 `response_format: "url"` 返回存储地址。
- 支持字段：`model`、`image`、`prompt`、`size`、`quality`、`n`（1～7）、`response_format`。尺寸只读取 `size`，客户端请传像素尺寸（如 `3840x2160`）或 `auto`；未配置的尺寸会综合比例与分辨率匹配最接近的配置项，原有的 size 比例写法（如 `16:9`）按比例匹配。不转换 `1K/2K/4K` 档位，也不读取 resolution、image_size、imageSize、aspect_ratio、aspectRatio。未传 size 或无法识别时使用第一个明确尺寸。内置配置默认仅有 `1024x1024`、`1536x1024`、`1024x1536`、`auto`，更高分辨率需先在配置页添加。`quality` 支持 `auto`（默认）、`low`、`medium`、`high`，2.5 Sunburst 和两个 2.6 模型另支持 `xhigh`、`max`，其他取值按模型配置降级（如 `hd`→`high`、`standard`→`medium`，无法识别时为 `auto`，不支持 `auto` 时取配置的第一档）。尺寸和质量可通过下述模型配置调整。当前只输出 PNG，不支持 complexity、mask、透明背景、其他输出格式或 SSE。
- 上述两个同步接口也接受 `async: true` 返回 HTTP 202 的任务对象，这是本服务的扩展。
- 同步等待最多 180 秒。超时返回 HTTP 504 和 `task_id`；后台任务继续执行，应查询已有任务，勿直接重新提交。
- `POST /v1/image-tasks/{id}/retry`：重试失败图片；已有暂存结果仅重传。已取消任务不可重试。
- `POST /v1/image-tasks/{id}/cancel`：取消尚未开始的图片；正在生成的图片仍完成并保存。
- `POST /api/tasks/force-cancel` 仅供管理员使用。请求体传入 `task_ids` 字符串数组，响应按 `cancelled` 和 `skipped` 返回任务 ID。已结束或不存在的任务会跳过，重复发送同一批 ID 不会重复释放名额。
- `GET /v1/models`：默认返回 `gpt-image-2`（网页来源）、`codex-gpt-image-2`（Codex 来源，使用上游 `gpt-image-2`）、`gpt-image-2.5-sunburst`、`gpt-image-2.6-sunburst` 和 `gpt-image-2.6-flare`（后三者为 Codex 来源，原样传递模型名）。每个条目包含 `source`、`sizes`、`qualities`。管理员添加的 OpenAI API 映射使用自定义模型 ID 和 `source: "openai"`。`available` 仅表示账号池中有可用的对应来源账号或 API Key，不代表已逐一验证模型权限；网页来源的可用性把 Codex 授权账号也计入。

### 配置生图模型

登录管理后台，打开侧栏的「模型配置」页面，即可管理模型，无需修改配置文件或重启服务。配置保存在 SQLite 数据库中，刷新网页或重启后仍然保留。首次使用会自动初始化上述五个模型，默认模型为 `gpt-image-2`。

- 点击「添加模型」填写模型 ID、显示名称、调用来源、支持的尺寸与质量档位，以及可选说明。账号池来源使用实际上游模型名；OpenAI API 来源可填写自定义客户端模型 ID，并单独配置上游模型。
- 点击行内的编辑按钮修改名称、说明、上游模型映射、尺寸和质量档位。模型 ID 和调用来源在编辑时固定；如需更换，请添加新模型。
- 点击「设为默认」后，API 请求省略 `model` 时使用该模型；后台创建任务优先选择有可用账号的默认模型。
- 停用的模型会从任务创建和 `/v1/models` 列表中隐藏，不接受新任务。已排队和执行中的任务继续使用原模型，历史记录和重试不受影响。删除模型同样保留已有任务。
- 默认模型必须保持启用。如需停用或删除，请先将其他启用的模型设为默认。

尺寸每行一个，也可用逗号分隔，第一个明确尺寸是默认值。宽高须为 16 的倍数、比例介于 1:3～3:1，至少填写一个明确尺寸；可加 `auto`。所有来源均以配置的尺寸列表为准：精确命中时直接使用；其他像素尺寸综合比较宽高比例和分辨率大小，选择列表中最接近的一项。只提供比例时按比例匹配，相同匹配程度保留配置顺序；不传尺寸或无法识别时使用第一个明确尺寸。auto 也仅在配置中包含时使用。质量可勾选 `auto/low/medium/high/xhigh/max`，至少选择一档。不支持的质量优先降至较低的已配置档位，无法识别时使用 `auto`，未启用 `auto` 时使用第一档。配置的能力须符合实际账号和上游支持范围。网页协议当前仅识别 `gpt-image-2`，其他模型可使用 Codex 或 OpenAI API 来源。默认的 2.6 模型质量档位参考 [OpenAI 官方图片提示指南](https://developers.openai.com/api/docs/guides/image-prompting)。

页面底部的「Codex 调用设置」管理负责调用图片工具的文本模型，初始值为 `gpt-6.1-sol`。保存后，新发起的生成请求使用更新后的值；已发起的请求不受影响。客户端 `model` 字段继续填写生图模型，例如 `gpt-image-2.6-flare`。

模型管理接口仅限管理员：`GET/POST /api/models`、`PATCH/DELETE /api/models/{id}`、`POST /api/models/{id}/default`，以及保存内部调用模型的 `POST /api/model-settings`（请求体为 `{"responsesModel":"gpt-6.1-sol"}`）。业务密钥只可读取已启用的 `/v1/models`，不能修改配置。无效配置会返回具体错误，不会覆盖已保存的值。

Codex 请求复用适配器已有的 curl_cffi 客户端，以使用一致的 TLS、压缩解码和代理设置；不会在连接异常后自动重复发起出图请求。

### OpenAI API Key 与模型映射

在「账号池 → 添加账号 → OpenAI API Key」中添加一把或多把官方 API Key，分别设置名称和并发上限（1～30，每把默认 5）。密钥加密保存在数据库中，页面只显示名称和尾号，完整密钥不会返回。每把 Key 可以独立启停、调整并发、替换或删除，并分别记录成功和失败次数；正在生图时禁止替换或删除。

同一个 Key 重复添加会更新原记录。账号池的「更新 Key」中留空保留当前密钥，填写新 Key 可替换，并保留原记录的设置与统计；停用状态也会保留。旧版模型配置页保存的单把 Key 在启动时自动迁移到账号池，保留其并发设置，重复启动不会重复添加或覆盖已有记录。

添加模型时选择「OpenAI API」，例如：

| 配置项 | 值 |
| --- | --- |
| 模型 ID（客户端使用） | `gpt-imag-2.6-sunburst-api` |
| 调用来源 | `OpenAI API` |
| OpenAI 上游模型 ID | `gpt-image-2.6-sunburst` |

客户端请求中的 `model` 填写 `gpt-imag-2.6-sunburst-api`，服务端实际向 OpenAI 发送 `gpt-image-2.6-sunburst`。所有 OpenAI API 来源的模型从账号池的可用 Key 中分配任务，优先选择负载率最低、最久未使用的 Key，并遵守各自的并发上限；不会占用 Codex 或网页账号的并发。任务提交时保存调用来源和上游模型映射，因此之后编辑、停用或删除模型不会改变已有任务的映射。

使用 API 4K 时，先在模型配置的「支持的尺寸」中加入 `3840x2160`（横图）和/或 `2160x3840`（竖图），客户端 size 填写对应像素尺寸。未配置的尺寸会自动匹配到列表中的接近项，例如配置包含 3840x2160 时，4096x2304 会匹配到它；相同比例的 1K、2K、4K 候选也会比较分辨率，不再总是选择第一项。JSON 生成和 multipart 编辑使用相同规则，不会将未配置的请求尺寸原样发送上游。OpenAI API 的配置尺寸仍须满足宽高为 16 的倍数、每边最多 3840、比例介于 1:3～3:1、总像素为 655360～8294400 的约束。quality 只控制质量档位；已有任务保留提交时确定的尺寸，需要应用新匹配规则时请新建任务。

无参考图使用官方 [Images Generations 接口](https://developers.openai.com/api/reference/resources/images/methods/generate)，有参考图使用 [Images Edits 接口](https://developers.openai.com/api/reference/resources/images/methods/edit)，保留图片顺序、尺寸和质量参数。每张图请求一次，结果保存为 PNG，并继续使用现有本地存储或 OSS、异步队列、URL / Base64 交付流程。上游错误、连接异常或超时不自动重发，避免重复生成；实际可用模型与额度由 API Key 权限决定。

OpenAI API 来源的图片从取得 Key 并发名额起最多等待 4 分钟，包括处理参考图和读取上游结果。若后台设置的单图超时更短，则采用该设置。超时会取消本地请求，将图片标为失败，并立即释放名额给队列中的下一张图。上游可能已处理该请求，请确认后再手动重试。

编辑请求先将 multipart 请求体按块写入私有临时文件，再以确定的长度上传，避免当前 Bun 与 HTTPS 代理组合下直接发送流式请求体时出现连接意外关闭。该方式不会把多张参考图合并成一个内存缓冲区；请求结束后清理临时文件，异常退出的残留由常规磁盘清理回收。连接中断时会提示上游结果未知，需要确认后手动重试。

401 认证失败会将对应 Key 标为异常，其余 Key 继续处理排队任务。其他失败会让对应 Key 冷却约一分钟。失败图片不自动换 Key 重发，需要管理员确认后手动重试。停用全部 Key 后，已有排队任务等待重新启用 Key，新的任务会提示无可用 Key。

管理员通过 `POST /api/accounts` 保存 `{ "source": "openai", "items": { "name": "项目 A", "api_key": "sk-…", "slots": 5 } }`，`items` 也支持数组。传入 `accountId` 更新指定 Key，空 `api_key` 保留当前密钥；通过原有 `PATCH/DELETE /api/accounts/{id}` 启停、调整并发或删除。模型配置仍通过模型管理接口保存 `source: "openai"` 和 `upstreamModel`，业务密钥无权修改凭证或映射。

Python SDK 图片编辑（`pip install openai`）：

```python
import base64
import os
from contextlib import ExitStack
from openai import OpenAI

client = OpenAI(
    base_url="http://192.168.31.26:3080/v1",  # 换成实际服务地址
    api_key=os.environ["IMAGE_API_KEY"],
    timeout=240.0,
    max_retries=0,  # 避免等待超时后自动重复提交；可用幂等键安全重试
)
with ExitStack() as stack:
    images = [stack.enter_context(open(path, "rb")) for path in ["person.png", "scene.png", "style.png"]]
    resp = client.images.edit(
        model="gpt-image-2.5-sunburst",
        image=images,
        prompt="把图1人物放进图2场景，沿用图3的色彩风格，保持光线一致",
        size="1536x1024",
        quality="high",
        extra_headers={"Idempotency-Key": "order-001-edit"},
    )
with open("fused.png", "wb") as file:
    file.write(base64.b64decode(resp.data[0].b64_json))
```

JSON / OSS 输入示例（可使用 `image`、`image_urls` 或 `images: [{"image_url": "https://..."}]`，一次请求只选一种）：

```json
{
  "model": "gpt-image-2.5-sunburst",
  "image": ["https://your-oss.example/person.png", "https://your-oss.example/scene.png", "https://your-oss.example/style.png"],
  "prompt": "把图1人物放进图2场景，沿用图3的色彩风格，保持光线一致",
  "size": "1536x1024",
  "quality": "high",
  "response_format": "url"
}
```

上传请求总大小最多 72 MB（非上传 JSON 最多 1 MB）。如使用反向代理，也需允许这个请求大小及至少 180 秒的同步响应等待。Base64 返回 OSS 结果时，服务器需要从 OSS 读取图片，因此业务服务仅需地址时建议使用 `response_format: "url"`。异步接口始终返回任务对象及图片 URL。

幂等标识按业务密钥隔离；相同标识和相同参数返回原任务，即使账号额度已耗尽；相同标识但不同参数返回错误。

## 设备码授权

- 设备码最长有效 15 分钟。浏览器只取得官方页面、设备码和进度，设备会话标识、授权码与 Token 不会返回前端。
- 服务端按提供方要求的间隔轮询；限流时退避。取消或过期后清除加密的临时授权信息；取消后迟到的结果不会导入。
- 完成授权时验证 PKCE、ID Token 签名、签发者、客户端和有效期，随后保存凭证与对应的 `client_id`、刷新地址和过期时间。生图可用性单独验证。
- 已有 Codex 账号可直接点击行内「重新授权」，在官方页面登录原账号后更新凭证，保留账号 ID、名称、并发设置和历史统计。登录账号不一致、取消或授权失败时不修改原凭证；停用账号更新后仍保持停用。正在生图时需等待完成。网页账号通过行内「更新凭证」导入同一账号的新凭证。
- 关闭弹窗取消等待；浏览器刷新后重新打开弹窗可恢复未过期的等待。服务器重启后未完成授权失效，需要重新开始。
- 若官方提示设备码登录未启用，请在 ChatGPT 安全设置或工作空间权限中开启。该功能当前为 Beta，网络或账号权限不支持时可手动导入。
- 每个管理员登录会话同时只保留一次授权，设备码仅用于本人刚刚发起的登录。不要分享设备码或替别人确认授权。
- 默认使用 Codex 设备码客户端。如需指定已获准使用的客户端，可在服务端设置 `CODEX_OAUTH_CLIENT_ID`。它必须支持对应设备码流程，不能任意替换。

管理接口：`POST /api/accounts/authorize` 发起，传入 `{ "accountId": "acct_…" }` 可为指定 Codex 账号重新授权；`GET /api/accounts/authorize/{id}` 查询；`DELETE /api/accounts/authorize/{id}` 取消。手动更新通过 `POST /api/accounts` 传入 `accountId`、`source` 和单份 `items`。仅管理员可用，授权状态绑定到发起时的登录会话。

## 检查与当前验证范围

```sh
bun run check
bun test
python3 adapter/test_bridge.py
bun run build
```

可选的 Linux 内存回归检查（使用安装了适配器依赖的 Python）：

```sh
.venv/bin/python scripts/benchmark-memory.py --max-mib 1024
```

脚本以本地假上游验证 100 张 Codex 图片并发，分别测试无参考图、每请求一张约 3 MiB 参考图；所有结果约 3 MiB 并集中返回。它记录 Bun 适配器加 4 个真实 Python worker 的采样 RSS/PSS，核对每张结果的内容哈希，并在 PSS 超过指定值时失败，不读取实际账号或调用真实生图服务。PSS 会分摊共享内存，但不包含文件缓存、真实 TLS/OSS、完整 HTTP 服务和客户端 Base64 响应开销，因此不是容器内存硬上限测试。临时测试数据会自动清理。

自动检查覆盖鉴权、凭证加密、账号去重、业务任务隔离、设备码轮询与取消、JWT 验签、幂等、并发与额度预占、队列上限、重启恢复、仅补传和 7 张演示流程。图片编辑检查覆盖多文件上传、大小与内容限制、图片顺序、尺寸和质量持久化、Base64 / URL 返回、OSS 结果读取以及重复提交去重。Python 检查验证凭证刷新与上游图片工具的模型和参数传递。没有实际完成账号授权和配置 OSS 时，不能确认上游真实出图和云存储可用性。Docker 配置需在安装 Docker 的服务器上构建验证。

## 协议代码来源

`adapter/protocol/` 中的协议代码来自 https://github.com/basketikun/chatgpt2api ，固定参考提交 `92dd80e`，保留原始 MIT LICENSE。原作者 README 另有用途限制声明，商业上线前需澄清其授权表述。当前适配器保留上游协议实现与依赖，以便独立更新；项目未提供官方 API 权益，也不保证网页协议长期稳定。
