# Prints one row per model request of a Lead session file: input, cacheRead, cacheWrite, output,
# hit rate = cacheRead / (input + cacheRead), plus compaction entries with their usage.
import json, sys, glob, os

d = sys.argv[1]
files = sorted(glob.glob(os.path.join(d, "lead-sessions", "*.jsonl")), key=os.path.getmtime)
for path in files:
    print("#", os.path.basename(path))
    n = 0
    tot = {"input": 0, "cacheRead": 0, "cacheWrite": 0, "output": 0}
    for line in open(path):
        try:
            e = json.loads(line)
        except Exception:
            continue
        if e.get("type") == "compaction":
            u = e.get("usage") or (e.get("details") or {}).get("usage")
            print(f"  [compaction] tokensBefore={e.get('tokensBefore')} prefix={(e.get('details') or {}).get('prefix')} usage={u and {k: u.get(k) for k in ('input','cacheRead','cacheWrite','output')}}")
            continue
        m = e.get("message") or {}
        if m.get("role") == "toolResult":
            size = sum(len(c.get("text", "")) for c in m.get("content", []) if isinstance(c, dict))
            print(f"      toolResult {m.get('toolName')} {size} chars")
        if m.get("role") != "assistant":
            continue
        u = m.get("usage") or {}
        if not (u.get("input") or u.get("cacheRead")):
            print(f"  -- {e.get('timestamp')} stop={m.get('stopReason')} usage=0 {str(m.get('errorMessage',''))[:100]}")
            continue
        n += 1
        for k in tot:
            tot[k] += u.get(k, 0)
        hit = u.get("cacheRead", 0) / max(1, u.get("input", 0) + u.get("cacheRead", 0))
        tools = [c.get("name") for c in m.get("content", []) if c.get("type") == "toolCall"]
        print(f"  R{n:02d} {e.get('timestamp')[11:19]} in={u.get('input',0):>7} cacheRead={u.get('cacheRead',0):>7} cacheWrite={u.get('cacheWrite',0):>5} out={u.get('output',0):>5} hit={hit:6.1%} stop={m.get('stopReason')} tools={tools}")
    hit = tot["cacheRead"] / max(1, tot["input"] + tot["cacheRead"])
    print(f"  TOTAL requests={n} input={tot['input']} cacheRead={tot['cacheRead']} cacheWrite={tot['cacheWrite']} output={tot['output']} hit={hit:.1%}")
