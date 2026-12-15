#!/bin/sh
# End-to-end test of the REAL shipped workflows inside a throwaway n8n, with
# Telegram and the LLM replaced by tests/e2e/mock_server.js. Needs no tokens.
# The pipeline is published (activated) and driven by its own 30 s schedule.
#
# Run from WSL (or any Linux shell with Docker), takes ~6-8 minutes:
#   sudo sh tests/e2e/run_e2e.sh
# Leaves the stack running on failure for inspection (UI: http://localhost:15678);
# clean up with:  sudo docker compose -f tests/e2e/docker-compose.e2e.yml down -v
set -u
cd "$(dirname "$0")"
DC="docker compose -f docker-compose.e2e.yml"
FAIL=0

wait_healthy() {
  i=0
  until [ "$(docker inspect -f '{{.State.Health.Status}}' "$($DC ps -q n8n)" 2>/dev/null)" = "healthy" ]; do
    i=$((i + 1)); [ $i -gt 60 ] && { echo "n8n did not become healthy"; $DC logs --tail 40 n8n; exit 1; }
    sleep 3
  done
}

# (re)start n8n with or without an LLM configured
start_n8n() {
  $DC up -d --force-recreate n8n >/dev/null 2>&1
  wait_healthy
}

phase() {
  echo
  $DC exec -T mock node /e2e/check_e2e.js "$1" || FAIL=1
}

echo "== fresh throwaway stack"
$DC down -v >/dev/null 2>&1
rm -rf out && mkdir out && chmod 777 out
$DC up -d mock >/dev/null 2>&1
start_n8n

echo "== import + publish the shipped workflows"
$DC exec -T n8n n8n import:workflow --input=/data/workflows/error_handler.json 2>&1 | tail -1
$DC exec -T n8n n8n import:workflow --input=/data/workflows/idea_pipeline.json 2>&1 | tail -1
# the error workflow must be published too, or n8n 2.x will not run it
$DC exec -T n8n n8n publish:workflow --id=ErrNotifyTelegrm 2>&1 | tail -1
$DC exec -T n8n n8n publish:workflow --id=IdeaPipelineMain 2>&1 | tail -1
start_n8n   # CLI publishing takes effect on restart

phase template

echo; echo "== restart n8n with an LLM configured (mock OpenAI-compatible endpoint)"
E2E_LLM_BASE_URL=http://mock:8081/v1/ E2E_LLM_MODEL=mock-model E2E_LLM_API_KEY=e2e-llm-key start_n8n
export E2E_LLM_BASE_URL=http://mock:8081/v1/ E2E_LLM_MODEL=mock-model E2E_LLM_API_KEY=e2e-llm-key
phase llm
phase degrade
phase error

echo
if [ $FAIL -eq 0 ]; then
  echo "E2E: ALL PHASES PASSED"
  $DC down -v >/dev/null 2>&1
else
  echo "E2E: FAILURES - stack left running for inspection (http://localhost:15678)"
  echo "notes written: tests/e2e/out/   mock log: curl -s localhost:18081/_log"
fi
exit $FAIL
