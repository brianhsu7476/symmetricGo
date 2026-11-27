/*
 * 對稱棋 自我對弈訓練程式
 *
 * 策略：價值網路 V(局面) = 輪到下的一方獲勝機率（MLP：450 個棋子輸入 + 26 個
 * 連通塊特徵 → h1 個隱藏單元 →（可選）h2 個隱藏單元 → sigmoid）。下棋時列舉所有合法著法，以
 * 1 - V(下完後的局面) 評分，並檢查「下完後對手無合法著法」的一步殺。
 * 訓練：多執行緒自我對弈 + TD(λ)，用棋盤 8 種對稱做資料增強。
 *
 * 用法：
 *   ./symgo train   [-m model.bin] [-r 回合數] [-g 每回合局數] [-t 執行緒數] [--fresh]
 *                   [--target search|td]（學習目標：搜尋值（預設）或網路的 TD 估計）[--lambda λ]
 *                   [--h1 N --h2 M]（網路大小，新模型用；h2 = 0 為單層，預設 64/0）
 *                   [--init-from old.bin --h1 N --h2 M]（由舊的單層模型擴充成較大的網路，保留原本的判斷）
 *   ./symgo eval    [-m model.bin] [-n 局數] [--vs random|heur|<另一個model.bin>] [--k2 K] [--vs-k2 K]
 *   （train/eval/analyze 皆可用 --k2 K 設定第二層搜尋寬度，0 = 只看一層，預設 8）
 *   ./symgo analyze [-m model.bin] 棋譜.txt      # 棋譜格式同網頁紀錄
 *   ./symgo export  [-m model.bin] [-o model.json|../model.js]   # .js 供網頁對戰使用
 *   ./symgo bench
 */
#include <math.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define N 15
#define NN (N * N)
#define MAXCOMP 9
#define MAXMOVES 20000
#define MAXPLY (NN + 2)
#define NE 26
#define NIN (2 * NN)

/* ------------------------------------------------------------------ */
/* 基本表格                                                            */
/* ------------------------------------------------------------------ */
static int R_[NN], C_[NN];
static int NBR[NN][8], NNBR[NN];
static int SYMMAP[8][NN];
static const int DR[8] = {0, 1, 0, -1, 1, 1, -1, -1};
static const int DC[8] = {1, 0, -1, 0, 1, -1, 1, -1};

static void init_tables(void) {
    for (int i = 0; i < NN; i++) {
        R_[i] = i / N;
        C_[i] = i % N;
    }
    for (int i = 0; i < NN; i++) {
        NNBR[i] = 0;
        for (int d = 0; d < 8; d++) {
            int r = R_[i] + DR[d], c = C_[i] + DC[d];
            if (r >= 0 && r < N && c >= 0 && c < N) NBR[i][NNBR[i]++] = r * N + c;
        }
    }
    for (int s = 0; s < 8; s++)
        for (int i = 0; i < NN; i++) {
            int r = R_[i], c = C_[i];
            if (s & 4) { int t = r; r = c; c = t; }
            if (s & 1) c = N - 1 - c;
            if (s & 2) r = N - 1 - r;
            SYMMAP[s][i] = r * N + c;
        }
}

typedef struct { uint64_t s; } Rng;
static inline uint64_t rnext(Rng *r) {
    r->s ^= r->s << 13; r->s ^= r->s >> 7; r->s ^= r->s << 17;
    return r->s;
}
static inline double runif(Rng *r) { return (rnext(r) >> 11) * (1.0 / 9007199254740992.0); }

static void cell_name(int i, char *out) { sprintf(out, "%c%d", 'A' + C_[i], R_[i] + 1); }

/* ------------------------------------------------------------------ */
/* 連通塊與對稱                                                         */
/* ------------------------------------------------------------------ */
static __thread int tl_mark[NN];
static __thread int tl_stamp;
static inline void stamp_reserve(void) {
    if (tl_stamp > 2000000000) { memset(tl_mark, 0, sizeof tl_mark); tl_stamp = 0; }
}
static inline int new_stamp(void) { return ++tl_stamp; }

/* cells 中每格 tl_mark == st；判斷集合是否線對稱 */
static int set_symmetric(const int16_t *cells, int n, int st) {
    if (n <= 1) return 1;
    int minr = 99, maxr = -99, minc = 99, maxc = -99, mind = 99, maxd = -99, mins = 99, maxs = -99;
    for (int i = 0; i < n; i++) {
        int r = R_[cells[i]], c = C_[cells[i]];
        if (r < minr) minr = r; if (r > maxr) maxr = r;
        if (c < minc) minc = c; if (c > maxc) maxc = c;
        if (r - c < mind) mind = r - c; if (r - c > maxd) maxd = r - c;
        if (r + c < mins) mins = r + c; if (r + c > maxs) maxs = r + c;
    }
#define HAS(r, c) ((unsigned)(r) < N && (unsigned)(c) < N && tl_mark[(r) * N + (c)] == st)
    int i;
    for (i = 0; i < n; i++) { int r = R_[cells[i]], c = C_[cells[i]]; if (!HAS(r, minc + maxc - c)) break; }
    if (i == n) return 1;
    for (i = 0; i < n; i++) { int r = R_[cells[i]], c = C_[cells[i]]; if (!HAS(minr + maxr - r, c)) break; }
    if (i == n) return 1;
    if (((mind + maxd) & 1) == 0) {
        int k = (mind + maxd) / 2;
        for (i = 0; i < n; i++) { int r = R_[cells[i]], c = C_[cells[i]]; if (!HAS(c + k, r - k)) break; }
        if (i == n) return 1;
    }
    if (((mins + maxs) & 1) == 0) {
        int s = (mins + maxs) / 2;
        for (i = 0; i < n; i++) { int r = R_[cells[i]], c = C_[cells[i]]; if (!HAS(s - c, s - r)) break; }
        if (i == n) return 1;
    }
#undef HAS
    return 0;
}

typedef struct {
    int16_t id[NN];
    int16_t start[NN], len[NN];
    uint8_t sym[NN];
    int16_t list[NN];
    int n, nasym;
} CompInfo;

static void comp_info(const int8_t *b, int p, CompInfo *ci) {
    stamp_reserve();
    for (int i = 0; i < NN; i++) ci->id[i] = -1;
    int n = 0, pos = 0, na = 0;
    for (int i = 0; i < NN; i++) {
        if (b[i] != p || ci->id[i] >= 0) continue;
        int st = new_stamp(), s = pos, h = s;
        ci->list[pos++] = i; ci->id[i] = n; tl_mark[i] = st;
        while (h < pos) {
            int k = ci->list[h++];
            for (int a = 0; a < NNBR[k]; a++) {
                int j = NBR[k][a];
                if (b[j] == p && ci->id[j] < 0) { ci->id[j] = n; tl_mark[j] = st; ci->list[pos++] = j; }
            }
        }
        ci->start[n] = s; ci->len[n] = pos - s;
        ci->sym[n] = set_symmetric(ci->list + s, pos - s, st);
        if (!ci->sym[n]) na++;
        n++;
    }
    ci->n = n; ci->nasym = na;
}

