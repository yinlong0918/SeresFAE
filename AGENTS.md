# SeresFAE 赛力斯现场支持记录 — 项目规则

## 用途
FastAPI + SQLite + 原生 JS 单页应用：赛力斯现场支持问题记录，移动端优先（微信内置浏览器使用）。
底部三页：记录（按日期分组的历史列表+搜索+状态筛选）/ 记一笔（一段话快速录入，自动解析车编号与状态）/ 统计（故障类型、处理措施、按日期、按记录人）。

## 认证
昵称 + PIN（`app/auth.py`，session cookie 30 天）。授权层可插拔，`users.wx_openid` 字段已预留——拿到已认证公众号/开放平台 appid+secret 后接微信网页授权 OAuth。

## 端口与启动
- **生产已迁移到新 ECS `root@101.37.235.11`**（key `~/.ssh/id_v32_build`），路径 `/srv/seres_fae`（数据盘），Ubuntu 20.04 / Python 3.8
- 访问入口：`https://fae.genlyn.com`（新机 nginx :443 终结 TLS → `127.0.0.1:5070`）；`https://prod.genlyn.com:5070` 仍可用——旧机 `deploy/tcp_fwd.py` 把 :5070 TCP 透传到新机（TLS 端到端，证书是 `*.genlyn.com` 泛域名）
- 旧机 `leon@101.37.181.134`（key `id_material_mgmt_aliyun`）：5070 只剩 tcp_fwd 转发（cron `fwd_guard.sh` 守护），5071 staging 还在旧机 `~/seres_fae_staging`
- 用 `deploy/run.sh` 启动、`deploy/guard.sh`（cron 每 5 分钟 + @reboot）看门
- 数据库 `data/fae.db`（SQLite，`FAE_DB` 可覆盖）

## 部署（先 staging 5071，确认后才上 5070）
所有改动先部署到 staging `~/seres_fae_staging`（端口 5071，独立 data 目录），
用户确认后才上生产。生产在新机：rsync 到 `root@101.37.235.11:/srv/seres_fae/`（排除 data/.venv/logs/证书）+ `PORT=5070 ./deploy/run.sh`。
旧机 5070 是 TCP 转发器，不要往旧机 `~/seres_fae` 部署生产代码。
```bash
# staging
rsync -az -e "ssh -i ~/.ssh/id_material_mgmt_aliyun" --exclude .venv --exclude data --exclude logs \
  --exclude .env --exclude __pycache__ --exclude .git ./ leon@101.37.181.134:~/seres_fae_staging/
ssh -i ~/.ssh/id_material_mgmt_aliyun leon@101.37.181.134 'cd ~/seres_fae_staging && PORT=5071 ./deploy/run.sh'

# production（仅在用户确认后执行同样的 rsync 到 ~/seres_fae + ./deploy/run.sh，默认 PORT=5070）
```
- staging 的 `.venv` 是指向 `~/seres_fae/.venv` 的软链（服务器 PyPI 不通，装不了包；新增依赖需先在生产 venv 装）
- staging data 是生产库的一次性拷贝；之后独立演化，测试不会污染生产

## 环境（服务器注意事项）
- 新机 Python 3.8：不支持 `list[int]` 等内置泛型注解，用 `typing.List`；venv 正常（已装 python3.8-venv），`pip install --index-url https://mirrors.aliyun.com/pypi/simple/ -r requirements.txt`
- 新机已装 pillow-heif：HEIC 照片在 `get_photo` 里自动转 JPEG 缓存（*.conv.jpg）
- 旧机 Python 3.14，无 ensurepip：`python3 -m venv --without-pip .venv`，再 `pip3 --python .venv/bin/python install --index-url https://mirrors.aliyun.com/pypi/simple/ -r requirements.txt`
- pip 直连 PyPI 超时，必须用阿里云镜像；本机↔ECS 传输慢时让新机 `ssh -A` agent 转发直连旧机拉文件
- 种子数据：首次启动自动从 `seed/records.json` 导入（仅当 records 表为空）

## 验证
- `curl -s 127.0.0.1:5070/healthz` 返回 `{"ok":true}`
- `curl -s http://prod.genlyn.com:5070/healthz` 外网可达（5070 安全组已放行）

## 数据结构
records: vehicle_no / symptom / cause / action / owner / status(已解决|处理中) / remark / reporter / report_date / seq(原始表格序号)
