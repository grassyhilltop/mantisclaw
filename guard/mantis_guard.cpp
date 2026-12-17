// mantis_guard: the allowlist check between the language model and the page.
//
// The model may only ask for actions the page itself offers (its "manifest"), with arguments inside the ranges the
// page declares. This program reads one JSON request per line on stdin and writes one JSON verdict per line on stdout:
//
//   request  {"policy": {...}, "manifest": {"actions": [...]}, "calls": [{"name": "...", "args": {...}}, ...]}
//   verdict  {"verdicts": [{"allow": true|false, "rule": "G0".."G9", "reason": "..."} , ...]}
//
// Rules, checked in this order for each call (the first that fails decides; nothing is clamped or repaired):
//   G9  more calls in one turn than policy.max_actions_per_turn        -> the extra calls are refused
//   G2  the action name contains a word from policy.never              -> refused even if the page offers it
//   G1  the action is not in the page's manifest                       -> refused
//   G3  an argument the action does not declare                        -> refused
//   G4  a required argument is missing                                 -> refused
//   G5  an argument of the wrong type                                  -> refused
//   G6  a number outside [min, max], or not whole where "integer"      -> refused
//   G7  an enum value that is not listed                               -> refused
//   G8  free text that is too long, or has characters outside letters, digits, space, '-' and '_'
//       (so no URLs, paths, markup or code can ride in an argument)    -> refused
//   G0  everything passed                                              -> allowed
//
// It has no network, file or clock access and keeps no state between lines. guard/guard.py holds the same rules in
// Python and tests/test_guard.py checks that the two give identical verdicts.
//
// Build: g++ -O2 -std=c++17 -o mantis_guard mantis_guard.cpp
#include <cctype>
#include <cmath>
#include <cstdio>
#include <iostream>
#include <map>
#include <memory>
#include <string>
#include <vector>

namespace {

struct Json;
using JsonPtr = std::shared_ptr<Json>;
struct Json {
  enum Kind { Null, Bool, Number, String, Array, Object } kind = Null;
  bool b = false;
  double n = 0;
  std::string s;
  std::vector<JsonPtr> a;
  std::vector<std::pair<std::string, JsonPtr>> o;  // keeps the order the keys arrived in
  const Json* get(const std::string& key) const {
    if (kind != Object) return nullptr;
    for (const auto& kv : o)
      if (kv.first == key) return kv.second.get();
    return nullptr;
  }
};

// A small strict JSON parser: enough for the requests above, and it fails closed (a parse error refuses the turn).
class Parser {
 public:
  explicit Parser(const std::string& text) : t_(text) {}
  JsonPtr parse() {
    JsonPtr v = value(0);
    ws();
    if (!ok_ || i_ != t_.size()) return nullptr;
    return v;
  }