/* 以 ci（舊盤面）為基礎，增量計算 player p 在新盤面 bnew 的連通塊數與不對稱塊數。
 * 變化：在 a1、a2 新增棋子（-1 表示無），從 rm 移除棋子（-1 表示無）。
 * 回傳是否合法（塊數 <= 9 且全部對稱）。early=1 時一確定不合法就提早回傳。 */
static int after_stats(const int8_t *bnew, int p, const CompInfo *ci, int a1, int a2, int rm,
                       int early, int *pn, int *pna) {
    stamp_reserve();
    int aff[24], naff = 0;
#define ADDAFF(idv) do { int _x = (idv); if (_x >= 0) { int _k; \
        for (_k = 0; _k < naff; _k++) if (aff[_k] == _x) break; \
        if (_k == naff) aff[naff++] = _x; } } while (0)
    if (rm >= 0) ADDAFF(ci->id[rm]);
    if (a1 >= 0) for (int a = 0; a < NNBR[a1]; a++) ADDAFF(ci->id[NBR[a1][a]]);
    if (a2 >= 0) for (int a = 0; a < NNBR[a2]; a++) ADDAFF(ci->id[NBR[a2][a]]);
#undef ADDAFF
    int un = ci->n - naff, ua = ci->nasym;
    for (int k = 0; k < naff; k++) if (!ci->sym[aff[k]]) ua--;
    if (early && (ua > 0 || un > MAXCOMP)) { *pn = un; *pna = ua; return 0; }

    int st0 = tl_stamp + 1, cnt = 0, asy = 0;
    int16_t buf[NN];
    int16_t seeds[NN + 2];
    int ns = 0;
    if (a1 >= 0) seeds[ns++] = a1;
    if (a2 >= 0) seeds[ns++] = a2;
    for (int k = 0; k < naff; k++)
        for (int x = 0; x < ci->len[aff[k]]; x++) seeds[ns++] = ci->list[ci->start[aff[k]] + x];
    for (int si = 0; si < ns; si++) {
        int s = seeds[si];
        if (bnew[s] != p || tl_mark[s] >= st0) continue;
        int st = new_stamp(), len = 1, h = 0;
        buf[0] = s; tl_mark[s] = st;
        while (h < len) {
            int k = buf[h++];
            for (int a = 0; a < NNBR[k]; a++) {
                int j = NBR[k][a];
                if (bnew[j] == p && tl_mark[j] < st0) { tl_mark[j] = st; buf[len++] = j; }
            }
        }
        cnt++;
        if (!set_symmetric(buf, len, st)) asy++;
        if (early && (asy > 0 || un + cnt > MAXCOMP)) { *pn = un + cnt; *pna = ua + asy; return 0; }
    }
    *pn = un + cnt; *pna = ua + asy;
    return *pn <= MAXCOMP && *pna == 0;
}

/* ------------------------------------------------------------------ */
/* 著法                                                                */
/* ------------------------------------------------------------------ */
typedef struct {
    int16_t q, f, t;  /* 下在 q；把 f 的棋子拉到 t（f = -1 表示不拉）*/
    int8_t own;       /* 拉的是否為己方棋子 */
    uint8_t yn;       /* 下完後行動方的連通塊數 */
} Move;

static inline int sgn(int x) { return (x > 0) - (x < 0); }

/* 拉近一步：移到 from 與 q 之間離 from 最近的空格；沒有則不動 */
static int pull_one(const int8_t *b, int from, int q) {
    int dr = sgn(R_[q] - R_[from]), dc = sgn(C_[q] - C_[from]);
    int r = R_[from] + dr, c = C_[from] + dc;
    while (r * N + c != q) {
        if (!b[r * N + c]) return r * N + c;
        r += dr; c += dc;
    }
    return from;
}

static int gen_moves(const int8_t *b, int p, const CompInfo *ci, Move *out, int stop_first) {
    int8_t bb[NN];
    memcpy(bb, b, NN);
    int opp = 3 - p, cnt = 0, n, na;
    for (int q = 0; q < NN; q++) {
        if (b[q]) continue;
        bb[q] = p;
        int pok = after_stats(bb, p, ci, q, -1, -1, 1, &n, &na);
        int pn = n;
        if (pok) {
            out[cnt++] = (Move){q, -1, -1, 0, (uint8_t)pn};
            if (stop_first) return cnt;
        }
        for (int d = 0; d < 8; d++) {
            int r = R_[q] + DR[d], c = C_[q] + DC[d];
            while (r >= 0 && r < N && c >= 0 && c < N) {
                int f = r * N + c;
                if (bb[f] == opp) {
                    if (pok) {
                        int t = pull_one(bb, f, q);
                        if (t != f) out[cnt++] = (Move){q, f, t, 0, (uint8_t)pn};
                    }
                } else if (bb[f] == p) {
                    int t1 = pull_one(bb, f, q);
                    if (t1 != f) {
                        int t2 = pull_one(bb, t1, q);
                        bb[f] = 0;
                        bb[t1] = p;
                        if (after_stats(bb, p, ci, q, t1, f, 1, &n, &na)) {
                            out[cnt++] = (Move){q, f, t1, 1, (uint8_t)n};
                            if (stop_first) return cnt;
                        }
                        bb[t1] = 0;
                        if (t2 != t1) {
                            bb[t2] = p;
                            if (after_stats(bb, p, ci, q, t2, f, 1, &n, &na)) {
                                out[cnt++] = (Move){q, f, t2, 1, (uint8_t)n};
                                if (stop_first) return cnt;
                            }
                            bb[t2] = 0;
                        }
                        bb[f] = p;
                    }
                }
                r += DR[d]; c += DC[d];
            }
        }
        bb[q] = 0;
    }
    return cnt;
}

static void apply_move(int8_t *b, int p, Move m) {
    b[m.q] = p;
    if (m.f >= 0) { int v = b[m.f]; b[m.f] = 0; b[m.t] = v; }
}

/* p 是否有任何合法著法。*expensive 在需要完整搜尋時 +1 */
static int has_legal(const int8_t *b, int p, int *expensive) {
    CompInfo ci;
    comp_info(b, p, &ci);
    if (ci.nasym == 0 && ci.n < MAXCOMP) {
        for (int q = 0; q < NN; q++) {
            if (b[q]) continue;
            int ok = 1;
            for (int a = 0; a < NNBR[q]; a++) if (b[NBR[q][a]] == p) { ok = 0; break; }
            if (ok) return 1;
        }
    }
    if (expensive) (*expensive)++;
    Move tmp[1];
    return gen_moves(b, p, &ci, tmp, 1) > 0;
}

/* 與 p 的棋子不相鄰的空格數 */
static int isolated_empty(const int8_t *b, int p) {
    int cnt = 0;
    for (int q = 0; q < NN; q++) {
        if (b[q]) continue;
        int ok = 1;
        for (int a = 0; a < NNBR[q]; a++) if (b[NBR[q][a]] == p) { ok = 0; break; }
        cnt += ok;
    }
    return cnt;
}

