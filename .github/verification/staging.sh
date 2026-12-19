#!/usr/bin/env bash
# GitHub runner only. Ephemeral test kit, no production credential or checkout writes.
set -euo pipefail
umask 077
test "${GITHUB_ACTIONS:-}" = true
root="$RUNNER_TEMP"
target="$GITHUB_WORKSPACE/frozen"
qa="$GITHUB_WORKSPACE/qa/.github/verification"
image=cv-verify:launch
wait_http() {
  for _ in $(seq 1 40); do
    if curl -fs --max-time 2 "$1" > /dev/null; then return; fi
    sleep 1
  done
  echo "Container did not start"
  return 1
}
if [[ "$1" == acquire ]]; then
  trap 'docker rm -f cv-acq >/dev/null 2>&1 || true' EXIT
  export ACQUISITION_SERVICE_TOKEN="$(openssl rand -hex 32)"
  docker run --name cv-acq -d -p 127.0.0.1:14332:8080 -e PORT=8080 -e ACQUISITION_SERVICE_TOKEN \
    -e ACQUISITION_MAX_FILE_BYTES=64000000 -e ACQUISITION_CAP_BYTES=130000000 -e ACQUISITION_TIMEOUT_MS=65000 \
    -e VIRACUT_ENV_FILE= -e VIRACUT_RUNTIME_ROOT=/stage -e DATABASE_URL= -e ENABLE_SCHEDULER=0 \
    "$image" node scripts/acquisition-service.mjs >/dev/null
  wait_http http://127.0.0.1:14332/healthz
  node <<'NODE'
const t=Date.now();
(async()=>{
  const res=await fetch('http://127.0.0.1:14332/acquire',{method:'POST',headers:{Authorization:'Bearer '+process.env.ACQUISITION_SERVICE_TOKEN,'Content-Type':'application/json'},body:JSON.stringify({url:'https://archive.org/download/jsc2019m000512_T_60_Seconds_with_Jessica_Meir/jsc2019m000512_T_60_Seconds_with_Jessica_Meir_MXF_1.mp4',quality:'720',maxBytes:64000000}),signal:AbortSignal.timeout(100000)});
  const status=res.status;
  if(!res.ok){
    const j=await res.json().catch(()=>({}));
    const code=/^[A-Z_]{1,55}$/.test(j.code)?j.code:'UNKNOWN';
    console.log(JSON.stringify({source:'NASA',status,code,elapsedMs:Date.now()-t,stopped:true}));
    process.exitCode=1;
    return;
  }
  const buf=Buffer.from(await res.arrayBuffer());
  if(buf.length<5000||buf.length>64000000)throw Error();
  const raw=require('node:child_process').execFileSync('docker',['exec','-i','cv-acq','sh','-ec','cat > /tmp/test-media.mp4 && ffprobe -v error -show_entries stream=codec_type,width,height:format=duration -of json /tmp/test-media.mp4'],{input:buf,stdio:['pipe','pipe','pipe']});
  const probe=JSON.parse(raw);
  console.log(JSON.stringify({source:'NASA',status,elapsedMs:Date.now()-t,bytes:buf.length,sha1:require('node:crypto').createHash('sha1').update(buf).digest('hex'),streams:probe.streams,duration:probe.format?.duration}));
  if(!['video','audio'].every(k=>probe.streams.some(s=>s.codec_type===k)))process.exitCode=1;
})().catch(e=>{console.log('NASA acquisition stopped',e.name);process.exitCode=1});
NODE
  exit $?
