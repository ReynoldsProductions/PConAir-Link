#!/bin/sh
# Stop and delete every flow on the spike Strom (frees the SRT listener ports).
API=${API:-http://127.0.0.1:20400}
for id in $(curl -s $API/api/flows | python3 -I -c "import json,sys;[print(f['id']) for f in json.load(sys.stdin)['flows']]"); do
  curl -s -X POST $API/api/flows/$id/stop -o /dev/null
  curl -s -X DELETE $API/api/flows/$id -o /dev/null
done
