# GitHub 自动测试与发布

仓库已提供 `.github/workflows/ci-release.yml`。代码上传到 GitHub 并启用 Actions 后，每次向 `main` 提交代码都会自动测试；测试通过后，工作流把该提交构建为 GHCR 镜像。首次服务器连接配置完成并开启 `WMS_AUTO_DEPLOY` 后，同一工作流会继续验证候选版本并切换生产流量。日常修改不需要仓库操作员登录服务器或输入终端命令。

**提供了工作流文件，并不表示 GitHub 仓库已经上传成功、Actions 已实际运行，或生产服务器已经连接。** 这些状态分别由 GitHub 仓库、Actions 运行结果和生产部署任务的结果确认。没有开启自动部署时，工作流明确显示“服务器自动部署尚未启用”，不会访问服务器。

## 每次修改后会发生什么

| 阶段 | 自动执行的内容 | 失败时的行为 |
| --- | --- | --- |
| 合并请求检查 | Node.js 24、`npm ci`、临时 PostgreSQL 16、登录权限与库存并发测试、Python PTY 命令行测试、生产构建、真实生产 HTTP 验收 | 检查失败，不发布镜像，也不连接生产服务器 |
| `main` 提交检查 | 对这次提交重新执行完整检查，构建时写入完整提交 SHA | 失败即停止后续发布 |
| 镜像发布 | 首次构建 `linux/amd64` 镜像，写入 `RELEASE_ID` 和 OCI 提交标记，发布到 `ghcr.io/<所有者>/<仓库>`；重跑同一提交时验证并复用原镜像 | 镜像查询、验证或发布失败即停止服务器部署 |
| 部署开关 | 检查仓库变量 `WMS_AUTO_DEPLOY` 是否严格等于 `true` | 未开启时清楚记录跳过原因，保留已发布镜像 |
| 候选版本发布 | 核对当前提交仍是 `main` 最新提交，通过固定主机指纹的 SSH 调用服务器 `./wms release <镜像摘要> <提交SHA>` | 配置错误或候选版本验证失败时，任务显示失败；服务器发布程序负责保留或恢复原版本 |
| 发布记录 | 在 Actions 摘要中记录提交 SHA、不可变镜像摘要，以及发布或跳过结果 | 可以按提交和摘要追溯，不靠 `latest` 标签判断线上版本 |

自动验收使用工作流专用的临时数据库。数据库地址固定为 runner 的 `127.0.0.1`，不会使用服务器数据库密码。库存与登录测试使用各自的测试 schema；HTTP 验收随后使用空的 `public` schema，并运行实际编译后的 Node 服务。HTTP 验收脚本中的本机 HTTP 例外仅用于这个临时测试过程。