/* ------------------------------------------------------------------ */
/* 價值網路                                                            */
/* ------------------------------------------------------------------ */
/* 價值網路：輸入 → h1（ReLU）→ [h2（ReLU）] → sigmoid。h2 = 0 時只有一層隱藏層。
 * 第一層對棋子輸入是稀疏的，下一手只改變 2~3 顆棋子，所以第一層可增量計算。 */
#define HMAX 512
typedef struct {
    int h1, h2;
    float *W1;  /* NIN × h1 */
    float *b1;  /* h1 */
    float *WE;  /* NE × h1 */
    float *W2;  /* h1 × h2 */
    float *b2;  /* h2 */
    float *W3;  /* h2（h2 = 0 時為 h1） */
    float b3;
    float *mem;
    size_t nfloat;
} Net;

static inline float sigm(float x) { return 1.f / (1.f + expf(-x)); }

static void extras_idx(int xn, int xa, int yn, int e[3]) {
    e[0] = xn > 10 ? 10 : xn;
    e[1] = 11 + (xa > 3 ? 3 : xa);
    e[2] = 15 + (yn > 10 ? 10 : yn);
}

/* 局面特徵（X 為輪到下的一方） */
static void pos_extras(const int8_t *b, int X, int e[3]) {
    CompInfo cx, cy;
    comp_info(b, X, &cx);
    comp_info(b, 3 - X, &cy);
    extras_idx(cx.n, cx.nasym, cy.n, e);
}

static Net *net_alloc(int h1, int h2) {
    if (h1 < 1 || h1 > HMAX || h2 < 0 || h2 > HMAX) { fprintf(stderr, "網路大小需在 1..%d\n", HMAX); exit(1); }
    Net *n = calloc(1, sizeof *n);
    n->h1 = h1; n->h2 = h2;
    size_t last = h2 ? h2 : h1;
    n->nfloat = (size_t)NIN * h1 + h1 + (size_t)NE * h1 + (size_t)h1 * h2 + h2 + last;
    n->mem = calloc(n->nfloat, sizeof(float));
    float *q = n->mem;
    n->W1 = q; q += (size_t)NIN * h1;
    n->b1 = q; q += h1;
    n->WE = q; q += (size_t)NE * h1;
    n->W2 = q; q += (size_t)h1 * h2;
    n->b2 = q; q += h2;
    n->W3 = q;
    return n;
}
static void net_free(Net *n) { if (n) { free(n->mem); free(n); } }
static Net *net_clone(const Net *src) {
    Net *n = net_alloc(src->h1, src->h2);
    memcpy(n->mem, src->mem, src->nfloat * sizeof(float));
    n->b3 = src->b3;
    return n;
}
static void net_copy(Net *dst, const Net *src) {
    memcpy(dst->mem, src->mem, src->nfloat * sizeof(float));
    dst->b3 = src->b3;
}
static float urand(Rng *rng, double a) { return (float)((runif(rng) * 2 - 1) * a); }

static Net *net_new(int h1, int h2, Rng *rng) {
    Net *n = net_alloc(h1, h2);
    for (size_t i = 0; i < (size_t)NIN * h1; i++) n->W1[i] = urand(rng, 0.05);
    for (size_t i = 0; i < (size_t)NE * h1; i++) n->WE[i] = urand(rng, 0.1);
    for (int h = 0; h < h1; h++) n->b1[h] = 0.05f;
    if (h2) {
        double a = sqrt(6.0 / h1) * 0.5;
        for (size_t i = 0; i < (size_t)h1 * h2; i++) n->W2[i] = urand(rng, a);
        for (int j = 0; j < h2; j++) { n->b2[j] = 0.05f; n->W3[j] = urand(rng, 0.2); }
    } else {
        for (int h = 0; h < h1; h++) n->W3[h] = urand(rng, 0.2);
    }
    return n;
}

/* 由單層的舊網路擴充成 (h1, h2)，函數值與舊網路完全相同（Net2Net 式加寬＋加深）：
 * 舊的隱藏單元原樣保留；第二層前 old_h1 個單元以單位矩陣接到舊單元（ReLU 後值不變）；
 * 新增單元連到輸出的權重為 0，不影響輸出，但會隨訓練長出作用。 */
static Net *net_expand(const Net *old, int h1, int h2, Rng *rng) {
    int oh = old->h1;
    if (old->h2 || h1 < oh || h2 < oh) {
        fprintf(stderr, "只能從單層網路擴充，且 h1、h2 都要 >= 舊的 h1（%d）\n", oh);
        exit(1);
    }
    Net *n = net_new(h1, h2, rng);
    for (int i = 0; i < NIN; i++) memcpy(n->W1 + (size_t)i * h1, old->W1 + (size_t)i * oh, oh * sizeof(float));
    for (int i = 0; i < NE; i++) memcpy(n->WE + (size_t)i * h1, old->WE + (size_t)i * oh, oh * sizeof(float));
    memcpy(n->b1, old->b1, oh * sizeof(float));
    for (int h = 0; h < h1; h++)
        for (int j = 0; j < oh; j++) n->W2[(size_t)h * h2 + j] = (h == j) ? 1.f : 0.f;
    for (int j = 0; j < h2; j++) {
        n->b2[j] = j < oh ? 0.f : 0.05f;
        n->W3[j] = j < oh ? old->W3[j] : 0.f;
    }
    n->b3 = old->b3;
    return n;
}

/* 由第一層的 z1 算出 V */
static float net_head(const Net *n, const float *z1) {
    float o = n->b3;
    if (!n->h2) {
        for (int h = 0; h < n->h1; h++) if (z1[h] > 0) o += n->W3[h] * z1[h];
        return sigm(o);
    }
    int h2 = n->h2;
    float z2[HMAX];
    memcpy(z2, n->b2, h2 * sizeof(float));
    for (int h = 0; h < n->h1; h++) {
        float a = z1[h];
        if (a <= 0) continue;
        const float *w = n->W2 + (size_t)h * h2;
        for (int j = 0; j < h2; j++) z2[j] += a * w[j];
    }
    for (int j = 0; j < h2; j++) if (z2[j] > 0) o += n->W3[j] * z2[j];
    return sigm(o);
}

/* 回傳 V（X 獲勝機率）。z 若非 NULL 則存第一層輸入；act/nact 存啟動的輸入索引 */
static float net_forward(const Net *n, const int8_t *b, int X, const int e[3], int sym,
                         float *z, int *act, int *nact) {
    int h1 = n->h1;
    float acc[HMAX];
    memcpy(acc, n->b1, h1 * sizeof(float));
    int na = 0;
    for (int i = 0; i < NN; i++) {
        if (!b[i]) continue;
        int idx = (b[i] == X ? 0 : NN) + SYMMAP[sym][i];
        if (act) act[na++] = idx;
        const float *w = n->W1 + (size_t)idx * h1;
        for (int h = 0; h < h1; h++) acc[h] += w[h];
    }
    for (int k = 0; k < 3; k++) {
        const float *w = n->WE + (size_t)e[k] * h1;
        for (int h = 0; h < h1; h++) acc[h] += w[h];
    }
    if (z) memcpy(z, acc, h1 * sizeof(float));
    if (nact) *nact = na;
    return net_head(n, acc);
}

