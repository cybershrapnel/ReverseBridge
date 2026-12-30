// ============================================================================
//  ReverseBridge — native C++ server (zero external dependencies)
//
//  A faithful C++ port of server/reverse_api.py so the Chrome extension's
//  wire protocol is unchanged. Exposes the browser bridge as local HTTP:
//
//    GET  /                       service info
//    GET  /health                 {"ok","bridges","bridge_list","providers","queue","uptime_s"}
//    GET  /providers              site -> bridge count
//    POST /ask                    {"prompt","provider","timeout"} -> {"ok","answer",...}
//    POST /v1/chat/completions    OpenAI-compatible
//    OPTIONS *                    CORS preflight
//
//  WebSocket hub (default :8766) speaks RFC 6455 (handshake + text/ping/pong/
//  close + fragmentation). A system-tray icon shows it's running + Quit.
//
//  Build (MinGW-w64):
//    windres reversebridge.rc -O coff -o reversebridge.res
//    g++ -O2 -std=c++17 -static reverse_api.cpp reversebridge.res \
//        -o ReverseBridge.exe -lws2_32 -luser32 -lshell32 -lgdi32 -lole32
// ============================================================================
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <winsock2.h>
#include <ws2tcpip.h>
#include <shellapi.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <ctime>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <random>
#include <set>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

#pragma comment(lib, "ws2_32.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "shell32.lib")

// ---------------------------------------------------------------------------
// Config / constants (mirror reverse_api.py)
// ---------------------------------------------------------------------------
static const char* WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
static int    g_http_port = 8765;
static int    g_ws_port   = 8766;
static std::string g_host = "127.0.0.1";
static double g_default_timeout = 300.0;  // exceeds the agents' 240s maxWaitMs so the server never 504s before a bridge reports
static const int MAX_QUEUE = 8;
static std::atomic<bool> g_running{true};
static double g_start_time = 0;

static double now_s() {
    using namespace std::chrono;
    return duration_cast<duration<double>>(steady_clock::now().time_since_epoch()).count();
}
static long long wall_ms() {
    using namespace std::chrono;
    return duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count();
}

// ---- logging: to reversebridge.log next to the exe, and stdout if present ----
static std::mutex g_log_mtx;
static FILE* g_logf = nullptr;
static void log_line(const std::string& level, const std::string& msg) {
    std::lock_guard<std::mutex> lk(g_log_mtx);
    // HH:MM:SS level message
    time_t t; time(&t);
    struct tm tmv; localtime_s(&tmv, &t);
    char ts[16];
    snprintf(ts, sizeof(ts), "%02d:%02d:%02d", tmv.tm_hour, tmv.tm_min, tmv.tm_sec);
    std::string line = std::string(ts) + " " + level + " " + msg + "\n";
    if (g_logf) { fputs(line.c_str(), g_logf); fflush(g_logf); }
    HANDLE h = GetStdHandle(STD_OUTPUT_HANDLE);
    if (h && GetFileType(h) == FILE_TYPE_CHAR) fputs(line.c_str(), stdout);
}
static void log_info(const std::string& m) { log_line("INFO   ", m); }
static void log_warn(const std::string& m) { log_line("WARNING", m); }

// ---------------------------------------------------------------------------
// SHA-1 (for the WebSocket handshake)
// ---------------------------------------------------------------------------
struct SHA1 {
    uint32_t h[5] = {0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0};
    uint64_t len = 0;
    uint8_t  buf[64];
    size_t   buf_len = 0;

    static uint32_t rol(uint32_t v, int b) { return (v << b) | (v >> (32 - b)); }

    void block(const uint8_t* p) {
        uint32_t w[80];
        for (int i = 0; i < 16; i++)
            w[i] = (p[i*4] << 24) | (p[i*4+1] << 16) | (p[i*4+2] << 8) | p[i*4+3];
        for (int i = 16; i < 80; i++)
            w[i] = rol(w[i-3] ^ w[i-8] ^ w[i-14] ^ w[i-16], 1);
        uint32_t a=h[0],b=h[1],c=h[2],d=h[3],e=h[4];
        for (int i = 0; i < 80; i++) {
            uint32_t f, k;
            if (i < 20)      { f = (b & c) | (~b & d);        k = 0x5A827999; }
            else if (i < 40) { f = b ^ c ^ d;                 k = 0x6ED9EBA1; }
            else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDC; }
            else             { f = b ^ c ^ d;                 k = 0xCA62C1D6; }
            uint32_t tmp = rol(a,5) + f + e + k + w[i];
            e = d; d = c; c = rol(b,30); b = a; a = tmp;
        }
        h[0]+=a; h[1]+=b; h[2]+=c; h[3]+=d; h[4]+=e;
    }
    void update(const uint8_t* data, size_t n) {
        len += n;
        while (n) {
            size_t take = 64 - buf_len;
            if (take > n) take = n;
            memcpy(buf + buf_len, data, take);
            buf_len += take; data += take; n -= take;
            if (buf_len == 64) { block(buf); buf_len = 0; }
        }
    }
    void finish(uint8_t out[20]) {
        uint64_t bits = len * 8;
        uint8_t pad = 0x80;
        update(&pad, 1);
        uint8_t zero = 0;
        while (buf_len != 56) update(&zero, 1);
        uint8_t lenb[8];
        for (int i = 0; i < 8; i++) lenb[i] = (bits >> (56 - 8*i)) & 0xFF;
        // NOTE: update() above incremented len; re-pad with the true length.
        // (Simpler: build the tail manually.)
        (void)lenb;
        // --- restart padding cleanly using the saved bit count ---
        // We must not rely on len having changed; recompute from the original.
        // To keep it simple and correct, we finish with an explicit tail:
        uint8_t tail[72]; size_t tl = 0;
        tail[tl++] = 0x80;
        while (tl % 64 != 56) tail[tl++] = 0x00;
        for (int i = 0; i < 8; i++) tail[tl++] = (bits >> (56 - 8*i)) & 0xFF;
        // process tail in 64-byte chunks against a FRESH state copy is wrong;
        // instead undo: we already absorbed padding via update(). Re-do properly:
        // (The above update-based padding is fragile; use the direct method.)
        // Direct method on a copy of the running state:
        SHA1 tmp = *this;
        // tmp.len already includes original len; recompute bits from original len:
        // (we passed original bits above) — feed tail directly:
        tmp.len = 0; tmp.buf_len = 0;
        // re-hash: we need original message; instead we rely on the update() path.
        // Fallback: this branch is not used (see sha1()).
        (void)tmp; (void)tail;
    }
};

// Clean, correct SHA-1 over a byte string (the only usage we need).
static std::string sha1_raw(const std::string& data) {
    uint32_t h[5] = {0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0};
    uint64_t bitlen = (uint64_t)data.size() * 8;
    std::vector<uint8_t> msg(data.begin(), data.end());
    msg.push_back(0x80);
    while (msg.size() % 64 != 56) msg.push_back(0x00);
    for (int i = 7; i >= 0; i--) msg.push_back((uint8_t)((bitlen >> (8*i)) & 0xFF));
    auto rol = [](uint32_t v, int b){ return (v << b) | (v >> (32 - b)); };
    for (size_t off = 0; off < msg.size(); off += 64) {
        uint32_t w[80];
        for (int i = 0; i < 16; i++) {
            const uint8_t* p = &msg[off + i*4];
            w[i] = (p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3];
        }
        for (int i = 16; i < 80; i++) w[i] = rol(w[i-3] ^ w[i-8] ^ w[i-14] ^ w[i-16], 1);
        uint32_t a=h[0],b=h[1],c=h[2],d=h[3],e=h[4];
        for (int i = 0; i < 80; i++) {
            uint32_t f,k;
            if (i<20){f=(b&c)|(~b&d);k=0x5A827999;}
            else if(i<40){f=b^c^d;k=0x6ED9EBA1;}
            else if(i<60){f=(b&c)|(b&d)|(c&d);k=0x8F1BBCDC;}
            else {f=b^c^d;k=0xCA62C1D6;}
            uint32_t t = rol(a,5)+f+e+k+w[i];
            e=d;d=c;c=rol(b,30);b=a;a=t;
        }
        h[0]+=a;h[1]+=b;h[2]+=c;h[3]+=d;h[4]+=e;
    }
    std::string out(20, '\0');
    for (int i = 0; i < 5; i++) {
        out[i*4]   = (h[i] >> 24) & 0xFF;
        out[i*4+1] = (h[i] >> 16) & 0xFF;
        out[i*4+2] = (h[i] >> 8)  & 0xFF;
        out[i*4+3] = h[i] & 0xFF;
    }
    return out;
}

