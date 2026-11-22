# SeresFAE 赛力斯现场支持记录 — 项目规则

## 用途
FastAPI + SQLite + 原生 JS 单页应用：赛力斯现场支持问题记录，移动端优先（微信内置浏览器使用）。
底部三页：记录（按日期分组的历史列表+搜索+状态筛选）/ 记一笔（一段话快速录入，自动解析车编号与状态）/ 统计（故障类型、处理措施、按日期、按记录人）。

## 认证
昵称 + PIN（`app/auth.py`，session cookie 30 天）。授权层可插拔，`users.wx_openid` 字段已预留——拿到已认证公众号/开放平台 appid+secret 后接微信网页授权 OAuth。

## 端口与启动
- **5070 = 正式端口**，阿里云 `leon@101.37.181.134`（prod.genlyn.com），路径 `~/seres_fae`，key `~/.ssh/id_material_mgmt_aliyun`
- 用 `deploy/run.sh` 启动、`deploy/guard.sh`（cron 每 5 分钟 + @reboot）看门，与 prj-mgr/R08-SCM 同机同款
- 数据库 `data/fae.db`（SQLite，`FAE_DB` 可覆盖）

## 部署（先 staging 5071，确认后才上 5070）
所有改动先部署到 staging `~/seres_fae_staging`（端口 5071，独立 data 目录），
用户确认后才 rsync 到生产 `~/seres_fae`（5070）。部署中不得影响 5070。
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
- 服务器 Python 3.14，无 ensurepip：`python3 -m venv --without-pip .venv`，再 `pip3 --python .venv/bin/python install --index-url https://mirrors.aliyun.com/pypi/simple/ -r requirements.txt`
- pip 直连 PyPI 超时，必须用阿里云镜像
- 种子数据：首次启动自动从 `seed/records.json` 导入（仅当 records 表为空）

## 验证
- `curl -s 127.0.0.1:5070/healthz` 返回 `{"ok":true}`
- `curl -s http://prod.genlyn.com:5070/healthz` 外网可达（5070 安全组已放行）

## 数据结构
records: vehicle_no / symptom / cause / action / owner / status(已解决|处理中) / remark / reporter / report_date / seq(原始表格序号)
