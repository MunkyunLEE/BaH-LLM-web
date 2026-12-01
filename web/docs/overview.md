# BaH-LLM-web 이론 정리

## 0. 원 논문과 저자

이 시뮬레이터의 이론·수식·알고리즘은 모두 아래 논문 저자들의 것입니다. 이 웹 도구는 그 내용을 C++/WebAssembly 로 옮긴 구현물이며, 결과를 쓸 때는 원 논문을 인용해 주십시오.

| 번호 | 논문 | 이 구현에서 쓴 내용 |
|---|---|---|
| [F17] | E. T. Filipov, K. Liu, T. Tachi, M. Schenk, G. H. Paulino, "Bar and hinge models for scalable analysis of origami", *International Journal of Solids and Structures* 124, 26–45, 2017. https://doi.org/10.1016/j.ijsolstr.2017.05.028 | N5B8 모델, 패널 휨·접힘 강성식, 바 면적식, 강성 행렬 고유값 해석 |
| [LP17] | K. Liu, G. H. Paulino, "Nonlinear mechanics of non-rigid origami: an efficient computational approach", *Proceedings of the Royal Society A* 473(2206), 20170348, 2017. https://doi.org/10.1098/rspa.2017.0348 | N4B5 모델, 이면각과 미분, Ogden 바, EnhancedLinear 힌지, MGDCM |
| [LP16] | K. Liu, G. H. Paulino, "MERLIN: A MATLAB implementation to capture highly nonlinear behavior of non-rigid origami", *Proceedings of the IASS Annual Symposium 2016*, Tokyo, 2016. | MERLIN 코드 구성과 사용법 |
| [LP18] | K. Liu, G. H. Paulino, "Highly efficient nonlinear structural analysis of origami assemblages using the MERLIN2 software", *Origami⁷* (7th International Meeting on Origami in Science, Mathematics and Education), 2018. | 다각형 패널 중심점, 삼각형 바 면적, 강제 변위 풀이, MERLIN2 v1.1 코드 (정답 기준) |
| [T26] | Y. Tang, Y. Chu, Y. Mei, Y. Zhu, K. Liu, "Bar-and-hinge model for elasto-plastic origami analysis", *Proceedings of the Royal Society A* 482, 20251119, 2026. https://doi.org/10.1098/rspa.2025.1119 | 바·힌지 탄소성 반환 사상, 증분 알고리즘 |
| [WF20] | S. R. Woodruff, E. T. Filipov, "A bar and hinge model formulation for structural analysis of curved-crease origami", *International Journal of Solids and Structures* 204–205, 114–127, 2020. https://doi.org/10.1016/j.ijsolstr.2020.08.010 | 삼각형 메쉬 바 강성, 휨 엣지 강성 |
| [K26] | R. P. Khawale, E. Mehdizadeh, J. Brigham, E. T. Filipov, "Rapid kirigami simulation using the bar & hinge approach", *International Journal of Mechanical Sciences* 329, 112107, 2026. https://doi.org/10.1016/j.ijmecsci.2026.112107 | 키리가미 바·휨 강성, 자름, 초기 결함 |

함께 쓴 방법:

- MGDCM 제약 매개변수: S. E. Leon, E. N. Lages, C. N. de Araújo, G. H. Paulino, "On the effect of constraint parameters on the generalized displacement control method", *Mechanics Research Communications* 56, 123–129, 2014.
- 기하 접촉 (세부는 ipctk 와 같게): M. Li et al., "Incremental Potential Contact", *ACM Transactions on Graphics* 39(4), 2020.
- 자유도 계수와 자기 응력: S. Pellegrino, C. R. Calladine, "Matrix analysis of statically and kinematically indeterminate frameworks", *International Journal of Solids and Structures* 22(4), 1986.
- 자유도 계수와 자기 응력: M. Schenk, S. D. Guest, "Origami folding: A structural engineering approach", *Origami⁵*, 2011.
- 강체 접힘 경로: T. Tachi, "Simulation of rigid origami", *Origami⁴*, 2009.

## 1. 바-힌지 모델 요약

