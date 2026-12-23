#!/usr/bin/env bash
# Validate the actual chart and both overlay outputs with one schema release.
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
version=1.36.4
schemas='https://raw.githubusercontent.com/yannh/kubernetes-json-schema/d1c4696e4196b30341bd6831f1eaead0585ce936/{{.NormalizedKubernetesVersion}}-standalone{{.StrictSuffix}}/{{.ResourceKind}}{{.KindSuffix}}.json'
mkdir "$tmp/cache"

helm lint --strict charts/suyori
helm template smoke charts/suyori --kube-version "$version" >"$tmp/chart.yaml"
kubectl kustomize kubernetes/base >"$tmp/base.yaml"
kubectl kustomize kubernetes/overlays/ha-full >"$tmp/ha.yaml"
for variant in chart base ha; do
  file="$tmp/$variant.yaml"
  python3 scripts/validate_rendered.py <"$file"
  kubeconform -strict -summary -kubernetes-version "$version" -cache "$tmp/cache" \
    -schema-location "$schemas" "$file"
  echo "Validated $variant against Kubernetes $version"
done

for invalid in networkPolicy.enabled=false service.publicPort=9090 service.relayControlPort=8080 config.haMode=false image.digest=latest mediaRelay.image.digest=latest; do
  if helm template invalid charts/suyori --set "$invalid" > /dev/null 2>&1; then
    echo "Chart accepted unsafe setting: $invalid" >&2
    exit 1
  fi
done
echo "Rejected six unsafe Helm configurations"
