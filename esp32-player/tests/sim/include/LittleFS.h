#pragma once
#include "Arduino.h"

class File {
  struct Impl {
    FILE* f = nullptr;
    DIR* d = nullptr;
    std::string path, nm;
    ~Impl() {
      if (f) fclose(f);
      if (d) closedir(d);
    }
  };
  std::shared_ptr<Impl> p_;

 public:
  File() {}
  explicit File(std::shared_ptr<Impl> p) : p_(p) {}
  static File openFile(const std::string& path, const char* mode, const std::string& nm) {
    std::shared_ptr<Impl> i(new Impl());
    i->path = path;
    i->nm = nm;
    i->f = fopen(path.c_str(), mode);
    return i->f ? File(i) : File();
  }
  static File openDir(const std::string& path) {
    std::shared_ptr<Impl> i(new Impl());
    i->path = path;
    i->d = opendir(path.c_str());
    return i->d ? File(i) : File();
  }
  size_t read(uint8_t* b, size_t n) { return p_ && p_->f ? fread(b, 1, n, p_->f) : 0; }
  size_t write(const uint8_t* b, size_t n) {
    if (!p_ || !p_->f) return 0;
    size_t used = simFsUsed(), cap = sim().fsCapacity;
    size_t room = cap > used ? cap - used : 0;
    size_t w = n < room ? n : room;  // the flash drive can fill up
    size_t done = w ? fwrite(b, 1, w, p_->f) : 0;
    fflush(p_->f);
    return done;
  }
  void close() {
    if (!p_) return;
    if (p_->f) {
      fclose(p_->f);
      p_->f = nullptr;
    }
    if (p_->d) {
      closedir(p_->d);
      p_->d = nullptr;
    }
  }
  size_t size() const {
    struct stat st;
    return p_ && stat(p_->path.c_str(), &st) == 0 ? (size_t)st.st_size : 0;
  }
  const char* name() const { return p_ ? p_->nm.c_str() : ""; }
  File openNextFile() {
    if (!p_ || !p_->d) return File();
    while (dirent* e = readdir(p_->d)) {
      if (e->d_name[0] == '.') continue;
      return openFile(p_->path + "/" + e->d_name, "rb", std::string(sim().nameWithSlash ? "/" : "") + e->d_name);
    }
    return File();
  }
  String readString() {
    std::string out;
    uint8_t buf[512];
    size_t n;
    while ((n = read(buf, sizeof(buf))) > 0) out.append((const char*)buf, n);
    return String(out.c_str());
  }
  size_t print(const String& s) { return write((const uint8_t*)s.c_str(), s.length()); }
  explicit operator bool() const { return p_ && (p_->f || p_->d); }
};

class LittleFSFS {
 public:
  bool begin(bool = false) {
    mkdir(sim().fsDir.c_str(), 0755);
    return true;
  }
  File open(const char* path, const char* mode = "r") {
    if (strcmp(path, "/") == 0) return File::openDir(sim().fsDir);
    std::string full = sim().fsDir + path;
    return File::openFile(full, strcmp(mode, "w") == 0 ? "wb" : "rb", path);
  }
  bool exists(const char* path) {
    struct stat st;
    return stat((sim().fsDir + path).c_str(), &st) == 0;
  }
  bool remove(const char* path) { return unlink((sim().fsDir + path).c_str()) == 0; }
  bool rename(const char* a, const char* b) {
    if (exists(b)) return false;  // like the real file system: the target must not exist
    return ::rename((sim().fsDir + a).c_str(), (sim().fsDir + b).c_str()) == 0;
  }
  size_t totalBytes() { return sim().fsCapacity; }
  size_t usedBytes() { return simFsUsed(); }
};
inline LittleFSFS& simFs() {
  static LittleFSFS f;
  return f;
}
#define LittleFS simFs()
