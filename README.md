# BaH-LLM-web

> ## All ideas, equations and algorithms in this project belong to the authors of the papers below
>
> The bar-and-hinge theory, the stiffness formulas, the discretization schemes, the nonlinear solvers, and the elasto-plastic, curved-crease and kirigami extensions all come from these papers and from the MERLIN / MERLIN2 MATLAB code. The author of this repository is **only an implementer** who ported that work to C++ and WebAssembly so that it runs in a browser, and makes no theoretical contribution. If you use results from this tool, please cite the original papers.
>
> 1. E. T. Filipov, K. Liu, T. Tachi, M. Schenk, G. H. Paulino, "Bar and hinge models for scalable analysis of origami", *International Journal of Solids and Structures* 124, 26–45, 2017. https://doi.org/10.1016/j.ijsolstr.2017.05.028
> 2. K. Liu, G. H. Paulino, "Nonlinear mechanics of non-rigid origami: an efficient computational approach", *Proceedings of the Royal Society A* 473(2206), 20170348, 2017. https://doi.org/10.1098/rspa.2017.0348
> 3. K. Liu, G. H. Paulino, "MERLIN: A MATLAB implementation to capture highly nonlinear behavior of non-rigid origami", *Proceedings of the IASS Annual Symposium 2016*, Tokyo, 2016.
> 4. K. Liu, G. H. Paulino, "Highly efficient nonlinear structural analysis of origami assemblages using the MERLIN2 software", *Origami⁷* (7th International Meeting on Origami in Science, Mathematics and Education), 2018. The MERLIN2 v1.1 MATLAB code is the reference for this implementation.
> 5. Y. Tang, Y. Chu, Y. Mei, Y. Zhu, K. Liu, "Bar-and-hinge model for elasto-plastic origami analysis", *Proceedings of the Royal Society A* 482, 20251119, 2026. https://doi.org/10.1098/rspa.2025.1119
> 6. S. R. Woodruff, E. T. Filipov, "A bar and hinge model formulation for structural analysis of curved-crease origami", *International Journal of Solids and Structures* 204–205, 114–127, 2020. https://doi.org/10.1016/j.ijsolstr.2020.08.010
> 7. R. P. Khawale, E. Mehdizadeh, J. Brigham, E. T. Filipov, "Rapid kirigami simulation using the bar & hinge approach", *International Journal of Mechanical Sciences* 329, 112107, 2026. https://doi.org/10.1016/j.ijmecsci.2026.112107
>
> Sources of other methods used
> - Arc-length MGDCM: S. E. Leon, E. N. Lages, C. N. de Araújo, G. H. Paulino, "On the effect of constraint parameters on the generalized displacement control method", *Mechanics Research Communications* 56, 123–129, 2014.
> - Geometric contact (barrier energy, continuous collision detection): M. Li et al., "Incremental Potential Contact", *ACM Transactions on Graphics* 39(4), 2020. Implementation details follow the ipctk library.
> - Counting mechanisms (rank of the constraint matrix, self-stress): S. Pellegrino, C. R. Calladine, "Matrix analysis of statically and kinematically indeterminate frameworks", *International Journal of Solids and Structures* 22(4), 1986. / M. Schenk, S. D. Guest, "Origami folding: A structural engineering approach", *Origami⁵*, 2011.
> - Rigid folding paths: T. Tachi, "Simulation of rigid origami", *Origami⁴*, 2009.

A bar-and-hinge origami simulator that computes in the browser. The MERLIN2 MATLAB code was ported to C++ and compiled to WebAssembly; everything runs inside the browser (Web Worker), no server. Supports, loads and result plots are given as sentences (rule-based in English or Korean, optionally an OpenAI-compatible LLM). The interface is available in English and Korean (follows the browser language, switch with the EN/KR button).

- Web: https://munkyunlee.github.io/BaH-LLM-web/
- Equations and verification: the **Theory** button in the app (`web/theory.html`)

## Analyses

