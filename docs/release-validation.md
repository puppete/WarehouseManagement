# 0.3.0 交付验证记录

日期：2026-12-03

## 已实际执行

| 验证 | 环境 / 结果 |
| --- | --- |
| 生产构建 | Node.js 24.22.3、Next.js 16.3.4；编译与 TypeScript 检查通过 |
| 完整自动化测试 | 真实 PostgreSQL 16.16；Node 汇总 67 passed、0 failed、0 skipped，包含两个父测试分组；部署命令使用模拟 Docker，单独标注 |
| 库存核心 | 14 个业务场景；20 个不同请求同时争用 10 件库存，成功 10 笔、拒绝 10 笔，库存与流水一致 |
| 认证和初始化 | 密码、会话、权限、登录限流、管理员并发保护、共享仓库、真实伪终端密码不回显 |
| CSV | 3 项，含前导零、带引号/换行字段、空值、UTF-8 与 GB18030、大小限制 |
| 页面更新策略 | 15 项通过；编辑表单、待完成提交、密码输入、页面可见性、空闲窗口、网络失败、兼容性、存储不可用和防循环载入 |
| 部署状态机与发布清单 | 20 项通过；模拟 Docker 命令、真实 flock，验证切换、各阶段失败、回滚与回滚失败、中断恢复、旧静态资源保留和数据库门禁 |
| 镜像重复发布保护 | Python 10 组离线测试通过；仅明确不存在才构建，既有镜像复用摘要，认证或网络故障不会当成不存在 |
| 生产 HTTP | 使用实际 `.next/standalone/server.js` 与临时 PostgreSQL，10 组验收通过；构建 RELEASE_ID 为 local-validation-0-3-0 |
| 首次安装数据库保护 | 实际 PostgreSQL 中，已有业务表且没有迁移记录时拒绝首次安装，原数据保留且不创建迁移表；空数据库允许首次安装，重复首次安装被拒绝，显式迁移重放通过 |
| 部署配置 | Shell 语法、Compose YAML、回环端口绑定、配置文件 0600 权限、域名/端口切换保留数据库密码验证通过 |
| 数据库运行权限 | 真实 PostgreSQL 中，以非超级用户 cangxu 执行全部实际迁移成功；等价 SQL 重建失败时回滚保留原数据，成功重建后可清理旧会话 |

生产 HTTP 验收覆盖数据库迁移重复执行、匿名拒绝、平台身份头不可冒用、员工首次改密、旧会话撤销、管理员/操作员/只读权限、三个账号共享同一库存、稳定操作人 ID、重复提交、跨域写入拒绝、CSV/仓库 JSON 导出、停用和退出。

0.3.0 还验证公开只读的 `/api/version` 返回正确版本与 `no-store` 响应，以及实际生产登录页引用的 JavaScript/CSS 均使用 `/releases/<releaseId>` 前缀且可正常读取。页面自动重载保护验证的是策略逻辑，尚未执行真实浏览器跨版本交互验收。

GitHub 工作流的 YAML、固定 Action 提交引用、13 段内嵌 shell 和 Python 语法通过检查。SSH 发布助手还通过 3 组成功与 32 组错误或缺失参数的模拟测试；这些测试没有连接外部服务器。依照 Dockerfile 在隔离目录组装 standalone 最终文件布局，实际执行了 pg/auth 导入与发布元数据检查。

复验入口：`npm test`（配置独立 TEST_DATABASE_URL）、`python3 -B scripts/test-ci-image.py`，以及 `RELEASE_ID=local-validation-0-3-0 npm run build` 后使用同一 RELEASE_ID 的 `npm run test:http`（空的本机独立测试库，DATABASE_URL=TEST_DATABASE_URL）。脚本会创建测试数据，不得指定生产数据库。

## 尚未执行的环境验收

本地环境没有 Docker 守护进程、pg_dump 或 pg_restore 命令，也未连接实际服务器。因此本地验证不包含 Docker Compose 实际运行、两版本连续请求切换、真实域名 TLS 签发、完整备份归档恢复、目标服务器浏览器操作或持续容量压测。真实 Docker 镜像构建与 GHCR 发布请查看 [GitHub Actions 运行记录](https://github.com/puppete/WarehouseManagement/actions)，不能仅凭工作流文件判定成功。

部署脚本的语法与配置可以在本环境审查；数据库事务等价验证不能替代 pg_dump/pg_restore 整体演练。正式投入多人作业前，应在目标环境完成启动、备份恢复及少量真实账实核对。

仓库保留源代码和锁定依赖的 package-lock.json。实际环境配置、真实口令、SSH 私钥、运行状态、数据库与备份均不在仓库中；工作流和测试只使用明确的临时测试配置。
