#pragma once
#include "WiFi.h"
typedef enum { HTTPC_DISABLE_FOLLOW_REDIRECTS, HTTPC_STRICT_FOLLOW_REDIRECTS, HTTPC_FORCE_FOLLOW_REDIRECTS } followRedirects_t;

class HTTPClient {
 public:
  bool begin(WiFiClient&, String url) {
    url_ = url.c_str();
    return true;
  }
  void setConnectTimeout(int32_t) {}
  void setTimeout(uint16_t) {}
  void setFollowRedirects(followRedirects_t) {}
  void useHTTP10(bool = true) {}

  int GET() {
    Sim& s = sim();
    if (!s.connected) return -1;
    ++s.requests;
    std::string name = url_.substr(url_.rfind('/') + 1);
    size_t q = name.find('?');
    if (q != std::string::npos) name = name.substr(0, q);
    ++s.hits[name];
    std::string fault = s.faults.count(name) ? s.faults[name] : "";
    FILE* f = fopen((s.serverDir + "/" + name).c_str(), "rb");
    if (!f || fault == "404") {
      if (f) fclose(f);
      return 404;
    }
    body_.clear();
    char buf[4096];
    size_t n;
    while ((n = fread(buf, 1, sizeof(buf), f)) > 0) body_.append(buf, n);
    fclose(f);
    total_ = (int)body_.size();
    limit_ = body_.size();
    if (fault == "corrupt" && body_.size() > 20) {
      size_t i = body_.size() / 2;
      while (!isdigit((unsigned char)body_[i])) ++i;  // flip one digit: still a valid-looking file
      body_[i] = body_[i] == '7' ? '8' : '7';
    }
    if (fault == "truncate") limit_ = body_.size() / 2;
    pos_ = 0;
    stream_.owner = this;
    stream_.nextChunkUs = 0;
    return 200;
  }
  int getSize() { return total_; }
  String getString() { return String(body_.substr(0, limit_).c_str()); }
  WiFiClient* getStreamPtr() { return &stream_; }
  bool connected() { return pos_ < limit_; }
  void end() {}

 private:
  struct Stream : WiFiClient {
    HTTPClient* owner = nullptr;
    uint64_t nextChunkUs = 0;  // about 35 KB/s: 700 bytes every 20 ms
    int available() override {
      if (sim().timeUs < nextChunkUs) return 0;
      size_t rem = owner->limit_ - owner->pos_;
      return (int)(rem > 700 ? 700 : rem);
    }
    size_t readBytes(uint8_t* b, size_t n) override {
      size_t a = (size_t)available();
      if (n > a) n = a;
      memcpy(b, owner->body_.data() + owner->pos_, n);
      owner->pos_ += n;
      nextChunkUs = sim().timeUs + 20000;
      return n;
    }
  };
  std::string url_, body_;
  int total_ = -1;
  size_t limit_ = 0, pos_ = 0;
  Stream stream_;
};