| Analysis | Description |
|---|---|
| Static (prescribed displacement) | MERLIN2 Displacement scheme, damped Newton |
| Arc-length (MGDCM) | Forces, pressure, gravity; reactions at loaded nodes and the load factor |
| Modal | Eigenvalues of the stiffness matrix K alone (no mass), or K φ = ω² M φ (lumped mass) |
| Degrees of freedom | Rank of the rigid-panel constraint Jacobian → mechanisms and self-stress states (shown in every result summary) |
| Unit cell DOF (optional) | Uniform modes only: the repeat of the pattern is found automatically (or given as vectors) and every cell must fold the same way, including curling into cylinders. Leaves out modes that only come from the sheet boundary |
| Multi-step static | Abaqus-like steps: each step continues from the end state of the previous one; prescribed displacements and forces are increments, earlier constraints are held, constraints can be released (reaction ramped to 0, springback / residual shape) |
| Prestress state | Save the end state of a static run (deformation, bar forces, hinge moments, plastic history) and start a new run or a modal analysis from it (tangent stiffness of the deformed, stressed state) |
| Kinematics (rigid folding) | Folding path driving creases to target dihedral angles; mechanism modes when there are no drivers |
| Solution space | 3D plot of the dihedral angles of three chosen creases (bundle of rigid folding paths + the analysis path) |

Also: mirror symmetry, pressure (Global / Local follower), geometric contact, elasto-plasticity (Tang 2026), cyclic loading, initial imperfection, curved-crease and kirigami stiffness formulas. Default contours follow MERLIN2 (sum of bar forces per node, bar stress per bar).

## Built-in examples

Pick one from the example menu (grouped by topic) and press "Example + conditions".

| Group | Examples |
| --- | --- |
| 1. Basic folding (static, checked against MERLIN2) | 1 Single crease fold · 2 Miura 3x3 folding |
| 2. Loads and boundary conditions | 3 Pressure on a corrugated sheet · 4 Half Miura with a symmetry plane |
| 3. Rigid folding (kinematics) | 5 Miura |
| 4. Vibration (modal) | 6 Miura free-free modes |
| 5. Plasticity and cyclic loading | 7 Single Kresling cyclic compression · 8 Miura 3x3 cyclic compression (PEEQ) |
| 6. Contact | 9 Flap folding onto a base plate |
| 7. Kirigami (cuts) | 10 Kirigami slit sheet in tension |
| 8. Curved creases | 11 Sheet with two curved creases |

## Example sentences

`fix the bottom` · `fix node 8` · `move node 59 by -30 mm in y` · `pressure 0.001 MPa downward on top` · `symmetry x = 0` · `arc-length` · `stiffness modes 6` · `dof analysis` · `unit cell dof` · `period (40,0), (0,40)` · `drive crease 2-7 to 120 deg` · `solution space of creases 2-7, 7-12, 6-7` · `node 59 force-displacement plot` · `run` · `help`

## Running locally

- `./run.sh` → open `http://localhost:8766/index.html` (WASM cannot be loaded from `file://`, so a small local server is needed)

## Layout

- `core/` C++17 solver core (Eigen, float64)
  - `model.cpp` MERLIN2 `PrepareData` (N5B8/N4B5 discretization, automatic material), mirror symmetry hinges
  - `elem.cpp` MERLIN2 `GlobalK_fast_ver` (bar and hinge forces and stiffness), Tang 2026 elasto-plasticity, pressure
  - `solver.cpp` MERLIN2 `PathAnalysis` (MGDCM, prescribed displacement), modal, DOF, kinematic path, solution space
  - `contact.cpp` geometric contact (IPC barrier, continuous collision detection)
  - `api.cpp` JSON input/output (shared by WASM and the CLI)
  - Build: `make native` (test CLI `build/bhcli`), `make wasm` (`web/bh.wasm`, needs `pip install ziglang`)
- `web/` UI, `backend.js` (spec, edit operations, results), `rules.js` + `rules_vocab.js` (sentence rules and their vocabulary in Korean and English), `i18n.js` + `i18n_en.js` (UI language), `llm.js`, `worker.js`
- `tests/merlin/` comparison with MERLIN2 run in Octave (`python3 cases.py cmp`), `tests/feature/` symmetry, contact and unit cell DOF tests, `tests/web/rules_regress.mjs` sentence rules (Korean and English)
- `reference/python/` earlier Python implementation (reference only)

## Units