- 패널을 삼각형으로 나누고 모든 변을 축력 바로 둡니다. 바는 면내 신장·전단을 받습니다 [F17].
- 삼각형 두 개가 만나는 변마다 회전 스프링(힌지)을 둡니다. 원래 주름 위의 힌지는 **접힘**, 패널을 나누려고 넣은 대각선 위의 힌지는 **패널 휨**입니다 [F17, LP16].
- 힌지 각은 이면각 θ ∈ [0, 2π) 이고 평평하면 π 입니다. 힌지 에너지는 θ 의 함수, 바 에너지는 Green-Lagrange 변형률의 함수입니다 [LP16].
- 총 에너지 Π = Σ바 A L W(E) + Σ힌지 ∫M dθ − Fᵀu 의 정류 조건을 뉴턴 계열로 풉니다.
- 이산화: N5B8 (사각형 중심 절점 + 대각선 4개) [F17], N4B5 (짧은 대각선 하나) [LP16], 다각형은 중심점 X* [LP18].

## 2. 해석 종류

### 2.1 정적 (강제 변위)
MERLIN2 Displacement 방식 그대로입니다. 증분마다 예측 U ← U + 보폭·ΔŪ 를 하고, 자유 자유도에 대해 K ΔU = R 을 감쇠 뉴턴으로 반복합니다. 실패하면 보폭을 줄여 다시 합니다 [LP18, T26 알고리즘 1].

### 2.2 호장법 (MGDCM)
하중 계수 λ 와 변위를 함께 구합니다. 첫 반복은 Δλ = ±Δl √(GSP), 이후 반복은 Δλ = −(Δûᵢ₁·Δū_r)/(Δûᵢ₁·Δû) 로 제약합니다 [LP16, Leon 2014]. 결과 요약의 하중은 λ·|ΣF|, 반력은 강제 변위·하중 자유도의 내력입니다.

### 2.3 모달 (강성 행렬 기반)
- **강성 행렬만 (질량 없음):** K_ff φ = λ φ. 0 에 가까운 고유값은 강체 모드와 기구 모드이고, 작은 고유값의 모드가 가장 부드러운 변형 모드입니다 [F17 의 고유값 해석과 같은 방식].
- **질량 포함:** K_ff φ = ω² M φ, M 은 집중 질량 (패널 질량을 꼭짓점과 중심 절점에 고르게 나눔). M^(−1/2) K M^(−1/2) 를 대칭 고유값 문제로 풀고, f = ω / 2π 를 보여 줍니다.
- 처음 형상에서 풉니다. 대칭 조건이 있으면 대칭 모드만 나옵니다.

### 2.4 자유도 (기구 자유도와 자기 응력)
패널을 강체로 보고, 바 길이와 패널 휨 힌지 각을 구속식 g(x) = 0 으로 둡니다.
- 구속 야코비안 J: 바 행은 ∂L/∂x = (−n, +n), 패널 휨 힌지 행은 ∂θ/∂x (MERLIN2 이면각 미분)
- r = rank J_f (지지 자유도를 뺀 열, SVD, 허용 오차 1e-7 σ_max)
- 기구 자유도 m = n_f − r − (지지가 없으면 강체 운동 6), 자기 응력 상태 s = n_c − r
- 확장 Maxwell 관계 n_f − n_c = m − s (+6) 가 그대로 성립합니다 [Pellegrino & Calladine 1986, Schenk & Guest 2011].
- 모든 해석 결과 요약에 함께 표시합니다. 자유도 해석만 하면 J_f 의 영공간 벡터(기구 모드)를 변형 모양으로 보여 줍니다.

### 2.4.1 단위 셀 자유도 (켜고 끄는 선택 항목)
전체 자유도는 시트 테두리에서 생기는 모드까지 모두 셉니다. 삼각형 6차 꼭짓점 패턴(요시무라·워터밤·크레슬링)은 셀 하나당 남는 자유도가 0 이라, 자유도가 테두리에서 생겨 시트가 클수록 늘어납니다. 단위 셀 자유도는 모든 셀이 똑같이 접히는 균일 모드만 세어, 시트 크기와 상관없는 패턴 고유의 값을 줍니다.
- 이웃 셀로 가는 변환 g_k(x) = R_k x + c_k (회전 + 이동) 를 미지수로 두고, 대칭 쌍마다 x_q = R_k x_p + c_k 를 구속에 더합니다. 셀끼리 회전하며 말리는 모드(원통·나선)도 포함됩니다.
- 반복 방향은 내부 꼭짓점의 별 모양을 같은 꼭짓점들에 맞춰 자동으로 찾습니다. 못 찾으면 "주기 (40, 0), (0, 40)" 처럼 반복 벡터를 주면 됩니다.
- 평면 상태는 특이점이라 값이 커집니다. 조금 접힌(셀이 모두 같은 모양인) 형상으로 계산하세요.
- 검증: 미우라 1, 요시무라 2, 워터밤 2, 크레슬링 원통 0 (전체 자유도는 각각 1, 27, 31, 10).