static float net_train(Net *n, const int8_t *b, int X, const int e[3], float target, float lr, int sym) {
    int h1 = n->h1, h2 = n->h2;
    float z1[HMAX], gz1[HMAX];
    int act[NN], na;
    float v = net_forward(n, b, X, e, sym, z1, act, &na);
    float g = v - target; /* 交叉熵對 logit 的梯度 */
    if (!h2) {
        for (int h = 0; h < h1; h++) {
            gz1[h] = z1[h] > 0 ? g * n->W3[h] : 0;
            if (z1[h] > 0) n->W3[h] -= lr * g * z1[h];
        }
    } else {
        float z2[HMAX], gz2[HMAX];
        memcpy(z2, n->b2, h2 * sizeof(float));
        for (int h = 0; h < h1; h++) {
            float a = z1[h];
            if (a <= 0) continue;
            const float *w = n->W2 + (size_t)h * h2;
            for (int j = 0; j < h2; j++) z2[j] += a * w[j];
        }
        for (int j = 0; j < h2; j++) {
            gz2[j] = z2[j] > 0 ? g * n->W3[j] : 0;
            if (z2[j] > 0) n->W3[j] -= lr * g * z2[j];
            n->b2[j] -= lr * gz2[j];
        }
        for (int h = 0; h < h1; h++) {
            float *w = n->W2 + (size_t)h * h2;
            if (z1[h] <= 0) { gz1[h] = 0; continue; }
            float sacc = 0, a = z1[h];
            for (int j = 0; j < h2; j++) { sacc += w[j] * gz2[j]; w[j] -= lr * a * gz2[j]; }
            gz1[h] = sacc;
        }
    }
    n->b3 -= lr * g;
    for (int h = 0; h < h1; h++) n->b1[h] -= lr * gz1[h];
    for (int k = 0; k < na; k++) {
        float *w = n->W1 + (size_t)act[k] * h1;
        for (int h = 0; h < h1; h++) w[h] -= lr * gz1[h];
    }
    for (int k = 0; k < 3; k++) {
        float *w = n->WE + (size_t)e[k] * h1;
        for (int h = 0; h < h1; h++) w[h] -= lr * gz1[h];
    }
    return (v - target) * (v - target);
}

/* 檔案格式：SYMGO02 + int h1, h2 + 參數 + b3。也能讀舊的 SYMGO01（h1 = 64 的單層網路）。 */
static const char MAGIC1[8] = "SYMGO01", MAGIC2[8] = "SYMGO02";
static int net_save(const Net *n, const char *path) {
    char tmp[1024];
    snprintf(tmp, sizeof tmp, "%s.tmp", path);
    FILE *f = fopen(tmp, "wb");
    if (!f) return 0;
    int32_t hs[2] = {n->h1, n->h2};
    int ok = fwrite(MAGIC2, 8, 1, f) == 1 && fwrite(hs, sizeof hs, 1, f) == 1 &&
             fwrite(n->mem, sizeof(float), n->nfloat, f) == n->nfloat && fwrite(&n->b3, sizeof(float), 1, f) == 1;
    fclose(f);
    return ok && rename(tmp, path) == 0;
}
static Net *net_load(const char *path) {
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    char m[8];
    Net *n = NULL;
    if (fread(m, 8, 1, f) == 1) {
        int32_t hs[2] = {64, 0};
        int ok = 1;
        if (!memcmp(m, MAGIC2, 8)) ok = fread(hs, sizeof hs, 1, f) == 1;
        else if (memcmp(m, MAGIC1, 8)) ok = 0;
        if (ok) {
            n = net_alloc(hs[0], hs[1]);
            /* 舊格式的順序 W1, b1, WE, W2(64), b2 恰好對應新格式的 W1, b1, WE, W3, b3 */
            if (fread(n->mem, sizeof(float), n->nfloat, f) != n->nfloat || fread(&n->b3, sizeof(float), 1, f) != 1) {
                net_free(n);
                n = NULL;
            }
        }
    }
    fclose(f);
    return n;
}

/* ------------------------------------------------------------------ */
/* 棋手                                                                */
/* ------------------------------------------------------------------ */
enum { AG_RANDOM, AG_HEUR, AG_NET };
typedef struct {
    int type;
    const Net *net;
    double eps;     /* 隨機探索機率 */
    int win_budget; /* 一步殺檢查中允許的完整搜尋次數 */
    int k2;         /* >0：對 1-ply 前 k2 名再搜一層（考慮對手最佳回應） */
} Agent;

typedef struct Work {
    Move mv[MAXMOVES];
    float score[MAXMOVES];
    uint8_t xn[MAXMOVES], xa[MAXMOVES];
    struct Work *child; /* 第二層搜尋用 */
} Work;

static Work *work_new(void) {
    Work *w = malloc(sizeof *w), *c = malloc(sizeof *c);
    c->child = NULL;
    w->child = c;
    return w;
}
static void work_free(Work *w) { free(w->child); free(w); }

/* 為所有著法評分（行動方視角，越高越好）。回傳著法數 */
static int score_moves(const int8_t *b, int p, const Agent *ag, Rng *rng, Work *w) {
    CompInfo ci, cx;
    comp_info(b, p, &ci);
    int nm = gen_moves(b, p, &ci, w->mv, 0);
    if (!nm) return 0;
    int X = 3 - p;
    comp_info(b, X, &cx);
    float base[HMAX];
    int h1 = ag->type == AG_NET ? ag->net->h1 : 0;
    if (ag->type == AG_NET) {
        memcpy(base, ag->net->b1, h1 * sizeof(float));
        for (int i = 0; i < NN; i++) {
            if (!b[i]) continue;
            const float *wv = ag->net->W1 + (size_t)((b[i] == X ? 0 : NN) + i) * h1;
            for (int h = 0; h < h1; h++) base[h] += wv[h];
        }
    }
    int8_t bb[NN];
    memcpy(bb, b, NN);
    for (int i = 0; i < nm; i++) {
        Move m = w->mv[i];
        int xn = cx.n, xa = cx.nasym;
        if (m.f >= 0 && !m.own) {
            bb[m.q] = p; bb[m.f] = 0; bb[m.t] = X;
            after_stats(bb, X, &cx, m.t, -1, m.f, 0, &xn, &xa);
            bb[m.q] = 0; bb[m.f] = X; bb[m.t] = 0;
        }
        w->xn[i] = xn; w->xa[i] = xa;
        float s;
        if (ag->type == AG_NET) {
            const Net *net = ag->net;
            float acc[HMAX];
            int e[3];
            extras_idx(xn, xa, m.yn, e);
            const float *wq = net->W1 + (size_t)(NN + m.q) * h1;
            const float *e0 = net->WE + (size_t)e[0] * h1, *e1 = net->WE + (size_t)e[1] * h1, *e2 = net->WE + (size_t)e[2] * h1;
            for (int h = 0; h < h1; h++) acc[h] = base[h] + wq[h] + e0[h] + e1[h] + e2[h];
            if (m.f >= 0) {
                int off = m.own ? NN : 0;
                const float *wf = net->W1 + (size_t)(off + m.f) * h1, *wt = net->W1 + (size_t)(off + m.t) * h1;
                for (int h = 0; h < h1; h++) acc[h] += wt[h] - wf[h];
            }
            s = 1.f - net_head(net, acc);
        } else if (ag->type == AG_HEUR) {
            s = 10.f * (xa > 3 ? 3 : xa) + 2.f * xn - m.yn;
        } else {
            s = 0;
        }
        w->score[i] = s + (float)(runif(rng) * 1e-4);
    }
    return nm;
}

