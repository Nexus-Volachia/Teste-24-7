#!/usr/bin/env bash
# Kawa farm - Ubuntu VPS bootstrap (systemd).
# Usage (as root):  bash vps_install.sh 'email' 'senha'
set -euo pipefail
EMAIL="${1:?usage: vps_install.sh email senha}"
SENHA="${2:?usage: vps_install.sh email senha}"

mkdir -p /opt/kawa/state
cd /opt/kawa

if ! command -v node >/dev/null 2>&1; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
fi

curl -fsSL -o orchestrator.mjs https://raw.githubusercontent.com/Nexus-Volachia/Teste-24-7/main/orchestrator.mjs

cat > /etc/systemd/system/kawa-farm.service <<EOF
[Unit]
Description=Kawa 24/7 farm
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=/opt/kawa
Environment=KAWA_EMAIL=${EMAIL}
Environment=KAWA_SENHA=${SENHA}
Environment=KAWA_STATE_DIR=/opt/kawa/state
Environment=RUN_SECONDS=604800
Environment=MAX_SESSIONS=4
Environment=COMMENTS_DISABLED=1
ExecStart=$(command -v node) orchestrator.mjs
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now kawa-farm
sleep 5
systemctl --no-pager status kawa-farm | head -20
journalctl -u kawa-farm -n 15 --no-pager
