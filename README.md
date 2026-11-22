# 赛力斯现场支持记录系统

移动端优先的现场问题记录系统，供微信内置浏览器访问。

## 功能

- 昵称 + PIN 注册/登录（授权层可插拔，后续可升级为微信 OAuth 网页授权）
- 现场问题记录：车编号 / 故障现象 / 原因分析 / 处理措施 / 责任人 / 状态 / 备注
- 列表搜索、状态筛选、新增/编辑/删除

## 本地运行

```bash
pip install -r requirements.txt
python -m app.seed          # 首次初始化并导入种子数据（可选，启动时自动执行）
uvicorn app.main:app --host 0.0.0.0 --port 5070
```

打开 http://localhost:5070 ，注册账号即可。

## 部署到 prod.genlyn.com:5070

```bash
rsync -avz --exclude data --exclude __pycache__ ./ user@prod.genlyn.com:/opt/seres-fae/
ssh user@prod.genlyn.com
cd /opt/seres-fae && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
# systemd:
sudo tee /etc/systemd/system/seres-fae.service <<'EOF'
[Unit]
Description=Seres FAE records
After=network.target
[Service]
WorkingDirectory=/opt/seres-fae
ExecStart=/opt/seres-fae/.venv/bin/uvicorn app.main:app --host 0.0.0.0 --port 5070
Restart=always
[Install]
WantedBy=multi-user.target
EOF
sudo systemctl enable --now seres-fae
```

注意在云安全组/防火墙放行 5070 端口。

## 升级微信 OAuth

`app/auth.py` 已预留 `users.wx_openid` 字段。拿到已认证公众号 appid/secret 后：
走微信网页授权拿到 openid → 按 wx_openid 查/建用户 → `issue_session()`，其余不动。