/* 下完 m 後對手是否無棋可下（一步殺） */
static int is_winning(const int8_t *b, int p, Move m, int *expensive) {
    int8_t bb[NN];
    memcpy(bb, b, NN);
    apply_move(bb, p, m);
    return !has_legal(bb, 3 - p, expensive);
}

/* 在已評分的著法中找一步殺，回傳索引或 -1。
 * 對手若仍全對稱、塊數 < 9、且有足夠孤立空格，必定還有棋可下，可略過。 */
static int find_win(const int8_t *b, int p, const Work *w, int nm, int budget) {
    int safe_iso = isolated_empty(b, 3 - p) >= 12;
    int expensive = 0;
    for (int i = 0; i < nm && expensive < budget; i++) {
        if (w->xa[i] == 0 && w->xn[i] < MAXCOMP && safe_iso) continue;
        if (is_winning(b, p, w->mv[i], &expensive)) return i;
    }
    return -1;
}

/* 第二層：對 1-ply 分數前 k2 名的著法，以 1 - (對手最佳回應分數) 重新評分；
 * 對手有一步殺時該著法分數為 0。回傳最佳著法索引，*pv 為其搜尋值。 */
static int search2(const int8_t *b, int p, const Agent *ag, Rng *rng, Work *w, int nm, int best, float *pv) {
    int K = ag->k2 < nm ? ag->k2 : nm;
    int top[64];
    if (K > 64) K = 64;
    int nt = 0;
    for (int i = 0; i < nm; i++) {
        int k;
        if (nt < K) k = nt++;
        else if (w->score[i] > w->score[top[K - 1]]) k = K - 1;
        else continue;
        top[k] = i;
        while (k > 0 && w->score[top[k]] > w->score[top[k - 1]]) { int t = top[k]; top[k] = top[k - 1]; top[k - 1] = t; k--; }
    }
    Agent opp = *ag;
    opp.eps = 0; opp.k2 = 0;
    Work *c = w->child;
    float bestv = -1;
    int bi = best;
    int8_t bb[NN];
    for (int k = 0; k < nt; k++) {
        int i = top[k];
        memcpy(bb, b, NN);
        apply_move(bb, p, w->mv[i]);
        int nx = score_moves(bb, 3 - p, &opp, rng, c);
        float v;
        if (!nx) v = 1.f;
        else if (find_win(bb, 3 - p, c, nx, ag->win_budget) >= 0) v = 0.f;
        else {
            float ob = c->score[0];
            for (int j = 1; j < nx; j++) if (c->score[j] > ob) ob = c->score[j];
            v = 1.f - ob;
        }
        v += (float)(runif(rng) * 1e-4);
        if (v > bestv) { bestv = v; bi = i; }
    }
    *pv = bestv;
    return bi;
}

/* 選一手；回傳合法著法數（0 = 無棋可下）。
 * sv 非 NULL 時回傳搜尋得到的局面值（行動方勝率；-1 表示沒有搜尋），即使這手是隨機探索也會先搜尋；
 * explored 回傳這手是否為隨機著法。 */
static int choose_move(const int8_t *b, int p, const Agent *ag, Rng *rng, Work *w, Move *out,
                       float *sv, int *explored) {
    if (sv) *sv = -1.f;
    if (explored) *explored = 0;
    int explore = ag->type == AG_RANDOM || (ag->eps > 0 && runif(rng) < ag->eps);
    if (explore && (!sv || ag->type != AG_NET)) {
        CompInfo ci;
        comp_info(b, p, &ci);
        int nm = gen_moves(b, p, &ci, w->mv, 0);
        if (nm) *out = w->mv[rnext(rng) % nm];
        if (explored) *explored = 1;
        return nm;
    }
    int nm = score_moves(b, p, ag, rng, w);
    if (!nm) return 0;
    int best = 0;
    for (int i = 1; i < nm; i++) if (w->score[i] > w->score[best]) best = i;
    float v = w->score[best];
    int wi = find_win(b, p, w, nm, ag->win_budget);
    if (wi >= 0) { best = wi; v = 1.f; }
    else if (ag->type == AG_NET && ag->k2 > 0 && w->child) best = search2(b, p, ag, rng, w, nm, best, &v);
    if (sv) *sv = v < 0 ? 0.f : v > 1 ? 1.f : v;
    if (explore) {
        best = rnext(rng) % nm;
        if (explored) *explored = 1;
    }
    *out = w->mv[best];
    return nm;
}

/* ------------------------------------------------------------------ */
/* 對局                                                                */
/* ------------------------------------------------------------------ */
typedef struct {
    int8_t b[NN];
    int8_t x;
    int8_t e[3];
    int8_t explored; /* 這個局面下的是隨機探索著法 */
    float sv;        /* 搜尋值（行動方勝率），-1 表示沒有 */
} Pos;

/* 回傳勝方（1 黑 2 白）。traj 若非 NULL 則記錄每個局面（最後一個是無棋可下的局面） */
static int play_game(const Agent *black, const Agent *white, Rng *rng, Work *w, int random_open,
                     Pos *traj, int *tlen) {
    int8_t b[NN];
    memset(b, 0, NN);
    int p = 1, t = 0;
    for (;;) {
        if (traj) {
            int e[3];
            memcpy(traj[t].b, b, NN);
            traj[t].x = p;
            pos_extras(b, p, e);
            for (int k = 0; k < 3; k++) traj[t].e[k] = e[k];
        }
        t++;
        Agent tmp = *(p == 1 ? black : white);
        if (t <= random_open) tmp.type = AG_RANDOM;
        Move m;
        float sv;
        int explored;
        int nm = choose_move(b, p, &tmp, rng, w, &m, traj ? &sv : NULL, &explored);
        if (traj) { traj[t - 1].sv = sv; traj[t - 1].explored = explored; }
        if (!nm) break;
        apply_move(b, p, m);
        p = 3 - p;
    }
    if (tlen) *tlen = t;
    return 3 - p;
}

/* ------------------------------------------------------------------ */
/* 多執行緒                                                            */
/* ------------------------------------------------------------------ */
typedef struct {
    Agent a, bAg;    /* 評估時 a 對 bAg，輪流執黑；自我對弈時 a 對 a */
    int games, selfplay, random_open;
    uint64_t seed;
    Pos *traj;       /* games * MAXPLY */
    int *lens, *winners;
    int winsA, totlen, blackwins;
} Job;

