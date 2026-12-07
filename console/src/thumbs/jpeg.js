// Splits a concatenated JPEG stream (ffmpeg image2pipe) into pictures. Each picture runs from FF D8
// to the next FF D9; inside entropy-coded data every FF is stuffed as FF 00, so FF D9 is unambiguous
// for ffmpeg's mjpeg output (no embedded thumbnails). Memory is bounded: a runaway buffer is dropped.

const MAX_PENDING_BYTES = 2 * 1024 * 1024;
const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);

export function createJpegSplitter(onFrame) {
  let pending = Buffer.alloc(0);
  return function push(chunk) {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    for (;;) {
      const start = pending.indexOf(SOI);
      if (start < 0) { pending = Buffer.alloc(0); return; }
      const end = pending.indexOf(EOI, start + 2);
      if (end < 0) {
        pending = pending.subarray(start);
        if (pending.length > MAX_PENDING_BYTES) pending = Buffer.alloc(0);
        return;
      }
      onFrame(Buffer.from(pending.subarray(start, end + 2)));
      pending = pending.subarray(end + 2);
    }
  };
}
