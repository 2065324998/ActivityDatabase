// FIT file header validation only (v1). Full record-definition
// parsing is a tracked spike and is NOT faked here: a FIT file is
// stored with parse_status "needs-parser" and zero samples until a
// real decoder lands, with tests against real Garmin exports.
//
// FIT header (little-endian): byte 0 = header size (12 or 14);
// byte 1 = protocol version; bytes 2-3 = profile version;
// bytes 4-7 = data size in bytes; bytes 8-11 = ".FIT"; bytes
// 12-13 = CRC (present only when header size is 14).

export function inspectFit(buffer) {
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer);
  if (buffer.length < 14) {
    throw new Error('fit_too_small');
  }
  const headerSize = buffer[0];
  if (headerSize !== 12 && headerSize !== 14) {
    throw new Error('fit_bad_header_size');
  }
  if (buffer.subarray(8, 12).toString('ascii') !== '.FIT') {
    throw new Error('fit_bad_signature');
  }
  const protocolVersion = buffer[1];
  const profileVersion = buffer.readUInt16LE(2);
  const dataSize = buffer.readUInt32LE(4);
  const expectedMinimum = headerSize + dataSize;
  if (buffer.length < expectedMinimum) {
    throw new Error('fit_truncated');
  }
  return {
    format: 'fit',
    headerOk: true,
    headerSize,
    protocolVersion,
    profileVersion,
    dataSize,
    fileSize: buffer.length,
    parseStatus: 'needs-parser',
    samples: [],
  };
}

export function makeFitTestBuffer({ dataSize = 0 } = {}) {
  const headerSize = 14;
  const total = headerSize + dataSize + 2;
  const buf = Buffer.alloc(total);
  buf[0] = headerSize;
  buf[1] = 0x20;
  buf.writeUInt16LE(0x0800, 2);
  buf.writeUInt32LE(dataSize, 4);
  buf.write('.FIT', 8, 'ascii');
  return buf;
}