fi
test "$1" = render
# Synthetic identities, silent test source, no secrets from GitHub or Render.
export AUTH_SECRET="$(openssl rand -hex 32)"
export BILLING_SECRET="$(openssl rand -hex 32)"
export RENDER_REMOTE_TOKEN="$(openssl rand -hex 32)"
export RENDER_SERVICE_TOKEN="$RENDER_REMOTE_TOKEN"
export GOOGLE_CLIENT_SECRET="$(openssl rand -hex 32)"
docker network create cv-private >/dev/null
export POSTGRES_PASSWORD="$(openssl rand -hex 32)"
export PGPASSWORD="$POSTGRES_PASSWORD"
docker run -d --name cv-database --network cv-private -e POSTGRES_PASSWORD --tmpfs /var/lib/postgresql/data postgres:17 >/dev/null
for _ in $(seq 1 60); do if docker exec cv-database pg_isready -U postgres -h 127.0.0.1 >/dev/null; then break; fi; sleep 1; done
docker exec cv-database pg_isready -U postgres -h 127.0.0.1 >/dev/null
docker volume create cv-ledger >/dev/null
docker volume create cv-media >/dev/null
docker run -d --name cv-render --network cv-private -e PORT=8081 -e RENDER_SERVICE_TOKEN \
  -e RENDER_FONTSDIR=/app/server/fonts -e RENDER_JOB_MAX_MS=180000 \
  -e VIRACUT_ENV_FILE= -e VIRACUT_RUNTIME_ROOT=/stage -e DATABASE_URL= -e ENABLE_SCHEDULER=0 \
  "$image" node scripts/render-service.mjs >/dev/null
start_app(){
  docker run -d --name cv-app --network cv-private -p 127.0.0.1:14330:7860 --memory=512m --cpus=1 \
    -e VIRACUT_RUNTIME_ROOT=/stage -e VIRACUT_ENV_FILE= -e DATABASE_URL= -e ENABLE_SCHEDULER=0 \
    -e RENDER=true -e LOW_MEMORY=1 -e CLIPVORO_TRANSACTIONAL_WALLETS=0 -e CLIPVORO_PURCHASES_ENABLED=0 \
    -e CREDIT_ENFORCEMENT=1 -e VIRACUT_LIVE_MODE=off -e AUTH_SECRET -e BILLING_SECRET \
    -e RENDER_PROVIDER=remote -e RENDER_REMOTE_TOKEN -e RENDER_REMOTE_URL=http://cv-render:8081 \
    -e RENDER_REMOTE_FONTSDIR=/app/server/fonts -e CLIPVORO_ADULT_ADS_ENABLED=0 -e CLIPVORO_AD_INVENTORY_APPROVED_FOR_GENERAL_AUDIENCE=0 -e CLIPSTREAM_AI_MODEL=openai/gpt-oss-120b -e CLIPSTREAM_ASR_BACKEND=groq \
    -e GOOGLE_CLIENT_ID=qa.example.invalid -e GOOGLE_CLIENT_SECRET \
    --mount type=volume,src=cv-ledger,dst=/app/data --mount type=volume,src=cv-media,dst=/app/public/exports \
    "$image" >/dev/null
  wait_http http://127.0.0.1:14330/healthz
  curl -fsS http://127.0.0.1:14330/ > "$root/served.html"
  cmp "$target/public/index.html" "$root/served.html"
  echo "PASS exact HTML including the sidebar"
}
start_app
first=$(docker inspect --format '{{.Id}}' cv-app)
node "$qa/hosted.cjs" seed
docker exec -i -w /app -e MODE=seed -e CLIPVORO_PG_EXPORT_CACHE=1 -e PGHOST=cv-database -e PGPASSWORD cv-app node --input-type=module < "$qa/replace.mjs"
docker rm -f cv-app >/dev/null
docker volume rm cv-ledger cv-media >/dev/null
docker volume create cv-ledger >/dev/null
docker volume create cv-media >/dev/null
docker run --rm -i --network cv-private --name cv-restore -e MODE=recover -e CLIPVORO_TRANSACTIONAL_WALLETS=0 -e CLIPVORO_PG_EXPORT_CACHE=1 -e PGHOST=cv-database -e PGPASSWORD -e VIRACUT_RUNTIME_ROOT=/stage -e VIRACUT_ENV_FILE= -e DATABASE_URL= -e ENABLE_SCHEDULER=0 --mount type=volume,src=cv-ledger,dst=/app/data --mount type=volume,src=cv-media,dst=/app/public/exports "$image" node --input-type=module < "$qa/replace.mjs"
start_app
test "$(docker inspect --format '{{.Id}}' cv-app)" != "$first"
echo "PASS server container replaced, registry and media volumes replaced with restoration via PG modules"
node "$qa/hosted.cjs" recover
node "$qa/integrations.cjs"