static void *job_run(void *arg) {
    Job *J = arg;
    Rng rng = {J->seed * 0x9E3779B97F4A7C15ULL + 1};
    Work *w = work_new();
    for (int g = 0; g < J->games; g++) {
        int len, win;
        if (J->selfplay) {
            win = play_game(&J->a, &J->a, &rng, w, J->random_open, J->traj + (size_t)g * MAXPLY, &len);
            J->lens[g] = len;
            J->winners[g] = win;
        } else {
            int aBlack = (g & 1) == 0;
            win = play_game(aBlack ? &J->a : &J->bAg, aBlack ? &J->bAg : &J->a, &rng, w, J->random_open, NULL, &len);
            if ((win == 1) == aBlack) J->winsA++;
        }
        if (win == 1) J->blackwins++;
        J->totlen += len;
    }
    work_free(w);
    return NULL;
}

static double now_sec(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec + ts.tv_nsec * 1e-9;
}

/* a 對 b 共 games 局（輪流執黑），回傳 a 的勝率 */
static double run_eval(Agent a, Agent b, int games, int threads, uint64_t seed, double *avglen) {
    if (threads > games) threads = games;
    Job *jobs = calloc(threads, sizeof *jobs);
    pthread_t *th = calloc(threads, sizeof *th);
    for (int i = 0; i < threads; i++) {
        jobs[i] = (Job){.a = a, .bAg = b, .games = games / threads + (i < games % threads),
                        .selfplay = 0, .random_open = 2, .seed = seed + i * 7919};
        /* 每個執行緒局數為偶數較公平；奇數時最後一局由 a 執黑 */
        pthread_create(&th[i], NULL, job_run, &jobs[i]);
    }
    int wins = 0, tot = 0, len = 0;
    for (int i = 0; i < threads; i++) {
        pthread_join(th[i], NULL);
        wins += jobs[i].winsA; tot += jobs[i].games; len += jobs[i].totlen;
    }
    free(jobs); free(th);
    if (avglen) *avglen = (double)len / tot;
    return (double)wins / tot;
}

/* ------------------------------------------------------------------ */
/* 指令                                                                */
/* ------------------------------------------------------------------ */
typedef struct {
    const char *model, *vs, *out, *record;
    int h1, h2; const char *init_from; int tsearch, bk2, rounds, games, threads, evalgames, fresh, eval_every, k2;
    double lr, lambda, eps;
} Opts;

static int cmd_train(Opts *o) {
    Rng rng = {(uint64_t)time(NULL) | 1};
    Net *net = NULL;
    if (o->init_from) {
        Net *old = net_load(o->init_from);
        if (!old) { fprintf(stderr, "無法讀取模型 %s\n", o->init_from); return 1; }
        if (old->h1 == o->h1 && old->h2 == o->h2) net = net_clone(old);
        else net = net_expand(old, o->h1, o->h2, &rng);
        printf("由 %s（h1=%d h2=%d）擴充為 h1=%d h2=%d，存到 %s\n", o->init_from, old->h1, old->h2, net->h1, net->h2, o->model);
        net_free(old);
    } else if (!o->fresh && (net = net_load(o->model))) {
        printf("從 %s 繼續訓練（h1=%d h2=%d）\n", o->model, net->h1, net->h2);
    } else {
        net = net_new(o->h1, o->h2, &rng);
        printf("建立新模型 %s（h1=%d h2=%d）\n", o->model, net->h1, net->h2);
    }
    net_save(net, o->model);
    int T = o->threads;
    size_t cap = (size_t)o->games * MAXPLY;
    Pos *traj = malloc(cap * sizeof *traj);
    int *lens = malloc(o->games * sizeof(int)), *winners = malloc(o->games * sizeof(int));
    float *target = malloc(cap * sizeof(float));
    int *order = malloc(cap * sizeof(int));
    Job *jobs = calloc(T, sizeof *jobs);
    pthread_t *th = calloc(T, sizeof *th);
    Agent heur = {AG_HEUR, NULL, 0, 1 << 30}, rnd = {AG_RANDOM, NULL, 0, 0};
    double t0 = now_sec();
    long total_games = 0;
    Net *prev = net_clone(net); /* 上一個評估點的模型 */

    for (int round = 1; round <= o->rounds; round++) {
        double prog = (double)(round - 1) / (o->rounds > 1 ? o->rounds - 1 : 1);
        double eps = o->eps * (1 - prog) + 0.02 * prog;
        float lr = (float)(o->lr / (1 + 3 * prog));
        Agent self = {AG_NET, net, eps, 24, o->k2};
        int g0 = 0;
        for (int i = 0; i < T; i++) {
            int g = o->games / T + (i < o->games % T);
            jobs[i] = (Job){.a = self, .games = g, .selfplay = 1, .random_open = 1,
                            .seed = rnext(&rng), .traj = traj + (size_t)g0 * MAXPLY,
                            .lens = lens + g0, .winners = winners + g0};
            g0 += g;
            pthread_create(&th[i], NULL, job_run, &jobs[i]);
        }
        int blackwins = 0, totlen = 0;
        for (int i = 0; i < T; i++) {
            pthread_join(th[i], NULL);
            blackwins += jobs[i].blackwins; totlen += jobs[i].totlen;
        }
        total_games += o->games;

        /* 目標：G_last = 0（無棋可下必敗）。
         * search（預設）：G_t = (1-λ) S_t + λ (1 - G_{t+1})，S_t 為該局面的搜尋值；
         *   隨機探索的那手之後的結果不代表最佳下法，所以 G_t = S_t（截斷）。
         * td（舊方法）：G_t = 1 - ((1-λ) V(s_{t+1}) + λ G_{t+1})，V 為網路估計。 */
        int np = 0;
        for (int g = 0; g < o->games; g++) {
            Pos *P = traj + (size_t)g * MAXPLY;
            int L = lens[g];
            float G = 0, vnext = 0;
            for (int t = L - 1; t >= 0; t--) {
                float lam = (float)o->lambda;
                if (t == L - 1) G = 0;
                else if (o->tsearch) {
                    float next = 1.f - G, sv = P[t].sv;
                    if (sv < 0) G = next;               /* 開局隨機手，沒有搜尋值 */
                    else if (P[t].explored) G = sv;
                    else G = (1.f - lam) * sv + lam * next;
                } else G = 1.f - ((1.f - lam) * vnext + lam * G);
                int e[3] = {P[t].e[0], P[t].e[1], P[t].e[2]};
                vnext = (t == L - 1 || o->tsearch) ? 0.f : net_forward(net, P[t].b, P[t].x, e, 0, NULL, NULL, NULL);
                target[(size_t)g * MAXPLY + t] = G;
                order[np++] = g * MAXPLY + t;
            }
        }
        for (int i = np - 1; i > 0; i--) {
            int j = rnext(&rng) % (i + 1), tmp = order[i];
            order[i] = order[j]; order[j] = tmp;
        }
        double mse = 0;
        for (int i = 0; i < np; i++) {
            Pos *P = traj + order[i];
            int e[3] = {P->e[0], P->e[1], P->e[2]};
            mse += net_train(net, P->b, P->x, e, target[order[i]], lr, rnext(&rng) & 7);
        }
        net_save(net, o->model);
        printf("回合 %4d | 累計 %6ld 局 | 平均手數 %5.1f | 黑勝 %4.1f%% | mse %.4f | eps %.3f lr %.4f | %.0fs\n",
               round, total_games, (double)totlen / o->games, 100.0 * blackwins / o->games,
               mse / np, eps, lr, now_sec() - t0);
        fflush(stdout);

        if (round % o->eval_every == 0 || round == o->rounds) {
            Agent me = {AG_NET, net, 0, 1 << 30, o->k2};
            double l1, l2;
            double wr = run_eval(me, rnd, o->evalgames, T, rnext(&rng), &l1);
            double wh = run_eval(me, heur, o->evalgames, T, rnext(&rng), &l2);
            Agent pv = {AG_NET, prev, 0, 1 << 30, o->k2};
            double wp = run_eval(me, pv, o->evalgames, T, rnext(&rng), NULL);
            net_copy(prev, net);
            printf("  ── 評估：對隨機 %5.1f%%（平均 %.0f 手），對啟發式 %5.1f%%（平均 %.0f 手），對上個評估點 %5.1f%%\n",
                   100 * wr, l1, 100 * wh, l2, 100 * wp);
            char ck[1024];
            snprintf(ck, sizeof ck, "%s.r%d", o->model, round);
            net_save(net, ck);
            fflush(stdout);
        }
    }
    free(traj); free(lens); free(winners); free(target); free(order); free(jobs); free(th); net_free(net); net_free(prev);
    return 0;
}

