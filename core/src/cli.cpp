#include <cstdio>
#include <cstring>
#include <fstream>
#include <iostream>
#include <sstream>
#include <string>
extern "C" {
int bh_create(const char*);
const char* bh_last();
const char* bh_model(int);
int bh_step(int, int);
const char* bh_status(int);
const char* bh_result(int);
double* bh_frames_ptr(int);
int bh_frames_len(int);
const char* bh_modal(int);
const char* bh_kinematic(int);
const char* bh_dof(int);
const char* bh_state(int);
const char* bh_cell(int, const char*);
const char* bh_space(int, const char*);
}
int main(int argc, char** argv) {
    if (argc < 3) { std::cerr << "usage: bhcli input.json outprefix [modal|kinematic]\n"; return 2; }
    std::ifstream f(argv[1]);
    std::stringstream ss; ss << f.rdbuf();
    int h = bh_create(ss.str().c_str());
    if (h < 0) { std::cerr << bh_last() << "\n"; return 1; }
    std::string pre = argv[2];
    std::ofstream(pre + "_model.json") << bh_model(h);
    std::string mode = argc > 3 ? argv[3] : "";
    const char* res;
    if (mode == "modal") res = bh_modal(h);
    else if (mode == "kinematic") res = bh_kinematic(h);
    else if (mode == "dof") res = bh_dof(h);
    else if (mode == "cell") res = bh_cell(h, argc > 4 ? argv[4] : "{}");
    else if (mode == "space") res = bh_space(h, argc > 4 ? argv[4] : "{}");
    else { while (!bh_step(h, 10)) {} res = bh_result(h); }
    std::ofstream(pre + "_result.json") << res;
    if (mode.empty()) std::ofstream(pre + "_state.json") << bh_state(h);
    std::ofstream b(pre + "_frames.bin", std::ios::binary);
    b.write((const char*)bh_frames_ptr(h), sizeof(double) * bh_frames_len(h));
    std::cerr << bh_status(h) << "\n";
    return 0;
}
