#include "solver.hpp"

#include <Eigen/SparseLU>
#include <Eigen/SparseCholesky>
#include <algorithm>
#include <random>
#include <set>
#include <cstdio>
#include <cstdlib>
static bool dbg() { static int v = std::getenv("BH_DEBUG") ? 1 : 0; return v; }

namespace bh {

static bool solveFree(const SpMat& K, const std::vector<int>& fr, const MatX& rhs, MatX& sol, bool sym = true) {
    int n = (int)K.rows(), nf = (int)fr.size();
    std::vector<int> map(n, -1);
    for (int i = 0; i < nf; i++) map[fr[i]] = i;
    std::vector<Trip> T;
    T.reserve(K.nonZeros());
    for (int c = 0; c < K.outerSize(); c++)
        for (SpMat::InnerIterator it(K, c); it; ++it) {
            int r = map[it.row()], q = map[it.col()];
            if (r >= 0 && q >= 0) T.emplace_back(r, q, it.value());
        }
    SpMat Kf(nf, nf);
    Kf.setFromTriplets(T.begin(), T.end());
    Kf.makeCompressed();
    sol = MatX::Zero(n, rhs.cols());
    MatX b(nf, rhs.cols());
    for (int i = 0; i < nf; i++) b.row(i) = rhs.row(fr[i]);
    MatX x;
    bool ok = false;
    if (sym) {
        Eigen::SimplicialLDLT<SpMat, Eigen::Lower, Eigen::AMDOrdering<int>> ld;
        ld.compute(Kf);
        if (ld.info() == Eigen::Success) {
            x = ld.solve(b);
            ok = x.allFinite();
            if (ok) {
                double rn = (Kf * x - b).norm(), bn = b.norm();
                ok = rn <= 1e-8 * std::max(bn, 1e-300) || rn <= 1e-12;
            }
        }
    }
    if (!ok) {
        Eigen::SparseLU<SpMat, Eigen::COLAMDOrdering<int>> lu;
        lu.compute(Kf);
        if (lu.info() != Eigen::Success) return false;
        x = lu.solve(b);
        if (!x.allFinite()) return false;
    }
    for (int i = 0; i < nf; i++) sol.row(fr[i]) = x.row(i);
    return true;
}

void Analysis::setup(const Input& in, const Settings& s) {
    set = s;
    m = build(in);
    int nd = m.ndof();
    fixed = fixedFromSupp(m, in.supp, m.nInput);
    F = VecX::Zero(nd);
    Ubar = VecX::Zero(nd);
    std::set<int> fx(fixed.begin(), fixed.end());
    for (auto& f : in.forces) {
        for (int i = 0; i < (int)m.orig.size(); i++)
            if (m.orig[i] == f.first) {
                F.segment<3>(3 * i) += f.second;
                break;
            }
    }
    for (auto& d : in.disp)
        for (int i = 0; i < (int)m.orig.size(); i++)
            if (m.orig[i] == d.first)
                for (int q = 0; q < 3; q++)
                    if (std::isfinite(d.second[q])) {
                        if (d.second[q] == 0)
                            fx.insert(3 * i + q);
                        else
                            Ubar[3 * i + q] = d.second[q];
                    }
    for (size_t p = 0; p < m.panels.size() && p < m.panelCtr.size(); p++) {
        int c = m.panelCtr[p];
        const auto& P = m.panels[p];
        if (c < 0 || P.empty()) continue;
        for (int q = 0; q < 3; q++) {
            bool allFix = true, allSame = true;
            double u0 = Ubar[3 * P[0] + q];
            for (int v : P) {
                if (!fx.count(3 * v + q)) allFix = false;
                if (fx.count(3 * v + q) || Ubar[3 * v + q] == 0 || std::abs(Ubar[3 * v + q] - u0) > 1e-12 * std::abs(u0)) allSame = false;
            }
            if (allFix)
                fx.insert(3 * c + q);
            else if (allSame)
                Ubar[3 * c + q] = u0;
        }
    }
    fixed.assign(fx.begin(), fx.end());
    for (int i = 0; i < nd; i++)
        if (Ubar[i] != 0 && !fx.count(i)) imp.push_back(i);
    std::set<int> im(imp.begin(), imp.end());
    for (int i = 0; i < nd; i++)
        if (!fx.count(i) && !im.count(i)) free.push_back(i);
    if (!in.pressures.empty()) {
        pl = buildPressure(m, in.pressures);
        hasPressure = !pl.tri.empty();
        for (int l : pl.local)
            if (l) follower = true;
    }
    if (set.contact) {
        ct.reset(new Contact());
        ct->hingeBarrier = set.hingeBarrier;
        ct->init(m, set.gap, set.kappa, in.sym);
    }
    st = initState(m);
    U = VecX::Zero(nd);
    Uprev = U;
    Fprev = VecX::Zero(nd);
    Fbase = VecX::Zero(nd);
    Rrel = VecX::Zero(nd);
    Uhold = VecX::Zero(nd);
    Ustage = U;
    Sstage = st;
    frame0 = 0;
    stage = 0;
    if (set.type == "force") {
        bl = set.lambda0;
        lmd = 0;
        icrm = 0;
        if (F.norm() == 0 && !hasPressure) {
            done = true;
            status = "no_force";
        }
        if (!imp.empty()) notes.push_back("force_mode_ignores_nonzero_displacement");
    } else if (set.type == "displacement") {
        if (imp.empty() && F.norm() == 0 && !hasPressure) {
            done = true;
            status = "no_load";
        }
        legEnd.push_back(Ubar);
        if (set.cycles > 0) {
            VecX back = VecX::Zero(nd);
            for (int i : imp) back[i] = -(Ubar[i] > 0 ? 1.0 : -1.0) * set.cycleBack;
            legEnd.clear();
            for (int c = 0; c < set.cycles; c++) {
                legEnd.push_back(Ubar);
                if (set.cycleBack > 0) legEnd.push_back(back);
                legEnd.push_back(VecX::Zero(nd));
            }
        }
        leg = 0;
        legStart = VecX::Zero(nd);
        Fdsp = (legEnd[0] - legStart) / set.dispStep;
        dspmvd = 0;
        mv = 1;
        damping = 1;
        attmpts = 0;
    }
    if (set.hasInit && set.initU.size() == nd && set.initAb.size() == (int)m.bars.size() && set.initAh.size() == (int)m.hinges.size()) {
        U = set.initU;
        st.ep = set.initEp;
        st.ab = set.initAb;
        st.thp = set.initThp;
        st.ah = set.initAh;
        st.thRef = set.initThRef;
        st.wpBar = set.initWpBar;
        st.wpHinge = set.initWpHinge;
        VecX IF;
        ElemOut o;
        internal(m, U, st, IF, nullptr, &o, false);
        Fbase = VecX::Zero(nd);
        for (int i : free) Fbase[i] = IF[i];
        fromInit = true;
        Uhold = U;
        Ustage = U;
        Sstage = st;
        Uprev = U;
        Fprev = Fbase;
        for (auto& e : legEnd) e += U;
        legStart = U;
        if (!legEnd.empty()) Fdsp = (legEnd[0] - legStart) / set.dispStep;
        set.modalDeformed = true;
        notes.push_back("from_initial_state");
    } else if (set.hasInit) {
        notes.push_back("initial_state_mismatch");
    }
    frames.push_back(record(U, 0, 0, 0));
}

VecX Analysis::fext(const VecX& Uc, double scale, std::vector<Trip>* Kp) {
    VecX f = scale * F;
    if (stage > 0 || fromInit) f += Fbase + (1 - scale) * Rrel;
    if (hasBase) {
        VecX fp;
        std::vector<Trip> T;
        pressureForce(m, plBase, Uc, fp, Kp ? &T : nullptr);
        f += fp;
        if (Kp)
            for (auto& t : T) Kp->push_back(t);
    }
    if (hasPressure) {
        VecX fp;
        std::vector<Trip> T;
        pressureForce(m, pl, Uc, fp, Kp ? &T : nullptr);
        f += scale * fp;
        if (Kp)
            for (auto& t : T) Kp->emplace_back(t.row(), t.col(), scale * t.value());
    }
    return f;
}

VecX Analysis::pattern(const VecX& Uc, std::vector<Trip>* Kp) {
    VecX f = F;
    if (stage > 0 || fromInit) f -= Rrel;
    if (hasPressure) {
        VecX fp;
        pressureForce(m, pl, Uc, fp, Kp);
        f += fp;
    }
    return f;
}

int Analysis::nodeIdx(int orig) const {
    for (int i = 0; i < (int)m.orig.size(); i++)
        if (m.orig[i] == orig) return i;
    return -1;
}

void Analysis::evalSystem(const VecX& Uc, double lam, VecX& R, SpMat& K, ContactInfo* ci) {
    VecX IF;
    internal(m, Uc, st, IF, &K, nullptr, true);
    std::vector<Trip> extra;
    if (ct) {
        MatX Xc = current(m, Uc);
        ContactInfo info = ct->add(m, Xc, IF, &extra);
        if (ci) *ci = info;
    }
    std::vector<Trip> Kp;
    VecX f = fext(Uc, lam, follower ? &Kp : nullptr);
    for (auto& t : Kp) extra.emplace_back(t.row(), t.col(), -t.value());
    if (!extra.empty()) {
        SpMat E(K.rows(), K.cols());
        E.setFromTriplets(extra.begin(), extra.end());
        K += E;
    }
    R = f - IF;
}

Frame Analysis::record(const VecX& Uc, double lam, double s, int iters) {
    Frame fr;
    fr.U = Uc;
    fr.lam = lam;
    fr.s = s;
    fr.iters = iters;
    fr.stage = stage;
    VecX IF;
    ElemOut o;
    internal(m, Uc, st, IF, nullptr, &o, false);
    fr.US = o.W.sum();
    for (size_t i = 0; i < m.hinges.size(); i++) {
        int k = m.hinges[i].kind;
        if (k == FOLD)
            fr.UF += o.Uh[i];
        else if (k == PANEL_BEND)
            fr.UB += o.Uh[i];
        else
            fr.UE += o.Uh[i];
    }
    fr.Wp = st.wpBar + st.wpHinge + o.dWp.sum();
    fr.Sx = o.Sx;
    fr.Ab = o.newAb;
    fr.Ah = o.newAh;
    int nn = (int)m.X.rows();
    fr.Eb = VecX::Zero(nn);
    fr.Ef = VecX::Zero(nn);
    fr.Ebd = VecX::Zero(nn);
    for (size_t e = 0; e < m.bars.size(); e++) {
        fr.Eb[m.bars[e][0]] += 0.5 * o.W[e];
        fr.Eb[m.bars[e][1]] += 0.5 * o.W[e];
    }
    for (size_t i = 0; i < m.hinges.size(); i++) {
        auto& h = m.hinges[i];
        VecX& t = h.kind == FOLD ? fr.Ef : fr.Ebd;
        t[h.n[0]] += 0.5 * o.Uh[i];
        t[h.n[1]] += 0.5 * o.Uh[i];
    }
    if (ct) {
        VecX g = VecX::Zero(m.ndof());
        ContactInfo ci = ct->add(m, current(m, Uc), g, nullptr);
        fr.Uc = ci.energy;
        fr.contactPairs = ci.pairs + ci.hingePairs;
        fr.minDist = ci.minDist;
        IF += g;
    }
    VecX f = fext(Uc, lam, nullptr);
    VecX ext = set.type == "force" ? f : VecX(f);
    if (set.type == "displacement")
        for (int i : imp) ext[i] = IF[i];
    VecX du = Uc - Uprev;
    Wext += 0.5 * (ext + Fprev).dot(du);
    Fprev = ext;
    Uprev = Uc;
    fr.Wext = Wext;
    fr.Fimp = IF;
    return fr;
}

bool Analysis::stopNow(const VecX& Uc) const {
    for (auto& r : set.stop) {
        for (int i = 0; i < (int)m.orig.size(); i++)
            if (m.orig[i] == r.node) {
                double v = Uc[3 * i + r.dir];
                if (std::abs(v) >= std::abs(r.value)) return true;
                break;
            }
    }
    return false;
}

void Analysis::stepForce() {
    int nd = m.ndof();
    if (icrm >= set.maxIcr || stopNow(U) || (set.lamMax > 0 && std::abs(lmd) >= set.lamMax)) {
        done = true;
        status = icrm >= set.maxIcr ? "max_increments" : (set.lamMax > 0 && std::abs(lmd) >= set.lamMax ? "load_reached" : "stop_criterion");
        return;
    }
    icrm++;
    int iter = 0;
    double err = 1;
    MatX MUL = MatX::Zero(nd, 2);
    while (err > set.tol && iter < set.maxIter) {
        iter++;
        VecX R;
        SpMat K;
        VecX Fu = pattern(U, nullptr);
        evalSystem(U, lmd, R, K, nullptr);
        MatX MRS(nd, 2);
        MRS.col(0) = Fu;
        MRS.col(1) = R;
        if (!solveFree(K, free, MRS, MUL, !follower)) {
            err = INF;
            break;
        }
        VecX dUp = MUL.col(0), dUr = MUL.col(1);
        if (iter == 1) dUr.setZero();
        double dl;
        if (iter == 1) {
            if (icrm == 1) {
                sinal = dUp.dot(dUp) > 0 ? 1.0 : (dUp.dot(dUp) < 0 ? -1.0 : 0.0);
                dl = bl;
                numgsp = dUp.dot(dUp);
            } else {
                double sg = dupp1.dot(dUp);
                sinal = sinal * (sg > 0 ? 1.0 : (sg < 0 ? -1.0 : 0.0));
                double gsp = numgsp / dUp.dot(dUp);
                dl = sinal * bl * std::sqrt(gsp);
            }
            dupp1 = dUp;
            dupc1 = dUp;
        } else {
            dl = -dupc1.dot(dUr) / dupc1.dot(dUp);
        }
        VecX dUt = dl * dUp + dUr;
        if (ct) {
            double a = ct->stepSize(m, current(m, U), dUt);
            if (a < 1) {
                dUt *= 0.8 * a;
                dl *= 0.8 * a;
            }
        }
        U += dUt;
        err = 0;
        for (int i : free) err += dUt[i] * dUt[i];
        err = std::sqrt(err);
        lmd += dl;
        if (dbg()) std::fprintf(stderr, "  icrm %d iter %d err %.10g dl %.10g\n", icrm, iter, err, dl);
        if (err > 1e8) break;
    }
    if (iter > 15 || !(err <= set.tol)) {
        bl /= 2;
        icrm--;
        int k = std::max(icrm, 1);
        if ((int)Uhis.size() >= k) {
            U = Uhis[k - 1];
            lmd = Fhis[k - 1];
            st = Shis[k - 1];
        } else {
            U = Ustage;
            lmd = 0;
            st = Sstage;
        }
        notes.push_back("reduce_radius");
        if (bl < 1e-14) {
            done = true;
            status = "radius_underflow";
        }
        return;
    }
    if (iter < 3) bl *= 1.5;
    if (!set.stages.empty() && set.lamMax > 0 && std::abs(lmd) > set.lamMax) finishLam();
    VecX IF;
    ElemOut o;
    internal(m, U, st, IF, nullptr, &o, false);
    commitState(m, st, o);
    if ((int)Uhis.size() >= icrm) {
        Uhis.resize(icrm - 1);
        Fhis.resize(icrm - 1);
        Shis.resize(icrm - 1);
    }
    Uhis.push_back(U);
    Fhis.push_back(lmd);
    Shis.push_back(st);
    if ((int)frames.size() > frame0 + icrm) frames.resize(frame0 + icrm);
    frames.push_back(record(U, lmd, lmd, iter));
}

void Analysis::stepDisp() {
    int nd = m.ndof();
    bool legDone = set.exact ? dspmvd >= 1 - 1e-12 : dspmvd > 1;
    if (legDone) {
        leg++;
        if (leg >= (int)legEnd.size()) {
            done = true;
            status = "completed";
            return;
        }
        legStart = legEnd[leg - 1];
        Fdsp = (legEnd[leg] - legStart) / set.dispStep;
        dspmvd = 0;
        mv = 1;
        damping = 1;
        attmpts = 0;
    }
    if (stopNow(U)) {
        done = true;
        status = "stop_criterion";
        return;
    }
    if (attmpts > 20) {
        done = true;
        status = "no_convergence";
        return;
    }
    double step = mv;
    if (set.exact) step = std::min(mv, (1 - dspmvd) * set.dispStep);
    icrm++;
    VecX Ubak = U;
    State sbak = st;
    double sNew = leg == 0 ? std::min(1.0, dspmvd + step / set.dispStep) : 1.0;
    VecX pred = step * Fdsp;
    for (int i : fixed) pred[i] = 0;
    bool fail = false;
    if (ct) {
        VecX R0;
        SpMat K0;
        evalSystem(U, sNew, R0, K0, nullptr);
        MatX s0;
        if (solveFree(K0, free, R0 - K0 * pred, s0, !follower) && s0.allFinite())
            for (int i : free) pred[i] += s0(i, 0);
        double a = ct->stepSize(m, current(m, U), pred);
        if (a < 1) {
            fail = true;
            if (++ctBlocked > 40) {
                done = true;
                status = "contact_blocked";
                return;
            }
        }
    }
    int iter = 0;
    double err = 1;
    if (!fail) {
        U += pred;
        for (int i : fixed) U[i] = Uhold[i];
        while (err > set.tol && iter < set.maxIter) {
            iter++;
            VecX R;
            SpMat K;
            evalSystem(U, sNew, R, K, nullptr);
            MatX sol;
            if (!solveFree(K, free, R, sol, !follower)) {
                err = INF;
                break;
            }
            VecX dU = sol.col(0);
            err = 0;
            for (int i : free) err += dU[i] * dU[i];
            err = std::sqrt(err);
            double a = 1;
            if (ct) a = ct->stepSize(m, current(m, U), damping * dU);
            U += a * damping * dU;
            if (!std::isfinite(err)) break;
        }
    }
    bool bad = fail || !std::isfinite(err) || iter >= ((mv > 1) + 1) * set.maxIter / (damping + 1);
    if (bad && !fail && ct && !follower) {
        st = sbak;
        VecX Um = Ubak + pred;
        for (int i : fixed) Um[i] = Uhold[i];
        int it2 = 0;
        if (minimize(Um, sNew, it2)) {
            U = Um;
            iter = it2;
            bad = false;
            nMin++;
            notes.push_back("energy_min");
        }
    }
    if (bad) {
        attmpts++;
        icrm--;
        if (attmpts <= 10) {
            mv *= 0.5;
        } else {
            mv = std::max(mv, 1.0) * 1.5;
            damping *= 0.75;
        }
        if (set.exact) {
            U = Ubak;
            st = sbak;
        } else {
            int k = std::max(icrm, 1);
            U = (int)Uhis.size() >= k ? Uhis[k - 1] : Ustage;
            st = (int)Shis.size() >= k ? Shis[k - 1] : Sstage;
        }
        notes.push_back("retry");
        return;
    }
    dspmvd += step / set.dispStep;
    if (step >= 0.25) ctBlocked = 0;
    attmpts = 0;
    damping = 1;
    if (mv < 1)
        mv = std::min(mv * 1.1, 1.0);
    else
        mv = std::max(mv * 0.9, 1.0);
    VecX IF;
    ElemOut o;
    internal(m, U, st, IF, nullptr, &o, false);
    commitState(m, st, o);
    if ((int)Uhis.size() >= icrm) {
        Uhis.resize(icrm - 1);
        Shis.resize(icrm - 1);
    }
    Uhis.push_back(U);
    Shis.push_back(st);
    double sRec = leg == 0 ? std::min(1.0, dspmvd) : 1.0;
    frames.push_back(record(U, sRec, leg + std::min(1.0, dspmvd), iter));
}

double Analysis::potential(const VecX& Uc, double lam) {
    VecX IF;
    ElemOut o;
    internal(m, Uc, st, IF, nullptr, &o, false);
    double E = o.W.sum() + o.Uh.sum();
    if (ct) {
        VecX g = VecX::Zero(m.ndof());
        E += ct->add(m, current(m, Uc), g, nullptr).energy;
    }
    E -= fext(Uc, lam, nullptr).dot(Uc);
    return E;
}

bool Analysis::minimize(VecX& Uc, double lam, int& iters) {
    double mu = 0;
    double P = potential(Uc, lam);
    if (!std::isfinite(P)) return false;
    for (iters = 0; iters < 400; iters++) {
        VecX R;
        SpMat K;
        evalSystem(Uc, lam, R, K, nullptr);
        double rn = 0, dmax = 0;
        for (int i : free) rn += R[i] * R[i];
        for (int i : free) dmax = std::max(dmax, std::abs(K.coeff(i, i)));
        bool moved = false;
        for (int tries = 0; tries < 12 && !moved; tries++) {
            SpMat Km = K;
            if (mu > 0)
                for (int i : free) Km.coeffRef(i, i) += mu;
            MatX sol;
            bool ok = solveFree(Km, free, R, sol, true) && sol.allFinite();
            VecX d = ok ? VecX(sol.col(0)) : VecX();
            double slope = ok ? R.dot(d) : -1;
            if (!ok || slope <= 0) {
                mu = std::max(4 * mu, 1e-6 * std::max(dmax, 1.0));
                continue;
            }
            double dn = 0;
            for (int i : free) dn += d[i] * d[i];
            dn = std::sqrt(dn);
            if (dn < set.tol) {
                double a0 = ct ? std::min(1.0, ct->stepSize(m, current(m, Uc), d)) : 1.0;
                Uc += a0 * d;
                return a0 >= 1 && std::isfinite(potential(Uc, lam));
            }
            double a = 1;
            if (ct) a = std::min(1.0, ct->stepSize(m, current(m, Uc), d));
            while (a > 1e-10) {
                VecX Ut = Uc + a * d;
                double Pt = potential(Ut, lam);
                if (std::isfinite(Pt) && Pt <= P - 1e-4 * a * slope) {
                    Uc = Ut;
                    P = Pt;
                    moved = true;
                    break;
                }
                a *= 0.5;
            }
            if (moved)
                mu = a == 1 ? mu / 4 : mu / 2;
            else
                mu = std::max(4 * mu, 1e-6 * std::max(dmax, 1.0));
            if (mu < 1e-12 * std::max(dmax, 1.0)) mu = 0;
        }
        if (!moved) return rn < set.tol * set.tol;
    }
    return false;
}

void Analysis::step(int maxIncr) {
    for (int k = 0; k < maxIncr && !done; k++) {
        if (set.type == "force")
            stepForce();
        else if (set.type == "displacement")
            stepDisp();
        else if (set.type == "load")
            stepLoad();
        else {
            done = true;
            status = "not_incremental";
        }
        if (done && stage < (int)set.stages.size() && (status == "completed" || status == "load_reached")) beginStage(stage + 1);
    }
}

void Analysis::stepLoad() {
    double target = set.lamMax > 0 ? set.lamMax : 1.0;
    if (lmd >= target - 1e-12) {
        done = true;
        status = "load_reached";
        return;
    }
    if (icrm >= 4 * set.maxIcr) {
        done = true;
        status = "max_increments";
        return;
    }
    if (bl <= 0) bl = target / set.maxIcr;
    double lt = std::min(lmd + bl, target);
    icrm++;
    VecX Ubak = U;
    int iter = 0;
    double err = 1;
    bool ok = false;
    while (iter < set.maxIter) {
        iter++;
        VecX R;
        SpMat K;
        evalSystem(U, lt, R, K, nullptr);
        MatX sol;
        if (!solveFree(K, free, R, sol, !follower)) break;
        VecX dU = sol.col(0);
        err = 0;
        for (int i : free) err += dU[i] * dU[i];
        err = std::sqrt(err);
        if (!std::isfinite(err) || err > 1e8) break;
        double a = 1;
        if (ct) a = std::min(1.0, ct->stepSize(m, current(m, U), dU));
        U += a * dU;
        if (err < set.tol && a >= 1) {
            ok = true;
            break;
        }
    }
    if (ok && iter > 15 && bl > 1e-6 * target) ok = false;
    if (!ok && bl < 1e-3 * target / set.maxIcr && !follower) {
        U = Ubak;
        lt = std::min(lmd + target / set.maxIcr, target);
        VecX Um = U;
        int it2 = 0;
        if (minimize(Um, lt, it2)) {
            U = Um;
            iter = it2;
            ok = true;
            bl = target / set.maxIcr;
            notes.push_back("snap");
        }
    }
    if (!ok) {
        U = Ubak;
        icrm--;
        bl *= 0.5;
        attmpts++;
        notes.push_back("retry");
        if (bl < 1e-10 * target || attmpts > 60) {
            done = true;
            status = "no_convergence";
        }
        return;
    }
    attmpts = 0;
    lmd = lt;
    if (iter < 5) bl = std::min(bl * 1.5, 4 * target / set.maxIcr);
    VecX IF;
    ElemOut o;
    internal(m, U, st, IF, nullptr, &o, false);
    commitState(m, st, o);
    if ((int)frames.size() > frame0 + icrm) frames.resize(frame0 + icrm);
    frames.push_back(record(U, lmd, lmd, iter));
}

void Analysis::finishLam() {
    double target = lmd > 0 ? set.lamMax : -set.lamMax;
    VecX Ut = U;
    for (int it = 0; it < set.maxIter; it++) {
        VecX R;
        SpMat K;
        evalSystem(Ut, target, R, K, nullptr);
        MatX sol;
        if (!solveFree(K, free, R, sol, !follower)) return;
        double e = 0;
        for (int i : free) e += sol(i, 0) * sol(i, 0);
        Ut += sol.col(0);
        if (!std::isfinite(e)) return;
        if (std::sqrt(e) < set.tol) {
            U = Ut;
            lmd = target;
            return;
        }
    }
}

bool Analysis::beginStage(int k) {
    if (k < 1 || k > (int)set.stages.size()) return false;
    int nd = m.ndof();
    const Stage& sg = set.stages[k - 1];
    stageStatus.push_back(status);
    stageEnd.push_back((int)frames.size() - 1);
    double le = set.type == "displacement" ? 1.0 : lmd;
    Fbase += le * F + (1 - le) * Rrel;
    for (size_t t = 0; t < pl.tri.size(); t++) {
        plBase.tri.push_back(pl.tri[t]);
        plBase.p.push_back(le * pl.p[t]);
        plBase.local.push_back(pl.local[t]);
        plBase.dir.push_back(pl.dir[t]);
        plBase.A0.push_back(pl.A0[t]);
    }
    hasBase = !plBase.tri.empty();
    stage = k;
    F = VecX::Zero(nd);
    Rrel = VecX::Zero(nd);
    pl = PressureLoad();
    hasPressure = false;
    VecX IF;
    ElemOut o;
    internal(m, U, st, IF, nullptr, &o, false);
    if (ct) {
        VecX g = VecX::Zero(nd);
        ct->add(m, current(m, U), g, nullptr);
        IF += g;
    }
    VecX r = IF - fext(U, 0.0, nullptr);
    std::set<int> held(fixed.begin(), fixed.end());
    for (int i : imp) held.insert(i);
    std::set<int> was = held;
    std::map<int, double> dU;
    for (auto& rl : sg.release) {
        int i = nodeIdx(rl[0]);
        if (i < 0) continue;
        for (int q = 0; q < 3; q++)
            if (rl[q + 1]) held.erase(3 * i + q);
    }
    for (auto& fx : sg.fix) {
        int i = nodeIdx(fx[0]);
        if (i < 0) continue;
        for (int q = 0; q < 3; q++)
            if (fx[q + 1]) held.insert(3 * i + q);
    }
    for (auto& d : sg.disp) {
        int i = nodeIdx(d.first);
        if (i < 0) continue;
        for (int q = 0; q < 3; q++)
            if (std::isfinite(d.second[q])) {
                if (d.second[q] == 0)
                    held.insert(3 * i + q);
                else {
                    dU[3 * i + q] = d.second[q];
                    held.erase(3 * i + q);
                }
            }
    }
    for (size_t p = 0; p < m.panels.size() && p < m.panelCtr.size(); p++) {
        int c = m.panelCtr[p];
        const auto& P = m.panels[p];
        if (c < 0 || P.empty()) continue;
        for (int q = 0; q < 3; q++) {
            int ci = 3 * c + q;
            bool allHeld = true, allSame = true;
            auto it0 = dU.find(3 * P[0] + q);
            double u0 = it0 == dU.end() ? 0 : it0->second;
            for (int v : P) {
                if (!held.count(3 * v + q)) allHeld = false;
                auto it = dU.find(3 * v + q);
                if (it == dU.end() || std::abs(it->second - u0) > 1e-12 * std::abs(u0)) allSame = false;
            }
            if (allHeld)
                held.insert(ci);
            else if (allSame && u0 != 0) {
                held.erase(ci);
                dU[ci] = u0;
            } else if (held.count(ci))
                held.erase(ci);
        }
    }
    for (int i : was)
        if (!held.count(i) && !dU.count(i)) Rrel[i] = r[i];
    fixed.clear();
    imp.clear();
    free.clear();
    for (int i = 0; i < nd; i++) {
        if (dU.count(i))
            imp.push_back(i);
        else if (held.count(i))
            fixed.push_back(i);
        else
            free.push_back(i);
    }
    Uhold = U;
    Ubar = U;
    for (auto& kv : dU) Ubar[kv.first] += kv.second;
    for (auto& f : sg.forces) {
        int i = nodeIdx(f.first);
        if (i >= 0) F.segment<3>(3 * i) += f.second;
    }
    if (!sg.pressures.empty()) {
        pl = buildPressure(m, sg.pressures);
        hasPressure = !pl.tri.empty();
    }
    follower = false;
    for (int l : pl.local)
        if (l) follower = true;
    for (int l : plBase.local)
        if (l) follower = true;
    std::string ty = sg.type;
    if (ty == "auto") ty = dU.empty() ? "load" : "displacement";
    if (ty == "arclength") ty = "force";
    set.type = ty;
    set.dispStep = std::max(1, sg.incr);
    set.maxIcr = std::max(1, sg.incr);
    set.lamMax = sg.lamMax;
    if (sg.lambda0 > 0) set.lambda0 = sg.lambda0;
    set.cycles = 0;
    frame0 = (int)frames.size() - 1;
    icrm = 0;
    lmd = 0;
    bl = ty == "load" ? set.lamMax / set.maxIcr : set.lambda0;
    Uhis.clear();
    Fhis.clear();
    Shis.clear();
    Ustage = U;
    Sstage = st;
    leg = 0;
    legEnd.clear();
    legEnd.push_back(Ubar);
    legStart = U;
    Fdsp = (Ubar - U) / set.dispStep;
    dspmvd = 0;
    mv = 1;
    damping = 1;
    attmpts = 0;
    ctBlocked = 0;
    done = false;
    status.clear();
    notes.push_back("stage_" + std::to_string(k + 1));
    if (ty != "displacement" && !dU.empty()) notes.push_back("force_mode_ignores_nonzero_displacement");
    if (ty != "displacement" && F.norm() == 0 && !hasPressure && Rrel.norm() == 0) {
        done = true;
        status = "completed";
    }
    return true;
}

std::string Analysis::modal(std::vector<double>& eig, std::vector<VecX>& shapes, int& rigid) {
    int nd = m.ndof();
    VecX Uc = set.modalDeformed && !frames.empty() ? frames.back().U : VecX::Zero(nd);
    VecX IF;
    SpMat K;
    internal(m, Uc, st, IF, &K, nullptr, false);
    std::set<int> fx(fixed.begin(), fixed.end());
    for (int i : imp) fx.insert(i);
    std::vector<int> fr;
    for (int i = 0; i < nd; i++)
        if (!fx.count(i)) fr.push_back(i);
    int nf = (int)fr.size();
    MatX Kd = MatX(K);
    MatX Kf(nf, nf);
    for (int a = 0; a < nf; a++)
        for (int b = 0; b < nf; b++) Kf(a, b) = 0.5 * (Kd(fr[a], fr[b]) + Kd(fr[b], fr[a]));
    VecX lam;
    MatX V;
    std::string msg;
    if (set.useMass) {
        VecX Md(nf);
        for (int a = 0; a < nf; a++) Md[a] = m.mass[fr[a] / 3];
        if (Md.minCoeff() <= 0) return "zero_mass";
        VecX s = Md.cwiseSqrt().cwiseInverse();
        MatX Ks = s.asDiagonal() * Kf * s.asDiagonal();
        Eigen::SelfAdjointEigenSolver<MatX> es(Ks);
        lam = es.eigenvalues();
        V = s.asDiagonal() * es.eigenvectors();
    } else {
        Eigen::SelfAdjointEigenSolver<MatX> es(Kf);
        lam = es.eigenvalues();
        V = es.eigenvectors();
    }
    double mx = lam.cwiseAbs().maxCoeff();
    rigid = 0;
    for (int i = 0; i < lam.size(); i++)
        if (std::abs(lam[i]) < 1e-10 * std::max(mx, 1e-300)) rigid++;
    int k = std::min(set.modes + rigid, (int)lam.size());
    for (int i = 0; i < k; i++) {
        eig.push_back(lam[i]);
        VecX sh = VecX::Zero(nd);
        for (int a = 0; a < nf; a++) sh[fr[a]] = V(a, i);
        double am = sh.cwiseAbs().maxCoeff();
        if (am > 0) sh /= am;
        shapes.push_back(sh);
    }
    return msg;
}

static void constraints(const Model& m, const VecX& x, bool rigidPanels, VecX& g, MatX& J, std::vector<int>* hidOut) {
    int nb = (int)m.bars.size(), nd = m.ndof();
    std::vector<int> hid;
    if (rigidPanels)
        for (size_t i = 0; i < m.hinges.size(); i++)
            if (m.hinges[i].kind != FOLD) hid.push_back((int)i);
    g.resize(nb + hid.size());
    J = MatX::Zero(nb + hid.size(), nd);
    MatX Xc = current(m, x);
    for (int e = 0; e < nb; e++) {
        int a = m.bars[e][0], b = m.bars[e][1];
        Vec3 d = (Xc.row(b) - Xc.row(a)).transpose();
        double L = d.norm();
        Vec3 n = d / L;
        g[e] = L - m.L[e];
        J.block<1, 3>(e, 3 * a) = -n.transpose();
        J.block<1, 3>(e, 3 * b) = n.transpose();
    }
    for (size_t r = 0; r < hid.size(); r++) {
        const Hinge& h = m.hinges[hid[r]];
        if (h.ghostAxis >= 0) continue;
        Vec3 xj = Xc.row(h.n[0]), xk = Xc.row(h.n[1]), xi = Xc.row(h.n[2]), xl = Xc.row(h.n[3]);
        Eigen::Matrix<double, 12, 1> Jh;
        dihedralGrad(xj, xk, xi, xl, Jh);
        double th = dihedral(xj, xk, xi, xl);
        double d = th - h.th0;
        d -= 2 * PI * std::round(d / (2 * PI));
        g[nb + r] = d;
        for (int q = 0; q < 4; q++) J.block<1, 3>(nb + r, 3 * h.n[q]) += Jh.segment<3>(3 * q).transpose();
    }
    if (hidOut) *hidOut = hid;
}

VecX Analysis::hingeAngles(const VecX& x) const {
    MatX Xc = current(m, x);
    VecX a(m.hinges.size());
    for (size_t i = 0; i < m.hinges.size(); i++) {
        const Hinge& h = m.hinges[i];
        Vec3 xl = Xc.row(h.n[3]);
        if (h.ghostAxis >= 0) {
            xl = Xc.row(h.n[2]);
            xl[h.ghostAxis] = 2 * h.ghostC - xl[h.ghostAxis];
        }
        a[i] = dihedral(Xc.row(h.n[0]), Xc.row(h.n[1]), Xc.row(h.n[2]), xl);
    }
    return a;
}

std::vector<int> Analysis::kinFree() const {
    int nd = m.ndof();
    std::set<int> fx(fixed.begin(), fixed.end());
    if (fixed.empty() && !m.panels.empty()) {
        auto& f = m.panels[0];
        fx = {3 * f[0], 3 * f[0] + 1, 3 * f[0] + 2, 3 * f[1] + 1, 3 * f[1] + 2, 3 * f[2] + 2};
    }
    std::vector<int> fr;
    for (int i = 0; i < nd; i++)
        if (!fx.count(i)) fr.push_back(i);
    return fr;
}

int Analysis::hingeOfEdge(int a, int b) const {
    for (size_t i = 0; i < m.hinges.size(); i++) {
        auto& h = m.hinges[i];
        if ((h.edge[0] == a && h.edge[1] == b) || (h.edge[0] == b && h.edge[1] == a)) return (int)i;
    }
    return -1;
}

void Analysis::dofInfo(int& nc, int& nfree, int& rank, int& mech, int& selfStress) const {
    int nd = m.ndof();
    VecX x = VecX::Zero(nd), g;
    MatX J;
    constraints(m, x, true, g, J, nullptr);
    std::set<int> fx(fixed.begin(), fixed.end());
    std::vector<int> fr;
    for (int i = 0; i < nd; i++)
        if (!fx.count(i)) fr.push_back(i);
    MatX Jf(J.rows(), fr.size());
    for (size_t c = 0; c < fr.size(); c++) Jf.col(c) = J.col(fr[c]);
    VecX sv = Jf.size() ? VecX(Eigen::BDCSVD<MatX>(Jf).singularValues()) : VecX();
    double tol = 1e-7 * (sv.size() ? sv.maxCoeff() : 1.0);
    rank = 0;
    for (int i = 0; i < sv.size(); i++)
        if (sv[i] > tol) rank++;
    nc = (int)J.rows();
    nfree = (int)fr.size();
    int rig = fixed.empty() ? 6 : 0;
    mech = std::max(nfree - rank - rig, 0);
    selfStress = nc - rank;
}

static void hingeGradRow(const Model& m, const MatX& Xc, int hi, MatX& A, int row) {
    const Hinge& h = m.hinges[hi];
    Eigen::Matrix<double, 12, 1> Jh;
    dihedralGrad(Xc.row(h.n[0]), Xc.row(h.n[1]), Xc.row(h.n[2]), Xc.row(h.n[3]), Jh);
    for (int k = 0; k < 4; k++) A.block<1, 3>(row, 3 * h.n[k]) += Jh.segment<3>(3 * k).transpose();
}

void Analysis::nullModes(std::vector<VecX>& modes, MatX& rates, std::vector<int>& foldIdx) const {
    int nd = m.ndof();
    VecX x = VecX::Zero(nd), g;
    MatX J;
    constraints(m, x, true, g, J, nullptr);
    std::vector<int> fr = kinFree();
    MatX Jf(J.rows(), fr.size());
    for (size_t c = 0; c < fr.size(); c++) Jf.col(c) = J.col(fr[c]);
    Eigen::JacobiSVD<MatX> svd(Jf, Eigen::ComputeFullV);
    VecX sv = svd.singularValues();
    double tol = 1e-7 * (sv.size() ? sv.maxCoeff() : 1.0);
    int r = 0;
    for (int i = 0; i < sv.size(); i++)
        if (sv[i] > tol) r++;
    MatX V = svd.matrixV();
    modes.clear();
    for (int c = r; c < V.cols(); c++) {
        VecX md = VecX::Zero(nd);
        for (size_t q = 0; q < fr.size(); q++) md[fr[q]] = V(q, c);
        modes.push_back(md);
    }
    foldIdx.clear();
    for (size_t i = 0; i < m.hinges.size(); i++)
        if (m.hinges[i].kind == FOLD && m.hinges[i].ghostAxis < 0) foldIdx.push_back((int)i);
    MatX A = MatX::Zero(foldIdx.size(), nd);
    MatX Xc = current(m, x);
    for (size_t q = 0; q < foldIdx.size(); q++) hingeGradRow(m, Xc, foldIdx[q], A, (int)q);
    rates.resize(modes.size(), foldIdx.size());
    for (size_t k = 0; k < modes.size(); k++) rates.row(k) = (A * modes[k]).transpose();
}

static double wrapPi(double d) { return d - 2 * PI * std::round(d / (2 * PI)); }

void Analysis::foldPath(const std::vector<int>& drv, const VecX& targets, int steps, std::vector<VecX>& xs, std::vector<VecX>& angles, std::vector<double>& err) const {
    int nd = m.ndof(), nds = (int)drv.size();
    std::vector<int> fr = kinFree();
    VecX x = VecX::Zero(nd), g;
    MatX J;
    VecX a0 = hingeAngles(x);
    VecX thStart(nds);
    for (int q = 0; q < nds; q++) thStart[q] = a0[drv[q]];
    xs.assign(1, x);
    angles.assign(1, a0);
    err.clear();
    double tol = 1e-10 * std::max(1.0, m.L.mean());
    auto system = [&](const VecX& goal, VecX& r, MatX& M) {
        constraints(m, x, true, g, J, nullptr);
        MatX Xc = current(m, x);
        MatX A = MatX::Zero(nds, nd);
        VecX cur = hingeAngles(x);
        VecX rd(nds);
        for (int q = 0; q < nds; q++) {
            hingeGradRow(m, Xc, drv[q], A, q);
            rd[q] = wrapPi(cur[drv[q]] - goal[q]);
        }
        r.resize(g.size() + nds);
        r << g, rd;
        M.resize(r.size(), fr.size());
        for (size_t c = 0; c < fr.size(); c++) {
            M.block(0, c, g.size(), 1) = J.col(fr[c]);
            M.block(g.size(), c, nds, 1) = A.col(fr[c]);
        }
    };
    for (int s = 1; s <= steps; s++) {
        VecX goal = thStart + (targets - thStart) * double(s) / steps;
        VecX r;
        MatX M;
        system(goal, r, M);
        VecX rhs = VecX::Zero(r.size());
        rhs.tail(nds) = -r.tail(nds);
        VecX v = M.completeOrthogonalDecomposition().solve(rhs);
        for (size_t c = 0; c < fr.size(); c++) x[fr[c]] += v[c];
        double rprev = INF, rn = INF;
        for (int it = 0; it < 30; it++) {
            system(goal, r, M);
            rn = r.cwiseAbs().maxCoeff();
            if (rn < tol || (it > 1 && rn < 1e3 * tol && rn > 0.5 * rprev)) break;
            rprev = rn;
            VecX dx = M.completeOrthogonalDecomposition().solve(-r);
            for (size_t c = 0; c < fr.size(); c++) x[fr[c]] += dx[c];
        }
        xs.push_back(x);
        angles.push_back(hingeAngles(x));
        err.push_back(rn);
    }
}

int Analysis::solutionSpace(const std::vector<int>& hid, int ndir, double amp, int steps, std::vector<std::vector<Vec3>>& paths) const {
    std::vector<VecX> modes;
    MatX rates;
    std::vector<int> fi;
    nullModes(modes, rates, fi);
    int k = (int)modes.size();
    paths.clear();
    if (k == 0 || fi.empty()) return k;
    std::vector<VecX> dirs;
    if (k == 1) {
        dirs.push_back(VecX::Constant(1, 1.0));
        dirs.push_back(VecX::Constant(1, -1.0));
    } else {
        std::mt19937 rng(0);
        std::normal_distribution<double> nd01(0.0, 1.0);
        for (int q = 0; q < ndir; q++) {
            VecX d(k);
            for (int c = 0; c < k; c++) d[c] = nd01(rng);
            dirs.push_back(d / d.norm());
        }
    }
    std::vector<int> drvK;
    if (k > 1) {
        std::vector<int> order(fi.size());
        for (size_t c = 0; c < fi.size(); c++) order[c] = (int)c;
        VecX tot = rates.cwiseAbs().colwise().sum().transpose();
        std::stable_sort(order.begin(), order.end(), [&](int a, int b) { return tot[a] > tot[b]; });
        std::vector<int> cols;
        for (int c : order) {
            std::vector<int> cand = cols;
            cand.push_back(c);
            MatX sub(k, cand.size());
            for (size_t q = 0; q < cand.size(); q++) sub.col(q) = rates.col(cand[q]);
            Eigen::FullPivLU<MatX> lu(sub);
            if (lu.rank() == (int)cand.size()) cols = cand;
            if ((int)cols.size() == k) break;
        }
        drvK = cols;
    }
    VecX th0 = hingeAngles(VecX::Zero(m.ndof()));
    for (auto& d : dirs) {
        VecX rate = rates.transpose() * d;
        std::vector<int> cols = drvK;
        if (k == 1) {
            int j = 0;
            rate.cwiseAbs().maxCoeff(&j);
            cols = {j};
        }
        if (cols.empty()) continue;
        VecX dr(cols.size());
        for (size_t q = 0; q < cols.size(); q++) dr[q] = rate[cols[q]];
        double mx = dr.cwiseAbs().maxCoeff();
        if (mx == 0) continue;
        std::vector<int> drv;
        VecX tgt(cols.size());
        for (size_t q = 0; q < cols.size(); q++) {
            drv.push_back(fi[cols[q]]);
            tgt[q] = std::min(std::max(th0[fi[cols[q]]] + amp * dr[q] / mx, 1e-3), 2 * PI - 1e-3);
        }
        std::vector<VecX> xs, ang;
        std::vector<double> err;
        foldPath(drv, tgt, steps, xs, ang, err);
        int nOk = (int)err.size();
        for (size_t q = 0; q < err.size(); q++)
            if (!(err[q] < 1e-6)) {
                nOk = (int)q;
                break;
            }
        std::vector<Vec3> p;
        for (int q = 0; q <= nOk; q++) {
            Vec3 v = Vec3::Zero();
            for (size_t c = 0; c < hid.size() && c < 3; c++) v[c] = hid[c] >= 0 ? ang[q][hid[c]] : 0.0;
            p.push_back(v);
        }
        paths.push_back(p);
    }
    return k;
}

std::string Analysis::kinematics(int& mech, int& selfStress, int& rank, std::vector<VecX>& path, std::vector<VecX>& angles) {
    int nc = 0, nfree = 0;
    dofInfo(nc, nfree, rank, mech, selfStress);
    path.assign(1, VecX::Zero(m.ndof()));
    angles.assign(1, hingeAngles(path[0]));
    if (set.drivers.empty() && !set.driverEdges.empty()) {
        for (auto& e : set.driverEdges) {
            int hit = hingeOfEdge(e[0], e[1]);
            if (hit < 0) return "driver_not_found";
            set.drivers.push_back(hit);
        }
    }
    if (set.drivers.empty()) return "";
    int nds = (int)set.drivers.size();
    VecX tgt(nds);
    for (int q = 0; q < nds; q++) tgt[q] = q < (int)set.targets.size() ? set.targets[q] : angles[0][set.drivers[q]];
    std::vector<VecX> xs, ang;
    std::vector<double> err;
    foldPath(set.drivers, tgt, set.kinSteps, xs, ang, err);
    for (size_t q = 1; q < xs.size(); q++) {
        if (!(err[q - 1] < 1e-6)) return "path_incompatible";
        path.push_back(xs[q]);
        angles.push_back(ang[q]);
    }
    return "";
}

}

