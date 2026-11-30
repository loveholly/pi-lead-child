#!/bin/sh
# 生成桌面版发版用的自签名代码签名证书（工单 #541，主人 2026-11-26 选定，不用 Apple 开发者证书）。
# 只需要做一次：证书不换，App 的签名要求就不变，macOS 的隐私授权在 App 更新以后不丢。证书有效期 20 年。
#
#   sh scripts/desktop/make-signing-cert.sh <输出目录>
#
# 输出目录要在仓库外面（脚本检查），里面有：
#   bytezard-lead-signing.p12         证书和私钥。只存在你自己的地方，丢了只能换一张新证书（换了以后用户要重新授权一次）。
#   bytezard-lead-signing.p12.base64  上面那个文件的 base64，交给 GitHub 的 secret。
#   bytezard-lead-signing.password    .p12 的口令。
# 然后把两项写进仓库的 secret（发版流程 .github/workflows/release-macos.yml 读它们）：
#   gh secret set BYTEZARD_CODESIGN_P12_BASE64 < <输出目录>/bytezard-lead-signing.p12.base64
#   gh secret set BYTEZARD_CODESIGN_PASSWORD < <输出目录>/bytezard-lead-signing.password
# 脚本不打印私钥和口令。
set -eu

OUT="${1:-}"
if [ -z "$OUT" ]; then
  echo "usage: sh scripts/desktop/make-signing-cert.sh <output folder outside the repository>" >&2
  exit 2
fi
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd -P)"
if git -C "$OUT" rev-parse --show-toplevel >/dev/null 2>&1; then
  echo "The output folder is inside a git repository. Choose a folder outside it, so the private key is never committed." >&2
  exit 2
fi
if [ -e "$OUT/bytezard-lead-signing.p12" ]; then
  echo "$OUT/bytezard-lead-signing.p12 already exists. Keep it: a new certificate makes users allow Bytezard Lead again." >&2
  exit 1
fi

umask 077
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
cat > "$WORK/cert.cnf" <<'EOF'
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = Bytezard Lead Release Signing
[ext]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
subjectKeyIdentifier = hash
EOF
openssl req -x509 -newkey rsa:3072 -nodes -sha256 -days 7300 -config "$WORK/cert.cnf" \
  -keyout "$WORK/key.pem" -out "$WORK/cert.pem" 2>/dev/null
openssl rand -hex 24 | tr -d '\n' > "$OUT/bytezard-lead-signing.password"
# -legacy：macOS 的 security import 读不了 OpenSSL 3 缺省的 .p12 加密算法。LibreSSL（macOS 自带的 openssl）没有这个选项。
if openssl pkcs12 -help 2>&1 | grep -q -- '-legacy'; then LEGACY="-legacy"; else LEGACY=""; fi
# shellcheck disable=SC2086
openssl pkcs12 -export $LEGACY -inkey "$WORK/key.pem" -in "$WORK/cert.pem" -name "Bytezard Lead Release Signing" \
  -out "$OUT/bytezard-lead-signing.p12" -passout "file:$OUT/bytezard-lead-signing.password"
base64 -i "$OUT/bytezard-lead-signing.p12" | tr -d '\n' > "$OUT/bytezard-lead-signing.p12.base64"

echo "Made the signing certificate in $OUT."
echo "SHA-1 fingerprint (shows in the App's signature): $(openssl x509 -in "$WORK/cert.pem" -noout -fingerprint -sha1 | sed 's/.*=//; s/://g')"
echo "Next, set the two repository secrets:"
echo "  gh secret set BYTEZARD_CODESIGN_P12_BASE64 < \"$OUT/bytezard-lead-signing.p12.base64\""
echo "  gh secret set BYTEZARD_CODESIGN_PASSWORD < \"$OUT/bytezard-lead-signing.password\""