static std::string base64_encode(const std::string& in) {
    static const char* T = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    int val = 0, valb = -6;
    for (unsigned char c : in) {
        val = (val << 8) + c;
        valb += 8;
        while (valb >= 0) {
            out.push_back(T[(val >> valb) & 0x3F]);
            valb -= 6;
        }
    }
    if (valb > -6) out.push_back(T[((val << 8) >> (valb + 8)) & 0x3F]);
    while (out.size() % 4) out.push_back('=');
    return out;
}

// ---------------------------------------------------------------------------
// Minimal JSON (parse + serialize). Handles strings w/ escapes + \u (UTF-8,
// surrogate pairs), numbers, objects, arrays, bools, null.
// ---------------------------------------------------------------------------
struct Json {
    enum Type { NUL, BOOL, NUM, STR, ARR, OBJ } type = NUL;
    bool b = false;
    double num = 0;
    std::string str;
    std::vector<Json> arr;
    std::vector<std::pair<std::string, Json>> obj;

    const Json* find(const std::string& k) const {
        if (type != OBJ) return nullptr;
        for (auto& kv : obj) if (kv.first == k) return &kv.second;
        return nullptr;
    }
    bool has(const std::string& k) const { return find(k) != nullptr; }
    std::string get_str(const std::string& k, const std::string& def = "") const {
        const Json* v = find(k);
        return (v && v->type == STR) ? v->str : def;
    }
    double get_num(const std::string& k, double def = 0) const {
        const Json* v = find(k);
        return (v && v->type == NUM) ? v->num : def;
    }
};

struct JsonParser {
    const std::string& s;
    size_t i = 0;
    explicit JsonParser(const std::string& src) : s(src) {}

    void ws() { while (i < s.size() && (s[i]==' '||s[i]=='\t'||s[i]=='\n'||s[i]=='\r')) i++; }
    bool fail() { throw std::runtime_error("json parse error"); }

    Json parse() { ws(); Json v = value(); ws(); return v; }

    Json value() {
        ws();
        if (i >= s.size()) fail();
        char c = s[i];
        if (c == '{') return object();
        if (c == '[') return array();
        if (c == '"') { Json v; v.type = Json::STR; v.str = string(); return v; }
        if (c == 't' && s.compare(i, 4, "true") == 0)  { i += 4; Json v; v.type = Json::BOOL; v.b = true;  return v; }
        if (c == 'f' && s.compare(i, 5, "false") == 0) { i += 5; Json v; v.type = Json::BOOL; v.b = false; return v; }
        if (c == 'n' && s.compare(i, 4, "null") == 0)  { i += 4; Json v; v.type = Json::NUL;  return v; }
        return number();
    }
    Json object() {
        Json v; v.type = Json::OBJ; i++; ws();
        if (i < s.size() && s[i] == '}') { i++; return v; }
        while (true) {
            ws();
            if (i >= s.size() || s[i] != '"') fail();
            std::string k = string();
            ws();
            if (i >= s.size() || s[i] != ':') fail();
            i++;
            Json val = value();
            v.obj.emplace_back(std::move(k), std::move(val));
            ws();
            if (i < s.size() && s[i] == ',') { i++; continue; }
            if (i < s.size() && s[i] == '}') { i++; break; }
            fail();
        }
        return v;
    }
    Json array() {
        Json v; v.type = Json::ARR; i++; ws();
        if (i < s.size() && s[i] == ']') { i++; return v; }
        while (true) {
            v.arr.push_back(value());
            ws();
            if (i < s.size() && s[i] == ',') { i++; continue; }
            if (i < s.size() && s[i] == ']') { i++; break; }
            fail();
        }
        return v;
    }
    std::string string() {
        i++; // opening quote
        std::string out;
        while (true) {
            if (i >= s.size()) fail();
            char c = s[i++];
            if (c == '"') break;
            if (c == '\\') {
                if (i >= s.size()) fail();
                char e = s[i++];
                switch (e) {
                    case '"':  out += '"';  break;
                    case '\\': out += '\\'; break;
                    case '/':  out += '/';  break;
                    case 'b':  out += '\b'; break;
                    case 'f':  out += '\f'; break;
                    case 'n':  out += '\n'; break;
                    case 'r':  out += '\r'; break;
                    case 't':  out += '\t'; break;
                    case 'u': {
                        uint32_t cp = hex4();
                        if (cp >= 0xD800 && cp <= 0xDBFF && i + 1 < s.size()
                            && s[i] == '\\' && s[i+1] == 'u') {
                            size_t save = i;
                            i += 2;
                            uint32_t lo = hex4();
                            if (lo >= 0xDC00 && lo <= 0xDFFF) {
                                cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                            } else { i = save; }
                        }
                        utf8_append(out, cp);
                        break;
                    }
                    default: fail();
                }
            } else {
                out += c; // raw UTF-8 bytes pass through
            }
        }
        return out;
    }
    uint32_t hex4() {
        if (i + 4 > s.size()) fail();
        uint32_t v = 0;
        for (int k = 0; k < 4; k++) {
            char c = s[i++];
            v <<= 4;
            if (c >= '0' && c <= '9') v |= (c - '0');
            else if (c >= 'a' && c <= 'f') v |= (c - 'a' + 10);
            else if (c >= 'A' && c <= 'F') v |= (c - 'A' + 10);
            else fail();
        }
        return v;
    }
    static void utf8_append(std::string& out, uint32_t cp) {
        if (cp < 0x80) out += (char)cp;
        else if (cp < 0x800) {
            out += (char)(0xC0 | (cp >> 6));
            out += (char)(0x80 | (cp & 0x3F));
        } else if (cp < 0x10000) {
            out += (char)(0xE0 | (cp >> 12));
            out += (char)(0x80 | ((cp >> 6) & 0x3F));
            out += (char)(0x80 | (cp & 0x3F));
        } else {
            out += (char)(0xF0 | (cp >> 18));
            out += (char)(0x80 | ((cp >> 12) & 0x3F));
            out += (char)(0x80 | ((cp >> 6) & 0x3F));
            out += (char)(0x80 | (cp & 0x3F));
        }
    }
    Json number() {
        const char* start = s.c_str() + i;
        char* end;
        double d = strtod(start, &end);
        if (end == start) fail();
        i += (size_t)(end - start);
        Json v; v.type = Json::NUM; v.num = d; return v;
    }
};

static Json json_parse(const std::string& s) {
    try { return JsonParser(s).parse(); }
    catch (...) { return Json(); } // NUL on failure
}

static std::string json_escape(const std::string& in) {
    std::string out;
    out.reserve(in.size() + 8);
    for (unsigned char c : in) {
        switch (c) {
            case '"':  out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\n': out += "\\n";  break;
            case '\r': out += "\\r";  break;
            case '\t': out += "\\t";  break;
            case '\b': out += "\\b";  break;
            case '\f': out += "\\f";  break;
            default:
                if (c < 0x20) {
                    char buf[8]; snprintf(buf, sizeof(buf), "\\u%04x", c);
                    out += buf;
                } else out += (char)c;
        }
    }
    return out;
}

static void json_write(const Json& v, std::string& out) {
    switch (v.type) {
        case Json::NUL: out += "null"; break;
        case Json::BOOL: out += v.b ? "true" : "false"; break;
        case Json::NUM: {
            char buf[32];
            double d = v.num;
            if (d == (double)(long long)d) snprintf(buf, sizeof(buf), "%lld", (long long)d);
            else snprintf(buf, sizeof(buf), "%.10g", d);
            out += buf; break;
        }
        case Json::STR: out += '"'; out += json_escape(v.str); out += '"'; break;
        case Json::ARR: {
            out += '[';
            for (size_t k = 0; k < v.arr.size(); k++) {
                if (k) out += ',';
                json_write(v.arr[k], out);
            }
            out += ']'; break;
        }
        case Json::OBJ: {
            out += '{';
            for (size_t k = 0; k < v.obj.size(); k++) {
                if (k) out += ',';
                out += '"'; out += json_escape(v.obj[k].first); out += "\":";
                json_write(v.obj[k].second, out);
            }
            out += '}'; break;
        }
    }
}
static std::string json_serialize(const Json& v) { std::string o; json_write(v, o); return o; }

