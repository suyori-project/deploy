#!/usr/bin/env bash
# Install CI tools only after checking the upstream Linux amd64 release digests.
set -euo pipefail
tools=$(mktemp -d "${RUNNER_TEMP:?}/suyori-tools.XXXXXXXX")
cd "$tools"

download() {
  local name=$1 hash=$2 url=$3
  curl -fsSL --retry 3 --proto '=https' --proto-redir '=https' -o "$name" "$url"
  echo "$hash  $name" | sha256sum --check -
}

download kubectl 8b8f088da2dab964f853b38464033b1be15ede2839eca751482357c45abdd05a \
  https://dl.k8s.io/release/v1.36.4/bin/linux/amd64/kubectl
download helm.tgz ceb5ab7ba9f8e973a79c23fe68b5932dbf4f943cb2de0679aaf54e68794a9ffd \
  https://get.helm.sh/helm-v3.22.2-linux-amd64.tar.gz
tar xzf helm.tgz --strip-components=1 linux-amd64/helm
chmod +x kubectl helm

case "$1" in
  validate)
    download kubeconform.tgz 9bc2bffbf71f261128533edaf912153948b7ff238f9a531ae6d34466ec287883 \
      https://github.com/yannh/kubeconform/releases/download/v0.8.0/kubeconform-linux-amd64.tar.gz
    tar xzf kubeconform.tgz kubeconform
    chmod +x kubeconform
    ;;
  kind)
    download kind aee6151561422756b764a4ae28e7f44cda5af5a9eead3cc9985112b1de8d8e0d \
      https://github.com/kubernetes-sigs/kind/releases/download/v0.33.0/kind-linux-amd64
    chmod +x kind
    ;;
  *) echo "Expected validate or kind" >&2; exit 2 ;;
esac
echo "$tools" >> "${GITHUB_PATH:?}"
