#!/usr/bin/env bash
# Purge complète du cache Edge Services de Scaleway : les fichiers déposés sont servis aussitôt.
# Demande PIPELINE_ID (identifiant du pipeline) et une clé d'API ayant la permission
# EdgeServicesFullAccess (EDGE_SECRET_KEY, ou à défaut FALLBACK_SECRET_KEY, celle du bucket).
set -euo pipefail

if [ -z "${PIPELINE_ID:-}" ]; then
  echo "::warning::SCW_EDGE_PIPELINE_ID non défini : purge du cache Edge Services ignorée."
  exit 0
fi
curl --fail-with-body -sS -X POST \
  "https://api.scaleway.com/edge-services/v1beta1/purge-requests" \
  -H "X-Auth-Token: ${EDGE_SECRET_KEY:-$FALLBACK_SECRET_KEY}" \
  -H "Content-Type: application/json" \
  -d "{\"pipeline_id\": \"${PIPELINE_ID}\", \"all\": true}"
echo
echo "Purge complète du cache Edge Services demandée."