namespace bh {

static Mat3 skew(const Vec3& v) {
    Mat3 K;
    K << 0, -v[2], v[1], v[2], 0, -v[0], -v[1], v[0], 0;
    return K;
}

static Mat3 expRot(const Vec3& w) {
    double th = w.norm();
    if (th < 1e-14) return Mat3::Identity();
    Mat3 K = skew(w / th);
    return Mat3::Identity() + std::sin(th) * K + (1 - std::cos(th)) * K * K;
}

static bool kabschProper(const std::vector<Vec3>& P, const std::vector<Vec3>& Q, Mat3& R, Vec3& c, double& rms) {
    int n = (int)P.size();
    if (n < 3) return false;
    Vec3 cp = Vec3::Zero(), cq = Vec3::Zero();
    for (int i = 0; i < n; i++) cp += P[i], cq += Q[i];
    cp /= n;
    cq /= n;
    Mat3 H = Mat3::Zero();
    for (int i = 0; i < n; i++) H += (P[i] - cp) * (Q[i] - cq).transpose();
    Eigen::JacobiSVD<Mat3> svd(H, Eigen::ComputeFullU | Eigen::ComputeFullV);
    Mat3 D = Mat3::Identity();
    D(2, 2) = (svd.matrixV() * svd.matrixU().transpose()).determinant() < 0 ? -1 : 1;
    R = svd.matrixV() * D * svd.matrixU().transpose();
    c = cq - R * cp;
    double s = 0;
    for (int i = 0; i < n; i++) s += (R * P[i] + c - Q[i]).squaredNorm();
    rms = std::sqrt(s / n);
    return true;
}

Analysis::CellOut Analysis::cellDof(const std::vector<Vec3>& userVec) const {
    CellOut out;
    int N = (int)m.X.rows(), nd = m.ndof();
    std::vector<char> isCtr(N, 0);
    for (int c : m.panelCtr)
        if (c >= 0) isCtr[c] = 1;
    std::vector<int> V;
    for (int i = 0; i < N; i++)
        if (!isCtr[i]) V.push_back(i);
    std::vector<std::vector<std::pair<int, int>>> adj(N);
    std::set<std::pair<int, int>> seen;
    for (auto& f : m.panels)
        for (size_t k = 0; k < f.size(); k++) {
            int a = f[k], b = f[(k + 1) % f.size()];
            auto e = std::minmax(a, b);
            if (seen.count(e)) continue;
            seen.insert(e);
            int h = hingeOfEdge(a, b);
            int ty = h < 0 ? 2 : (m.hinges[h].kind == FOLD ? 0 : 1);
            adj[a].push_back({b, ty});
            adj[b].push_back({a, ty});
        }
    std::vector<double> lens;
    for (auto& e : seen) lens.push_back((m.X.row(e.first) - m.X.row(e.second)).norm());
    if (lens.empty()) {
        out.why = "no_panels";
        return out;
    }
    std::nth_element(lens.begin(), lens.begin() + lens.size() / 2, lens.end());
    double Lm = lens[lens.size() / 2], tol = 0.03 * Lm;
    auto P = [&](int i) { return Vec3(m.X.row(i).transpose()); };
    VecX ang0 = hingeAngles(VecX::Zero(nd));
    bool flat = true;
    for (size_t i = 0; i < m.hinges.size(); i++)
        if (m.hinges[i].kind == FOLD && std::abs(std::abs(ang0[i]) - PI) > 2e-3) flat = false;
    out.flat = flat;
    std::vector<int> bnd(N, 0);
    for (int i : V)
        for (auto& e : adj[i])
            if (e.second == 2) bnd[i] = 1;
    auto nearest = [&](const Vec3& x, double& d) {
        int best = -1;
        d = 1e300;
        for (int j : V) {
            double dd = (P(j) - x).norm();
            if (dd < d) d = dd, best = j;
        }
        return best;
    };
    auto applyMatch = [&](const Mat3& R, const Vec3& c, std::vector<std::pair<int, int>>* pr) {
        int hit = 0;
        for (int p : V) {
            double d;
            int q = nearest(R * P(p) + c, d);
            if (d < tol && q != p) {
                if (adj[p].size() != adj[q].size() && !bnd[p] && !bnd[q]) continue;
                hit++;
                if (pr) pr->push_back({p, q});
            }
        }
        return hit;
    };
    std::vector<CellGen> cands;
    std::vector<Vec3> disp;
    if (!userVec.empty()) {
        for (auto& v : userVec) {
            CellGen g{Mat3::Identity(), v};
            cands.push_back(g);
        }
    } else {
        std::vector<int> depth(N, -1);
        std::vector<int> qu;
        for (int i : V)
            if (bnd[i]) depth[i] = 0, qu.push_back(i);
        for (size_t h = 0; h < qu.size(); h++)
            for (auto& e : adj[qu[h]])
                if (depth[e.first] < 0) depth[e.first] = depth[qu[h]] + 1, qu.push_back(e.first);
        Vec3 cen = Vec3::Zero();
        for (int i : V) cen += P(i);
        cen /= V.size();
        int p0 = -1, bdp = -1;
        double bd = 1e300;
        for (int i : V) {
            if (bnd[i]) continue;
            double dc = (P(i) - cen).norm();
            if (depth[i] > bdp || (depth[i] == bdp && dc < bd)) bdp = depth[i], bd = dc, p0 = i;
        }
        if (p0 < 0) {
            out.why = "no_interior";
            return out;
        }
        auto star = [&](int p, std::vector<int>& nb, std::vector<int>& ty) {
            std::map<int, int> succ, pred;
            for (auto& f : m.panels) {
                auto it = std::find(f.begin(), f.end(), p);
                if (it == f.end()) continue;
                int k = (int)(it - f.begin()), s = (int)f.size();
                int a = f[(k + 1) % s], b = f[(k - 1 + s) % s];
                succ[a] = b;
                pred[b] = a;
            }
            int start = adj[p].empty() ? -1 : adj[p][0].first;
            for (auto& e : succ)
                if (!pred.count(e.first)) start = e.first;
            nb.clear();
            ty.clear();
            int cur = start;
            for (size_t guard = 0; guard <= adj[p].size() && cur >= 0; guard++) {
                if (std::find(nb.begin(), nb.end(), cur) != nb.end()) break;
                nb.push_back(cur);
                int t = 2;
                for (auto& e : adj[p])
                    if (e.first == cur) t = e.second;
                ty.push_back(t);
                auto it = succ.find(cur);
                cur = it == succ.end() ? -1 : it->second;
            }
        };
        auto pnorm = [&](int p) {
            Vec3 n = Vec3::Zero();
            for (auto& f : m.panels) {
                if (std::find(f.begin(), f.end(), p) == f.end()) continue;
                Vec3 nf = Vec3::Zero();
                for (size_t k = 0; k < f.size(); k++) nf += P(f[k]).cross(P(f[(k + 1) % f.size()]));
                n += nf.normalized();
            }
            return Vec3(n.normalized());
        };
        std::vector<int> nb0, ty0;
        star(p0, nb0, ty0);
        int deg = (int)nb0.size();
        for (int q : V) {
            if (q == p0 || bnd[q] || (int)adj[q].size() != deg) continue;
            std::vector<int> nb1, ty1;
            star(q, nb1, ty1);
            if ((int)nb1.size() != deg) continue;
            for (int s = 0; s < deg; s++) {
                bool ok = true;
                for (int i = 0; i < deg && ok; i++)
                    if (ty0[i] != ty1[(i + s) % deg]) ok = false;
                if (!ok) continue;
                std::vector<Vec3> A{P(p0)}, B{P(q)};
                for (int i = 0; i < deg; i++) A.push_back(P(nb0[i])), B.push_back(P(nb1[(i + s) % deg]));
                Mat3 R;
                Vec3 c;
                double rms;
                kabschProper(A, B, R, c, rms);
                if (rms > tol) continue;
                if ((R * pnorm(p0)).dot(pnorm(q)) < 0.5) continue;
                bool dup = false;
                for (auto& g : cands)
                    if ((g.R - R).norm() < 1e-3 && (g.c - c).norm() < tol) dup = true;
                if (dup) continue;
                int hit = applyMatch(R, c, nullptr);
                if (hit < std::max(6, (int)(0.3 * V.size()))) continue;
                std::vector<std::pair<int, int>> pr;
                applyMatch(R, c, &pr);
                bool angOk = true;
                std::map<int, int> mp(pr.begin(), pr.end());
                for (size_t h = 0; h < m.hinges.size() && angOk; h++) {
                    if (m.hinges[h].kind != FOLD) continue;
                    int mm[4];
                    bool all = true;
                    for (int k = 0; k < 4 && all; k++) {
                        auto it = mp.find(m.hinges[h].n[k]);
                        if (it == mp.end()) all = false;
                        else mm[k] = it->second;
                    }
                    if (!all) continue;
                    double d = dihedral(P(mm[0]), P(mm[1]), P(mm[2]), P(mm[3])) - ang0[h];
                    d -= 2 * PI * std::round(d / (2 * PI));
                    if (std::abs(d) > 1e-2) angOk = false;
                }
                if (!angOk) continue;
                cands.push_back({R, c});
            }
        }
        std::sort(cands.begin(), cands.end(), [&](const CellGen& a, const CellGen& b) {
            return (a.R * P(p0) + a.c - P(p0)).norm() < (b.R * P(p0) + b.c - P(p0)).norm();
        });
        double ext = 0;
        {
            Vec3 lo = P(V[0]), hi = P(V[0]);
            for (int i : V) lo = lo.cwiseMin(P(i)), hi = hi.cwiseMax(P(i));
            ext = (hi - lo).norm();
        }
        std::vector<CellGen> pick;
        for (auto& g : cands) {
            Vec3 d = g.R * P(p0) + g.c - P(p0);
            if (d.norm() < tol) continue;
            Eigen::AngleAxisd aa(g.R);
            if (aa.angle() > PI - 1e-2) continue;
            if (aa.angle() > 1e-2) {
                Vec3 u = aa.axis();
                Mat3 Q = Mat3::Identity() - u * u.transpose();
                Vec3 cperp = Q * g.c;
                Vec3 a0 = (Mat3::Identity() - g.R + u * u.transpose()).colPivHouseholderQr().solve(cperp);
                double dmin = 1e300;
                int imin = -1;
                for (int i : V) {
                    double dd = (Q * (P(i) - a0)).norm();
                    if (dd < dmin) dmin = dd, imin = i;
                }
                Vec3 nrm = Vec3::Zero();
                for (auto& f : m.panels) {
                    auto it = std::find(f.begin(), f.end(), imin);
                    if (it == f.end()) continue;
                    Vec3 nf = Vec3::Zero();
                    for (size_t k = 0; k < f.size(); k++) nf += P(f[k]).cross(P(f[(k + 1) % f.size()]));
                    nrm += nf.normalized();
                }
                if (nrm.norm() > 1e-12 && dmin < 0.5 * ext && std::abs(u.dot(nrm.normalized())) > 0.6) continue;
            }
            bool power = false;
            for (auto& h : pick) {
                Vec3 y = P(p0);
                for (int n = 1; n <= 4 && !power; n++) {
                    y = h.R * y + h.c;
                    if ((y - (g.R * P(p0) + g.c)).norm() < tol) power = true;
                    Mat3 Ri = h.R.transpose();
                    Vec3 yi = P(p0);
                    for (int q = 0; q < n; q++) yi = Ri * (yi - h.c);
                    if ((yi - (g.R * P(p0) + g.c)).norm() < tol) power = true;
                }
            }
            if (power) continue;
            bool indep = true;
            for (auto& h : pick) {
                Vec3 e = h.R * P(p0) + h.c - P(p0);
                if (d.cross(e).norm() < 0.2 * d.norm() * e.norm()) indep = false;
            }
            if (indep) pick.push_back(g);
            if (pick.size() == 2) break;
        }
        cands = pick;
    }
    if (cands.empty()) {
        out.why = "no_period";
        return out;
    }
    std::vector<std::array<int, 3>> pairs;
    for (size_t k = 0; k < cands.size(); k++) {
        std::vector<std::pair<int, int>> pr;
        applyMatch(cands[k].R, cands[k].c, &pr);
        for (auto& q : pr) pairs.push_back({(int)k, q.first, q.second});
    }
    out.found = true;
    out.pairs = (int)pairs.size();
    int ng = (int)cands.size();
    for (int k = 0; k < ng; k++) {
        std::vector<Vec3> A, B;
        for (auto& pq : pairs)
            if (pq[0] == k) A.push_back(P(pq[1])), B.push_back(P(pq[2]));
        double rr;
        kabschProper(A, B, cands[k].R, cands[k].c, rr);
        if (Eigen::AngleAxisd(cands[k].R).angle() < 2e-3) {
            cands[k].R.setIdentity();
            Vec3 c = Vec3::Zero();
            for (size_t i = 0; i < A.size(); i++) c += B[i] - A[i];
            cands[k].c = c / (double)A.size();
        }
    }
    Model mc = m;
    {
        std::vector<std::vector<std::array<int, 3>>> pg(N);
        for (auto& pq : pairs) {
            pg[pq[1]].push_back({pq[0], pq[2], 1});
            pg[pq[2]].push_back({pq[0], pq[1], -1});
        }
        std::vector<int> dep(N, 0);
        {
            std::vector<int> qq;
            std::vector<int> dd(N, -1);
            for (int i : V)
                if (bnd[i]) dd[i] = 0, qq.push_back(i);
            for (size_t h = 0; h < qq.size(); h++)
                for (auto& e : adj[qq[h]])
                    if (dd[e.first] < 0) dd[e.first] = dd[qq[h]] + 1, qq.push_back(e.first);
            for (int i = 0; i < N; i++) dep[i] = dd[i];
        }
        std::vector<char> done(N, 0);
        double moved = 0;
        std::vector<int> order(V.begin(), V.end());
        std::sort(order.begin(), order.end(), [&](int a, int b) { return dep[a] > dep[b]; });
        for (int r0 : order) {
            if (done[r0]) continue;
            done[r0] = 1;
            std::vector<int> qq{r0};
            for (size_t h = 0; h < qq.size(); h++) {
                int p = qq[h];
                Vec3 xp = mc.X.row(p).transpose();
                for (auto& e : pg[p]) {
                    int q = e[1];
                    if (done[q]) continue;
                    done[q] = 1;
                    const CellGen& g = cands[e[0]];
                    Vec3 xq = e[2] > 0 ? Vec3(g.R * xp + g.c) : Vec3(g.R.transpose() * (xp - g.c));
                    moved = std::max(moved, (xq - P(q)).norm());
                    mc.X.row(q) = xq.transpose();
                    qq.push_back(q);
                }
            }
        }
        for (size_t pi = 0; pi < m.panels.size(); pi++) {
            int c = m.panelCtr[pi];
            if (c < 0) continue;
            const auto& f = m.panels[pi];
            MatX Aw(4, f.size());
            for (size_t k = 0; k < f.size(); k++) Aw.block<3, 1>(0, k) = P(f[k]), Aw(3, k) = 1;
            Eigen::Vector4d bw;
            bw << P(c), 1;
            VecX w = Aw.completeOrthogonalDecomposition().solve(bw);
            Vec3 xc = Vec3::Zero();
            for (size_t k = 0; k < f.size(); k++) xc += w[k] * Vec3(mc.X.row(f[k]).transpose());
            mc.X.row(c) = xc.transpose();
        }
        for (size_t e = 0; e < mc.bars.size(); e++) mc.L[e] = (mc.X.row(mc.bars[e][1]) - mc.X.row(mc.bars[e][0])).norm();
        for (auto& h : mc.hinges) h.th0 = dihedral(mc.X.row(h.n[0]), mc.X.row(h.n[1]), mc.X.row(h.n[2]), mc.X.row(h.n[3]));
        out.moved = moved;
        if (moved > 0.05 * Lm) {
            out.found = false;
            out.why = "not_symmetric";
            return out;
        }
    }
    out.gens = cands;
    std::vector<int> fr;
    for (int i = 0; i < nd; i++) fr.push_back(i);
    int rig = 6;
    auto build = [&](const VecX& x, const std::vector<CellGen>& G, bool rotFree, VecX& r, MatX& J) {
        VecX g;
        MatX Jm;
        constraints(mc, x, true, g, Jm, nullptr);
        MatX Xc = current(mc, x);
        int per = rotFree ? 6 : 3, nc = (int)fr.size() + per * ng;
        int rows = (int)g.size() + 3 * (int)pairs.size();
        r.resize(rows);
        J = MatX::Zero(rows, nc);
        r.head(g.size()) = g;
        for (size_t c = 0; c < fr.size(); c++) J.block(0, c, g.size(), 1) = Jm.col(fr[c]);
        std::vector<int> col(nd, -1);
        for (size_t c = 0; c < fr.size(); c++) col[fr[c]] = (int)c;
        int row = (int)g.size();
        for (auto& pq : pairs) {
            int k = pq[0], p = pq[1], q = pq[2];
            Vec3 xp = Xc.row(p).transpose(), xq = Xc.row(q).transpose(), Rx = G[k].R * xp;
            r.segment<3>(row) = xq - Rx - G[k].c;
            for (int a = 0; a < 3; a++) {
                if (col[3 * q + a] >= 0) J(row + a, col[3 * q + a]) += 1;
                for (int b = 0; b < 3; b++)
                    if (col[3 * p + b] >= 0) J(row + a, col[3 * p + b]) -= G[k].R(a, b);
            }
            int o = (int)fr.size() + per * k;
            if (rotFree) {
                J.block<3, 3>(row, o) = skew(Rx);
                J.block<3, 3>(row, o + 3) = -Mat3::Identity();
            } else {
                J.block<3, 3>(row, o) = -Mat3::Identity();
            }
            row += 3;
        }
    };
    VecX x = VecX::Zero(nd), r;
    MatX J;
    std::vector<CellGen> G = cands;
    bool pureTrans = true;
    for (auto& g : G)
        if ((g.R - Mat3::Identity()).norm() > 1e-6) pureTrans = false;
    for (int it = 0; it < 80; it++) {
        build(x, G, true, r, J);
        double r0 = r.cwiseAbs().maxCoeff();
        if (r0 < 1e-10 * Lm) break;
        VecX dz = J.completeOrthogonalDecomposition().solve(-r);
        if (!dz.allFinite()) break;
        double lam = 1.0;
        bool acc = false;
        while (lam > 1e-6) {
            VecX x2 = x;
            std::vector<CellGen> G2 = G;
            for (size_t c = 0; c < fr.size(); c++) x2[fr[c]] += lam * dz[c];
            for (int k = 0; k < ng; k++) {
                int o = (int)fr.size() + 6 * k;
                G2[k].R = expRot(lam * dz.segment<3>(o)) * G2[k].R;
                G2[k].c += lam * dz.segment<3>(o + 3);
            }
            VecX r2;
            MatX J2;
            build(x2, G2, true, r2, J2);
            if (r2.cwiseAbs().maxCoeff() < r0) {
                x = x2;
                G = G2;
                acc = true;
                break;
            }
            lam *= 0.5;
        }
        if (!acc) break;
    }
    build(x, G, true, r, J);
    out.residual = r.cwiseAbs().maxCoeff();
    double mv2 = 0;
    for (int i = 0; i < N; i++) mv2 = std::max(mv2, x.segment<3>(3 * i).norm());
    out.moved = std::max(out.moved, mv2);
    if (out.residual > 1e-6 * Lm) {
        out.found = false;
        out.why = "not_symmetric";
        return out;
    }
    auto rankOf = [&](const MatX& A0, int& rk) {
        MatX A = A0;
        for (int c = 0; c < A.cols(); c++) {
            double nc = A.col(c).norm();
            if (nc > 0) A.col(c) /= nc;
        }
        VecX sv = Eigen::BDCSVD<MatX>(A).singularValues();
        double t = 1e-6 * (sv.size() ? sv.maxCoeff() : 1.0);
        rk = 0;
        for (int i = 0; i < sv.size(); i++)
            if (sv[i] > t) rk++;
    };
    int rk;
    rankOf(J, rk);
    out.rank = rk;
    out.cols = (int)J.cols();
    out.dof = std::max((int)J.cols() - rk - rig, 0);
    out.selfStress = (int)J.rows() - rk;
    if (pureTrans) {
        MatX Jt;
        build(x, G, false, r, Jt);
        int rt;
        rankOf(Jt, rt);
        out.dofTrans = std::max((int)Jt.cols() - rt - rig, 0);
    }
    out.gens = G;
    return out;
}

}
