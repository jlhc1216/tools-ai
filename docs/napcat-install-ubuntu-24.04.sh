#!/usr/bin/env bash
# NapCatQQ v4.18.42 —— Ubuntu 24.04 一键安装脚本
# 上游 GitHub 已删库，本脚本从归档镜像 XingYunStar/NapCatQQ 拉取 Docker 镜像并 load。
# 用法：  bash install-ubuntu-24.04.sh          (amd64 / x86_64)
#        ARCH=arm64 bash install-ubuntu-24.04.sh
set -euo pipefail

ARCH="${ARCH:-amd64}"
VER="v4.18.42"
BASE="https://github.com/XingYunStar/NapCatQQ/releases/download/${VER}"
# 主源：本站已完整托管 Docker 镜像，优先从本站下载（快、稳、不走外网网关）
SITE="https://a80ca4868700257ff.app.workbuddy.host/download/napcat"
# 备用源：社区 GitHub 加速镜像（本站不可用时的兜底）
MIRROR="${NAPCAT_MIRROR:-https://ghfast.top/${BASE}}"
TAR="napcat-docker-${VER}-${ARCH}.tar"
IMG="mlikiowa/napcat-docker:${VER}"

echo "== NapCatQQ ${VER} · Ubuntu 24.04 (${ARCH}) =="

# 1) 架构与系统检查
[ "$(uname -m)" = "x86_64" ] || [ "$ARCH" = "arm64" ] || { echo "架构不支持"; exit 1; }
. /etc/os-release || true
echo "系统：${PRETTY_NAME:-unknown}"

# 2) 安装 Docker（24.04 官方源）
if ! command -v docker >/dev/null 2>&1; then
  echo ">> 安装 Docker..."
  sudo apt-get update -y
  sudo apt-get install -y ca-certificates curl
  sudo install -m 0755 -d /etc/apt/keyrings
  sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  sudo chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${UBUNTU_CODENAME:-noble} stable" | \
    sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
  sudo apt-get update -y
  sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
  sudo systemctl enable --now docker
fi
if ! sudo docker info >/dev/null 2>&1; then echo "Docker 未运行"; exit 1; fi

# 3) 断点续传下载镜像 tar（大文件，-C - 可续传）
#    主源=本站（已托管完整镜像），失败自动切 gh 加速镜像兜底
echo ">> 下载 Docker 镜像 ${TAR}（约 580MB，支持断点续传，中断后重跑本脚本即可）..."
echo ">> 主源：本站 ${SITE}/${TAR}"
if curl -fL --retry 6 --retry-all-errors -C - "${SITE}/${TAR}" -o "${TAR}"; then
  echo ">> 本站下载完成"
else
  echo ">> 本站不可用，切备用源 ${MIRROR}/${TAR}"
  curl -fL --retry 10 --retry-all-errors -C - "${MIRROR}/${TAR}" -o "${TAR}"
fi

# 4) 校验 sha256（优先本站，失败切备用源）
echo ">> 校验完整性..."
if ! curl -fsSL --retry 5 "${SITE}/${TAR}.sha256" -o "${TAR}.sha256"; then
  curl -fsSL --retry 5 "${MIRROR}/${TAR}.sha256" -o "${TAR}.sha256"
fi
sha256sum -c "${TAR}.sha256"

# 5) 导入镜像
echo ">> 导入镜像到 Docker..."
sudo docker load -i "${TAR}"
sudo docker tag "mlikiowa/napcat-docker:${VER}" "${IMG}" 2>/dev/null || true

cat <<'EOF'

== 安装完成 ==
启动 NapCat（WebUI 端口 6099，OneBot 3000/3001）：

  sudo docker run -d --name napcat --restart unless-stopped \
    -p 6099:6099 -p 3000:3000 -p 3001:3001 \
    -v "$PWD/config:/app/napcat/config" \
    -v "$PWD/QQ:/app/.config/QQ" \
    mlikiowa/napcat-docker:v4.18.42

然后浏览器打开 http://<本机IP>:6099/webui 扫码登录。
EOF
