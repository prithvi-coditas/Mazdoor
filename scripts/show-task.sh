#!/bin/bash
# usage: show-task.sh <taskId> [tail]
curl -s localhost:4000/api/tasks/$1/events | python3 -c "
import sys,json
for e in json.load(sys.stdin): print(e['id'], e['type'], e.get('stage') or '', '|', e['message'][:170])
" | tail -${2:-40}
curl -s localhost:4000/api/tasks/$1 | python3 -c "
import sys,json
t=json.load(sys.stdin); print('STATUS', t['status'], 'stage', t['currentStage'], 'err', t['error'])
for a in t['approvals']: print('APPROVAL', a['id'], a['kind'], a['status'], a['reason'][:150])
"
