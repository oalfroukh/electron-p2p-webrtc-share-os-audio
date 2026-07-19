// Lock-free single-producer/single-consumer byte ring buffer.
//
// Producer = the real-time audio thread (WASAPI event thread on Windows,
// CoreAudio's IOProc thread on macOS). It must NEVER allocate, lock, or
// block — Write() only ever does index arithmetic + memcpy into
// pre-allocated memory, and simply drops data if the buffer is full rather
// than waiting for room.
//
// Consumer = a dedicated "pump" thread we own (NOT the audio thread), which
// wakes on a short interval and drains whatever's available, decoupling
// Node/JS/GC timing entirely from the real-time audio path.
#pragma once
#include <atomic>
#include <cstdint>
#include <cstring>
#include <vector>
#include <algorithm>

class LockFreeRingBuffer {
public:
  explicit LockFreeRingBuffer(size_t capacityBytes)
      : capacity_(capacityBytes), buffer_(capacityBytes),
        writeIdx_(0), readIdx_(0), droppedBytes_(0) {}

  // Producer side — real-time safe. Drops the whole packet (not a partial
  // write) if there isn't room, so we never leave a half-written frame.
  bool Write(const uint8_t* data, size_t len) {
    size_t w = writeIdx_.load(std::memory_order_relaxed);
    size_t r = readIdx_.load(std::memory_order_acquire);
    size_t used = w - r; // correct under unsigned wraparound
    size_t free = capacity_ - used;

    if (len > free) {
      droppedBytes_.fetch_add(len, std::memory_order_relaxed);
      return false;
    }

    size_t writePos = w % capacity_;
    size_t firstChunk = std::min(len, capacity_ - writePos);
    memcpy(buffer_.data() + writePos, data, firstChunk);
    if (len > firstChunk) {
      memcpy(buffer_.data(), data + firstChunk, len - firstChunk);
    }

    writeIdx_.store(w + len, std::memory_order_release);
    return true;
  }

  // Consumer side — pump thread only. Reads up to maxOut bytes currently
  // available into outBuf, returns bytes actually read.
  size_t Read(std::vector<uint8_t>& outBuf, size_t maxOut) {
    size_t w = writeIdx_.load(std::memory_order_acquire);
    size_t r = readIdx_.load(std::memory_order_relaxed);
    size_t available = w - r;
    size_t toRead = std::min(available, maxOut);
    if (toRead == 0) return 0;

    outBuf.resize(toRead);
    size_t readPos = r % capacity_;
    size_t firstChunk = std::min(toRead, capacity_ - readPos);
    memcpy(outBuf.data(), buffer_.data() + readPos, firstChunk);
    if (toRead > firstChunk) {
      memcpy(outBuf.data() + firstChunk, buffer_.data(), toRead - firstChunk);
    }

    readIdx_.store(r + toRead, std::memory_order_release);
    return toRead;
  }

  size_t DroppedBytesAndReset() {
    return droppedBytes_.exchange(0, std::memory_order_relaxed);
  }

private:
  size_t capacity_;
  std::vector<uint8_t> buffer_;
  std::atomic<size_t> writeIdx_;
  std::atomic<size_t> readIdx_;
  std::atomic<size_t> droppedBytes_;
};