### 2.5 기구 (강체 접힘 경로)
구동 주름 d 의 목표 이면각 θ_d* 를 n 등분해 한 스텝씩 갑니다 [Tachi 2009 의 방식].
- 예측: [J_f; A_d] v = [0; θ_d,goal − θ_d] 의 최소 노름 해 (완전 직교 분해)
- 보정: [J_f; A_d] Δx = −[g; θ_d − θ_d,goal] 을 최대 30회, 잔차 < 1e-10 L̄
- A_d = ∂θ_d/∂x. 구속이 없으면 첫 패널의 6 자유도를 묶어 강체 운동을 없앱니다.
- 경로를 따라가지 못하면 (잔차 > 1e-6) 그 스텝 앞에서 멈추고 알려 줍니다.

### 2.6 해 공간 (주름 3개의 이면각 공간)
이 기능은 논문에 있는 방법이 아니라, 이전 Python 구현에서 만든 방법을 그대로 옮긴 것입니다.
- 처음 형상에서 J_f 의 영공간 N (차원 k = 기구 자유도) 과 접힘 주름의 각속도 R = A_F N 을 구합니다.
- 방향 d 를 고릅니다: k = 1 이면 ±1, k > 1 이면 무작위 단위 벡터 24개 (시드 0).
- 구동 주름: k = 1 이면 |d·R| 가 가장 큰 주름, k > 1 이면 각속도 합이 큰 순서로 R 의 열 계수가 k 가 될 때까지 고릅니다.
- 목표 θ₀ + 0.9π (d·R)/max|d·R| (0.001 ~ 2π−0.001 로 자름) 까지 2.5 절 경로를 60 스텝으로 따라가고, 고른 주름 3개의 이면각을 3차원 곡선으로 그립니다.
- 노란 곡선은 현재 해석 경로입니다 (기구 해석 경로, 또는 정적·호장법 해석의 스텝별 이면각). 탄성 해석 경로가 회색 강체 접힘 다발에서 얼마나 벗어나는지 볼 수 있습니다.

## 3. 결과와 그래프

- 해석이 끝나면 항상 **스텝-에너지** (총·바 US·접힘 UF·휨 UB, 소성·접촉이 있으면 추가) 와 **스텝-힘** 그래프가 나옵니다. 모달은 고유값·진동수, 기구는 구동 주름 이면각 그래프입니다.
- 문장으로 더하는 그래프: 점의 스텝-변위, 변위-힘, 변위-에너지, 에너지 종류별, 하중 계수, 주름 이면각 (`2-7 주름 각도 그래프`), 해 공간 (`2-7, 7-12, 6-7 주름 해공간 3차원 그래프`).
- 축 범위: 자동이면 1·2·5 눈금으로 맞추고, 몇 점만 크게 튀는 값(아래·위 3% 분위 폭의 3배 밖, 전체의 3% 이하)은 범위에서 빼고 "범위 밖 n점" 으로 표시합니다. 문장으로 지정: `X[0~100mm] Y [-100~100N]` (마지막에 추가한 그래프), `pl1 y 범위 -200~200`, `힘 그래프 y -400~400`, `에너지 그래프 …`, `모든 그래프 …`, `축 자동` (op `set_axes`).
- 컨투어 기본값은 MERLIN2 원본 (`GMiura_pointload.m`, `VisualFold.m`) 과 같습니다.
- **바 축력 합 (MERLIN2 Vertex, 기본):** 절점마다 연결된 바의 |Sx·A| 합 (N). 색 범위는 전 스텝 최대값 기준
- **바 응력 Sx (MERLIN2 Edge):** 바마다 2차 PK 응력 Sx 를 색으로, 패널은 회색. 범위는 ±전 스텝 최대 |Sx|
- MERLIN2 에는 없는 추가 컨투어: 저장 에너지 밀도, 접힘·휨·바 에너지 밀도 각각, 변위 크기와 성분. 에너지 밀도의 계산은 3.1 절에 적었습니다.
- 소성을 켰을 때 추가되는 컨투어 (Abaqus PEEQ 와 같은 누적량, 줄이지 않고 쌓이기만 함):
- **바 누적 소성 변형률 PEEQ:** 바마다 Tang 2026 반환 사상의 누적 소성 로그 변형률 α_bar = Σ|Δε_p| 를 색칠
- **접힘 주름 누적 소성 회전 (도):** 접힘 힌지마다 α_hinge = Σ|Δθ_p| 를 힌지 축 선에 색칠
- **휨 힌지 누적 소성 회전 (도):** 패널 휨 힌지와 휨 엣지의 α_hinge. 다른 종류 힌지는 회색
- 범위는 0 ~ 전 스텝 최대값이라 스텝을 넘기면 소성이 쌓이는 과정이 보입니다. 프레임마다 바 응력 Sx, α_bar, α_hinge 를 함께 저장합니다
- 표시 방식: 패널은 회색으로 두고, 소성이 생긴 바·힌지 축에서 양옆 삼각형 안쪽으로 폭 0.35 (삼각형 높이 비) 의 띠를 그립니다. 띠 색은 값, 투명도는 축에서 1 → 바깥 0 으로 옅어집니다. 전 스텝 최대의 1% 미만은 소성이 없는 것으로 보고 회색 선으로 둡니다
- 현재 프레임 상위 5개 주름(또는 바)에 순위·이름·값 라벨을 붙이고, 결과 요약에 마지막 스텝 기준 상위 5개 주름을 적습니다
- 힌지 소성이 있으면 기본 그래프 "누적 소성 회전 상위 주름" (마지막 스텝 상위 5개의 스텝별 α_hinge) 이 붙습니다. 특정 주름은 문장 "2-9 주름 누적 소성 회전 그래프" 로 추가합니다 (양 `peeq`)
- 예제: 3. 크레슬링 반복 압축 (삼각형 메쉬), 11. 미우라 3x3 반복 압축 (4변형 메쉬, N5B8)
- "결과 메쉬선" 체크로 모델의 바 전체 (N5B8 대각선 포함) 를 켜고 끕니다.

