export class AudioHardwareAdapter {
  static capabilities = Object.freeze({ capture: false, playback: false, deviceProbe: false });

  constructor(id, label) {
    if (new.target === AudioHardwareAdapter) throw new Error('AudioHardwareAdapter is an interface; extend it with a device-specific adapter');
    this.id = id;
    this.label = label;
  }

  async listDevices() { throw new Error(`${this.constructor.name} does not implement listDevices()`); }

  async probeDevice(_deviceId) { throw new Error(`${this.constructor.name} does not implement probeDevice()`); }

  async openCaptureStream(_deviceId, _options = {}) { throw new Error(`${this.constructor.name} does not implement openCaptureStream()`); }

  describe() {
    return { id: this.id, label: this.label, capabilities: { ...this.constructor.capabilities } };
  }
}

export class NullAudioHardwareAdapter extends AudioHardwareAdapter {
  static capabilities = Object.freeze({ capture: false, playback: false, deviceProbe: false });

  constructor() { super('null', 'No capture hardware configured'); }
}

const adapters = new Map();
let defaultAdapterId = null;

export function registerHardwareAdapter(adapter, { isDefault = false } = {}) {
  if (!(adapter instanceof AudioHardwareAdapter)) throw new Error('Hardware adapters must extend AudioHardwareAdapter');
  adapters.set(adapter.id, adapter);
  if (isDefault || !defaultAdapterId) defaultAdapterId = adapter.id;
  return adapter;
}

export function getHardwareAdapter(id = defaultAdapterId) {
  if (!id) return null;
  return adapters.get(id) ?? null;
}

export function listHardwareAdapters() {
  return [...adapters.values()].map((adapter) => adapter.describe());
}
