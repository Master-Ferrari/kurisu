#!/usr/bin/env bash
# Run only on the Core administrator's machine, outside the checkout.
set -euo pipefail
umask 077
dir=${AMADEUS_PKI:-"$HOME/.config/amadeus-nodes"}
mkdir -p "$dir"
case "${1:-}" in
  init)
    name=${2:?expected Core DNS name}
    [[ $name =~ ^[A-Za-z0-9][A-Za-z0-9.-]*$ ]]
    [[ ! -e "$dir/ca.key" && ! -e "$dir/ca.crt" && ! -e "$dir/core.key" ]] || { echo "PKI already exists" >&2; exit 1; }
    openssl req -new -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
      -subj "/CN=Amadeus Nodes" -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
      -keyout "$dir/ca.key" -out "$dir/ca.crt"
    openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$name" \
      -keyout "$dir/core.key" -out "$dir/core.csr"
    openssl x509 -req -in "$dir/core.csr" -CA "$dir/ca.crt" -CAkey "$dir/ca.key" -CAcreateserial \
      -days 365 -extfile <(printf 'basicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:%s\n' "$name") -out "$dir/core.crt"
    ;;
  sign)
    id=${2:?expected node ID}
    csr=${3:?expected CSR path}
    [[ $id =~ ^nd[1-9][0-9]{0,5}$ && $id != nd1 ]]
    openssl req -in "$csr" -verify -noout >&2
    [[ $(openssl req -in "$csr" -noout -subject -nameopt RFC2253) == "subject=CN=$id" ]] || { echo "CSR name mismatch" >&2; exit 1; }
    out=$(mktemp -d "$dir/$id.XXXXXXXX")
    cp "$dir/ca.crt" "$out/ca.crt"
    openssl x509 -req -in "$csr" -CA "$dir/ca.crt" -CAkey "$dir/ca.key" -CAcreateserial -days 180 \
      -extfile <(printf 'basicConstraints=critical,CA:FALSE\nextendedKeyUsage=clientAuth\n') -out "$out/node.crt"
    openssl verify -purpose sslclient -CAfile "$dir/ca.crt" "$out/node.crt" >&2
    openssl x509 -in "$out/node.crt" -noout -fingerprint -sha256 >&2
    echo "$out"
    ;;
  *) echo "usage: bash core-cert.sh init <dns-name> | sign nd2 <request.csr>" >&2; exit 2;;
esac