合并请求采用 `pull_request` 事件；发布任务仅在 `push` 到 `main` 时运行。不会用 `pull_request_target` 执行外部合并请求代码，外部合并请求不会取得镜像写权限或服务器密钥。工作流默认只有代码读取权限，只有镜像发布任务获得 `packages: write`。向 GHCR 发布使用 GitHub 自动提供的 `GITHUB_TOKEN`，不需要把个人访问令牌贴进聊天。[GitHub 官方镜像发布说明](https://docs.github.com/en/actions/tutorials/publish-packages/publish-docker-images)

## 首次 GitHub 配置

首次连接由代码维护者完成一次；仓库操作员继续在网页里使用库存系统。

1. 将项目上传到选定的 GitHub 仓库，默认分支使用 `main`，保留 `package-lock.json`、Dockerfile 和 `.github/workflows/ci-release.yml`。仓库中不得上传 `.env`、备份或密钥。
2. 在仓库的 **Actions** 页面允许该工作流运行。若组织限制了 Actions 或 Packages，需要组织管理员允许仓库读取代码及向 GHCR 发布自己的包。工作流已按任务声明所需最小权限，不需要为所有工作流放开写权限。
3. 查看第一次 `Test, build and release` 运行。先确认 `Test and production HTTP acceptance` 和 `Publish the tested image to GHCR` 通过；此时服务器部署仍保持关闭。
4. 在 **Settings → Rules → Rulesets** 或分支保护中，为 `main` 设定合并前必须通过 `Test and production HTTP acceptance`。这样失败的合并请求不能直接合入；工作流本身也会阻止失败提交继续发布。
5. 由服务器维护者完成下一节的一次性连接配置，然后将仓库变量 `WMS_AUTO_DEPLOY` 设为 `true`。可以重跑最新 `main` 提交的整个工作流，不必为了启用部署修改业务代码。

GHCR 包默认可见性、所属仓库访问及组织策略应在该包的设置页确认。若同名包此前手动创建过，需要确认此仓库有向该包发布的权限；首次成功发布的 Actions 摘要会给出实际镜像名称。[GitHub Container registry 权限与认证说明](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)

## 首次服务器配置

这部分只在服务器准备时完成一次；暂未选择或提供服务器时，保留部署开关关闭即可。以下配置不通过提交代码传递，也不要将私钥或令牌粘贴到聊天、提交或 Actions 日志中。

服务器维护者先按项目部署文档准备 Linux x86_64 服务器、Docker Compose、域名 HTTPS、持久化数据库和备份目录，在固定目录放置与发布协议一致的 `wms` 程序及部署文件，并完成首个可用版本和管理员初始化。当前 CI 发布 `linux/amd64` 镜像；若之后选择 ARM64 服务器，需要先增加相应架构的构建与验收配置。

若镜像是私有的，服务器的部署账户需预先完成 GHCR 登录，凭据只需要目标包的读取权限。GitHub Actions 用于上传镜像的短期 `GITHUB_TOKEN` 不会传给服务器。服务器读取私有镜像所需的凭据，由服务器维护者通过受控的凭据配置流程保存；不要提交进仓库。更改服务器账号或运行 Docker 的用户后，要确认实际执行 `./wms release` 的同一个用户仍能读取镜像。

服务器部署目录应由部署账户可读，账户应能执行所需的 Docker 命令及发布操作，并允许非交互 SSH 登录。`./wms release` 本身必须可执行。部署密钥应专用于这台服务器，和上传代码到 GitHub 的 SSH 密钥分开；把其公钥配置到服务器，私钥只存入下面的 Actions secret。

在仓库 **Settings → Secrets and variables → Actions** 中设置：

| 类型 | 名称 | 要填写的内容 |
| --- | --- | --- |
| Repository variable | `WMS_AUTO_DEPLOY` | 首次准备完成后填写 `true`；未设置或其他值均关闭自动服务器部署 |
| Repository variable | `WMS_HOST` | 服务器 DNS 名称或 IPv4，例如 `warehouse.example.com`；不含 `https://`、端口或路径 |
| Repository variable | `WMS_SSH_USER` | 专用 Linux 部署账户，例如 `wmsdeploy` |
| Repository variable | `WMS_SSH_PORT` | 可选；缺省为 `22`，允许 `1` 至 `65535` 的整数 |
| Repository variable | `WMS_DEPLOY_DIR` | 部署绝对路径，例如 `/opt/cangxu`；不含空格、`.` / `..` 路径段或末尾斜线 |
| Actions secret | `WMS_SSH_KEY` | 完整的、专用于部署的 SSH 私钥，保留换行；自动运行时不能依赖交互输入密码 |
| Actions secret | `WMS_KNOWN_HOSTS` | 已从可信服务器控制台或管理员核实的 SSH 主机公钥记录，格式为 OpenSSH `known_hosts` |

`WMS_AUTO_DEPLOY` 必须是**仓库变量**，因为它在选择部署任务时就会被读取。其他设置也按上表放在仓库范围；如需使用 GitHub `production` environment 对密钥进一步隔离，可以将两个 secret 存入该环境，变量仍留在仓库范围。需要完全自动发布时，环境不要另设必须人工批准的 reviewer；如组织已有审批规则，则 GitHub 会先按规则等待审批。

`WMS_KNOWN_HOSTS` 的主机字段必须匹配 `WMS_HOST`；非 22 端口应匹配 `[主机名]:端口`。支持 OpenSSH 已散列的主机记录。工作流只接受预先固定的记录，启用 `StrictHostKeyChecking=yes`；不会在发布时临时 `ssh-keyscan` 再自动信任返回的密钥。服务器重建导致指纹变化时，应先通过可信渠道重新核对，再更新该 secret。

所有服务器参数都会先校验。空配置、可变镜像标签、不完整提交 SHA、含命令字符的主机名或路径、错误端口会在连接前被拒绝。私钥临时文件权限为 `600`，任务退出时删除；SSH 禁止密码回退、代理转发和继承 runner 的个人 SSH 配置。

## 发布、回滚与数据库边界

每次服务器部署收到的是完整的 `ghcr.io/<所有者>/<仓库>@sha256:<64位摘要>` 和 40 位提交 SHA。服务器发布程序会核对候选版本、在切换前验证服务，成功后切换流量。上线失败时，由服务器发布程序按自身验证和回滚规则处理；GitHub 任务会保留失败状态及日志，不能只看“镜像发布成功”就认定上线成功。

同一提交只对应首次成功发布的镜像。重跑工作流会通过经过认证的 GHCR manifest 查询取得原摘要，校验其实际内容摘要、OCI 提交标记和镜像内 `release.json`，再复用它。只有 GHCR 明确返回 `MANIFEST_UNKNOWN` 或 `NAME_UNKNOWN` 的 404 响应时才允许新构建；认证失败、限流、网络错误或未知响应均停止，不会误当成“镜像不存在”而覆盖已有版本。这样候选版本失败后重试，以及成功发布后的重复运行，都保留同一个不可变镜像。若需要更新基础镜像或重新打包代码，应通过新的提交触发发布。

新提交不会主动取消正在进行的发布、切换或回滚。工作流按分支限制并发，生产部署另有固定并发组；GitHub 默认会合并等待中的任务，因此连续快速提交时，尚未开始的中间版本可能被后续提交替代。部署前还会读取 `main` 当前提交；重新运行旧任务不会自动把生产环境降回旧代码。明确回滚应使用服务器发布程序提供的回滚流程。[GitHub 并发控制说明](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)

本流程用于服务器发布门禁允许的兼容版本。**不能保证所有数据库结构或 API 变更都可以不停机切换。** 服务器会阻止不满足兼容条件的自动发布；涉及 schema 或接口协议变化时，需要单独制定兼容迁移、备份、验证和必要的维护窗口方案，再进行发布。自动化不跳过这些门禁。

## 看哪里确认结果

- **测试失败：** 看 `Test and production HTTP acceptance` 失败的具体步骤。服务器没有收到本次发布。
- **镜像发布失败：** 看 GHCR 权限和构建日志。测试通过不等于镜像已经存在。
- **自动部署尚未启用：** 摘要明确显示未连接服务器，这是初次准备期间的预期状态。
- **已跳过服务器部署，main 已有新的提交：** 本次镜像保留，由较新的提交负责后续自动发布。
- **生产发布已完成：** 以 `Verify candidate and switch production traffic` 成功和相应摘要为准，同时可按摘要中的提交与镜像摘要追溯版本。
- **服务器发布失败：** 查看该任务日志及服务器发布状态，确认原版本是否仍在服务。解决具体原因后重跑最新 `main` 的工作流；不要通过重复上传旧代码触发隐式回滚。

## 已固定的官方 Action 版本

Action 使用经官方仓库 release 页面核实的完整提交 SHA。升级时应阅读对应 release 说明并显式修改 SHA。

| Action | 版本 | 固定提交 |
| --- | --- | --- |
| [actions/checkout](https://github.com/actions/checkout/releases/tag/v7.0.1) | v7.0.1 | `3d3c42e5aac5ba805825da76410c181273ba90b1` |
| [actions/setup-node](https://github.com/actions/setup-node/releases/tag/v7.1.0) | v7.1.0 | `949feb2413d6458794dcd2491c4babbbce0c15c1` |
| [docker/setup-buildx-action](https://github.com/docker/setup-buildx-action/releases/tag/v4.4.1) | v4.4.1 | `f87e5991a6d7451dcb8d9637bfbc97413f497069` |
| [docker/login-action](https://github.com/docker/login-action/releases/tag/v4.8.0) | v4.8.0 | `8aa5831fb8d48d8f76594c7ddde61ae58019f550` |
| [docker/build-push-action](https://github.com/docker/build-push-action/releases/tag/v7.0.0) | v7.0.0 | `d08e5c354a6adb9ed34480a06d141179aa583294` |

此文档描述已经写入仓库的自动化及首次配置步骤，不代替 GitHub 上实际成功运行的记录。
