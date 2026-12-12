import { createEngineServer, listenEngine } from './server.mjs';

const host = process.env.DUMB_ENGINE_HOST ?? '127.0.0.1';
const port = Number(process.env.DUMB_ENGINE_PORT ?? 8788);
const { server, root, active } = await createEngineServer();
const address = await listenEngine(server, host, port);
console.log(`dUMb Intelligent Clipping Engine listening at http://${address.address}:${address.port}`);
console.log(`Persistent project data: ${root}`);
console.log('Processing uses local FFmpeg/FFprobe binaries; this service binds to loopback only.');

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const controller of active.values()) controller.abort();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