// Small helpers to build JSON
static Json jstr(const std::string& s) { Json v; v.type = Json::STR; v.str = s; return v; }
static Json jnum(double d)      { Json v; v.type = Json::NUM; v.num = d; return v; }
static Json jbool(bool b)       { Json v; v.type = Json::BOOL; v.b = b; return v; }
static Json jarr()              { Json v; v.type = Json::ARR; return v; }
static Json jobj()              { Json v; v.type = Json::OBJ; return v; }

// ---------------------------------------------------------------------------
// Provider routing (mirror PROVIDER_SITES / resolve_site)
// ---------------------------------------------------------------------------
static std::string resolve_site(const std::string& provider) {
    static const std::map<std::string, std::string> M = {
        {"google","google-ai-mode"},{"google-rapi","google-ai-mode"},{"gemini","google-ai-mode"},
        {"openai","chatgpt-web"},{"openai-rapi","chatgpt-web"},{"chatgpt","chatgpt-web"},
        {"claude","claude-web"},{"claude-rapi","claude-web"},{"anthropic","claude-web"},
        {"grok","grok-web"},{"grok-rapi","grok-web"},{"xai","grok-web"},
        {"meta","meta-web"},{"meta-rapi","meta-web"},{"facebook","meta-web"},{"llama","meta-web"},
    };
    if (provider.empty()) return "google-ai-mode";
    std::string p;
    for (char c : provider) p += (char)tolower((unsigned char)c);
    // trim
    size_t a = p.find_first_not_of(" \t"), b = p.find_last_not_of(" \t");
    if (a == std::string::npos) return "google-ai-mode";
    p = p.substr(a, b - a + 1);
    auto it = M.find(p);
    return it != M.end() ? it->second : p;
}

// ---------------------------------------------------------------------------
// WebSocket connection framing
// ---------------------------------------------------------------------------
struct WSConn {
    SOCKET sock = INVALID_SOCKET;
    std::mutex send_mtx;
    bool alive = true;

    bool send_all(const char* data, size_t n) {
        size_t sent = 0;
        while (sent < n) {
            int r = ::send(sock, data + sent, (int)(n - sent), 0);
            if (r <= 0) return false;
            sent += (size_t)r;
        }
        return true;
    }
    bool send_frame(int opcode, const std::string& payload) {
        std::lock_guard<std::mutex> lk(send_mtx);
        std::vector<uint8_t> head;
        size_t n = payload.size();
        head.push_back((uint8_t)(0x80 | opcode));
        if (n < 126) {
            head.push_back((uint8_t)n);
        } else if (n < 65536) {
            head.push_back(126);
            head.push_back((uint8_t)(n >> 8)); head.push_back((uint8_t)(n & 0xFF));
        } else {
            head.push_back(127);
            for (int i = 7; i >= 0; i--) head.push_back((uint8_t)((n >> (8*i)) & 0xFF));
        }
        std::string msg((const char*)head.data(), head.size());
        msg += payload;
        return send_all(msg.data(), msg.size());
    }
    bool send_json(const std::string& json) { return send_frame(0x1, json); }
    void close() {
        if (sock != INVALID_SOCKET) { ::closesocket(sock); sock = INVALID_SOCKET; }
    }
};

// Read exactly n bytes (with a buffer). Returns false on disconnect.
static bool recv_exact(SOCKET s, char* out, size_t n, std::string& buf) {
    size_t have = 0;
    while (have < n) {
        if (buf.size() - have >= n) {
            // not used; keep simple below
        }
        if (buf.size() >= have + (n - have)) {
            memcpy(out, buf.data() + have, n - have);
            // consume
            buf.erase(0, have + (n - have));
            return true;
        }
        char tmp[65536];
        int r = ::recv(s, tmp, sizeof(tmp), 0);
        if (r == SOCKET_ERROR) {
            int e = WSAGetLastError();
            if (e == WSAEWOULDBLOCK || e == WSAEINTR) { std::this_thread::sleep_for(std::chrono::milliseconds(10)); continue; }
            log_info("recv_n: recv error wsae=" + std::to_string(e));
            return false;
        }
        if (r == 0) { log_info("recv_n: peer closed"); return false; }
        buf.append(tmp, (size_t)r);
    }
    return false;
}

// ---------------------------------------------------------------------------
// Shared server state
// ---------------------------------------------------------------------------
struct Bridge;
struct Job;

struct JobFuture {
    std::mutex mtx;
    std::condition_variable cv;
    bool done = false;
    std::string answer, error;
    Json extract;           // type NUL if absent
    bool has_extract = false;
};

struct Bridge {
    WSConn conn;
    std::string addr;
    std::atomic<bool> alive{true};
    std::atomic<char*> busy_job{nullptr};   // job id or nullptr
    Json info;                              // hello payload
    std::atomic<double> last_seen{0};

    std::vector<std::string> sites() const {
        std::vector<std::string> out;
        const Json* s = info.find("sites");
        if (s && s->type == Json::ARR) {
            for (auto& e : s->arr) if (e.type == Json::STR) out.push_back(e.str);
        }
        if (out.empty()) {
            std::string legacy = info.get_str("site");
            if (!legacy.empty()) out.push_back(legacy);
        }
        return out;
    }
    bool serves(const std::string& site) const {
        for (auto& s : sites()) if (s == site) return true;
        return false;
    }
};

static std::vector<Bridge*> g_bridges;
static std::mutex g_bridges_mtx;

struct Job {
    std::string id;
    std::string prompt;
    std::string site;
    std::atomic<bool> dead{false};
    Bridge* bridge = nullptr;
};

static std::map<std::string, std::shared_ptr<JobFuture>> g_futures;
static std::mutex g_futures_mtx;
static std::deque<Job*> g_pending;
static std::map<std::string, Job*> g_job_by_id;
static std::mutex g_pending_mtx;

static std::string rand_job_id() {
    static std::mt19937_64 rng((uint64_t)(now_s() * 1e6) ^ ((uint64_t)GetCurrentProcessId() << 20));
    static const char* H = "0123456789abcdef";
    std::string s(12, '0');
    for (auto& c : s) c = H[rng() % 16];
    return s;
}

// Forward decls
static void fail_bridge_jobs(Bridge* b, const std::string& reason);
static void handle_result(Bridge* b, const Json& m);

// ---------------------------------------------------------------------------
// Job plumbing (mirror submit_job / dispatch_loop / ping_loop)
// ---------------------------------------------------------------------------
static void fail_bridge_jobs(Bridge* b, const std::string& reason) {
    char* jid = b->busy_job.exchange(nullptr);
    if (!jid) return;
    std::string id(jid);
    std::shared_ptr<JobFuture> fut;
    {
        std::lock_guard<std::mutex> lk(g_futures_mtx);
        auto it = g_futures.find(id);
        if (it != g_futures.end()) fut = it->second;
    }
    if (fut) {
        std::lock_guard<std::mutex> lk(fut->mtx);
        fut->error = reason;
        fut->done = true;
        fut->cv.notify_all();
    }
    free(jid);
}

static void handle_result(Bridge* b, const Json& m) {
    std::string jid = m.get_str("job_id");
    std::shared_ptr<JobFuture> fut;
    {
        std::lock_guard<std::mutex> lk(g_futures_mtx);
        auto it = g_futures.find(jid);
        if (it != g_futures.end()) fut = it->second;
    }
    if (!fut) return;
    {
        std::lock_guard<std::mutex> lk(fut->mtx);
        const Json* a = m.find("answer");
        fut->answer = (a && a->type == Json::STR) ? a->str : "";
        const Json* e = m.find("error");
        fut->error = (e && e->type == Json::STR) ? e->str : "";
        const Json* x = m.find("extract");
        if (x) { fut->extract = *x; fut->has_extract = true; }
        fut->done = true;
        fut->cv.notify_all();
    }
    b->busy_job.exchange(nullptr);
    std::string ans = "";
    { std::lock_guard<std::mutex> lk(fut->mtx); ans = fut->answer; }
    log_info("job " + jid + (fut->error.empty() ? " done (" : " failed: ") +
             (fut->error.empty() ? std::to_string(ans.size()) + " chars" : fut->error) + ")");
}

