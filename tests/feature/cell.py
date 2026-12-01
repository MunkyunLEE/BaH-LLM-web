import json, subprocess, os
HERE = os.path.dirname(os.path.abspath(__file__))
CLI = os.path.join(HERE, '..', '..', 'core', 'build', 'bhcli')
expect = {"miura_uniform60deg": (1, 1), "yoshimura_uniform60deg": (2, 27), "waterbomb_uniform60deg": (2, 31), "kresling_tube": (0, 10)}
out, ok = {}, True
for name, (cell, whole) in expect.items():
    inp = os.path.join(HERE, 'cell', name + '.json')
    subprocess.run([CLI, inp, f'/tmp/cell_{name}', 'cell', '{}'], check=True, stderr=subprocess.DEVNULL, timeout=300)
    c = json.load(open(f'/tmp/cell_{name}_result.json'))
    subprocess.run([CLI, inp, f'/tmp/cell_{name}_d', 'dof'], check=True, stderr=subprocess.DEVNULL, timeout=300)
    d = json.load(open(f'/tmp/cell_{name}_d_result.json'))
    out[name] = {"cell": c.get("dof"), "whole": d["mechanisms"], "repeat_dirs": len(c.get("generators", [])), "pairs": c.get("pairs")}
    ok &= c.get("found") and c.get("dof") == cell and d["mechanisms"] == whole
print(json.dumps(out, indent=1))
print("OK" if ok else "FAIL")
