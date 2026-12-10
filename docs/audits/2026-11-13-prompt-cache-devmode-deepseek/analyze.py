# Summarizes the groups of one bench: per group the uncached input and cacheRead of requests 1-10 (before the
# compaction), the two key requests (R04: the third send of big1; R09: the third send of big2), the summary request,
# the requests after the compaction, the "routing misses" and the answers checked against the files.
# Usage: python3 analyze.py <cb dir> <group>...   (reads out-<group>/tap.log, out-<group>/driver.log, work-<group>/*.log)
import json, os, re, sys

CB = sys.argv[1]
GROUPS = sys.argv[2:]
STATUSES = ["ok", "retry", "failed", "queued", "done"]
QUESTIONS = {2: ("big1", "0042"), 3: ("big1", "0077"), 4: ("big1", "0120"), 6: ("big2", "0011"), 7: ("big2", "0150"), 8: ("big2", "0200")}
# Prices worked out from the gateway's remaining-quota header (see the report): USD per token.
PRICE_IN, PRICE_CACHED = 0.30e-6, 0.006e-6


def truth(group, file, ident):
    for line in open(os.path.join(CB, f"work-{group}", f"{file}.log")):
        if line.startswith(f"id={ident} "):
            match = re.search(r"status=(\w+)", line)
            return match.group(1) if match else None


def grade(reply, expected):
    found = [s for s in STATUSES if re.search(rf"(?<![a-z]){s}(?![a-z])", reply)]
    if not found:
        return "refused"
    return "right" if found == [expected] else "wrong"


def row(group):
    reqs = [json.loads(l) for l in open(os.path.join(CB, f"out-{group}", "tap.log"))]
    turns = [json.loads(l) for l in open(os.path.join(CB, f"out-{group}", "driver.log")) if l.startswith('{"at"')]
    ok = all(r["status"] == 200 for r in reqs)
    uncached = lambda r: r["prompt_tokens"] - (r["cached_tokens"] or 0)
    cached = lambda r: r["cached_tokens"] or 0
    main, summary, after = reqs[:10], reqs[10], reqs[11:]
    # A request whose cache read is at most 20K while it is 40K+ long: the gateway served it from a replica that had
    # only the first ~16-18K (or nothing). R01 is cold by design and does not count.
    misses = [r["id"] for r in reqs[1:] if r["prompt_tokens"] > 40_000 and cached(r) < 20_000]
    grades = {}
    for n, (file, ident) in QUESTIONS.items():
        t = next(t for t in turns if t["n"] == n)
        grades[n] = grade(t["reply"], truth(group, file, ident))
    cost = lambda rs: sum(uncached(r) * PRICE_IN + cached(r) * PRICE_CACHED for r in rs)
    return {
        "group": group, "all200": ok, "key": bool(reqs[0].get("prompt_cache_key")), "requests": len(reqs),
        "main_uncached": sum(map(uncached, main)), "main_cached": sum(map(cached, main)),
        "main_hit": sum(map(cached, main)) / sum(r["prompt_tokens"] for r in main),
        "R04": (uncached(reqs[3]), cached(reqs[3])), "R09": (uncached(reqs[8]), cached(reqs[8])), "R10_prompt": reqs[9]["prompt_tokens"],
        "summary": (summary["roles"], uncached(summary), cached(summary)),
        "after": [(uncached(r), cached(r)) for r in after],
        "misses": misses, "answers": grades,
        "usd_main": round(cost(main), 4), "usd_all": round(cost(reqs), 4),
    }


for g in GROUPS:
    print(json.dumps(row(g), ensure_ascii=False))