static int cmd_eval(Opts *o) {
    Net *a = net_load(o->model), *b = NULL;
    if (!a) { fprintf(stderr, "無法讀取模型 %s\n", o->model); return 1; }
    Agent A = {AG_NET, a, 0, 1 << 30, o->k2}, B;
    if (!strcmp(o->vs, "random")) B = (Agent){AG_RANDOM, NULL, 0, 0};
    else if (!strcmp(o->vs, "heur")) B = (Agent){AG_HEUR, NULL, 0, 1 << 30};
    else {
        if (!(b = net_load(o->vs))) { fprintf(stderr, "無法讀取模型 %s\n", o->vs); return 1; }
        B = (Agent){AG_NET, b, 0, 1 << 30, o->bk2};
    }
    double len, t0 = now_sec();
    double wr = run_eval(A, B, o->evalgames, o->threads, (uint64_t)time(NULL), &len);
    printf("%s 對 %s：%d 局，勝率 %.1f%%，平均 %.1f 手，%.1fs\n", o->model, o->vs, o->evalgames, 100 * wr, len,
           now_sec() - t0);
    net_free(a); net_free(b);
    return 0;
}

static void move_str(Move m, int p, char *out) {
    char a[16], f[16], t[16];
    cell_name(m.q, a);
    if (m.f < 0) sprintf(out, "%s %s", p == 1 ? "黑" : "白", a);
    else {
        cell_name(m.f, f); cell_name(m.t, t);
        sprintf(out, "%s %s，拉 %s→%s", p == 1 ? "黑" : "白", a, f, t);
    }
}

/* 解析一行棋譜，取出依序出現的座標（A-O 加 1-15） */
static int parse_cells(const char *s, int *cells) {
    int n = 0;
    for (const char *c = s; *c && n < 3; c++) {
        if (*c >= 'A' && *c <= 'O' && c[1] >= '0' && c[1] <= '9' && (c == s || !((c[-1] >= 'A' && c[-1] <= 'Z') || (c[-1] >= 'a' && c[-1] <= 'z')))) {
            int col = *c - 'A', row = c[1] - '0';
            const char *d = c + 2;
            if (*d >= '0' && *d <= '9') row = row * 10 + (*d++ - '0');
            if (row >= 1 && row <= N) cells[n++] = (row - 1) * N + col;
            c = d - 1;
        }
    }
    return n;
}

static void show_suggestions(const int8_t *b, int p, const Agent *ag, Rng *rng, Work *w) {
    int nm = score_moves(b, p, ag, rng, w);
    if (!nm) { printf("   %s方無棋可下\n", p == 1 ? "黑" : "白"); return; }
    int top[3] = {-1, -1, -1};
    for (int i = 0; i < nm; i++)
        for (int k = 0; k < 3; k++)
            if (top[k] < 0 || w->score[i] > w->score[top[k]]) {
                for (int j = 2; j > k; j--) top[j] = top[j - 1];
                top[k] = i;
                break;
            }
    char s[96];
    for (int i = 0; i < nm; i++) {
        int exp = 0;
        if (is_winning(b, p, w->mv[i], &exp)) {
            move_str(w->mv[i], p, s);
            printf("   ★ 一步殺：%s\n", s);
            return;
        }
    }
    for (int k = 0; k < 3 && top[k] >= 0; k++) {
        move_str(w->mv[top[k]], p, s);
        printf("   1-ply 建議 %d：%-28s 勝率 %.3f\n", k + 1, s, w->score[top[k]]);
    }
    Move m;
    if (choose_move(b, p, ag, rng, w, &m, NULL, NULL)) {
        move_str(m, p, s);
        printf("   兩層搜尋（k2=%d）選擇：%s\n", ag->k2, s);
    }
}

static int cmd_analyze(Opts *o) {
    Net *net = net_load(o->model);
    if (!net) { fprintf(stderr, "無法讀取模型 %s\n", o->model); return 1; }
    FILE *f = fopen(o->record, "r");
    if (!f) { fprintf(stderr, "無法開啟 %s\n", o->record); return 1; }
    Agent ag = {AG_NET, net, 0, 1 << 30, o->k2};
    Rng rng = {12345};
    Work *w = work_new();
    int8_t b[NN];
    memset(b, 0, NN);
    int p = 1, ply = 0;
    char line[1024];
    while (fgets(line, sizeof line, f)) {
        int cells[3], nc = parse_cells(line, cells);
        if (nc != 1 && nc != 3) continue;
        int nm = score_moves(b, p, &ag, &rng, w);
        int found = -1;
        for (int i = 0; i < nm; i++) {
            Move m = w->mv[i];
            if (m.q != cells[0]) continue;
            if (nc == 1 && m.f < 0) { found = i; break; }
            if (nc == 3 && m.f == cells[1] && m.t == cells[2]) { found = i; break; }
        }
        ply++;
        if (found < 0) {
            printf("%3d. 不合法的著法：%s", ply, line);
            break;
        }
        int rank = 1, best = 0;
        for (int i = 0; i < nm; i++) {
            if (w->score[i] > w->score[found]) rank++;
            if (w->score[i] > w->score[best]) best = i;
        }
        char s1[96], s2[96];
        move_str(w->mv[found], p, s1);
        move_str(w->mv[best], p, s2);
        printf("%3d. %-28s 勝率 %.3f（%d/%d 名） 網路首選：%s（%.3f）\n", ply, s1, w->score[found], rank, nm, s2,
               w->score[best]);
        apply_move(b, p, w->mv[found]);
        p = 3 - p;
    }
    fclose(f);
    printf("\n目前輪到%s方：\n", p == 1 ? "黑" : "白");
    show_suggestions(b, p, &ag, &rng, w);
    work_free(w); net_free(net);
    return 0;
}

