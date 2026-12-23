#!/usr/bin/env bash
# Regenerate the TLS test certificates in tests/integration/fixtures/tls.
# Test only: these keys are public in this repository and must never be used for a real server.
set -euo pipefail

OUT="tests/integration/fixtures/tls"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$OUT"

cat >"$WORK/ca.cnf" <<'EOF'
[req]
distinguished_name = dn
x509_extensions = v3_ca
prompt = no
[dn]
CN = pg-guard test CA
[v3_ca]
basicConstraints = critical, CA:TRUE
keyUsage = critical, keyCertSign, cRLSign
EOF

cat >"$WORK/server.cnf" <<'EOF'
[req]
distinguished_name = dn
prompt = no
[dn]
CN = 127.0.0.1
[v3]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = IP:127.0.0.1, DNS:localhost
EOF

cat >"$WORK/wrong-host.cnf" <<'EOF'
[req]
distinguished_name = dn
prompt = no
[dn]
CN = wrong.example
[v3]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = DNS:wrong.example
EOF

cat >"$WORK/self-signed.cnf" <<'EOF'
[req]
distinguished_name = dn
x509_extensions = v3
prompt = no
[dn]
CN = 127.0.0.1
[v3]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = IP:127.0.0.1, DNS:localhost
EOF

DAYS=36500

openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days "$DAYS" \
  -keyout "$OUT/ca.key" -out "$OUT/ca.pem" -config "$WORK/ca.cnf" >/dev/null 2>&1

sign() { # name, config; the CN comes from the [dn] section of the config
  openssl req -newkey rsa:2048 -nodes -sha256 \
    -keyout "$OUT/$1.key" -out "$WORK/$1.csr" -config "$2" >/dev/null 2>&1
  openssl x509 -req -sha256 -days "$DAYS" -in "$WORK/$1.csr" \
    -CA "$OUT/ca.pem" -CAkey "$OUT/ca.key" -CAcreateserial \
    -extfile "$2" -extensions v3 -out "$OUT/$1.pem" >/dev/null 2>&1
}

sign server "$WORK/server.cnf"
sign wrong-host "$WORK/wrong-host.cnf"

openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days "$DAYS" \
  -keyout "$OUT/self-signed.key" -out "$OUT/self-signed.pem" \
  -config "$WORK/self-signed.cnf" >/dev/null 2>&1

# No CA private key is needed by the tests, and it must not be in the repository.
rm -f "$OUT/ca.key" "$OUT/ca.srl"
chmod 644 "$OUT"/*

echo "wrote certificates to $OUT"
openssl x509 -in "$OUT/server.pem" -noout -subject -ext subjectAltName
openssl x509 -in "$OUT/wrong-host.pem" -noout -subject -ext subjectAltName