 private:
  const std::string& t_;
  size_t i_ = 0;
  bool ok_ = true;
  void ws() {
    while (i_ < t_.size() && (t_[i_] == ' ' || t_[i_] == '\t' || t_[i_] == '\n' || t_[i_] == '\r')) ++i_;
  }
  bool lit(const char* w) {
    size_t n = std::char_traits<char>::length(w);
    if (t_.compare(i_, n, w) == 0) { i_ += n; return true; }
    return false;
  }
  JsonPtr fail() { ok_ = false; return std::make_shared<Json>(); }
  JsonPtr value(int depth) {
    auto v = std::make_shared<Json>();
    ws();
    if (depth > 32 || i_ >= t_.size()) return fail();
    char c = t_[i_];
    if (c == '{') {
      v->kind = Json::Object; ++i_; ws();
      if (i_ < t_.size() && t_[i_] == '}') { ++i_; return v; }
      while (ok_) {
        ws();
        if (i_ >= t_.size() || t_[i_] != '"') return fail();
        std::string key = str();
        ws();
        if (i_ >= t_.size() || t_[i_] != ':') return fail();
        ++i_;
        v->o.emplace_back(key, value(depth + 1));
        ws();
        if (i_ < t_.size() && t_[i_] == ',') { ++i_; continue; }
        if (i_ < t_.size() && t_[i_] == '}') { ++i_; return v; }
        return fail();
      }
      return v;
    }
    if (c == '[') {
      v->kind = Json::Array; ++i_; ws();
      if (i_ < t_.size() && t_[i_] == ']') { ++i_; return v; }
      while (ok_) {
        v->a.push_back(value(depth + 1));
        ws();
        if (i_ < t_.size() && t_[i_] == ',') { ++i_; continue; }
        if (i_ < t_.size() && t_[i_] == ']') { ++i_; return v; }
        return fail();
      }
      return v;
    }
    if (c == '"') { v->kind = Json::String; v->s = str(); return v; }
    if (lit("true")) { v->kind = Json::Bool; v->b = true; return v; }
    if (lit("false")) { v->kind = Json::Bool; v->b = false; return v; }
    if (lit("null")) { return v; }
    if (c == '-' || std::isdigit(static_cast<unsigned char>(c))) {
      size_t start = i_;
      if (t_[i_] == '-') ++i_;
      while (i_ < t_.size() && (std::isdigit(static_cast<unsigned char>(t_[i_])) || t_[i_] == '.' || t_[i_] == 'e' ||
                                t_[i_] == 'E' || t_[i_] == '+' || t_[i_] == '-')) ++i_;
      try {
        size_t used = 0;
        std::string num = t_.substr(start, i_ - start);
        v->n = std::stod(num, &used);
        if (used != num.size()) return fail();
      } catch (...) { return fail(); }
      v->kind = Json::Number;
      return v;
    }
    return fail();
  }
  std::string str() {
    std::string out;
    ++i_;  // opening quote
    while (i_ < t_.size() && t_[i_] != '"') {
      char c = t_[i_++];
      if (c == '\\') {
        if (i_ >= t_.size()) { ok_ = false; return out; }
        char e = t_[i_++];
        switch (e) {
          case 'n': out += '\n'; break;
          case 't': out += '\t'; break;
          case 'r': out += '\r'; break;
          case 'b': out += '\b'; break;
          case 'f': out += '\f'; break;
          case 'u': {  // keep ASCII; anything else becomes '?', which rule G8 then refuses in free text
            if (i_ + 4 > t_.size()) { ok_ = false; return out; }
            unsigned code = 0;
            for (int k = 0; k < 4; ++k) {
              char h = t_[i_++];
              code <<= 4;
              if (h >= '0' && h <= '9') code |= h - '0';
              else if (h >= 'a' && h <= 'f') code |= h - 'a' + 10;
              else if (h >= 'A' && h <= 'F') code |= h - 'A' + 10;
              else { ok_ = false; return out; }
            }
            out += (code < 128) ? static_cast<char>(code) : '?';
            break;
          }
          default: out += e;  // \" \\ \/
        }
      } else {
        out += c;
      }
    }
    if (i_ >= t_.size()) { ok_ = false; return out; }
    ++i_;  // closing quote
    return out;
  }
};

std::string lower(std::string s) {
  for (auto& c : s) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
  return s;
}

std::string esc(const std::string& s) {
  std::string o;
  for (char c : s) {
    if (c == '"' || c == '\\') { o += '\\'; o += c; }
    else if (static_cast<unsigned char>(c) < 0x20) o += ' ';
    else o += c;
  }
  return o;
}

struct Verdict { bool allow; std::string rule, reason; };

bool safe_text(const std::string& s, size_t max_len) {
  if (s.empty() || s.size() > max_len) return false;
  for (char c : s) {
    unsigned char u = static_cast<unsigned char>(c);
    if (!(std::isalnum(u) || c == ' ' || c == '-' || c == '_')) return false;
  }
  return true;
}

Verdict check(const Json& policy, const Json& manifest, const Json& call, size_t index) {
  const Json* maxp = policy.get("max_actions_per_turn");
  size_t max_actions = (maxp && maxp->kind == Json::Number && maxp->n >= 0) ? static_cast<size_t>(maxp->n) : 4;
  if (index >= max_actions) return {false, "G9", "more than " + std::to_string(max_actions) + " actions in one turn"};

  const Json* namep = call.get("name");
  if (!namep || namep->kind != Json::String || namep->s.empty()) return {false, "G1", "the call has no action name"};
  const std::string name = namep->s;

  if (const Json* never = policy.get("never"); never && never->kind == Json::Array) {
    const std::string low = lower(name);
    for (const auto& w : never->a)
      if (w->kind == Json::String && !w->s.empty() && low.find(lower(w->s)) != std::string::npos)
        return {false, "G2", "actions named like '" + w->s + "' are never allowed"};
  }

  const Json* action = nullptr;
  if (const Json* actions = manifest.get("actions"); actions && actions->kind == Json::Array)
    for (const auto& a : actions->a) {
      const Json* n = a->get("name");
      if (n && n->kind == Json::String && n->s == name) { action = a.get(); break; }
    }
  if (!action) return {false, "G1", "'" + name + "' is not an action this page offers"};

  static const Json empty_object = [] { Json j; j.kind = Json::Object; return j; }();
  const Json* params = action->get("params");
  if (!params || params->kind != Json::Object) params = &empty_object;
  const Json* args = call.get("args");
  if (!args || args->kind == Json::Null) args = &empty_object;
  if (args->kind != Json::Object) return {false, "G5", "the arguments are not an object"};

  for (const auto& kv : args->o)
    if (!params->get(kv.first)) return {false, "G3", "'" + name + "' has no argument '" + kv.first + "'"};

  const Json* maxt = policy.get("max_text_length");
  size_t max_text = (maxt && maxt->kind == Json::Number && maxt->n > 0) ? static_cast<size_t>(maxt->n) : 40;

  for (const auto& kv : params->o) {
    const std::string& pname = kv.first;
    const Json& spec = *kv.second;
    const Json* v = args->get(pname);
    const Json* opt = spec.get("optional");
    if (!v || v->kind == Json::Null) {
      if (opt && opt->kind == Json::Bool && opt->b) continue;
      return {false, "G4", "'" + name + "' needs the argument '" + pname + "'"};
    }
    const Json* typep = spec.get("type");
    const std::string type = (typep && typep->kind == Json::String) ? typep->s : "";
    if (type == "boolean") {
      if (v->kind != Json::Bool) return {false, "G5", "'" + pname + "' must be true or false"};
    } else if (type == "number") {
      if (v->kind != Json::Number || !std::isfinite(v->n)) return {false, "G5", "'" + pname + "' must be a number"};
      const Json* mn = spec.get("min");
      const Json* mx = spec.get("max");
      if ((mn && mn->kind == Json::Number && v->n < mn->n) || (mx && mx->kind == Json::Number && v->n > mx->n))
        return {false, "G6", "'" + pname + "' is outside the range the page allows"};
      const Json* integer = spec.get("integer");
      if (integer && integer->kind == Json::Bool && integer->b && std::floor(v->n) != v->n)
        return {false, "G6", "'" + pname + "' must be a whole number"};
    } else if (type == "enum") {
      if (v->kind != Json::String) return {false, "G5", "'" + pname + "' must be one of the listed words"};
      bool found = false;
      if (const Json* values = spec.get("values"); values && values->kind == Json::Array)
        for (const auto& x : values->a)
          if (x->kind == Json::String && x->s == v->s) found = true;
      if (!found) return {false, "G7", "'" + pname + "' is not one of the values the page lists"};
    } else if (type == "string") {
      if (v->kind != Json::String) return {false, "G5", "'" + pname + "' must be text"};
      if (!safe_text(v->s, max_text))
        return {false, "G8", "'" + pname + "' must be short plain words (no links, paths or symbols)"};
    } else {
      return {false, "G5", "'" + pname + "' has a type the guard does not know"};
    }
  }
  return {true, "G0", "allowed"};
}

}  // namespace

int main() {
  std::ios::sync_with_stdio(false);
  std::string line;
  while (std::getline(std::cin, line)) {
    if (line.empty()) continue;
    JsonPtr req = Parser(line).parse();
    const Json* calls = req ? req->get("calls") : nullptr;
    const Json* policy = req ? req->get("policy") : nullptr;
    const Json* manifest = req ? req->get("manifest") : nullptr;
    if (!req || !calls || calls->kind != Json::Array || !policy || policy->kind != Json::Object || !manifest ||
        manifest->kind != Json::Object) {
      std::cout << "{\"error\": \"bad request\", \"verdicts\": []}" << std::endl;  // the caller treats this as refuse-all
      continue;
    }
    std::string out = "{\"verdicts\": [";
    for (size_t i = 0; i < calls->a.size(); ++i) {
      Verdict v = check(*policy, *manifest, *calls->a[i], i);
      if (i) out += ", ";
      out += std::string("{\"allow\": ") + (v.allow ? "true" : "false") + ", \"rule\": \"" + v.rule + "\", \"reason\": \"" +
             esc(v.reason) + "\"}";
    }
    out += "]}";
    std::cout << out << std::endl;
  }
  return 0;
}
