# VPN 节点聚合工具（Node Aggregator）

把多条订阅源聚合成一个统一订阅，支持实时同步与一键导入主流代理客户端。

## 功能

- 多订阅源聚合与去重
- 支持手动添加单条节点（可单独启用/停用）
- 自动识别源内容是 `raw` 还是 `base64`
- 来源地址支持 `http/https`，并支持 `sub://` 订阅链接自动解析
- 管理后台登录保护（用户名/密码 + 会话 Cookie）
- 支持一键轮换订阅 Token（轮换后旧链接立即失效）
- 统一输出：
  - `raw`：`/sub/<token>/raw`
  - `base64`：`/sub/<token>/base64`
- 支持一键导入：Loon、Clash Verge、v2rayN、Shadowrocket
- 暗色风格管理界面，移动端可用
- 定时刷新 + 手动一键同步
- 纯 Node 内置模块实现，无第三方依赖

## 快速开始

```bash
npm start
```

默认地址：`http://localhost:3030`

## 环境变量（可选）

- `PORT`：服务端口，默认 `3030`
- `REFRESH_INTERVAL_MS`：定时刷新间隔，默认 `60000`
- `CACHE_TTL_MS`：聚合缓存有效期，默认 `30000`
- `FETCH_TIMEOUT_MS`：单个源请求超时，默认 `12000`
- `ADMIN_USER`：管理员用户名，默认 `admin`
- `ADMIN_PASS`：管理员密码（建议显式设置；未设置会首次自动生成随机密码并打印）
- `SESSION_TTL_MS`：会话有效期，默认 `43200000`（12 小时）
- `COOKIE_SECURE`：是否给会话 Cookie 增加 `Secure`，默认 `false`（启用 HTTPS 时建议 `true`）

示例：

```bash
PORT=8080 REFRESH_INTERVAL_MS=30000 npm start
```

## 使用步骤

1. 首次启动后，使用管理员账号密码访问 `/login` 进入后台。
2. 登录后添加多个订阅源 URL，或直接添加单条节点。
3. 点击“立即同步”触发抓取与合并。
4. 复制统一订阅链接，或点击一键导入按钮直接唤起客户端。
5. 需要失效旧订阅时，点击“轮换订阅 Token”。

## 数据存储

- 来源配置和状态保存在：`data/sources.json`
- 首次启动会自动生成 `token` 和管理员账号配置

## 说明

- 该工具只做订阅聚合与分发，不提供节点。
- 请仅在你有权限的订阅源范围内使用。