static int cmd_export(Opts *o) {
    Net *net = net_load(o->model);
    if (!net) { fprintf(stderr, "無法讀取模型 %s\n", o->model); return 1; }
    FILE *f = fopen(o->out, "w");
    if (!f) { fprintf(stderr, "無法寫入 %s\n", o->out); return 1; }
    size_t ol = strlen(o->out);
    int js = ol > 3 && !strcmp(o->out + ol - 3, ".js"); /* .js：包成 window.SYMGO_MODEL 供 file:// 網頁載入 */
    if (js) fprintf(f, "window.SYMGO_MODEL = ");
    int h1 = net->h1, h2 = net->h2;
    fprintf(f, "{\"N\":%d,\"H1\":%d,\"H2\":%d,\"NE\":%d", N, h1, h2, NE);
    const struct { const char *name; const float *v; size_t n; } arr[] = {
        {"W1", net->W1, (size_t)NIN * h1}, {"b1", net->b1, (size_t)h1}, {"WE", net->WE, (size_t)NE * h1},
        {"W2", net->W2, (size_t)h1 * h2},  {"b2", net->b2, (size_t)h2}, {"W3", net->W3, (size_t)(h2 ? h2 : h1)},
    };
    for (size_t k = 0; k < sizeof arr / sizeof arr[0]; k++) {
        fprintf(f, ",\n\"%s\":[", arr[k].name);
        for (size_t i = 0; i < arr[k].n; i++) fprintf(f, "%s%.5g", i ? "," : "", arr[k].v[i]);
        fprintf(f, "]");
    }
    fprintf(f, ",\n\"b3\":%.5g}%s\n", net->b3, js ? ";" : "");
    fclose(f);
    printf("已輸出 %s（h1=%d h2=%d）\n", o->out, h1, h2);
    net_free(net);
    return 0;
}

static int cmd_bench(Opts *o) {
    Rng rng = {42};
    Net *net = net_new(o->h1, o->h2, &rng);
    printf("網路 h1=%d h2=%d，第二層搜尋 k2=%d\n", o->h1, o->h2, o->k2);
    Work *w = work_new();
    Agent rnd = {AG_RANDOM, NULL, 0, 0}, nt = {AG_NET, net, 0, 1 << 30, o->k2}, nt24 = {AG_NET, net, 0, 24, o->k2};
    const Agent *ags[3] = {&rnd, &nt24, &nt};
    const char *names[3] = {"隨機", "網路(訓練設定)", "網路(完整一步殺)"};
    for (int k = 0; k < 3; k++) {
        double t0 = now_sec();
        int plies = 0, games = k == 0 ? 20 : 4;
        for (int g = 0; g < games; g++) {
            int len;
            play_game(ags[k], ags[k], &rng, w, 1, NULL, &len);
            plies += len;
        }
        double dt = now_sec() - t0;
        printf("%-20s %d 局，平均 %.1f 手，每手 %.2f ms，每局 %.2f s（單執行緒）\n", names[k], games,
               (double)plies / games, 1000 * dt / plies, dt / games);
    }
    work_free(w); net_free(net);
    return 0;
}

int main(int argc, char **argv) {
    init_tables();
    long nproc = sysconf(_SC_NPROCESSORS_ONLN);
    Opts o = {.model = "model.bin", .vs = "heur", .out = "model.json", .record = NULL,
              .rounds = 300, .games = 2 * (int)(nproc > 0 ? nproc : 4), .threads = (int)(nproc > 0 ? nproc : 4),
              .evalgames = 100, .fresh = 0, .eval_every = 10, .lr = 0.01, .lambda = 0.7, .eps = 0.1, .k2 = 8, .bk2 = -1, .tsearch = 1, .h1 = 64, .h2 = 0, .init_from = NULL};
    if (argc < 2) {
        fprintf(stderr, "用法：%s train|eval|analyze|export|bench [選項]（說明見原始碼開頭）\n", argv[0]);
        return 1;
    }
    const char *cmd = argv[1];
    for (int i = 2; i < argc; i++) {
        const char *a = argv[i];
#define NEXT (i + 1 < argc ? argv[++i] : (fprintf(stderr, "%s 缺少參數\n", a), exit(1), ""))
        if (!strcmp(a, "-m")) o.model = NEXT;
        else if (!strcmp(a, "-r")) o.rounds = atoi(NEXT);
        else if (!strcmp(a, "-g")) o.games = atoi(NEXT);
        else if (!strcmp(a, "-t")) o.threads = atoi(NEXT);
        else if (!strcmp(a, "-n")) o.evalgames = atoi(NEXT);
        else if (!strcmp(a, "-o")) o.out = NEXT;
        else if (!strcmp(a, "--vs")) o.vs = NEXT;
        else if (!strcmp(a, "--lr")) o.lr = atof(NEXT);
        else if (!strcmp(a, "--lambda")) o.lambda = atof(NEXT);
        else if (!strcmp(a, "--target")) {
            const char *v = NEXT;
            if (!strcmp(v, "search")) o.tsearch = 1;
            else if (!strcmp(v, "td")) o.tsearch = 0;
            else { fprintf(stderr, "--target 只能是 search 或 td\n"); return 1; }
        }
        else if (!strcmp(a, "--eps")) o.eps = atof(NEXT);
        else if (!strcmp(a, "--eval-every")) o.eval_every = atoi(NEXT);
        else if (!strcmp(a, "--fresh")) o.fresh = 1;
        else if (!strcmp(a, "--k2")) o.k2 = atoi(NEXT);
        else if (!strcmp(a, "--h1")) o.h1 = atoi(NEXT);
        else if (!strcmp(a, "--h2")) o.h2 = atoi(NEXT);
        else if (!strcmp(a, "--init-from")) o.init_from = NEXT;
        else if (!strcmp(a, "--vs-k2")) o.bk2 = atoi(NEXT);
        else if (a[0] != '-') o.record = a;
        else { fprintf(stderr, "未知選項 %s\n", a); return 1; }
#undef NEXT
    }
    if (o.threads < 1) o.threads = 1;
    if (o.games < 1) o.games = 1;
    if (o.eval_every < 1) o.eval_every = 1;
    if (o.bk2 < 0) o.bk2 = o.k2;
    if (!strcmp(cmd, "train")) return cmd_train(&o);
    if (!strcmp(cmd, "eval")) return cmd_eval(&o);
    if (!strcmp(cmd, "export")) return cmd_export(&o);
    if (!strcmp(cmd, "bench")) return cmd_bench(&o);
    if (!strcmp(cmd, "analyze")) {
        if (!o.record) { fprintf(stderr, "請指定棋譜檔\n"); return 1; }
        return cmd_analyze(&o);
    }
    fprintf(stderr, "未知指令 %s\n", cmd);
    return 1;
}
