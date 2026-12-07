#!/usr/bin/env bash
# Usage: run-handoff.sh <contract.json> <out-file>
# Runs a Junior handoff. If it stops at a clarify round whose questions only
# restate the contract ("Confirm or refute: ..." / acceptance hypothesis), it
# answers them with assent and runs the clarified contract. Any other question
# stops the script so the manager answers it by hand.
set -uo pipefail
contract=$1; out=$2
cd /home/mc/working/junior
junior handoff "$contract" > "$out" 2>&1
read -r outcome art < <(python3 -c "
import json;t=open('$out').read();i=t.find('{');d=json.loads(t[i:]);print(d.get('outcome'),d.get('artifact'))")
[ "$outcome" = "needs_answers" ] || { echo "outcome: $outcome"; exit 0; }
answers="${contract%.json}.answers.json"
python3 - "$art/clarify.json" "$answers" <<'EOF' || { echo "clarify needs manual answers: $art/clarify.json"; exit 3; }
import json,sys
q=json.load(open(sys.argv[1]))['questions']
a={}
for x in q:
    text=(x.get('question') or x.get('text') or '')
    if 'acceptance hypothesis' in text:
        a[x['id']]={"stance":"assent","answer":"Yes: accepted when every acceptance criterion in the contract holds and every contract check passes."}
    elif text.startswith('Confirm or refute:'):
        a[x['id']]={"stance":"assent","answer":"Confirmed exactly as written in the contract; the ADR named in the constraints is binding where it applies."}
    else:
        sys.exit(f"{x['id']} is not a contract confirmation: {text}")
json.dump(a,open(sys.argv[2],'w'),indent=1)
EOF
junior handoff "$contract" --answers "$answers" > "$out.clarify" 2>&1
cc="$art/clarified-contract.json"
[ -f "$cc" ] || { echo "no clarified contract; see $out.clarify"; exit 4; }
junior handoff "$cc" > "$out" 2>&1
echo "ran clarified contract"
