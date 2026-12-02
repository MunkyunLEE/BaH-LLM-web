import json, subprocess, os, copy
import numpy as np
HERE = os.path.dirname(os.path.abspath(__file__))
CLI = os.path.join(HERE, '..', '..', 'core', 'build', 'bhcli')


def run(d, tag, mode=None):
    p = f'/tmp/steps_{tag}.json'
    json.dump(d, open(p, 'w'))
    subprocess.run([CLI, p, f'/tmp/steps_{tag}'] + ([mode] if mode else []), check=True, stderr=subprocess.DEVNULL, timeout=600)
    r = json.load(open(f'/tmp/steps_{tag}_result.json'))
    if mode:
        return r, None
    f = np.fromfile(f'/tmp/steps_{tag}_frames.bin').reshape(-1, r['stride'])
    return r, f


def rel(a, b):
    return float(np.linalg.norm(a - b) / max(np.linalg.norm(a), 1e-300))


out, ok = {}, True
mp = json.load(open(os.path.join(HERE, 'steps', 'miura_push.json')))

r1, f1 = run(mp, 'one')
nd = r1['nd']
half = [[n, v * 0.5 if v else v, y, z] for n, v, y, z in mp['displacements']]
d = copy.deepcopy(mp)
d['displacements'] = half
d['analysis']['dispStep'] = 50
d['analysis']['stages'] = [{'increments': 50, 'displacements': half}]
r2, f2 = run(d, 'two')
out['disp_split'] = rel(f1[-1, :nd], f2[-1, :nd])
ok &= out['disp_split'] < 1e-8 and r2['stageStatus'] == ['completed', 'completed']

ps = json.load(open(os.path.join(HERE, 'steps', 'pressure_sheet.json')))
a = copy.deepcopy(ps)
a['analysis']['stages'] = [{}]
r3, f3 = run(a, 'p1')
b = copy.deepcopy(ps)
b['analysis']['lamMax'] = 0.5
b['analysis']['stages'] = [{'increments': 30, 'pressures': [dict(p, p=p['p'] * 0.5) for p in ps['pressures']]}]
r4, f4 = run(b, 'p2')
out['force_split'] = rel(f3[-1, :r3['nd']], f4[-1, :r4['nd']])
ok &= out['force_split'] < 1e-6 and r4['stageStatus'] == ['load_reached', 'load_reached']

relz = [[n, 1 if v else 0, 0, 0] for n, v, y, z in mp['displacements']]
c = copy.deepcopy(mp)
c['analysis']['stages'] = [{'increments': 50, 'release': relz}]
r5, f5 = run(c, 'rel')
pushed = [3 * n for n, v, y, z in mp['displacements']]
out['release_max_U'] = float(np.abs(f5[-1, :nd]).max())
out['release_reaction'] = float(np.abs(f5[-1, nd:2 * nd][pushed]).max())
ok &= out['release_max_U'] < 1e-6 and out['release_reaction'] < 1e-8

e = copy.deepcopy(c)
e['options'].update(foldCM='plastic', foldYield=0.003)
r6, f6 = run(e, 'plastic')
out['plastic_residual_max_U'] = float(np.abs(f6[-1, :nd]).max())
out['plastic_Wp'] = r6['Wp'][-1]
ok &= out['plastic_residual_max_U'] > 1 and out['plastic_Wp'] > 0

h = copy.deepcopy(mp)
h['displacements'] = half
h['analysis']['dispStep'] = 50
rA, fA = run(h, 'stateA')
sA = json.load(open('/tmp/steps_stateA_state.json'))
g = copy.deepcopy(h)
g['analysis']['initial'] = sA
rB, fB = run(g, 'stateB')
out['state_continue'] = rel(f1[-1, :nd], fB[-1, :nd])
ok &= out['state_continue'] < 1e-8 and 'from_initial_state' in rB['notes']

m0 = copy.deepcopy(mp)
m0['analysis']['type'] = 'modal'
rz, _ = run(m0, 'mflat', 'modal')
sF = json.load(open('/tmp/steps_one_state.json'))
z0 = copy.deepcopy(sF)
z0['U'] = [0.0] * len(z0['U'])
m1 = copy.deepcopy(m0)
m1['analysis']['initial'] = z0
rq, _ = run(m1, 'mzero', 'modal')
m2 = copy.deepcopy(m0)
m2['analysis']['initial'] = sF
rp, _ = run(m2, 'mpre', 'modal')
out['modal_flat_hz'] = [round(v, 3) for v in rz['freq'][:3]]
out['modal_prestress_hz'] = [round(v, 3) for v in rp['freq'][:3]]
ok &= np.allclose(rq['freq'][:6], rz['freq'][:6]) and rp['freq'][0] > rz['freq'][0]

print(json.dumps(out, indent=1))
print("OK" if ok else "FAIL")