struct AskResult {
    std::string answer, error, job_id;
    double elapsed = 0;
    Json extract;
    bool has_extract = false;
};

static AskResult submit_job(const std::string& prompt, double timeout, const std::string& provider) {
    AskResult res;
    std::string site = resolve_site(provider);
    {
        std::lock_guard<std::mutex> lk(g_bridges_mtx);
        bool any = false;
        for (auto* b : g_bridges) if (b->alive) { any = true; break; }
        if (!any) {
            res.error = "no bridge connected — start ReverseBridge AND open a supported AI site in Chrome with the extension";
            return res;
        }
    }
    // queue the job
    std::string job_id = rand_job_id();
    auto fut = std::make_shared<JobFuture>();
    {
        std::lock_guard<std::mutex> lk(g_futures_mtx);
        g_futures[job_id] = fut;
    }
    Job* job = new Job();
    job->id = job_id; job->prompt = prompt; job->site = site;
    {
        std::lock_guard<std::mutex> lk(g_pending_mtx);
        if ((int)g_pending.size() >= MAX_QUEUE) {
            g_futures.erase(job_id);
            delete job;
            res.error = "server queue full — try again later";
            return res;
        }
        g_pending.push_back(job);
        g_job_by_id[job_id] = job;
    }

    double t0 = now_s();
    bool done = false;
    {
        std::unique_lock<std::mutex> lk(fut->mtx);
        done = fut->cv.wait_for(lk, std::chrono::duration<double>(timeout), [&]{ return fut->done; });
    }
    double elapsed = now_s() - t0;
    res.elapsed = elapsed;
    res.job_id = job_id;

    {
        std::lock_guard<std::mutex> lk(g_futures_mtx);
        g_futures.erase(job_id);
    }

    if (!done) {
        // timeout: mark dead, release the bridge it went to
        {
            std::lock_guard<std::mutex> lk(g_pending_mtx);
            job->dead = true;
            auto it = g_job_by_id.find(job_id);
            Job* j = (it != g_job_by_id.end()) ? it->second : job;
            g_job_by_id.erase(it);
            if (j->bridge) { j->bridge->busy_job.exchange(nullptr); }
        }
        char o[128]; snprintf(o, sizeof(o), "timeout after %.0fs waiting for the bridge", timeout);
        res.error = o;
        log_warn("job " + job_id + " timed out after " + std::to_string((int)timeout) + "s");
        // Intentionally NOT deleting `job`: it may still sit in g_pending (marked
        // dead, skipped by the dispatch loop). Deleting here races dispatch_loop.
        // Bounded, tiny leak — matches the Python implementation's behavior.
        return res;
    }

    std::string answer, error;
    {
        std::lock_guard<std::mutex> lk(fut->mtx);
        answer = fut->answer; error = fut->error;
        if (fut->has_extract) { res.extract = fut->extract; res.has_extract = true; }
    }
    // clean up job record
    {
        std::lock_guard<std::mutex> lk(g_pending_mtx);
        auto it = g_job_by_id.find(job_id);
        if (it != g_job_by_id.end()) g_job_by_id.erase(it);
    }
    delete job;

    if (!error.empty()) { res.error = error; return res; }
    // trim
    size_t a = answer.find_first_not_of(" \t\r\n"), b = answer.find_last_not_of(" \t\r\n");
    res.answer = (a == std::string::npos) ? "" : answer.substr(a, b - a + 1);
    if (res.answer.empty()) { res.error = "bridge returned an empty answer"; return res; }
    return res;
}

static void dispatch_loop() {
    while (g_running) {
        std::this_thread::sleep_for(std::chrono::milliseconds(200));
        if (!g_running) break;
        std::vector<Bridge*> free_bridges;
        {
            std::lock_guard<std::mutex> lk(g_bridges_mtx);
            for (auto* b : g_bridges)
                if (b->alive && b->busy_job.load() == nullptr) free_bridges.push_back(b);
        }
        if (free_bridges.empty()) continue;

        Job* dispatched = nullptr;
        Bridge* db = nullptr;
        {
            std::lock_guard<std::mutex> lk(g_pending_mtx);
            for (auto it = g_pending.begin(); it != g_pending.end(); ++it) {
                Job* job = *it;
                if (job->dead) continue;
                for (auto* b : free_bridges) {
                    if (b->serves(job->site)) {
                        g_pending.erase(it);
                        job->bridge = b;
                        char* jid = _strdup(job->id.c_str());
                        b->busy_job.store(jid);
                        dispatched = job; db = b;
                        break;
                    }
                }
                if (dispatched) break;
            }
        }
        if (!dispatched) continue;
        Json ask = jobj();
        ask.obj.emplace_back("type", jstr("ask"));
        ask.obj.emplace_back("job_id", jstr(dispatched->id));
        ask.obj.emplace_back("prompt", jstr(dispatched->prompt));
        ask.obj.emplace_back("site", jstr(dispatched->site));
        if (!db->conn.send_json(json_serialize(ask))) {
            db->busy_job.exchange(nullptr);
            db->alive = false;
        } else {
            log_info("job " + dispatched->id + " -> bridge site=" + dispatched->site +
                     " (" + std::to_string(dispatched->prompt.size()) + " chars)");
        }
    }
}

