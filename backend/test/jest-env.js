// onnxruntime (used by the local embedding model) rejects typed arrays created in Jest's VM realm; expose the host realm's.
const { TestEnvironment } = require('jest-environment-node');
module.exports = class extends TestEnvironment {
  constructor(config, context) {
    super(config, context);
    for (const k of ['Float32Array', 'Int32Array', 'BigInt64Array', 'Uint8Array', 'ArrayBuffer']) this.global[k] = globalThis[k];
  }
};