### 3.1 에너지 밀도 컨투어 (이 구현에서 추가)
절점 i 의 에너지 밀도 e_i = E_i / A_i (N·mm/mm²) 입니다.

**분자 E_i (절점 에너지, C++ `record`)**
- 바 e 의 에너지 A_e L_e W_e 를 양 끝 절점에 ½ 씩 나눕니다.
- 힌지 h (접힘·패널 휨) 의 에너지 U_h 를 힌지 축의 양 끝 두 절점에 ½ 씩 나눕니다. 이면각을 정하는 날개 쪽 두 절점에는 나누지 않습니다.
- 저장 에너지 밀도는 바+접힘+휨의 합이고, 접힘·휨·바 밀도는 각각 따로 셉니다.
- 이렇게 나누면 Σ_i E_i = US + UF + UB 로 전체 에너지와 정확히 같습니다.

**분모 A_i (절점 몫 면적, `backend.js` `nodeAreas`)**
- 해석 모델의 삼각형 (N5B8 이면 사각형 패널 하나가 중심 절점을 낀 삼각형 4개) 마다 처음 형상의 면적을 세 꼭짓점에 ⅓ 씩 더합니다: A_i = Σ_{삼각형 t ∋ i} S_t / 3.
- 처음 면적을 쓰므로 변형 중에도 분모는 그대로입니다.

**색 범위**: 0 ~ 전 스텝을 통틀은 최대값. 스텝이 바뀌어도 같은 색이 같은 값을 뜻합니다.

**읽을 때 주의할 점**
- 접힘 에너지는 주름선 양 끝 절점에만 모입니다. 주름선 중간의 면 색은 양 끝 값을 보간한 것입니다.
- N5B8 중심 절점은 패널 휨 힌지 (꼭짓점–중심 대각선) 에너지의 ½ 을 받으므로, 패널 휨이 크면 패널 가운데가 진하게 나옵니다.
- 테두리·모서리 절점은 몫 면적이 작아, 같은 에너지라도 값이 크게 보일 수 있습니다.

## 4. 문장 예시

- 경계·하중: `바닥 고정`, `8번 절점 고정`, `59번 절점을 y 방향으로 -30 mm`, `윗면에 압력 0.001 MPa 아래로`, `자중`, `x = 0 대칭`
- 해석: `호장법으로`, `강성 행렬 모드 6개`, `모드 6개` (질량 포함), `자유도 해석`, `2-7 주름을 120도까지 구동`, `해석 실행`
- 결과: `59번 점 변위-힘 그래프`, `접힘 에너지 그래프`, `2-7 주름 각도 그래프`, `선택한 주름 3개 해공간 3차원 그래프`, `자유도 몇 개?`, `최대 반력 얼마?`