mm · N · tonne · s · MPa. Node numbers follow the OBJ order starting at 1 (the on-screen #numbers, same as MERLIN2). Creases are named by their end nodes, e.g. "crease 2-7".

## Derivative work and licensing

**This is a personal project for learning and testing only. It is not a product, and it is not intended for commercial use.**

This project is a derivative work. It is a C++ / WebAssembly port of the MERLIN2 v1.1 MATLAB code (Liu and Paulino), extended with features from the papers listed above. The MATLAB code was used as the reference for the structure, the formulas and the results of this implementation, and MERLIN2 results are used to check it (`tests/merlin/`).

- **No license is granted.** This repository has no open-source license on purpose. The MERLIN2 source is the work of its authors and carries its own terms, and this port does not replace or relax them. Until the MERLIN2 authors' terms for redistribution of derived code are confirmed, no permission to copy, modify or redistribute this code is given. Use of the hosted web application is the only intended use.
- **Authorship.** The ideas, equations and algorithms belong to the authors of the papers above. The original MERLIN / MERLIN2 code belongs to its authors. The only parts written by the author of this repository are the C++/WebAssembly port itself, the browser interface, the sentence rules and LLM interface, and the added features. These parts do not change who owns the underlying work.
- **Not included.** The paper PDFs and the MERLIN2 MATLAB source are not included in this repository for copyright reasons. Please obtain them from the publishers and authors. `tests/merlin/` holds only MERLIN2 comparison data: the representative example geometries (OBJ/JSON) and the numerical results computed with MERLIN2, used solely to check this implementation.
- **Not affiliated.** This tool is not developed, endorsed or supported by the MERLIN2 authors or their institutions.
- **Citation.** If you use results from this tool, please cite the original papers.
- **Takedown.** If you are an original author or rights holder and have a concern about this repository, please contact the repository owner and it will be addressed promptly.

---

## 한국어 안내

> **이 프로젝트의 아이디어·수식·알고리즘은 모두 위 논문 저자들의 것입니다.** 이 저장소의 작성자는 그 내용을 C++ 와 WebAssembly 로 옮겨 브라우저에서 돌아가게 만든 구현자일 뿐이며, 이론적 기여는 없습니다. 결과를 발표할 때는 반드시 원 논문을 인용해 주십시오.

브라우저에서 바로 계산하는 바-힌지 오리가미 시뮬레이터입니다. MERLIN2 MATLAB 코드를 C++ 로 옮겨 WebAssembly 로 빌드했고, 서버 없이 브라우저 안에서 계산합니다. 경계·하중 조건과 결과 그래프는 한국어나 영어 문장으로 지시합니다. 화면 언어는 브라우저 언어를 따르며 (한국어가 아니면 영어), 왼쪽 위 EN/KR 버튼으로 바꿀 수 있습니다. 수식과 검증은 앱의 Theory 버튼에서 볼 수 있습니다.

### 2차 저작물과 라이선스

**이 프로젝트는 개인 학습과 테스트를 위한 것입니다. 제품이 아니며 상업적 이용을 의도하지 않습니다.**

이 프로젝트는 MERLIN2 v1.1 MATLAB 코드(Liu, Paulino)를 C++ / WebAssembly 로 옮기고 위 논문들의 기능을 더한 **2차 저작물**입니다. MATLAB 코드를 구조·수식·결과의 기준으로 삼았고, MERLIN2 결과로 검증합니다 (`tests/merlin/`).

- **어떤 라이선스도 부여하지 않습니다.** 오픈소스 라이선스를 일부러 붙이지 않았습니다. MERLIN2 소스는 원 저자들의 저작물이며 별도의 조건이 있고, 이 포팅은 그 조건을 대체하거나 완화하지 않습니다. 파생 코드의 재배포에 대한 MERLIN2 저자들의 조건이 확인되기 전까지는 이 코드를 복사·수정·재배포할 권한을 드리지 않습니다. 공개된 웹 앱을 사용하는 것만 의도한 이용 방식입니다.
- **저작 관계.** 아이디어·수식·알고리즘은 위 논문 저자들의 것이고, 원 MERLIN / MERLIN2 코드는 원 저자들의 것입니다. 이 저장소 작성자가 직접 쓴 부분은 C++/WebAssembly 포팅 자체, 브라우저 화면, 문장 규칙과 LLM 연동, 그리고 추가 기능뿐이며, 이것이 원 저작물의 권리를 바꾸지는 않습니다.
- **포함하지 않은 것.** 논문 PDF 와 MERLIN2 MATLAB 소스는 저작권 때문에 저장소에 넣지 않았습니다. 원 출판사와 저자에게서 받아 주십시오. `tests/merlin/` 에는 MERLIN2 비교 대조용 자료, 즉 대표적인 예제 형상(OBJ/JSON)과 MERLIN2 로 계산한 수치 결과만 들어 있으며, 이 구현을 검증하는 용도로만 씁니다.
- **관계 없음.** 이 도구는 MERLIN2 저자나 소속 기관이 개발·보증·지원하지 않습니다.
- **인용.** 이 도구의 결과를 쓸 때는 원 논문을 인용해 주십시오.
- **문의.** 원 저자나 권리자께서 이 저장소에 관해 우려가 있으시면 저장소 관리자에게 연락해 주십시오. 바로 조치하겠습니다.
