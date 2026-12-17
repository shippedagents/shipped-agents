#!/usr/bin/env bash
# Downloads mcp-publisher $MCP_PUBLISHER_VERSION for linux/amd64 and runs nothing from it until cosign has checked the
# archive against its Sigstore bundle, signed by the registry's own release workflow at that tag.
set -euo pipefail
: "${MCP_PUBLISHER_VERSION:?set MCP_PUBLISHER_VERSION to a release tag such as v1.8.34}"
archive=mcp-publisher_linux_amd64.tar.gz
base="https://github.com/modelcontextprotocol/registry/releases/download/${MCP_PUBLISHER_VERSION}"
curl --fail --location --silent --show-error --output "$archive" "$base/$archive"
curl --fail --location --silent --show-error --output "$archive.sigstore.json" "$base/$archive.sigstore.json"
cosign verify-blob \
  --bundle "$archive.sigstore.json" \
  --certificate-identity "https://github.com/modelcontextprotocol/registry/.github/workflows/release.yml@refs/tags/${MCP_PUBLISHER_VERSION}" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  "$archive"
tar xzf "$archive" mcp-publisher
rm -f "$archive" "$archive.sigstore.json"
./mcp-publisher --version
