# Writes a synthetic log file of about N KB: one line per record, id + status + filler.
import sys, random
path, seed, n = sys.argv[1], sys.argv[2], int(sys.argv[3])
rnd = random.Random(seed)
words = "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa".split()
with open(path, "w") as f:
    for i in range(1, n + 1):
        st = rnd.choice(["ok", "retry", "failed", "queued", "done"])
        filler = " ".join(rnd.choice(words) for _ in range(14))
        f.write(f"id={i:04d} group={seed} status={st} note={filler}\n")