static void ping_loop() {
    while (g_running) {
        std::this_thread::sleep_for(std::chrono::seconds(20));
        if (!g_running) break;
        std::vector<Bridge*> bs;
        {
            std::lock_guard<std::mutex> lk(g_bridges_mtx);
            bs = g_bridges;
        }
        double now = now_s();
        for (auto* b : bs) {
            if (now - b->last_seen.load() > 90.0) {
                log_info("bridge " + b->addr + " silent >90s — dropping");
                b->alive = false;
                b->conn.close();
                {
                    std::lock_guard<std::mutex> lk(g_bridges_mtx);
                    g_bridges.erase(std::remove(g_bridges.begin(), g_bridges.end(), b), g_bridges.end());
                }
                fail_bridge_jobs(b, "bridge silent >90s");
                delete b;
            } else {
                if (!b->conn.send_json("{\"type\":\"ping\"}")) {
                    b->alive = false;
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Bridge reader (WebSocket read loop) — mirror bridge_reader
// ---------------------------------------------------------------------------
static void bridge_reader(Bridge* bridge) {
    log_info("bridge_reader: entered");
    std::string buf;
    int frag_op = -1;
    std::string frag;
    SOCKET s = bridge->conn.sock;

    auto recv_n = [&](char* out, size_t n) -> bool {
        size_t have = 0;
        while (have < n) {
            if (buf.size() >= have + (n - have)) {
                memcpy(out, buf.data() + have, n - have);
                buf.erase(0, have + (n - have));
                return true;
            }
            char tmp[65536];
            int r = ::recv(s, tmp, sizeof(tmp), 0);
            if (r <= 0) return false;
            buf.append(tmp, (size_t)r);
        }
        return false;
    };

    try {
        while (bridge->alive && g_running) {
            char hdr[2];
            if (!recv_n(hdr, 2)) break;
            int b0 = (uint8_t)hdr[0], b1 = (uint8_t)hdr[1];
            bool fin = (b0 & 0x80) != 0;
            int op = b0 & 0x0F;
            bool masked = (b1 & 0x80) != 0;
            uint64_t ln = b1 & 0x7F;
            if (ln == 126) { char e[2]; if (!recv_n(e, 2)) break; ln = ((uint8_t)e[0] << 8) | (uint8_t)e[1]; }
            else if (ln == 127) { char e[8]; if (!recv_n(e, 8)) break; ln = 0; for (int i = 0; i < 8; i++) ln = (ln << 8) | (uint8_t)e[i]; }
            char mask[4] = {0,0,0,0};
            if (masked) { if (!recv_n(mask, 4)) break; }
            std::string payload;
            if (ln > 0) {
                if (ln > (64u * 1024 * 1024)) break; // sanity cap
                payload.resize((size_t)ln);
                if (!recv_n(&payload[0], (size_t)ln)) break;
                if (masked) {
                    for (size_t k = 0; k < payload.size(); k++)
                        payload[k] ^= mask[k & 3];
                }
            }

            if (op == 0x8) break;                    // close
            if (op == 0x9) { bridge->conn.send_frame(0xA, payload); continue; } // ping -> pong
            if (op == 0xA) continue;                 // pong

            int msg_op;
            if (op == 0x0) {
                if (frag_op < 0) break;
                frag += payload;
                if (!fin) continue;
                msg_op = frag_op; frag_op = -1;
                payload.swap(frag);
            } else if (op == 0x1 || op == 0x2) {
                if (!fin) { frag_op = op; frag = payload; continue; }
                msg_op = op;
            } else continue;

            if (msg_op != 0x1) continue; // JSON text only

            bridge->last_seen.store(now_s());
            Json m = json_parse(payload);
            if (m.type == Json::NUL) continue;
            std::string t = m.get_str("type");
            if (t == "hello") {
                std::lock_guard<std::mutex> lk(g_bridges_mtx);
                bridge->info = m;
                log_info("bridge hello from " + bridge->addr + ": " + m.get_str("client", "?"));
            } else if (t == "pong") {
                // ignore
            } else if (t == "result" || t == "error") {
                handle_result(bridge, m);
            } else if (t == "heal") {
                log_info("heal[" + m.get_str("job_id", "?") + "]: " + m.get_str("info", "?"));
            }
        }
    } catch (...) { log_info("bridge_reader: exception in loop"); }

    log_info("bridge_reader: disconnect/cleanup");
    bridge->alive = false;
    bridge->conn.close();
    {
        std::lock_guard<std::mutex> lk(g_bridges_mtx);
        g_bridges.erase(std::remove(g_bridges.begin(), g_bridges.end(), bridge), g_bridges.end());
    }
    fail_bridge_jobs(bridge, "bridge disconnected mid-job (service-worker churn)");
    delete bridge;
}

static bool ws_handshake(WSConn& conn) {
    SOCKET s = conn.sock;
    std::string data;
    char c;
    int r;
    while ((r = ::recv(s, &c, 1, 0)) == 1) {
        data += c;
        if (data.size() >= 4 && data.compare(data.size() - 4, 4, "\r\n\r\n") == 0) break;
        if (data.size() > 65536) return false;
    }
    if (r <= 0) return false;
    // parse headers
    std::map<std::string, std::string> headers;
    std::istringstream ss(data);
    std::string line;
    bool first = true;
    while (std::getline(ss, line)) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (first) { first = false; continue; }
        size_t colon = line.find(':');
        if (colon == std::string::npos) continue;
        std::string k = line.substr(0, colon);
        std::string v = line.substr(colon + 1);
        for (auto& ch : k) ch = (char)tolower((unsigned char)ch);
        size_t a = v.find_first_not_of(" \t"), b = v.find_last_not_of(" \t");
        v = (a == std::string::npos) ? "" : v.substr(a, b - a + 1);
        headers[k] = v;
    }
    std::string upgrade = headers.count("upgrade") ? headers["upgrade"] : "";
    for (auto& ch : upgrade) ch = (char)tolower((unsigned char)ch);
    if (upgrade != "websocket" || !headers.count("sec-websocket-key")) {
        const char* bad = "HTTP/1.1 400 Bad Request\r\n\r\n";
        conn.send_all(bad, strlen(bad));
        return false;
    }
    std::string accept = base64_encode(sha1_raw(headers["sec-websocket-key"] + WS_GUID));
    std::string resp = "HTTP/1.1 101 Switching Protocols\r\n"
                       "Upgrade: websocket\r\n"
                       "Connection: Upgrade\r\n"
                       "Sec-WebSocket-Accept: " + accept + "\r\n\r\n";
    return conn.send_all(resp.data(), resp.size());
}

static void ws_accept_loop() {
    SOCKET srv = ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (srv == INVALID_SOCKET) { log_warn("ws socket failed"); return; }
    u_long nb = 1;
    ioctlsocket(srv, FIONBIO, &nb);
    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons((u_short)g_ws_port);
    inet_pton(AF_INET, g_host.c_str(), &addr.sin_addr);
    if (::bind(srv, (sockaddr*)&addr, sizeof(addr)) != 0 || ::listen(srv, 8) != 0) {
        log_warn("ws bind/listen failed on port " + std::to_string(g_ws_port));
        closesocket(srv);
        return;
    }
    log_info("WebSocket bridge hub listening on ws://" + g_host + ":" + std::to_string(g_ws_port));
    while (g_running) {
        SOCKET cs = ::accept(srv, nullptr, nullptr);
        if (cs == INVALID_SOCKET) {
            int e = WSAGetLastError();
            if (e == WSAEWOULDBLOCK) { std::this_thread::sleep_for(std::chrono::milliseconds(50)); continue; }
            break;
        }
        // Force the accepted socket to BLOCKING mode. The listener is non-blocking;
        // don't rely on inheritance — bridge_reader uses blocking recv, and a
        // non-blocking socket would return WSAEWOULDBLOCK before the hello lands.
        { u_long blk = 0; ioctlsocket(cs, FIONBIO, &blk); }
        // handshake with a timeout
        DWORD to = 10000;
        setsockopt(cs, SOL_SOCKET, SO_RCVTIMEO, (const char*)&to, sizeof(to));
        WSConn conn;
        conn.sock = cs;
        if (!ws_handshake(conn)) { closesocket(cs); continue; }
        setsockopt(cs, SOL_SOCKET, SO_RCVTIMEO, (const char*)&to, sizeof(to)); // keep a recv timeout
        to = 0; // then block-free reads handled by loop; set 0 => blocking. We use nonblocking via select? Simpler: blocking recv with periodic check.
        setsockopt(cs, SOL_SOCKET, SO_RCVTIMEO, (const char*)&to, sizeof(to));
        Bridge* b = new Bridge();
        b->conn.sock = cs;
        b->addr = "bridge";
        b->last_seen.store(now_s());
        {
            std::lock_guard<std::mutex> lk(g_bridges_mtx);
            g_bridges.push_back(b);
        }
        log_info("bridge connected (" + std::to_string(g_bridges.size()) + " total)");
        std::thread(bridge_reader, b).detach();
    }
    closesocket(srv);
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
static void send_cors_headers() {
    // caller writes headers; helper returns the three CORS lines
}

struct HttpRequest {
    std::string method, path, body;
    std::map<std::string, std::string> headers;
};

static bool read_http_request(SOCKET s, HttpRequest& req) {
    std::string buf;
    char c;
    int r;
    // read until \r\n\r\n
    while ((r = ::recv(s, &c, 1, 0)) == 1) {
        buf += c;
        if (buf.size() >= 4 && buf.compare(buf.size() - 4, 4, "\r\n\r\n") == 0) break;
        if (buf.size() > 1024 * 1024) return false;
    }
    if (r <= 0) return false;
    // parse request line + headers
    std::istringstream ss(buf);
    std::string line;
    if (!std::getline(ss, line)) return false;
    if (!line.empty() && line.back() == '\r') line.pop_back();
    {
        std::istringstream rl(line);
        std::string version;
        rl >> req.method >> req.path >> version;
    }
    size_t sp = req.path.find('?');
    if (sp != std::string::npos) req.path = req.path.substr(0, sp);
    bool first = true;
    while (std::getline(ss, line)) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (line.empty()) break;
        if (first) { first = false; continue; }
        size_t colon = line.find(':');
        if (colon == std::string::npos) continue;
        std::string k = line.substr(0, colon);
        std::string v = line.substr(colon + 1);
        for (auto& ch : k) ch = (char)tolower((unsigned char)ch);
        size_t a = v.find_first_not_of(" \t"), b = v.find_last_not_of(" \t");
        v = (a == std::string::npos) ? "" : v.substr(a, b - a + 1);
        req.headers[k] = v;
    }
    // body
    long long clen = 0;
    auto it = req.headers.find("content-length");
    if (it != req.headers.end()) clen = atoll(it->second.c_str());
    if (clen > 0) {
        req.body.resize((size_t)clen);
        size_t have = 0;
        while (have < (size_t)clen) {
            r = ::recv(s, req.body.data() + have, (int)((size_t)clen - have), 0);
            if (r <= 0) break;
            have += (size_t)r;
        }
        req.body.resize(have);
    }
    return true;
}

static std::string http_status_text(int code) {
    switch (code) {
        case 200: return "OK";
        case 204: return "No Content";
        case 400: return "Bad Request";
        case 404: return "Not Found";
        case 502: return "Bad Gateway";
        case 503: return "Service Unavailable";
        case 504: return "Gateway Timeout";
        default:  return "OK";
    }
}

static void http_respond(SOCKET s, int code, const std::string& body, const std::string& content_type = "application/json") {
    std::string head = "HTTP/1.1 " + std::to_string(code) + " " + http_status_text(code) + "\r\n"
        "Content-Type: " + content_type + "\r\n"
        "Content-Length: " + std::to_string(body.size()) + "\r\n"
        "Access-Control-Allow-Origin: *\r\n"
        "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n"
        "Access-Control-Allow-Headers: Content-Type\r\n"
        "Connection: close\r\n\r\n";
    std::string msg = head + body;
    size_t sent = 0;
    while (sent < msg.size()) {
        int r = ::send(s, msg.data() + sent, (int)(msg.size() - sent), 0);
        if (r <= 0) break;
        sent += (size_t)r;
    }
}

static void http_respond_empty(SOCKET s, int code) {
    std::string head = "HTTP/1.1 " + std::to_string(code) + " " + http_status_text(code) + "\r\n"
        "Access-Control-Allow-Origin: *\r\n"
        "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n"
        "Access-Control-Allow-Headers: Content-Type\r\n"
        "Content-Length: 0\r\n\r\n";
    ::send(s, head.data(), (int)head.size(), 0);
}

static Json openai_response(const std::string& job_id, const std::string& prompt, const std::string& answer) {
    Json v = jobj();
    std::string jid = job_id.empty() ? rand_job_id() : job_id;
    v.obj.emplace_back("id", jstr("chatcmpl-" + jid));
    v.obj.emplace_back("object", jstr("chat.completion"));
    v.obj.emplace_back("created", jnum((double)(wall_ms() / 1000)));
    v.obj.emplace_back("model", jstr("google-ai-mode"));
    Json choices = jarr();
    Json ch = jobj();
    ch.obj.emplace_back("index", jnum(0));
    Json msg = jobj();
    msg.obj.emplace_back("role", jstr("assistant"));
    msg.obj.emplace_back("content", jstr(answer));
    ch.obj.emplace_back("message", msg);
    ch.obj.emplace_back("finish_reason", jstr("stop"));
    choices.arr.push_back(ch);
    v.obj.emplace_back("choices", choices);
    long long pt = std::max(1LL, (long long)prompt.size() / 4);
    long long ct = std::max(1LL, (long long)answer.size() / 4);
    Json usage = jobj();
    usage.obj.emplace_back("prompt_tokens", jnum((double)pt));
    usage.obj.emplace_back("completion_tokens", jnum((double)ct));
    usage.obj.emplace_back("total_tokens", jnum((double)(pt + ct)));
    v.obj.emplace_back("usage", usage);
    return v;
}

static int error_code_for(const std::string& err) {
    if (err.rfind("timeout", 0) == 0) return 504;
    if (err.find("no bridge") != std::string::npos || err.find("no google") != std::string::npos) return 503;
    return 502;
}

// ---------------------------------------------------------------------------
// Hermes skill installer — one-click "install skill" from the extension popup.
// The extension is sandboxed (can't write files), so the popup asks the SERVER
// (which runs as the user) to copy the bundled skill into the Hermes skills
// folder. Profile-safe: resolves the home from $HERMES_HOME, else the platform
// default. Only installs when a Hermes home is actually present.
// ---------------------------------------------------------------------------
static std::string w2a(const wchar_t* w);  // forward decl (defined below)

static bool hermes_home_w(std::wstring& out) {
    const wchar_t* hh = _wgetenv(L"HERMES_HOME");
    if (hh && *hh) { out = hh; return true; }
    const wchar_t* la = _wgetenv(L"LOCALAPPDATA");
    if (la && *la) { out = std::wstring(la) + L"\\hermes"; return true; }
    const wchar_t* up = _wgetenv(L"USERPROFILE");
    if (up && *up) { out = std::wstring(up) + L"\\.hermes"; return true; }
    return false;
}

static Json handle_install_skill() {
    Json v = jobj();
    // 1) locate the bundled skill next to the exe
    wchar_t mp[MAX_PATH];
    GetModuleFileNameW(nullptr, mp, MAX_PATH);
    std::wstring exe_dir(mp);
    size_t slash = exe_dir.find_last_of(L"\\/");
    if (slash != std::wstring::npos) exe_dir = exe_dir.substr(0, slash);
    const std::wstring rel = L"skill\\reverse-api-bridge\\SKILL.md";
    std::wstring src_skill;
    std::wstring cand1 = exe_dir + L"\\" + rel;
    std::wstring cand2 = exe_dir + L"\\..\\" + rel;
    if (GetFileAttributesW(cand1.c_str()) != INVALID_FILE_ATTRIBUTES) src_skill = cand1;
    else if (GetFileAttributesW(cand2.c_str()) != INVALID_FILE_ATTRIBUTES) src_skill = cand2;
    if (src_skill.empty()) {
        v.obj.emplace_back("ok", jbool(false));
        v.obj.emplace_back("hermes_detected", jbool(false));
        v.obj.emplace_back("error", jstr("skill files not found next to the server — expected skill/reverse-api-bridge/SKILL.md in the same folder as ReverseBridge.exe"));
        return v;
    }
    // 2) resolve the Hermes home
    std::wstring home;
    if (!hermes_home_w(home)) {
        v.obj.emplace_back("ok", jbool(false));
        v.obj.emplace_back("hermes_detected", jbool(false));
        v.obj.emplace_back("error", jstr("could not resolve a Hermes home directory — set HERMES_HOME and retry"));
        return v;
    }
    bool detected = (GetFileAttributesW(home.c_str()) != INVALID_FILE_ATTRIBUTES);
    if (!detected) {
        v.obj.emplace_back("ok", jbool(false));
        v.obj.emplace_back("hermes_detected", jbool(false));
        v.obj.emplace_back("error", jstr("no Hermes install found at " + w2a(home.c_str()) + " — install Hermes or set HERMES_HOME, or add the skill manually"));
        v.obj.emplace_back("manual", jstr("Copy the skill/reverse-api-bridge folder into <Hermes home>/skills, then start a new Hermes session."));
        return v;
    }
    // 3) create the target dir + copy the skill
    std::wstring skills_dir = home + L"\\skills";
    std::wstring target_dir = skills_dir + L"\\reverse-api-bridge";
    CreateDirectoryW(skills_dir.c_str(), nullptr);   // no-op if it already exists
    CreateDirectoryW(target_dir.c_str(), nullptr);   // no-op if it already exists
    std::wstring dst_skill = target_dir + L"\\SKILL.md";
    if (!CopyFileW(src_skill.c_str(), dst_skill.c_str(), FALSE)) {
        v.obj.emplace_back("ok", jbool(false));
        v.obj.emplace_back("hermes_detected", jbool(true));
        v.obj.emplace_back("error", jstr("could not write the skill to " + w2a(target_dir.c_str()) + " (error " + std::to_string((long)GetLastError()) + ")"));
        return v;
    }
    v.obj.emplace_back("ok", jbool(true));
    v.obj.emplace_back("hermes_detected", jbool(true));
    v.obj.emplace_back("installed_to", jstr(w2a(target_dir.c_str())));
    v.obj.emplace_back("message", jstr("Skill installed into your Hermes skills folder. Start a new Hermes session (or restart Hermes) to load it — then say \"use google-rapi: <topic>\"."));
    return v;
}

static void handle_http(SOCKET s) {
    HttpRequest req;
    if (!read_http_request(s, req)) return;

    if (req.method == "OPTIONS") { http_respond_empty(s, 204); return; }

    if (req.method == "GET") {
        if (req.path == "/health") {
            Json v = jobj();
            std::vector<std::string> providers;
            Json blist = jarr();
            int nq = 0;
            {
                std::lock_guard<std::mutex> lk(g_bridges_mtx);
                for (auto* b : g_bridges) {
                    if (!b->alive) continue;
                    Json bi = jobj();
                    Json sites = jarr();
                    for (auto& site : b->sites()) sites.arr.push_back(jstr(site));
                    bi.obj.emplace_back("sites", sites);
                    bi.obj.emplace_back("client", jstr(b->info.get_str("client")));
                    bi.obj.emplace_back("v", jstr(b->info.get_str("v")));
                    bi.obj.emplace_back("busy", jbool(b->busy_job.load() != nullptr));
                    blist.arr.push_back(bi);
                }
            }
            {
                std::lock_guard<std::mutex> lk(g_pending_mtx);
                nq = (int)g_pending.size();
            }
            // providers = sorted unique sites
            {
                std::lock_guard<std::mutex> lk(g_bridges_mtx);
                std::set<std::string> ps;
                for (auto* b : g_bridges) if (b->alive) for (auto& site : b->sites()) ps.insert(site);
                for (auto& p : ps) providers.push_back(p);
            }
            v.obj.emplace_back("ok", jbool(!blist.arr.empty()));
            v.obj.emplace_back("bridges", jnum((double)blist.arr.size()));
            v.obj.emplace_back("bridge_list", blist);
            Json provs = jarr();
            for (auto& p : providers) provs.arr.push_back(jstr(p));
            v.obj.emplace_back("providers", provs);
            v.obj.emplace_back("queue", jnum((double)nq));
            v.obj.emplace_back("uptime_s", jnum(now_s() - g_start_time));
            http_respond(s, 200, json_serialize(v));
        } else if (req.path == "/providers") {
            Json v = jobj();
            Json sites = jobj();
            std::map<std::string, int> counts;
            {
                std::lock_guard<std::mutex> lk(g_bridges_mtx);
                for (auto* b : g_bridges) {
                    if (!b->alive) continue;
                    auto ss = b->sites();
                    if (ss.empty()) counts["unknown"]++;
                    for (auto& site : ss) counts[site]++;
                }
            }
            for (auto& kv : counts) sites.obj.emplace_back(kv.first, jnum((double)kv.second));
            v.obj.emplace_back("providers", sites);
            Json known = jarr();
            static const char* KNOWN[] = {"anthropic","chatgpt","claude","claude-rapi","facebook","gemini","google","google-rapi","grok","grok-rapi","llama","meta","meta-rapi","openai","openai-rapi","xai"};
            for (auto* k : KNOWN) known.arr.push_back(jstr(k));
            v.obj.emplace_back("known", known);
            v.obj.emplace_back("note", jstr("requests route to bridges announcing a matching site"));
            http_respond(s, 200, json_serialize(v));
        } else if (req.path == "/") {
            Json v = jobj();
            v.obj.emplace_back("service", jstr("ReverseBridge"));
            v.obj.emplace_back("version", jstr("1.0.0"));
            v.obj.emplace_back("description", jstr("local reverse-API backed by a Chrome bridge driving web-AI assistants"));
            Json eps = jobj();
            eps.obj.emplace_back("ask", jstr("POST /ask  {\"prompt\": \"...\", \"timeout\": 180, \"provider\": \"google\"}"));
            eps.obj.emplace_back("openai", jstr("POST /v1/chat/completions  (OpenAI-compatible; 'model' picks the provider)"));
            eps.obj.emplace_back("providers", jstr("GET /providers"));
            eps.obj.emplace_back("health", jstr("GET /health"));
            v.obj.emplace_back("endpoints", eps);
            http_respond(s, 200, json_serialize(v));
        } else {
            http_respond(s, 404, "{\"error\":\"not found\"}");
        }
        return;
    }

    if (req.method == "POST") {
        Json body = req.body.empty() ? Json() : json_parse(req.body);
        if (body.type == Json::NUL && !req.body.empty()) {
            http_respond(s, 400, "{\"error\":\"invalid JSON body\"}");
            return;
        }
        if (req.path == "/ask") {
            std::string prompt = body.get_str("prompt");
            // trim
            size_t a = prompt.find_first_not_of(" \t\r\n"), b = prompt.find_last_not_of(" \t\r\n");
            prompt = (a == std::string::npos) ? "" : prompt.substr(a, b - a + 1);
            if (prompt.empty()) { http_respond(s, 400, "{\"error\":\"prompt required\"}"); return; }
            double timeout = body.has("timeout") ? body.get_num("timeout", g_default_timeout) : g_default_timeout;
            if (timeout < 5) timeout = 5;
            if (timeout > 600) timeout = 600;
            std::string provider = body.get_str("provider");
            AskResult r = submit_job(prompt, timeout, provider);
            Json v = jobj();
            if (!r.error.empty()) {
                v.obj.emplace_back("ok", jbool(false));
                v.obj.emplace_back("error", jstr(r.error));
                v.obj.emplace_back("job_id", jstr(r.job_id));
                http_respond(s, error_code_for(r.error), json_serialize(v));
            } else {
                v.obj.emplace_back("ok", jbool(true));
                v.obj.emplace_back("answer", jstr(r.answer));
                v.obj.emplace_back("job_id", jstr(r.job_id));
                v.obj.emplace_back("elapsed_s", jnum(r.elapsed));
                v.obj.emplace_back("extract", r.has_extract ? r.extract : jobj());
                http_respond(s, 200, json_serialize(v));
            }
            return;
        }
        if (req.path == "/install-skill") {
            http_respond(s, 200, json_serialize(handle_install_skill()));
            return;
        }
        if (req.path == "/v1/chat/completions") {
            const Json* msgs = body.find("messages");
            std::string prompt;
            if (msgs && msgs->type == Json::ARR) {
                for (auto it = msgs->arr.rbegin(); it != msgs->arr.rend(); ++it) {
                    if (it->type != Json::OBJ) continue;
                    if (it->get_str("role") != "user") continue;
                    const Json* content = it->find("content");
                    if (content && content->type == Json::STR) { prompt = content->str; }
                    else if (content && content->type == Json::ARR) {
                        std::string joined;
                        for (auto& part : content->arr) {
                            if (part.type == Json::OBJ) {
                                const Json* tx = part.find("text");
                                if (tx && tx->type == Json::STR) { if (!joined.empty()) joined += " "; joined += tx->str; }
                            }
                        }
                        prompt = joined;
                    }
                    if (!prompt.empty()) break;
                }
            }
            size_t a = prompt.find_first_not_of(" \t\r\n"), b = prompt.find_last_not_of(" \t\r\n");
            prompt = (a == std::string::npos) ? "" : prompt.substr(a, b - a + 1);
            if (prompt.empty()) { http_respond(s, 400, "{\"error\":\"no user message found in messages[]\"}"); return; }
            std::string provider = body.get_str("provider");
            if (provider.empty()) provider = body.get_str("model");
            AskResult r = submit_job(prompt, g_default_timeout, provider);
            if (!r.error.empty()) {
                Json err = jobj();
                err.obj.emplace_back("message", jstr(r.error));
                err.obj.emplace_back("type", jstr("reversebridge_error"));
                Json v = jobj();
                v.obj.emplace_back("error", err);
                http_respond(s, error_code_for(r.error), json_serialize(v));
            } else {
                http_respond(s, 200, json_serialize(openai_response(r.job_id, prompt, r.answer)));
            }
            return;
        }
        http_respond(s, 404, "{\"error\":\"not found\"}");
        return;
    }

    http_respond(s, 404, "{\"error\":\"not found\"}");
}

static void http_accept_loop() {
    SOCKET srv = ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (srv == INVALID_SOCKET) { log_warn("http socket failed"); return; }
    u_long nb = 1;
    ioctlsocket(srv, FIONBIO, &nb);
    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons((u_short)g_http_port);
    inet_pton(AF_INET, g_host.c_str(), &addr.sin_addr);
    if (::bind(srv, (sockaddr*)&addr, sizeof(addr)) != 0 || ::listen(srv, 16) != 0) {
        int e = WSAGetLastError();
        log_warn("http bind/listen failed on port " + std::to_string(g_http_port) + " (wsae=" + std::to_string(e) + ")");
        closesocket(srv);
        return;
    }
    log_info("ReverseBridge HTTP API on http://" + g_host + ":" + std::to_string(g_http_port) +
             "  (ws hub on :" + std::to_string(g_ws_port) + ")");
    while (g_running) {
        SOCKET cs = ::accept(srv, nullptr, nullptr);
        if (cs == INVALID_SOCKET) {
            int e = WSAGetLastError();
            if (e == WSAEWOULDBLOCK) { std::this_thread::sleep_for(std::chrono::milliseconds(20)); continue; }
            break;
        }
        DWORD to = 30000;
        setsockopt(cs, SOL_SOCKET, SO_RCVTIMEO, (const char*)&to, sizeof(to));
        std::thread([cs]() {
            handle_http(cs);
            ::closesocket(cs);
        }).detach();
    }
    closesocket(srv);
}

// ---------------------------------------------------------------------------
// System tray icon + message loop
// ---------------------------------------------------------------------------
#define WM_TRAYICON   (WM_APP + 1)
    static const UINT WM_TRAYICON_MSG = WM_APP + 1;
    static const UINT IDM_TRAY_STATUS = 1;
    static const UINT IDM_TRAY_QUIT   = 2;
    static HWND g_hwnd = nullptr;
    static NOTIFYICONDATAW g_nid = {};

    static HICON load_app_icon() {
        HICON h = (HICON)LoadImageW(GetModuleHandleW(nullptr), MAKEINTRESOURCEW(101),
                                    IMAGE_ICON, 0, 0, LR_SHARED | LR_DEFAULTSIZE);
        if (h) return h;
        return (HICON)LoadImageW(nullptr, MAKEINTRESOURCEW(32512), IMAGE_ICON, 0, 0, LR_SHARED | LR_DEFAULTSIZE);  // 32512 = IDI_APPLICATION
    }

    static LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
        if (msg == WM_TRAYICON_MSG) {
            if (LOWORD(lParam) == WM_RBUTTONUP || LOWORD(lParam) == WM_LBUTTONUP || LOWORD(lParam) == WM_CONTEXTMENU) {
                POINT pt;
                GetCursorPos(&pt);
                HMENU menu = CreatePopupMenu();
                // status line (disabled)
                int nbridges = 0;
                { std::lock_guard<std::mutex> lk(g_bridges_mtx); for (auto* b : g_bridges) if (b->alive) nbridges++; }
                std::wstring status = L"ReverseBridge - running (" + std::to_wstring(nbridges) + L" bridge" + (nbridges == 1 ? L"" : L"s") + L")";
                AppendMenuW(menu, MF_STRING | MF_GRAYED, IDM_TRAY_STATUS, status.c_str());
                AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
                AppendMenuW(menu, MF_STRING, IDM_TRAY_QUIT, L"Quit ReverseBridge");
                SetForegroundWindow(hwnd);
                TrackPopupMenu(menu, TPM_RIGHTBUTTON, pt.x, pt.y, 0, hwnd, nullptr);
                PostMessageW(hwnd, WM_NULL, 0, 0);
                DestroyMenu(menu);
                return 0;
            }
            return 0;
        }
        if (msg == WM_COMMAND) {
            if (LOWORD(wParam) == IDM_TRAY_QUIT) {
                PostQuitMessage(0);
                return 0;
            }
            return 0;
        }
        if (msg == WM_DESTROY) { PostQuitMessage(0); return 0; }
        return DefWindowProcW(hwnd, msg, wParam, lParam);
    }

    static void update_tooltip() {
        if (!g_hwnd) return;
        int nbridges = 0;
        { std::lock_guard<std::mutex> lk(g_bridges_mtx); for (auto* b : g_bridges) if (b->alive) nbridges++; }
        std::wstring tip = L"ReverseBridge - " + std::to_wstring(nbridges) +
                           L" bridge" + (nbridges == 1 ? L"" : L"s") + L" connected";
        g_nid.uFlags = NIF_TIP;
        lstrcpynW(g_nid.szTip, tip.c_str(), 128);
        Shell_NotifyIconW(NIM_MODIFY, &g_nid);
    }

    static int run_tray() {
        WNDCLASSW wc = {};
        wc.lpfnWndProc = WndProc;
        wc.hInstance = GetModuleHandleW(nullptr);
        wc.lpszClassName = L"ReverseBridgeTrayWnd";
        RegisterClassW(&wc);
        g_hwnd = CreateWindowExW(0, wc.lpszClassName, L"", 0, 0, 0, 0, 0,
                                 HWND_MESSAGE, nullptr, wc.hInstance, nullptr);
        if (!g_hwnd) return 1;

        ZeroMemory(&g_nid, sizeof(g_nid));
        g_nid.cbSize = sizeof(g_nid);
        g_nid.hWnd = g_hwnd;
        g_nid.uID = 1;
        g_nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
        g_nid.uCallbackMessage = WM_TRAYICON_MSG;
        g_nid.hIcon = load_app_icon();
        lstrcpynW(g_nid.szTip, L"ReverseBridge - starting", 128);
        if (!Shell_NotifyIconW(NIM_ADD, &g_nid)) {
            log_warn("tray icon add failed");
        }

        // periodic tooltip refresh
        SetTimer(g_hwnd, 1, 3000, nullptr);

        MSG msg;
        while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
            if (msg.message == WM_TIMER && msg.wParam == 1) {
                update_tooltip();
                continue;
            }
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        Shell_NotifyIconW(NIM_DELETE, &g_nid);
        return 0;
    }

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
static std::string w2a(const wchar_t* w) {
    if (!w) return std::string();
    int n = ::WideCharToMultiByte(CP_UTF8, 0, w, -1, nullptr, 0, nullptr, nullptr);
    if (n <= 1) return std::string();
    std::string s((size_t)n - 1, '\0');
    ::WideCharToMultiByte(CP_UTF8, 0, w, -1, &s[0], n, nullptr, nullptr);
    return s;
}
static void parse_args(int argc, wchar_t** argv) {
    for (int i = 1; i < argc; i++) {
        std::string a = w2a(argv[i]);
        auto next = [&]() -> std::string { return (i + 1 < argc) ? w2a(argv[++i]) : std::string(); };
        if (a == "--http-port") g_http_port = atoi(next().c_str());
        else if (a == "--ws-port") g_ws_port = atoi(next().c_str());
        else if (a == "--host") g_host = next();
        else if (a == "--timeout") g_default_timeout = atof(next().c_str());
    }
}

int WINAPI wWinMain(HINSTANCE hInst, HINSTANCE, LPWSTR, int) {
    // console args (if launched from a terminal) for portability
    {
        int argc = 0;
        LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
        if (argv) { parse_args(argc, argv); LocalFree(argv); }
    }

    g_start_time = now_s();

    // log file next to the exe
    {
        wchar_t path[MAX_PATH];
        GetModuleFileNameW(nullptr, path, MAX_PATH);
        std::wstring p(path);
        size_t slash = p.find_last_of(L"\\/");
        if (slash != std::wstring::npos) p = p.substr(0, slash);
        p += L"\\reversebridge.log";
        g_logf = _wfopen(p.c_str(), L"a");
    }

    // Winsock
    WSADATA wsa;
    if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) {
        MessageBoxW(nullptr, L"WSAStartup failed", L"ReverseBridge", MB_ICONERROR);
        return 1;
    }

    log_info("ReverseBridge C++ server starting (http :" + std::to_string(g_http_port) +
             ", ws :" + std::to_string(g_ws_port) + ")");

    // server threads
    std::thread ws_thread(ws_accept_loop);
    std::thread dispatch_thread(dispatch_loop);
    std::thread ping_thread(ping_loop);
    std::thread http_thread(http_accept_loop);

    int rc = run_tray();   // blocks until Quit

    // shutdown
    g_running = false;
    log_info("shutting down");
    ws_thread.detach();
    dispatch_thread.detach();
    ping_thread.detach();
    http_thread.detach();
    WSACleanup();
    if (g_logf) fclose(g_logf);
    return rc;
}